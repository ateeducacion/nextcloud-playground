import { BUILD_VERSION } from "../generated/build-version.js";
import {
  buildDefaultBlueprint,
  clearActiveBlueprint,
  encodeBlueprintParam,
  exportBlueprintPayload,
  parseImportedBlueprintPayload,
  resolveBlueprintForShell,
} from "../shared/blueprint.js";
import {
  getDefaultRuntime,
  isOpcacheEnabled,
  loadPlaygroundConfig,
  opcacheUrlParam,
} from "../shared/config.js";
import {
  captureException,
  captureMessage,
  initMonitoring,
  runtimeErrorExtra,
} from "../shared/monitoring.js";
import {
  blueprintSourceKey,
  hasBlueprintUrlOverride,
  resolveRemoteUrl,
} from "../shared/paths.js";
import { createShellChannel, formatErrorDetail } from "../shared/protocol.js";
import {
  createServiceWorkerUnsupportedError,
  isServiceWorkerSupported,
  isServiceWorkerUnsupportedError,
  registerClassicServiceWorker,
  SERVICE_WORKER_SCRIPT,
} from "../shared/service-worker-support.js";
import {
  clearScopeSession,
  getOrCreateScopeId,
  loadSessionState,
  saveSessionState,
} from "../shared/storage.js";
import { initBlueprintEditor } from "./blueprint-editor.js";
import { initOccConsole } from "./occ-console.js";

const els = {
  addressForm: document.querySelector("#address-form"),
  address: document.querySelector("#address-input"),
  blueprintEditorMount: document.querySelector("#blueprint-editor"),
  blueprintPanel: document.querySelector("#blueprint-panel"),
  blueprintStatus: document.querySelector("#blueprint-status"),
  blueprintTab: document.querySelector("#blueprint-tab"),
  blueprintTextarea: document.querySelector("#blueprint-textarea"),
  clearLogs: document.querySelector("#clear-logs-button"),
  copyBlueprintButton: document.querySelector("#copy-button"),
  copyLogs: document.querySelector("#copy-logs-button"),
  exportButton: document.querySelector("#export-button"),
  importInput: document.querySelector("#import-input"),
  runButton: document.querySelector("#run-button"),
  frame: document.querySelector("#site-frame"),
  logPanel: document.querySelector("#log-panel"),
  logsPanel: document.querySelector("#logs-panel"),
  logsTab: document.querySelector("#logs-tab"),
  panelToggle: document.querySelector("#panel-toggle-button"),
  phpInfoFrame: document.querySelector("#phpinfo-frame"),
  phpInfoPanel: document.querySelector("#phpinfo-panel"),
  phpInfoTab: document.querySelector("#phpinfo-tab"),
  refreshPhpInfoButton: document.querySelector("#refresh-phpinfo-button"),
  home: document.querySelector("#home-button"),
  back: document.querySelector("#back-button"),
  panelClose: document.querySelector("#panel-close-button"),
  refresh: document.querySelector("#refresh-button"),
  reset: document.querySelector("#reset-button"),
  infoRuntimeVersion: document.querySelector("#info-runtime-version"),
  infoOpcache: document.querySelector("#info-opcache"),
  configStatus: document.querySelector("#config-status"),
  configWarning: document.querySelector("#config-warning"),
  configReloadNote: document.querySelector("#config-reload-note"),
  configApply: document.querySelector("#config-apply"),
  runtimeIdChip: document.querySelector("#runtime-id-chip"),
  runtimeIdValue: document.querySelector("#runtime-id-value"),
  buildIdChip: document.querySelector("#build-id-chip"),
  buildIdValue: document.querySelector("#build-id-value"),
  infoPanel: document.querySelector("#info-panel"),
  infoTab: document.querySelector("#info-tab"),
  sidePanel: document.querySelector("#side-panel"),
  workspace: document.querySelector("#workspace"),
};

const scopeId = getOrCreateScopeId();
let config;

const blueprintEditor = initBlueprintEditor(
  {
    mount: els.blueprintEditorMount,
    textarea: els.blueprintTextarea,
    statusEl: els.blueprintStatus,
    runButton: els.runButton,
    copyButton: els.copyBlueprintButton,
  },
  { getConfig: () => config },
);

