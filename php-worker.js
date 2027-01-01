import {
  isOpcacheEnabled,
  loadPlaygroundConfig,
} from "./src/shared/config.js";
import {
  adaptOccResult,
  buildBlockedResult,
  parseAppCommands,
  parseOccCommandList,
  resolveOccCommand,
} from "./src/shared/occ-commands.js";
import {
  createPhpBridgeChannel,
  createShellChannel,
  escapeHtml,
  formatErrorDetail,
  formatErrorHtml,
} from "./src/shared/protocol.js";
import {
  bootstrapNextcloud,
  manifestNameForRuntime,
  PLAYGROUND_DB_PATH,
  startCoreArchivePrefetch,
} from "./src/runtime/bootstrap.js";
import { buildAppCommandsScript } from "./src/runtime/app-commands-script.js";
import { buildOccScript } from "./src/runtime/install-script.js";
import { createPhpRuntime } from "./src/runtime/php-loader.js";
import {
  bootAfterUnreplayedCrash,
  isEmscriptenNetworkError,
  isFatalWasmError,
  isSafeToReplay,
  createSnapshotManager,
  requestPathname,
} from "./src/runtime/crash-recovery.js";

const workerUrl = new URL(self.location.href);
let scopeId = workerUrl.searchParams.get("scope");
let runtimeId = workerUrl.searchParams.get("runtime");
let opcacheParam = workerUrl.searchParams.get("opcache");

let instanceId = workerUrl.searchParams.get("instance");
let bridgeChannel = null;
let runtimeStatePromise = null;
let requestQueue = Promise.resolve();
// Synchronous handle to the fully-booted runtime, used by the static fast-path
// (null until bootstrap completes and again after a runtime rotation).
let readyState = null;
let activeBlueprint = null;
let forceCleanBoot = false;

const MAX_REACTIVE_RESTARTS = 20;
const MIN_REQUESTS_BEFORE_RESTART = 10;
// Very high watermark: we only emit a diagnostic at 1500 requests because a
// full Nextcloud reboot is expensive. This is a hint for long-lived tabs, not an
// automatic restart threshold.
const RUNTIME_HIGH_WATERMARK_REQUESTS = 1500;
// The console command that waits or runs: { id, cancelled }.
let activeOcc = null;
let requestCount = 0;
// Commands that ended since the last restart. Apart from the pages, which have
// a warning at an exact count.
let occCount = 0;
let reactiveRestartCount = 0;

let snapshot = null;

function postShell(message) {
  const channel = new BroadcastChannel(createShellChannel(scopeId, instanceId));
  channel.postMessage(message);
  channel.close();
}

snapshot = createSnapshotManager({ postShell });

function respond(payload) {
  bridgeChannel.postMessage(payload);
}

function serializeResponse(response) {
  return response.arrayBuffer().then((body) => ({
    status: response.status,
    statusText: response.statusText,
    headers: Object.fromEntries(response.headers.entries()),
    body,
  }));
}

function deserializeRequest(requestLike) {
  const init = {
    method: requestLike.method,
    headers: requestLike.headers,
  };

  if (!["GET", "HEAD"].includes(requestLike.method) && requestLike.body) {
    init.body = requestLike.body;
  }

  return new Request(requestLike.url, init);
}

function buildLoadingResponse(message, status = 503) {
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Nextcloud S Playground</title><body><pre>${escapeHtml(message)}</pre></body>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    },
  );
}

// Returns null after restarting, or the user-facing reason it declined. `force`
// skips the minimum of requests: a command that the user typed does not run
// again by itself, so it cannot start a loop.
function resetRuntime(reason, force = false) {
  if (reactiveRestartCount >= MAX_REACTIVE_RESTARTS) {
    postShell({
      kind: "error",
      detail: `[runtime] restart limit reached (${reactiveRestartCount}/${MAX_REACTIVE_RESTARTS}), not restarting. Reason: ${reason}`,
    });
    return "Runtime restart limit reached.";
  }

  if (!force && requestCount + occCount < MIN_REQUESTS_BEFORE_RESTART) {
    postShell({
      kind: "error",
      detail: `[runtime] crash after only ${requestCount} requests (minimum ${MIN_REQUESTS_BEFORE_RESTART}), likely a fundamental bug — not restarting. Reason: ${reason}`,
    });
    return `Runtime crashed too early to restart (after ${requestCount} of ${MIN_REQUESTS_BEFORE_RESTART} requests).`;
  }

  reactiveRestartCount += 1;
  requestCount = 0;
  occCount = 0;
  runtimeStatePromise = null;
  readyState = null;

  postShell({
    kind: "progress",
    title: "Runtime rotation",
    detail: `[runtime] restart (${reactiveRestartCount}/${MAX_REACTIVE_RESTARTS}): ${reason}`,
    progress: 0.01,
  });

  return null;
}

