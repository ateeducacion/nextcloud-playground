import { BUILD_VERSION } from "../generated/build-version.js";
import { loadActiveBlueprint } from "../shared/blueprint.js";
import { getDefaultRuntime, loadPlaygroundConfig } from "../shared/config.js";
import { buildScopedSitePath } from "../shared/paths.js";
import { createShellChannel } from "../shared/protocol.js";
import { acquireScopeOwnership } from "../shared/scope-ownership.js";
import {
  createServiceWorkerUnsupportedError,
  isServiceWorkerSupported,
  isServiceWorkerUnsupportedError,
  registerClassicServiceWorker,
  SERVICE_WORKER_SCRIPT,
} from "../shared/service-worker-support.js";
import { saveSessionState } from "../shared/storage.js";

const overlayEl = document.querySelector(".remote-boot__card");
const statusEl = document.querySelector("#remote-status");
const progressFillEl = document.querySelector("#progress-fill");
const progressPercentEl = document.querySelector("#progress-percent");
const frameEl = document.querySelector("#remote-frame");
let phpWorker;
const instanceId =
  new URL(window.location.href).searchParams.get("instance") ||
  globalThis.crypto.randomUUID();
let releaseScope;
let disposed = false;
let bootstrapTask;
window.addEventListener("pagehide", () => {
  disposed = true;
  phpWorker?.terminate();
  bootstrapTask.then(
    () => releaseScope?.(),
    () => releaseScope?.(),
  );
});
window.addEventListener("pageshow", (event) => {
  if (event.persisted) window.location.reload();
});
let _activeScopeId;
let _activeRuntimeId;
let activePath = "/";
let forceCleanBoot = false;

function setOverlayVisible(isVisible) {
  overlayEl?.classList.toggle("is-hidden", !isVisible);
}

function setRemoteProgress(detail, progress = null) {
  if (statusEl && detail) {
    statusEl.textContent = detail;
  }
  if (typeof progress === "number") {
    const pct = Math.round(Math.min(1, Math.max(0, progress)) * 100);
    if (progressFillEl) {
      progressFillEl.style.width = `${pct}%`;
    }
    if (progressPercentEl) {
      progressPercentEl.textContent = `${pct}%`;
    }
  }
}

function emit(scopeId, message) {
  if (message?.kind === "progress") {
    setRemoteProgress(message.detail, message.progress);
  }
  if (message?.kind === "error") {
    // The boot card is the only surface the user sees when the runtime never
    // comes up: show the one-line `summary`, not a `detail` carrying the stack.
    setRemoteProgress(message.summary || message.detail);
  }

  const channel = new BroadcastChannel(createShellChannel(scopeId, instanceId));
  channel.postMessage(message);
  channel.close();
}

// This iframe has no monitoring client of its own — the shell owns it — so a
// boot failure is classified here and reported by the shell at the right level
// when it receives the "error" message. An unsupported browser is an
// environment limitation (warning); anything else is a real failure.
function monitoringHintFor(error) {
  if (isServiceWorkerUnsupportedError(error)) {
    return { level: "warning", source: "service-worker-unsupported" };
  }
  if (error?.monitoringSource) {
    return { level: "error", source: error.monitoringSource };
  }
  return null;
}

async function registerRuntimeServiceWorker() {
  if (!isServiceWorkerSupported()) {
    throw createServiceWorkerUnsupportedError();
  }

  if (navigator.serviceWorker?.controller) {
    return navigator.serviceWorker?.ready;
  }

  const swUrl = new URL(`../../${SERVICE_WORKER_SCRIPT}`, import.meta.url);
  // Build-only URL, same as the shell's: see ensureRuntimeServiceWorker().
  swUrl.searchParams.set("v", BUILD_VERSION);

  let registration;
  try {
    registration = await registerClassicServiceWorker(swUrl);
  } catch (error) {
    // A rejected registration blanks the page just like a missing API does, so
    // tag it and let it propagate to the boot overlay instead of dying silently.
    error.monitoringSource = "service-worker-registration";
    throw error;
  }

  await navigator.serviceWorker?.ready;
  return registration;
}