const occConsole = initOccConsole({
  postToRemote,
  reloadSite: reloadSitePage,
});

let currentRuntimeId;
let currentPath = "/";
// In-shell navigation history for the toolbar Back button. The iframe's own
// session history is not usable here (navigations happen across nested frames
// and service-worker scopes), so the shell tracks visited paths itself.
const backStack = [];
let suppressBackPush = false;
let channel;
let instanceId;
let serviceWorkerReady = null;
let activeBlueprint;
let remoteFrameBooted = false;
let uiLocked = true;
// Set while the user types in the address bar, cleared on submit or blur.
let addressEdited = false;
let pendingCleanBoot = false;
let pendingPersistenceFlush = null;
let latestPhpInfoHtml = "";
const CONTROL_RELOAD_KEY = `nextcloud-playground:${scopeId}:sw-controlled`;

function appendLog(message, isError = false) {
  const line = `[${new Date().toISOString()}] ${message}`;
  const span = document.createElement("span");
  span.textContent = `${line}\n`;
  if (isError) {
    span.className = "error";
  }
  els.logPanel.append(span);
  els.logPanel.scrollTop = els.logPanel.scrollHeight;
}

function showWasmNetworkWarning(pagePath) {
  const existing = document.getElementById("wasm-network-warning");
  if (existing) existing.remove();

  const banner = document.createElement("div");
  banner.id = "wasm-network-warning";
  banner.className = "wasm-warning-banner";

  const text = document.createElement("span");
  text.className = "wasm-warning-banner__text";
  text.textContent =
    `The page "${pagePath}" could not load — an outbound network call failed in this browser's WebAssembly runtime. ` +
    `This is a known limitation on Firefox and Safari. Try a lighter page such as /index.php/login.`;

  const closeBtn = document.createElement("button");
  closeBtn.className = "wasm-warning-banner__close";
  closeBtn.textContent = "\u00d7";
  closeBtn.onclick = () => banner.remove();

  banner.append(text, closeBtn);
  document.body.prepend(banner);
}

// A blocking, non-dismissable banner for failures the user cannot navigate away
// from. Unlike the WASM warning above there is no close button: the playground
// is not going to work in this browser and hiding the reason is how a blank
// page happens.
function showBlockingError(message) {
  document.getElementById("blocking-error")?.remove();

  const banner = document.createElement("div");
  banner.id = "blocking-error";
  banner.className = "blocking-error-banner";
  banner.setAttribute("role", "alert");
  banner.textContent = message;
  document.body.prepend(banner);
}

function setUiLocked(locked) {
  uiLocked = locked;
  els.address.disabled = locked;
  els.refreshPhpInfoButton.disabled = locked;
  els.reset.disabled = locked;
  els.exportButton.disabled = locked;
  els.importInput.disabled = locked;
  els.addressForm.classList.toggle("is-disabled", locked);
  blueprintEditor.setLocked(locked);
  updateBackButton();
}

function updateBackButton() {
  if (els.back) {
    els.back.disabled = uiLocked || backStack.length === 0;
  }
}

function recordBackEntry(previousPath, nextPath) {
  const suppressed = suppressBackPush;
  suppressBackPush = false;
  if (!suppressed && previousPath && previousPath !== nextPath) {
    if (backStack[backStack.length - 1] !== previousPath) {
      backStack.push(previousPath);
    }
  }
  updateBackButton();
}

async function ensureRuntimeServiceWorker() {
  if (!isServiceWorkerSupported()) {
    throw createServiceWorkerUnsupportedError();
  }

  const swUrl = new URL(`../../${SERVICE_WORKER_SCRIPT}`, import.meta.url);
  // Cache-bust the SW by the per-build worker-bundle hash so a redeploy is
  // always picked up (the old static config.bundleVersion was manual).
  // Only the build may change the URL: it is the registration's identity, so a
  // per-scope or per-runtime value would install a new worker under every
  // other open tab (issue #140). sw.js routes by the /playground/ path.
  swUrl.searchParams.set("v", BUILD_VERSION);

  await registerClassicServiceWorker(swUrl);
  await navigator.serviceWorker?.ready;

  if (!navigator.serviceWorker?.controller) {
    const alreadyReloaded =
      window.sessionStorage.getItem(CONTROL_RELOAD_KEY) === "1";
    if (!alreadyReloaded) {
      window.sessionStorage.setItem(CONTROL_RELOAD_KEY, "1");
      window.location.reload();
      return new Promise(() => {});
    }
  }

  window.sessionStorage.removeItem(CONTROL_RELOAD_KEY);
}