// Save what can be saved of a crashed runtime and drop it. Returns what
// resetRuntime() does.
async function rotateAfterCrash(error, force) {
  try {
    const currentState = await runtimeStatePromise;
    if (currentState?.php?._php) {
      await snapshot.hydrate(currentState.php, PLAYGROUND_DB_PATH);
    }
  } catch (hydrateErr) {
    postShell({
      kind: "error",
      detail: `[runtime] snapshot hydration failed: ${hydrateErr.message}`,
    });
  }
  return resetRuntime(`fatal WASM error: ${error.message}`, force);
}

async function getRuntimeState() {
  if (runtimeStatePromise) {
    return runtimeStatePromise;
  }

  runtimeStatePromise = (async () => {
    const config = await loadPlaygroundConfig();
    // The page is served from this worker's origin (e.g. localhost:8085 or
    // ateeducacion.github.io). Nextcloud rejects untrusted hosts with a 400
    // page, so register the real host in trusted_domains at install time.
    try {
      config.runtimeHost = self.location.host;
      config.runtimeBaseUrl = `${self.location.origin}/`;
    } catch {}
    const runtime =
      config.runtimes.find((entry) => entry.id === runtimeId) ||
      config.runtimes[0];
    const php = createPhpRuntime(runtime, {
      appBaseUrl:
        typeof __APP_ROOT__ !== "undefined"
          ? __APP_ROOT__
          : new URL("./", self.location.href).toString(),
      phpVersion: runtime.phpVersion || runtime.phpVersionLabel,
      scopeId,
      forceCleanBoot,
      phpCorsProxyUrl: config.phpCorsProxyUrl || null,
      opcache: isOpcacheEnabled(opcacheParam, config),
    });

    // Monotonic progress: the parallel core download and the bootstrap steps
    // interleave, so clamp the reported progress so the bar never goes backward.
    let maxProgress = 0;
    const publishProgress = (title, detail, progress) => {
      if (typeof progress === "number") {
        maxProgress = Math.max(maxProgress, progress);
      }
      postShell({ kind: "progress", title, detail, progress: maxProgress });
    };

    // Parallel boot: start downloading the readonly-core manifest + bundle now
    // so the fetch overlaps the WASM runtime compile in php.refresh().
    const corePrefetch = startCoreArchivePrefetch({
      manifestName: manifestNameForRuntime(config, runtimeId),
      onProgress: (p) => {
        if (p?.ratio !== undefined) {
          publishProgress(
            "Downloading Nextcloud core",
            `Downloading Nextcloud core: ${Math.round(p.ratio * 100)}%`,
            0.3 + p.ratio * 0.15,
          );
        }
      },
    });
    // Keep a handler attached so a prefetch failure during refresh doesn't raise
    // an unhandledrejection; the real error still surfaces where it is awaited.
    corePrefetch.catch(() => {});

    publishProgress(
      "Refreshing PHP runtime",
      `Booting ${runtime.label}.`,
      0.12,
    );

    await php.refresh();

    // Restore saved snapshot if recovering from a crash
    if (snapshot.hasPendingRestore) {
      const restoreResult = await snapshot.restore(php);
      if (restoreResult?.restored) {
        postShell({
          kind: "trace",
          detail: "[snapshot] restored state onto fresh runtime",
        });
      }
    }

    const publish = (detail, progress) => {
      publishProgress("Bootstrapping Nextcloud", detail, progress);
    };

    const bootstrapState = await bootstrapNextcloud({
      config,
      blueprint: activeBlueprint,
      clean: forceCleanBoot,
      corePrefetch,
      php,
      publish,
      runtimeId,
    });

    // The clean boot is done. A crash-recovery boot must keep the journal and
    // the state it restores, so only a failed clean boot is retried as clean.
    forceCleanBoot = false;

    postShell({
      kind: "ready",
      bootstrapped: true,
      detail: `Nextcloud bootstrapped for ${runtime.label}.`,
      path:
        bootstrapState.readyPath ||
        activeBlueprint?.landingPage ||
        config.landingPath,
    });

    // Expose the booted runtime to the static fast-path now that it can serve.
    readyState = { php };
    return readyState;
  })();

  // Any failed boot step (config, manifest, PHP refresh, snapshot restore,
  // bootstrap) must not stay cached: the next request boots again.
  const boot = runtimeStatePromise;
  boot.catch(() => {
    if (runtimeStatePromise === boot) {
      runtimeStatePromise = null;
    }
  });

  return boot;
}