async function waitForServiceWorkerControl() {
  // Never wait on an event that can never fire: without the API the promise
  // would hang forever and the boot overlay would sit at 12% with no error.
  if (!isServiceWorkerSupported()) {
    throw createServiceWorkerUnsupportedError();
  }

  if (!navigator.serviceWorker.controller) {
    await new Promise((resolve) => {
      navigator.serviceWorker.addEventListener("controllerchange", resolve, {
        once: true,
      });
    });
  }
}

function describeWorkerError(event) {
  return event.message || "php-worker failed before signalling readiness.";
}

// The timeout alone cannot tell a slow worker bundle download from a worker
// that loaded and hung. Sent as Sentry `extra`, never in the message, which
// is the grouping key.
function workerLoadDiagnostics(workerUrl) {
  return {
    workerScript: performance.getEntriesByName(workerUrl.href).length
      ? "downloaded"
      : "not downloaded",
    visibility: document.visibilityState,
    connection: navigator.connection?.effectiveType,
    downlinkMbps: navigator.connection?.downlink,
  };
}

async function waitForPhpWorkerReady(scopeId, runtimeId, worker, workerUrl) {
  await new Promise((resolve, reject) => {
    const settle = () => {
      window.clearTimeout(timeoutId);
      worker.removeEventListener("message", onWorkerMessage);
      worker.removeEventListener("error", onWorkerError);
    };
    const timeoutId = window.setTimeout(() => {
      const error = new Error(
        `Timed out while waiting for php-worker readiness for ${runtimeId}.`,
      );
      error.diagnostics = workerLoadDiagnostics(workerUrl);
      settle();
      reject(error);
    }, 15000);

    // A script that fails to load must fail the boot now, once, instead of
    // also tripping the timeout 15 s later.
    const onWorkerError = (event) => {
      settle();
      reject(new Error(describeWorkerError(event)));
    };

    const handleReady = (message) => {
      if (message?.kind !== "worker-ready") {
        return false;
      }

      if (message.scopeId !== scopeId || message.runtimeId !== runtimeId) {
        return false;
      }

      settle();
      resolve();
      return true;
    };

    const onWorkerMessage = (event) => {
      handleReady(event.data);
    };

    worker.addEventListener("message", onWorkerMessage);
    worker.addEventListener("error", onWorkerError);
  });
}

function extractUnscopedPath(locationLike, scopeId, runtimeId) {
  const url = new URL(String(locationLike), window.location.origin);
  const match = url.pathname.match(/\/playground\/([^/]+)\/([^/]+)(\/.*)?$/u);
  if (match && match[1] === scopeId && match[2] === runtimeId) {
    return `${match[3] || "/"}${url.search}${url.hash}`;
  }

  return `${url.pathname}${url.search}${url.hash}`;
}

function emitNavigation(scopeId, runtimeId, href) {
  emit(scopeId, {
    kind: "navigate",
    path: extractUnscopedPath(href, scopeId, runtimeId),
  });
}

function buildEntryUrl(scopeId, runtimeId, path) {
  return new URL(
    buildScopedSitePath(scopeId, runtimeId, path),
    window.location.origin,
  );
}

function navigateFrame(scopeId, runtimeId, path) {
  const entryUrl = buildEntryUrl(scopeId, runtimeId, path);
  activePath = path;

  if (frameEl.src !== entryUrl.toString()) {
    frameEl.src = entryUrl.toString();
  } else if (frameEl.contentWindow) {
    frameEl.contentWindow.location.href = entryUrl.toString();
  }
}

function getFramePath(scopeId, runtimeId) {
  try {
    const href = frameEl.contentWindow?.location?.href;
    // Until the first page answers, the frame is still at about:blank.
    return href?.startsWith("http")
      ? extractUnscopedPath(href, scopeId, runtimeId)
      : activePath;
  } catch {
    // Another origin.
    return activePath;
  }
}