let serviceWorkerFailureReported = false;

// Without a Service Worker there is no runtime at all, so the shell must say so
// instead of leaving the user in front of an empty iframe. Report the two cases
// separately: a browser that never offers Service Workers is an environment
// limitation (warning), a rejected registration is a real failure (exception).
function reportServiceWorkerFailure(error) {
  const message = String(error?.message || error);
  appendLog(message, true);
  showBlockingError(message);
  setUiLocked(false);

  // The rejected promise is cached in serviceWorkerReady, so every later
  // navigation lands here again; report it to Sentry only once per session.
  if (serviceWorkerFailureReported) {
    return;
  }
  serviceWorkerFailureReported = true;

  if (isServiceWorkerUnsupportedError(error)) {
    captureMessage(message, "warning", {
      source: "service-worker-unsupported",
    });
  } else {
    captureException(error, { source: "service-worker-registration" });
  }
}

async function updateFrame() {
  occConsole.setReady(false);

  if (!serviceWorkerReady) {
    serviceWorkerReady = ensureRuntimeServiceWorker();
  }

  try {
    await serviceWorkerReady;
  } catch (error) {
    reportServiceWorkerFailure(error);
    return;
  }

  const url = resolveRemoteUrl(scopeId, currentRuntimeId, currentPath);
  instanceId = globalThis.crypto.randomUUID();
  url.searchParams.set("instance", instanceId);
  channel?.close();
  bindShellChannel();
  if (pendingCleanBoot) {
    url.searchParams.set("clean", "1");
  }
  // OPcache flag: pass ?opcache= through to the remote host, which
  // forwards it to the PHP worker. See docs/KNOWN-ISSUES.md#opcache.
  const opcacheParam = new URL(window.location.href).searchParams.get(
    "opcache",
  );
  if (opcacheParam !== null) {
    url.searchParams.set("opcache", opcacheParam);
  }
  remoteFrameBooted = false;
  els.frame.src = url.toString();
  pendingCleanBoot = false;
}

function postToRemote(message) {
  if (!els.frame.contentWindow) {
    return false;
  }

  els.frame.contentWindow.postMessage(message, window.location.origin);
  return true;
}

function navigateWithinRuntime(path) {
  if (uiLocked) {
    return;
  }

  const previousPath = currentPath;
  currentPath = path;
  recordBackEntry(previousPath, currentPath);
  els.address.value = currentPath;
  saveState();

  if (
    remoteFrameBooted &&
    postToRemote({ kind: "navigate-site", path: currentPath })
  ) {
    appendLog(`Navigating site to ${currentPath}`);
    return;
  }

  void updateFrame();
}

// Load the page of the site again, with a GET. The remote host knows its
// address: currentPath misses what the page changes without loading, such as
// the folder that is open in Files.
function reloadSitePage() {
  return postToRemote({ kind: "reload-site" });
}