async function executePhpRequest(state, serializedRequest) {
  return state.php.request(deserializeRequest(serializedRequest));
}

async function respondError(id, message, status) {
  const response = buildLoadingResponse(message, status);
  respond({
    kind: "http-response",
    id,
    response: await serializeResponse(response),
  });
}


/**
 * Serve an existing static asset straight from MEMFS, bypassing the serialized
 * request queue so a slow page render doesn't hold up its own CSS/JS/images.
 * Only kicks in for GET once the runtime is fully booted; returns false (and
 * does not respond) for anything that should go through the PHP pipeline, so
 * the caller falls back to the queue.
 */
function tryServeStaticFastPath(data) {
  if (!readyState || (data.request?.method || "GET") !== "GET") {
    return false;
  }

  let pathname;
  try {
    pathname = new URL(data.request.url).pathname;
  } catch {
    return false;
  }

  let response;
  try {
    response = readyState.php.serveStatic(pathname);
  } catch {
    return false;
  }
  if (!response) {
    return false;
  }

  serializeResponse(response)
    .then((serialized) => {
      respond({ kind: "http-response", id: data.id, response: serialized });
    })
    .catch(async () => {
      await respondError(data.id, "Static fast-path failed.", 500);
    });
  return true;
}

function installBridgeListener() {
  bridgeChannel.addEventListener("message", (event) => {
    const data = event.data;

    if (data?.kind !== "http-request") {
      return;
    }

    if (tryServeStaticFastPath(data)) {
      return;
    }

    requestQueue = requestQueue.then(async () => {
      const isRetry = Boolean(data._retried);

      try {
        requestCount += 1;
        if (requestCount === RUNTIME_HIGH_WATERMARK_REQUESTS) {
          postShell({
            kind: "log",
            level: "warn",
            message:
              `[perf] Request count reached ${RUNTIME_HIGH_WATERMARK_REQUESTS}. ` +
              "Long-lived tab may benefit from a manual Reset Playground to release accumulated memory.",
          });
        }
        const state = await getRuntimeState();
        const response = await executePhpRequest(state, data.request);
        respond({
          kind: "http-response",
          id: data.id,
          response: await serializeResponse(response),
        });
      } catch (error) {
        // Errno 23 (EHOSTUNREACH): outbound curl calls in WASM cannot
        // reach the host on Firefox/Safari.  Notify the shell so it can
        // show a user-friendly warning.
        if (isEmscriptenNetworkError(error)) {
          const pagePath = requestPathname(data.request);
          postShell({
            kind: "wasm-network-error",
            detail: `Page "${pagePath}" failed — a network call could not complete in this browser's WebAssembly runtime.`,
            path: pagePath,
          });
        }

        if (!isFatalWasmError(error)) {
          const detail = formatErrorDetail(error);
          await respondError(data.id, detail, 500);
          postShell({
            kind: "error",
            detail,
            path: requestPathname(data.request),
          });
          return;
        }

        // --- Fatal WASM error path ---
        const declined = await rotateAfterCrash(error);
        const didReset = declined === null;
        const canReplay = isSafeToReplay(data.request);

        if (isRetry || !canReplay || !didReset) {
          const detail = formatErrorDetail(error);
          const status = didReset || isRetry ? 503 : 500;
          const message = isRetry
            ? `Runtime crashed again on retry. Manual reload required.\n\n${detail}`
            : !canReplay
              ? `Runtime restarting after crash. Non-idempotent request was not retried.\n\n${detail}`
              : `${declined}\n\n${detail}`;
          await respondError(data.id, message, status);
          await bootAfterUnreplayedCrash({
            didReset,
            isRetry,
            canReplay,
            boot: getRuntimeState,
            onError: (recoveryError) =>
              postShell({
                kind: "error",
                detail: `Runtime recovery failed: ${formatErrorDetail(recoveryError)}`,
              }),
          });
          return;
        }

        // Automatic retry on fresh runtime
        postShell({
          kind: "progress",
          title: "Crash recovery",
          detail: "[runtime] replaying request on fresh runtime…",
          progress: 0.02,
        });

        try {
          const freshState = await getRuntimeState();
          const retryResponse = await executePhpRequest(
            freshState,
            data.request,
          );
          respond({
            kind: "http-response",
            id: data.id,
            response: await serializeResponse(retryResponse),
          });
        } catch (retryError) {
          if (isFatalWasmError(retryError)) {
            resetRuntime(`fatal WASM error on retry: ${retryError.message}`);
          }
          const detail = formatErrorDetail(retryError);
          await respondError(
            data.id,
            `Runtime crashed again on retry. Manual reload required.\n\n${detail}`,
            503,
          );
        }
      }
    }).catch((error) => {
      // Keep the queue usable: if the error path above throws, a rejected
      // requestQueue would silently skip every later request.
      postShell({
        kind: "error",
        detail: `[worker] request handler failed: ${error?.message || error}`,
      });
    });
  });
}