function bindFrameNavigation(scopeId, runtimeId) {
  frameEl.addEventListener("load", () => {
    let path = activePath;
    let href = null;
    try {
      href = frameEl.contentWindow?.location?.href || null;
      if (href) {
        path = extractUnscopedPath(href, scopeId, runtimeId);
      }
    } catch {
      // Ignore transient about:blank/cross-context timing during iframe swaps.
    }

    activePath = path;
    setOverlayVisible(false);
    emit(scopeId, {
      kind: "ready",
      detail: `Iframe loaded for ${runtimeId}.`,
      path,
    });
    emitNavigation(
      scopeId,
      runtimeId,
      href || buildEntryUrl(scopeId, runtimeId, path).toString(),
    );
  });
}

function bindShellCommands(scopeId, runtimeId) {
  window.addEventListener("message", (event) => {
    if (event.origin !== window.location.origin) {
      return;
    }

    const message = event.data;
    if (message?.kind === "navigate-site") {
      navigateFrame(scopeId, runtimeId, message.path || "/");
      return;
    }

    if (message?.kind === "reload-site") {
      // Without the hash: a URL that only adds one would scroll instead of
      // loading.
      const [path] = getFramePath(scopeId, runtimeId).split("#");
      navigateFrame(scopeId, runtimeId, path);
      return;
    }

    if (message?.kind === "capture-phpinfo" && phpWorker) {
      phpWorker.postMessage({ kind: "capture-phpinfo" });
      return;
    }

    if (message?.kind === "flush-persistence" && phpWorker) {
      phpWorker.postMessage({ kind: "flush-persistence" });
      return;
    }

    if (message?.kind === "run-occ" && phpWorker) {
      const { id, command } = message;
      phpWorker.postMessage({ kind: "run-occ", id, command });
      return;
    }

    if (message?.kind === "cancel-occ" && phpWorker) {
      phpWorker.postMessage({ kind: "cancel-occ", id: message.id });
      return;
    }

    if (message?.kind === "list-occ" && phpWorker) {
      phpWorker.postMessage({ kind: "list-occ" });
      return;
    }
  });
}