function setPhpInfoContent(html = "") {
  latestPhpInfoHtml = typeof html === "string" ? html : "";
  if (!els.phpInfoFrame) {
    return;
  }

  if (!latestPhpInfoHtml) {
    els.phpInfoFrame.srcdoc = `<!doctype html><meta charset="utf-8"><style>
      html,body{height:100%}
      body{margin:0;font:14px/1.5 ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:16px;color:#1f2937;background:#fff;box-sizing:border-box}
      p{margin:0}
    </style><p>No PHP diagnostics captured yet.</p>`;
    return;
  }

  const responsivePhpInfoHtml = latestPhpInfoHtml.replace(
    "</head>",
    `<style>
      html,body{height:100%}
      body{margin:0;padding:12px;box-sizing:border-box;overflow:auto;background:#fff;color:#222;font-family:sans-serif}
      .center{width:100%}
      .center table{width:100%;max-width:100%;margin:1em auto;text-align:left}
      table{border-collapse:collapse;border:0;width:100%;max-width:100%;box-shadow:0 1px 3px rgba(0,0,0,.12);table-layout:auto}
      td,th{border:1px solid #666;font-size:75%;vertical-align:baseline;padding:4px 5px}
      th{position:sticky;top:0;background:inherit}
      .e{width:28%;min-width:180px}
      .v{max-width:none;overflow-wrap:anywhere;word-break:break-word}
      hr{width:100%;max-width:100%}
      img{max-width:100%;height:auto}
      pre{white-space:pre-wrap;overflow-wrap:anywhere}
      h1,h2{scroll-margin-top:12px}
    </style></head>`,
  );

  els.phpInfoFrame.srcdoc = responsivePhpInfoHtml;
}

function requestPhpInfoCapture() {
  setActivePanel("phpinfo");
  capturePhpInfoViaWorker("manual");
}

function capturePhpInfoViaWorker(reason = "manual") {
  if (!config) {
    appendLog(
      "Cannot capture PHP info before the playground configuration is loaded.",
      true,
    );
    return;
  }

  appendLog(`Requesting PHP runtime diagnostics (${reason}).`);

  if (els.frame?.contentWindow) {
    els.frame.contentWindow.postMessage(
      { kind: "capture-phpinfo" },
      window.location.origin,
    );
  } else {
    appendLog("Cannot capture PHP info: remote frame not available.", true);
  }
}

function setActivePanel(panel) {
  const panels = {
    info: [els.infoPanel, els.infoTab],
    logs: [els.logsPanel, els.logsTab],
    phpinfo: [els.phpInfoPanel, els.phpInfoTab],
    blueprint: [els.blueprintPanel, els.blueprintTab],
  };

  for (const [panelName, [panelEl, tabEl]] of Object.entries(panels)) {
    const isActive = panelName === panel;
    panelEl.classList.toggle("is-hidden", !isActive);
    tabEl.classList.toggle("is-active", isActive);
    tabEl.setAttribute("aria-selected", String(isActive));
  }
}

function toggleSidePanel() {
  // On phones the console covers the panel: closing it is enough if it is open.
  const covered = occConsole.closeOnPhone();
  if (covered && !els.sidePanel.classList.contains("is-collapsed")) {
    return;
  }
  const collapsed = els.sidePanel.classList.toggle("is-collapsed");
  els.workspace.classList.toggle("is-panel-collapsed", collapsed);
  els.panelToggle.setAttribute("aria-expanded", String(!collapsed));
}

function saveState(extra = {}) {
  saveSessionState(scopeId, {
    scopeId,
    runtimeId: currentRuntimeId,
    path: currentPath,
    ...extra,
  });
}