async function capturePhpInfo() {
  try {
    const state = await getRuntimeState();
    const response = await state.php.run(
      "<?php ob_start(); phpinfo(); echo ob_get_clean();",
    );
    postShell({
      kind: "phpinfo",
      detail: "Captured PHP runtime diagnostics.",
      html: response.text || "",
    });
  } catch (error) {
    postShell({
      kind: "phpinfo",
      detail: `Failed to capture PHP info: ${formatErrorDetail(error)}`,
      html: formatErrorHtml(error),
    });
  }
}

// The shell asks for this before swapping the runtime iframe to toggle OPcache.
// The journal flush is debounced (fs-persistence FLUSH_DELAY_MS); if the boot's
// install marker were still unflushed, the next boot would reinstall over an
// installed instance and `occ maintenance:install` would refuse.
async function flushPersistenceForShell() {
  let detail = "Persistence journal flushed.";
  try {
    const state = await getRuntimeState();
    await state.php.flushPersistence();
  } catch (error) {
    detail = `Persistence flush failed: ${formatErrorDetail(error)}`;
  }
  postShell({ kind: "persistence-flushed", detail });
}

// Run a line typed in the console and answer once with "occ-result". Nothing
// here may log the command or its output: they can contain passwords.
async function runOcc({ id, command }) {
  const reply = (result) =>
    postShell({
      kind: "occ-result",
      id,
      stdout: "",
      stderr: "",
      exitCode: null,
      blocked: false,
      changed: false,
      durationMs: 0,
      ...result,
    });

  const resolved = resolveOccCommand(command);
  if (resolved.result) {
    reply(resolved.result);
    return;
  }
  if (activeOcc) {
    reply({ stderr: "Another command is still running." });
    return;
  }

  const finish = (result) => {
    // Already answered: it was cancelled, or what failed is the list of
    // commands after it.
    if (activeOcc !== job) {
      return;
    }
    activeOcc = null;
    reply(result);
  };
  const job = { id, finish };
  activeOcc = job;
  await enqueueOcc(async () => {
    const { php } = await getConsoleRuntimeState();
    const [, name] = resolved.argv;
    if (
      resolved.access === "app" &&
      !(await listAppCommands(php)).has(name)
    ) {
      finish(buildBlockedResult(name));
      return;
    }
    // Cancelled while it waited: the shell gives up when the runtime restarts.
    if (activeOcc !== job) {
      return;
    }
    const startedAt = performance.now();
    const result = await executeOcc(php, resolved.argv, resolved.env);
    const changed = resolved.access !== "read" && result.exitCode === 0;
    finish({
      ...adaptOccResult(resolved.argv[1], result),
      changed,
      durationMs: Math.round(performance.now() - startedAt),
    });
    if (changed && name.startsWith("app:")) {
      // Apps add commands of their own.
      await postOccCommands(php);
    }
  }, finish);
}