async function bootstrapRemote() {
  const url = new URL(window.location.href);
  const scopeId = url.searchParams.get("scope");
  releaseScope = await acquireScopeOwnership(scopeId);
  if (disposed) {
    releaseScope();
    return;
  }
  const requestedRuntimeId = url.searchParams.get("runtime");
  const requestedPath = url.searchParams.get("path") || "/";
  forceCleanBoot = url.searchParams.get("clean") === "1";
  // Forwarded verbatim to the worker, which decides (isOpcacheEnabled).
  const opcacheParam = url.searchParams.get("opcache");
  _activeScopeId = scopeId;
  _activeRuntimeId = requestedRuntimeId;
  activePath = requestedPath;
  const config = await loadPlaygroundConfig();
  const blueprint = loadActiveBlueprint(scopeId);
  const runtime =
    config.runtimes.find((entry) => entry.id === requestedRuntimeId) ||
    getDefaultRuntime(config);
  setOverlayVisible(true);

  setRemoteProgress(
    "Registering the Service Worker and bootstrapping the PHP CGI worker.",
    0.08,
  );
  emit(scopeId, {
    kind: "progress",
    title: "Preparing runtime",
    detail: `Registering service worker for ${runtime.label}.`,
    progress: 0.08,
  });

  await registerRuntimeServiceWorker();
  await waitForServiceWorkerControl();
  setRemoteProgress("Service Worker ready and controlling this tab.", 0.12);

  if (navigator.serviceWorker?.controller) {
    navigator.serviceWorker.controller.postMessage({
      kind: "configure-service-worker",
      scopeId,
      addonProxyUrl: config.addonProxyUrl || null,
      sandboxedIframeCompatibility:
        blueprint?.browserCompatibility?.sandboxedIframes === "service-worker",
    });
  }

  if (forceCleanBoot && navigator.serviceWorker?.controller) {
    navigator.serviceWorker.controller.postMessage({
      kind: "clear-static-cache",
    });
  }

  if (disposed) return;
  if (!phpWorker) {
    const workerUrl = new URL(
      "../../dist/php-worker.bundle.js",
      import.meta.url,
    );
    // Cache-bust the worker bundle (fixed filename, not SW-cached) so a redeploy
    // never serves a stale runtime from the browser HTTP cache.
    workerUrl.searchParams.set("v", BUILD_VERSION);
    workerUrl.searchParams.set("scope", scopeId);
    workerUrl.searchParams.set("instance", instanceId);
    workerUrl.searchParams.set("runtime", runtime.id);
    if (opcacheParam !== null) {
      workerUrl.searchParams.set("opcache", opcacheParam);
    }
    phpWorker = new Worker(workerUrl, { type: "module" });
    phpWorker.addEventListener("messageerror", () => {
      const detail = "php-worker posted a malformed message.";
      setRemoteProgress(detail);
      emit(scopeId, {
        kind: "error",
        detail,
      });
    });
    const workerReadyPromise = waitForPhpWorkerReady(
      scopeId,
      runtime.id,
      phpWorker,
      workerUrl,
    );
    phpWorker.postMessage({
      kind: "configure-blueprint",
      runtimeParams: {
        scopeId,
        runtimeId: runtime.id,
        instanceId,
        opcacheParam,
      },
      blueprint,
      clean: forceCleanBoot,
    });
    await workerReadyPromise;
    // Errors before readiness fail the boot inside waitForPhpWorkerReady().
    phpWorker.addEventListener("error", (event) => {
      const detail = describeWorkerError(event);
      setRemoteProgress(detail);
      emit(scopeId, { kind: "error", detail });
    });
  }
  setRemoteProgress(`php-worker ready for ${runtime.id}.`, 0.16);

  saveSessionState(scopeId, {
    runtimeId: runtime.id,
    path: requestedPath,
  });

  // Listen to the shell channel so bootstrap progress from the PHP worker
  // (0.2 → 0.95) updates the loading overlay in real time.
  const shellChannel = new BroadcastChannel(
    createShellChannel(scopeId, instanceId),
  );
  let bootstrapDone = false;
  shellChannel.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg?.kind === "progress") {
      setRemoteProgress(msg.detail, msg.progress);
      if (msg.detail?.includes("is ready")) {
        bootstrapDone = true;
      }
    }
  });

  // Show progress while the iframe loads static assets after bootstrap.
  navigator.serviceWorker?.addEventListener("message", (event) => {
    if (event.data?.kind === "sw-debug" && bootstrapDone) {
      setRemoteProgress("Loading page assets\u2026", 0.97);
    }
  });

  bindShellCommands(scopeId, runtime.id);
  bindFrameNavigation(scopeId, runtime.id);
  navigateFrame(scopeId, runtime.id, requestedPath);
  setRemoteProgress(
    "Runtime host registered. Waiting for the PHP worker to finish bootstrap.",
    0.18,
  );

  emit(scopeId, {
    kind: "progress",
    title: "Runtime host ready",
    detail: "The embedded Nextcloud iframe is loading.",
    progress: 0.18,
  });
}

bootstrapTask = bootstrapRemote();
bootstrapTask.catch((error) => {
  const url = new URL(window.location.href);
  const scopeId = url.searchParams.get("scope");
  setOverlayVisible(true);
  emit(scopeId, {
    kind: "error",
    detail: [String(error?.message || error), error?.stack]
      .filter(Boolean)
      .join("\n"),
    // `detail` carries the stack for the runtime log; `summary` is the one-line
    // text the shell is allowed to put in front of the user.
    summary: String(error?.message || error),
    monitoring: monitoringHintFor(error),
    diagnostics: error?.diagnostics,
  });
});