function exportBlueprint() {
  const result = blueprintEditor.getValidationResult();
  if (!result.valid) {
    appendLog(`Cannot export blueprint: ${result.message}`, true);
    return;
  }

  const blob = new Blob([JSON.stringify(result.blueprint, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "nextcloud-playground.blueprint.json";
  link.click();
  URL.revokeObjectURL(url);
}

function updateBlueprintTextarea() {
  blueprintEditor.setCode(
    JSON.stringify(exportBlueprintPayload(config, activeBlueprint), null, 2),
  );
}

async function importPayload(file) {
  const imported = parseImportedBlueprintPayload(
    JSON.parse(await file.text()),
    config,
  );

  if (imported.type === "snapshot") {
    currentRuntimeId = imported.runtimeId || currentRuntimeId;
    currentPath = imported.path;
    els.address.value = currentPath;
    saveState({ importedAt: new Date().toISOString() });
    await updateFrame();
    return;
  }

  // Encode blueprint into URL and reload for clean WASM runtime. Gzipped +
  // base64url when the browser supports it, so shared links stay short.
  const encoded = await encodeBlueprintParam(imported.blueprint);
  const url = new URL(window.location.href);
  url.searchParams.set("blueprint", encoded);
  url.searchParams.delete("blueprint-url");
  url.searchParams.delete("blueprint-data");
  window.location.href = url.toString();
}

// Show a path the site frame reported, unless the user is typing an address:
// the toolbar unlocks before the landing page finishes loading, and that load
// must not replace what the user typed.
function showFramePath(path) {
  if (!addressEdited) {
    els.address.value = path;
  }
}

function bindShellChannel() {
  channel = new BroadcastChannel(createShellChannel(scopeId, instanceId));
  channel.addEventListener("message", (event) => {
    const message = event.data;

    switch (message.kind) {
      case "progress":
        setUiLocked(true);
        occConsole.setReady(false);
        appendLog(`${message.title}: ${message.detail}`);
        break;
      case "ready": {
        // The runtime host emits "ready" from the iframe's load handler, before
        // the "navigate" that follows it, so an in-site navigation must be
        // recorded here — by the time "navigate" arrives currentPath has
        // already moved on and the transition would look like a no-op. The
        // first load after boot or a restore is the landing redirect, not a
        // user navigation, so it is not recorded.
        const wasBooted = remoteFrameBooted;
        remoteFrameBooted = true;
        setUiLocked(false);
        occConsole.setReady(true);
        const nextPath = message.path || currentPath;
        if (wasBooted) {
          recordBackEntry(currentPath, nextPath);
        }
        currentPath = nextPath;
        showFramePath(currentPath);
        saveState({ lastReadyAt: new Date().toISOString() });
        // After bootstrap completes (autologin cookies set), re-navigate so the
        // frame loads with the correct session cookies instead of showing /login.
        if (message.bootstrapped) {
          postToRemote({ kind: "navigate-site", path: currentPath });
        }
        break;
      }
      case "navigate": {
        const nextPath = message.path || "/";
        recordBackEntry(currentPath, nextPath);
        currentPath = nextPath;
        showFramePath(currentPath);
        saveState();
        break;
      }
      case "wasm-network-error":
        appendLog(message.detail, true);
        showWasmNetworkWarning(message.path);
        break;
      case "error": {
        remoteFrameBooted = false;
        setUiLocked(false);
        appendLog(message.detail, true);
        // The runtime host has no monitoring client of its own, so it classifies
        // its own boot failures and this side reports them at the level it asked
        // for — an unsupported browser must not group with runtime regressions.
        const hint = message.monitoring;
        captureMessage(
          message.detail,
          hint?.level || "error",
          runtimeErrorExtra({
            source: hint?.source,
            path: message.path,
            diagnostics: message.diagnostics,
          }),
        );
        if (hint?.source === "service-worker-unsupported") {
          showBlockingError(message.summary || message.detail);
        }
        if (!latestPhpInfoHtml) {
          capturePhpInfoViaWorker("bootstrap-error");
        }
        break;
      }
      case "phpinfo":
        setPhpInfoContent(message.html || "");
        appendLog(message.detail || "Captured PHP runtime diagnostics.");
        break;
      case "persistence-flushed":
        appendLog(message.detail || "Persistence journal flushed.");
        pendingPersistenceFlush?.();
        pendingPersistenceFlush = null;
        break;
      case "occ-commands":
      case "occ-result":
        occConsole.handleMessage(message);
        break;
      case "trace":
        appendLog(message.detail || "[trace]");
        break;
      default:
        break;
    }
  });
}

function bindServiceWorkerMessages() {
  navigator.serviceWorker?.addEventListener("message", (event) => {
    const message = event.data;
    if (message?.kind === "sw-debug") {
      appendLog(`[sw] ${message.detail}`);
    }
  });
}

// Populate the single Configuration select from config.runtimes. Each runtime
// is a PHP + Nextcloud combo (e.g. "PHP 8.3 + Nextcloud 33"); selecting one is
// how the user switches Nextcloud/PHP versions.
function populateConfigSelects() {
  if (!els.infoRuntimeVersion) {
    return;
  }

  els.infoRuntimeVersion.innerHTML = "";
  for (const runtime of config.runtimes) {
    const option = document.createElement("option");
    option.value = runtime.id;
    option.textContent = runtime.label;
    els.infoRuntimeVersion.append(option);
  }
  els.infoRuntimeVersion.value = currentRuntimeId;
  if (els.infoOpcache) {
    els.infoOpcache.checked = currentOpcacheEnabled();
  }
}

// The worker decides from the shell URL's ?opcache= (updateFrame forwards it)
// and playground.config.json; mirror that decision for the checkbox.
function currentOpcacheEnabled() {
  return isOpcacheEnabled(
    new URL(window.location.href).searchParams.get("opcache"),
    config,
  );
}

// Reflect the applied runtime in the Info panel: when the selected runtime
// differs from what is actually running the config is "dirty". Switching the
// runtime is destructive (it resets the site), so the Apply button stays inert
// and the warning stays hidden until the selection actually differs. The
// OPcache toggle alone only restarts PHP and keeps the data, so it shows the
// reload note instead of the warning.
function refreshDirtyState() {
  if (!els.infoRuntimeVersion) {
    return;
  }
  const versionDirty = els.infoRuntimeVersion.value !== currentRuntimeId;
  const opcacheDirty =
    Boolean(els.infoOpcache) &&
    els.infoOpcache.checked !== currentOpcacheEnabled();
  const dirty = versionDirty || opcacheDirty;
  const reloadOnly = opcacheDirty && !versionDirty;

  if (els.configStatus) {
    els.configStatus.className = dirty ? "dirty-note" : "status-pill";
    els.configStatus.innerHTML = dirty
      ? '<span class="dot"></span>Unsaved'
      : '<span class="dot"></span>Running';
  }
  // Changing the version is destructive; the Apply button and warning only
  // appear once the selection differs from what is running. To revert, reselect
  // the original version — the dirty state clears itself.
  els.configWarning?.classList.toggle("is-hidden", !versionDirty);
  els.configReloadNote?.classList.toggle("is-hidden", !reloadOnly);
  if (els.configApply) {
    els.configApply.classList.toggle("is-hidden", !dirty);
    els.configApply.classList.toggle("danger", !reloadOnly);
    els.configApply.textContent = reloadOnly
      ? "Apply & Reload"
      : "Apply & Reset";
  }
}

function updateConfigState() {
  if (els.runtimeIdValue) {
    els.runtimeIdValue.textContent = currentRuntimeId;
  }
  refreshDirtyState();
}

async function applyConfigAndReset() {
  const newRuntimeId = els.infoRuntimeVersion?.value;
  const newOpcache = els.infoOpcache
    ? els.infoOpcache.checked
    : currentOpcacheEnabled();
  const opcacheChanged = newOpcache !== currentOpcacheEnabled();
  const runtimeChanged =
    Boolean(newRuntimeId) && newRuntimeId !== currentRuntimeId;

  if (!runtimeChanged && !opcacheChanged) {
    return;
  }

  if (opcacheChanged) {
    // updateFrame() forwards the shell URL's ?opcache= to the new worker, which
    // reads it once at startup; replaceState also keeps the choice across a
    // manual reload. The parameter is not part of blueprintSourceKey(), so it
    // never forces a clean boot by itself.
    const url = new URL(window.location.href);
    const param = opcacheUrlParam(newOpcache, config);
    if (param) {
      url.searchParams.set("opcache", param);
    } else {
      url.searchParams.delete("opcache");
    }
    window.history.replaceState(window.history.state, "", url);
    appendLog(`OPcache ${newOpcache ? "enabled" : "disabled"}; restarting PHP`);
  }
  if (runtimeChanged) {
    currentRuntimeId = newRuntimeId;
    appendLog(`Switching runtime to ${currentRuntimeId}`);
  }
  if (!runtimeChanged) {
    // Data survives this restart, so the debounced journal must land first:
    // an unflushed install marker makes the next boot reinstall and crash.
    await flushRemotePersistence();
  }
  remoteFrameBooted = false;
  updateConfigState();
  saveState({ switchedAt: new Date().toISOString() });
  serviceWorkerReady = null;
  // Only a runtime switch resets the site; toggling OPcache keeps /persist.
  pendingCleanBoot = runtimeChanged;
  setPhpInfoContent("");
  void updateFrame();
}

// Ask the worker (via the runtime host) to flush the /persist journal and wait
// for its "persistence-flushed" reply. The flush saves the whole SQLite DB if
// it changed, which takes seconds on slow machines; the cap only keeps a wedged
// runtime from blocking the panel forever.
function flushRemotePersistence(timeoutMs = 60_000) {
  if (!remoteFrameBooted) {
    return Promise.resolve();
  }
  appendLog("Flushing the persistence journal before restarting PHP.");
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingPersistenceFlush = null;
      appendLog(
        "Persistence flush did not finish in time; restarting anyway.",
        true,
      );
      resolve();
    }, timeoutMs);
    pendingPersistenceFlush = () => {
      clearTimeout(timer);
      resolve();
    };
    if (!postToRemote({ kind: "flush-persistence" })) {
      clearTimeout(timer);
      pendingPersistenceFlush = null;
      resolve();
    }
  });
}