async function listOccCommands() {
  await enqueueOcc(async () => {
    const { php } = await getConsoleRuntimeState();
    await postOccCommands(php);
  });
}

// The progress of a boot locks the shell until "ready" or "error", and only the
// requests of a page report their errors.
async function getConsoleRuntimeState() {
  try {
    return await getRuntimeState();
  } catch (error) {
    postShell({ kind: "error", detail: formatErrorDetail(error) });
    throw error;
  }
}

// Take a turn in the request queue, so that no page runs at the same time. A
// failure must not break the queue, and a crash starts a new runtime. Without
// `onError` it is the list, which the shell asks for after every start.
function enqueueOcc(task, onError) {
  const turn = requestQueue.then(async () => {
    try {
      await task();
    } catch (error) {
      onError?.({
        stderr: `The command could not run: ${error?.message || error}`,
      });
      if (
        isFatalWasmError(error) &&
        (await rotateAfterCrash(error, Boolean(onError))) === null
      ) {
        await getRuntimeState();
      }
    }
  });
  requestQueue = turn.catch((error) => {
    postShell({
      kind: "error",
      detail: `Runtime recovery failed: ${formatErrorDetail(error)}`,
    });
  });
  return requestQueue;
}

function executeOcc(php, argv, env) {
  return executePhp(php, buildOccScript(argv, env));
}

async function listAppCommands(php) {
  const { stdout } = await executePhp(php, buildAppCommandsScript());
  return parseAppCommands(stdout);
}

async function executePhp(php, script) {
  let response;
  try {
    response = await php.run(script);
  } catch (error) {
    // php.run() also throws when the exit code is not 0.
    if (!error?.response) {
      throw error;
    }
    response = error.response;
  }
  occCount += 1;
  return {
    stdout: response.text || "",
    // Without the entries of the Nextcloud log, which php-wasm also sends here.
    stderr: (response.errors || "").replace(
      /\[nextcloud\]\[[^\]]*\]\[\d\] \{.*(?:\n|$)/gu,
      "",
    ),
    exitCode: response.exitCode ?? 0,
  };
}

async function postOccCommands(php) {
  const { argv, env } = resolveOccCommand("list --format=json");
  const { stdout } = await executeOcc(php, argv, env);
  postShell({
    kind: "occ-commands",
    commands: parseOccCommandList(stdout, await listAppCommands(php)),
  });
}

function installMessageListener() {
  self.addEventListener("message", (event) => {
    const data = event.data;

    if (data?.kind === "capture-phpinfo") {
      void capturePhpInfo();
      return;
    }

    if (data?.kind === "flush-persistence") {
      void flushPersistenceForShell();
      return;
    }

    if (data?.kind === "run-occ") {
      void runOcc(data);
      return;
    }

    if (data?.kind === "cancel-occ") {
      if (activeOcc?.id === data.id) {
        activeOcc.finish({ stderr: "Cancelled." });
      }
      return;
    }

    if (data?.kind === "list-occ") {
      void listOccCommands();
      return;
    }

    if (data?.kind !== "configure-blueprint") {
      return;
    }

    const params = event.data.runtimeParams;
    if (params) {
      scopeId = params.scopeId;
      runtimeId = params.runtimeId;
      instanceId = params.instanceId;
      opcacheParam = params.opcacheParam || null;
    }
    bridgeChannel?.close();
    bridgeChannel = new BroadcastChannel(createPhpBridgeChannel(scopeId));
    installBridgeListener();

    activeBlueprint = data.blueprint || null;
    forceCleanBoot = data.clean === true;

    self.postMessage({
      kind: "worker-ready",
      scopeId,
      runtimeId,
    });
  });
}

try {
  // HTTP must wait for the owning host to configure this worker.
  installMessageListener();
} catch (error) {
  self.postMessage({
    kind: "worker-startup-error",
    scopeId,
    runtimeId,
    detail: formatErrorDetail(error),
  });
  throw error;
}