async function main() {
  // Locked until the remote host reports ready; also covers a failed boot.
  setUiLocked(true);
  config = await loadPlaygroundConfig();
  activeBlueprint = await resolveBlueprintForShell(scopeId, config);
  updateBlueprintTextarea();

  // Reset the persisted env when the blueprint changed since the last boot in
  // this tab: a different blueprint must install fresh, not replay the previous
  // env (which the install gate would otherwise reuse). Reloading the same
  // blueprint keeps the data; a different tab is already clean (per-tab scopeId).
  const blueprintKey = blueprintSourceKey(window.location.href);
  const blueprintStoreKey = `blueprint-source:${scopeId}`;
  const previousBlueprintKey = window.sessionStorage.getItem(blueprintStoreKey);
  if (previousBlueprintKey !== null && previousBlueprintKey !== blueprintKey) {
    pendingCleanBoot = true;
  }
  window.sessionStorage.setItem(blueprintStoreKey, blueprintKey);

  const previous = loadSessionState(scopeId);
  const defaultRuntime = getDefaultRuntime(config);
  const preferredPath = activeBlueprint.landingPage;
  const shouldForceCleanBoot = pendingCleanBoot;
  const shouldBypassSavedLogin =
    config.autologin && previous?.path === "/login";

  currentRuntimeId = shouldForceCleanBoot
    ? defaultRuntime.id
    : previous?.runtimeId || defaultRuntime.id;

  // Error monitoring (Sentry) — a no-op unless config.sentry.dsn is set.
  // The Playground Build ID is the Sentry release, so an issue names the exact
  // deployed artifact.
  initMonitoring({
    dsn: config.sentry?.dsn,
    environment: config.sentry?.environment,
    release: BUILD_VERSION,
    tags: { runtime: currentRuntimeId },
  });

  // Build ID in the Runtime panel: the deployed Playground artifact, kept
  // distinct from the Nextcloud version running inside it.
  if (els.buildIdValue) {
    els.buildIdValue.textContent = BUILD_VERSION;
  }
  if (els.buildIdChip) {
    els.buildIdChip.title = `Copy Playground build ID (${BUILD_VERSION})`;
  }
  // One startup line so a copied runtime log always names the deployed build.
  appendLog(`Playground build ${BUILD_VERSION}`);

  currentPath = shouldForceCleanBoot
    ? preferredPath
    : shouldBypassSavedLogin
      ? preferredPath
      : previous?.path || preferredPath;
  els.address.value = currentPath;

  populateConfigSelects();
  updateConfigState();

  // Configuration (Info panel) event listeners
  if (els.infoRuntimeVersion) {
    els.infoRuntimeVersion.addEventListener("change", refreshDirtyState);
  }
  if (els.infoOpcache) {
    els.infoOpcache.addEventListener("change", refreshDirtyState);
  }
  if (els.configApply) {
    els.configApply.addEventListener("click", applyConfigAndReset);
  }
  if (els.runtimeIdChip) {
    els.runtimeIdChip.addEventListener("click", () => {
      navigator.clipboard?.writeText(currentRuntimeId || "");
      const label = els.runtimeIdValue;
      if (!label) {
        return;
      }
      const original = label.textContent;
      label.textContent = "✓ copied";
      setTimeout(() => {
        label.textContent = original;
      }, 1400);
    });
  }
  if (els.buildIdChip) {
    els.buildIdChip.addEventListener("click", () => {
      navigator.clipboard?.writeText(BUILD_VERSION);
      const label = els.buildIdValue;
      if (!label) {
        return;
      }
      label.textContent = "✓ copied";
      setTimeout(() => {
        label.textContent = BUILD_VERSION;
      }, 1400);
    });
  }

  bindServiceWorkerMessages();
  setPhpInfoContent("");
  await updateFrame();
}

els.home.addEventListener("click", () => {
  navigateWithinRuntime("/");
});

els.back.addEventListener("click", () => {
  if (uiLocked || backStack.length === 0) {
    return;
  }
  const previousPath = backStack.pop();
  updateBackButton();
  suppressBackPush = true;
  navigateWithinRuntime(previousPath);
});

els.refresh.addEventListener("click", () => {
  navigateWithinRuntime(currentPath);
});

els.panelToggle.addEventListener("click", toggleSidePanel);
els.panelClose.addEventListener("click", () => {
  if (!els.sidePanel.classList.contains("is-collapsed")) {
    toggleSidePanel();
  }
});
els.infoTab.addEventListener("click", () => setActivePanel("info"));
els.logsTab.addEventListener("click", () => setActivePanel("logs"));
els.phpInfoTab.addEventListener("click", () => {
  setActivePanel("phpinfo");
  capturePhpInfoViaWorker("tab-click");
});
els.blueprintTab.addEventListener("click", () => setActivePanel("blueprint"));
els.clearLogs.addEventListener("click", () => {
  els.logPanel.textContent = "";
});
els.copyLogs.addEventListener("click", () => {
  const text = els.logPanel.textContent || "";
  navigator.clipboard.writeText(text).then(() => {
    // Icon-only button: swap the SVG for a checkmark, then restore it.
    const original = els.copyLogs.innerHTML;
    els.copyLogs.textContent = "✓";
    setTimeout(() => {
      els.copyLogs.innerHTML = original;
    }, 1200);
  });
});
els.refreshPhpInfoButton.addEventListener("click", requestPhpInfoCapture);

els.address.addEventListener("input", () => {
  addressEdited = true;
});
els.address.addEventListener("blur", () => {
  addressEdited = false;
});
els.addressForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (uiLocked) {
    return;
  }
  addressEdited = false;
  navigateWithinRuntime(els.address.value || "/");
});

els.exportButton.addEventListener("click", () => {
  if (uiLocked) {
    return;
  }
  exportBlueprint();
});

els.importInput.addEventListener("change", async () => {
  const file = els.importInput.files?.[0];
  if (!file) {
    return;
  }

  try {
    await importPayload(file);
    appendLog(`Imported configuration from ${file.name}`);
  } catch (error) {
    appendLog(formatErrorDetail(error), true);
  } finally {
    els.importInput.value = "";
  }
});

els.reset.addEventListener("click", () => {
  if (uiLocked) {
    return;
  }
  clearScopeSession(scopeId);
  // Clear the imported blueprint unless it was supplied via URL parameter,
  // so a plain reset boots without any previously loaded blueprint.
  if (!hasBlueprintUrlOverride(window.location.href)) {
    clearActiveBlueprint(scopeId);
    activeBlueprint = buildDefaultBlueprint(config);
    updateBlueprintTextarea();
  }
  currentPath = activeBlueprint.landingPage;
  backStack.length = 0;
  updateBackButton();
  els.address.value = currentPath;
  pendingCleanBoot = true;
  remoteFrameBooted = false;
  serviceWorkerReady = null;
  setPhpInfoContent("");
  void updateFrame();
});

// main() failing means no runtime came up (config or blueprint did not load):
// keep the runtime controls locked, or Home/Refresh would point the frame at
// remote.html?runtime=undefined, and say why instead of showing an empty frame.
main().catch((error) => {
  appendLog(formatErrorDetail(error), true);
  showBlockingError(String(error?.message || error));
  captureException(error, { source: "shell-main" });
});
