import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  buildDefaultBlueprint,
  clearActiveBlueprint,
  decodeBlueprintParam,
  encodeBlueprintParam,
  exportBlueprintPayload,
  knownStepTypes,
  loadActiveBlueprint,
  normalizeBlueprint,
  parseImportedBlueprintPayload,
  resolveBlueprintForShell,
  saveActiveBlueprint,
} from "../src/shared/blueprint.js";
import { SNAPSHOT_VERSION } from "../src/shared/protocol.js";

const config = { siteTitle: "T", landingPath: "/index.php/login" };
const KEY = "nextcloud-playground:blueprint:s1";

function base64Url(text) {
  return Buffer.from(text).toString("base64url");
}

describe("blueprint storage without a window", () => {
  it("is a no-op and resolves to the default blueprint", async () => {
    saveActiveBlueprint("s1", { x: 1 });
    clearActiveBlueprint("s1");
    assert.equal(loadActiveBlueprint("s1"), null);
    assert.deepEqual(
      await resolveBlueprintForShell("s1", config),
      buildDefaultBlueprint(config),
    );
  });
});

describe("blueprint param codec fallbacks", () => {
  it("emits plain base64url when CompressionStream throws", async () => {
    const original = globalThis.CompressionStream;
    globalThis.CompressionStream = function Broken() {
      throw new Error("unsupported");
    };
    try {
      const big = {
        steps: Array.from({ length: 50 }, () => ({ step: "runOcc" })),
      };
      const encoded = await encodeBlueprintParam(big);
      assert.deepEqual(
        JSON.parse(Buffer.from(encoded, "base64url").toString()),
        big,
      );
    } finally {
      globalThis.CompressionStream = original;
    }
  });

  it("rejects gzip payloads when DecompressionStream is unavailable", async () => {
    const encoded = await encodeBlueprintParam({
      steps: Array.from({ length: 50 }, () => ({ step: "runOcc" })),
    });
    const original = globalThis.DecompressionStream;
    globalThis.DecompressionStream = undefined;
    try {
      await assert.rejects(decodeBlueprintParam(encoded), /not valid UTF-8/);
    } finally {
      globalThis.DecompressionStream = original;
    }
  });

  it("accepts whitespace and standard base64 padding", async () => {
    const b64 = Buffer.from('{"a":1}').toString("base64");
    assert.deepEqual(
      await decodeBlueprintParam(` ${b64.slice(0, 4)}\n${b64.slice(4)} `),
      {
        a: 1,
      },
    );
  });
});

describe("normalizeBlueprint field fallbacks", () => {
  it("keeps explicit values and normalizes the landing page", () => {
    const bp = normalizeBlueprint(
      {
        $schema: "https://x/schema.json",
        meta: { title: "M", author: "A", description: "D" },
        debug: { enabled: true },
        landingPath: "apps/files",
        siteOptions: { title: "S", locale: "es", timezone: "Atlantic/Canary" },
        admin: { username: "root", password: "pw", email: "r@x" },
        apps: ["text", "", null],
        steps: "not-an-array",
      },
      {},
    );
    assert.equal(bp.$schema, "https://x/schema.json");
    assert.deepEqual(bp.meta, { title: "M", author: "A", description: "D" });
    assert.equal(bp.debug.enabled, true);
    assert.equal(bp.landingPage, "/apps/files");
    assert.deepEqual(bp.siteOptions, {
      title: "S",
      locale: "es",
      timezone: "Atlantic/Canary",
    });
    assert.deepEqual(bp.admin, {
      username: "root",
      password: "pw",
      email: "r@x",
    });
    assert.deepEqual(bp.steps, [{ step: "enableApp", app: "text" }]);
  });

  it("falls back for arrays, non-string landing pages and nameless steps", () => {
    const bp = normalizeBlueprint(
      {
        landingPage: 42,
        steps: [{ step: "  " }, { type: "login", username: "a" }],
      },
      { landingPath: "" },
    );
    assert.equal(bp.landingPage, "/index.php/login");
    assert.deepEqual(bp.steps, [{ step: "login", username: "a" }]);
    assert.equal(
      normalizeBlueprint([], {}).meta.title,
      "Nextcloud Playground Blueprint",
    );
  });

  it("exports the normalized payload", () => {
    assert.deepEqual(
      exportBlueprintPayload(config, {}),
      normalizeBlueprint({}, config),
    );
  });
});

describe("parseImportedBlueprintPayload", () => {
  it("recognizes snapshot payloads and normalizes their path", () => {
    assert.deepEqual(
      parseImportedBlueprintPayload(
        { version: SNAPSHOT_VERSION, runtimeId: "r1", path: "apps/files" },
        config,
      ),
      { type: "snapshot", runtimeId: "r1", path: "/apps/files" },
    );
    assert.equal(
      parseImportedBlueprintPayload({ version: SNAPSHOT_VERSION }, {}).path,
      "/",
    );
  });

  it("treats anything else as a blueprint", () => {
    const result = parseImportedBlueprintPayload({ apps: ["text"] }, config);
    assert.equal(result.type, "blueprint");
    assert.deepEqual(result.blueprint.steps, [
      { step: "enableApp", app: "text" },
    ]);
  });
});

describe("resolveBlueprintForShell in a browser", () => {
  let store;
  let fetchCalls;
  const realFetch = globalThis.fetch;
  const realWarn = console.warn;
  let warnings;

  function setUrl(href) {
    globalThis.window.location.href = href;
  }
  function respondWith(body, status = 200) {
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url: String(url), init });
      return new Response(JSON.stringify(body), { status });
    };
  }

  beforeEach(() => {
    store = new Map();
    fetchCalls = [];
    warnings = [];
    console.warn = (msg) => warnings.push(msg);
    globalThis.window = {
      location: { href: "https://play.example/" },
      sessionStorage: {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, v),
        removeItem: (k) => store.delete(k),
      },
    };
  });
  afterEach(() => {
    delete globalThis.window;
    globalThis.fetch = realFetch;
    console.warn = realWarn;
  });

  it("saves, loads and clears the active blueprint in sessionStorage", () => {
    assert.equal(loadActiveBlueprint("s1"), null);
    saveActiveBlueprint("s1", { a: 1 });
    assert.equal(store.get(KEY), '{"a":1}');
    assert.deepEqual(loadActiveBlueprint("s1"), { a: 1 });
    clearActiveBlueprint("s1");
    assert.equal(store.has(KEY), false);
  });

  it("decodes an inline ?blueprint= payload and stores it", async () => {
    setUrl(`https://play.example/?blueprint=${base64Url('{"apps":["text"]}')}`);
    const bp = await resolveBlueprintForShell("s1", config);
    assert.deepEqual(bp.steps, [{ step: "enableApp", app: "text" }]);
    assert.deepEqual(JSON.parse(store.get(KEY)), bp);
    assert.equal(fetchCalls.length, 0);
  });

  it("fetches a ?blueprint= URL with no-store", async () => {
    respondWith({ siteOptions: { title: "Remote" } });
    setUrl("https://play.example/?blueprint=https://cdn.example/bp.json");
    const bp = await resolveBlueprintForShell("s1", config);
    assert.equal(bp.siteOptions.title, "Remote");
    assert.deepEqual(fetchCalls, [
      { url: "https://cdn.example/bp.json", init: { cache: "no-store" } },
    ]);
    assert.ok(store.has(KEY));
  });

  it("reports the HTTP status when a ?blueprint= URL fails", async () => {
    respondWith({}, 404);
    setUrl("https://play.example/?blueprint=http://cdn.example/bp.json");
    await assert.rejects(
      resolveBlueprintForShell("s1", config),
      /Unable to load blueprint from http:\/\/cdn\.example\/bp\.json: 404/,
    );
  });

  it("resolves ?blueprint-url= relative to the page", async () => {
    respondWith({ landingPage: "/apps/files" });
    setUrl("https://play.example/app/?blueprint-url=bps/demo.json");
    const bp = await resolveBlueprintForShell("s1", config);
    assert.equal(bp.landingPage, "/apps/files");
    assert.equal(fetchCalls[0].url, "https://play.example/app/bps/demo.json");
    assert.deepEqual(fetchCalls[0].init, { cache: "no-store" });
    assert.deepEqual(JSON.parse(store.get(KEY)), bp);
  });

  it("reports the HTTP status when ?blueprint-url= fails", async () => {
    respondWith({}, 500);
    setUrl("https://play.example/?blueprint-url=x.json");
    await assert.rejects(
      resolveBlueprintForShell("s1", config),
      /Unable to load blueprint from x\.json: 500/,
    );
  });

  it("accepts the deprecated ?blueprint-data= alias with a warning", async () => {
    setUrl(
      `https://play.example/?blueprint-data=${base64Url('{"apps":["a"]}')}`,
    );
    const bp = await resolveBlueprintForShell("s1", config);
    assert.deepEqual(bp.steps, [{ step: "enableApp", app: "a" }]);
    assert.match(warnings[0], /deprecated/);
    assert.deepEqual(JSON.parse(store.get(KEY)), bp);
  });

  it("loads config.defaultBlueprintUrl, or builds the default", async () => {
    respondWith({ siteOptions: { title: "Default remote" } });
    const remote = await resolveBlueprintForShell("s1", {
      ...config,
      defaultBlueprintUrl: "default.json",
    });
    assert.equal(remote.siteOptions.title, "Default remote");
    assert.equal(fetchCalls[0].url, "https://play.example/default.json");

    respondWith({}, 503);
    await assert.rejects(
      resolveBlueprintForShell("s1", {
        ...config,
        defaultBlueprintUrl: "d.json",
      }),
      /Unable to load default blueprint: 503/,
    );

    store.clear();
    const local = await resolveBlueprintForShell("s1", config);
    assert.deepEqual(local, buildDefaultBlueprint(config));
    assert.deepEqual(JSON.parse(store.get(KEY)), local);
  });
});

describe("blueprint param codec edge cases", () => {
  it("rejects empty, non-base64, non-UTF-8 and non-JSON payloads", async () => {
    await assert.rejects(decodeBlueprintParam("   "), /payload is empty/u);
    await assert.rejects(decodeBlueprintParam("!!!!"), /not valid base64/u);
    await assert.rejects(
      decodeBlueprintParam(Buffer.from([0xff]).toString("base64")),
      /not valid UTF-8/u,
    );
    await assert.rejects(
      decodeBlueprintParam(Buffer.from("nope").toString("base64")),
      /not valid JSON/u,
    );
  });

  it("only treats a genuine gzip header as compressed", async () => {
    // Valid UTF-8 payloads that are not gzip: a lone 0x1f, 0x1f followed by
    // another byte, and leading NULs. They must fail as JSON, not as gzip.
    for (const bytes of [[0x1f], [0x1f, 0x41], [0x00, 0x00], [0x1f, 0x00]]) {
      await assert.rejects(
        decodeBlueprintParam(Buffer.from(bytes).toString("base64url")),
        /not valid JSON/u,
        Buffer.from(bytes).toString("hex"),
      );
    }
  });

  it("treats a two-byte gzip magic as compressed even if truncated", async () => {
    // A truncated gzip stream is not decodable as JSON/UTF-8 plain text; the
    // decoder must route it through DecompressionStream based on the magic.
    await assert.rejects(
      decodeBlueprintParam(Buffer.from([0x1f, 0x8b]).toString("base64url")),
      (error) => !/not valid (UTF-8|JSON)/u.test(error.message),
    );
  });

  it("leaves small blueprints uncompressed and compresses large ones", async () => {
    const small = await encodeBlueprintParam({});
    assert.equal(
      Buffer.from(small, "base64url").toString("utf8").startsWith("{"),
      true,
    );
    assert.deepEqual(await decodeBlueprintParam(small), {});

    const big = {
      steps: Array.from({ length: 200 }, (_, i) => ({
        step: "runOcc",
        args: [`status-${i}`],
      })),
    };
    const encoded = await encodeBlueprintParam(big);
    const bytes = Buffer.from(encoded, "base64url");
    assert.equal(bytes[0], 0x1f);
    assert.equal(bytes[1], 0x8b);
    assert.deepEqual(await decodeBlueprintParam(encoded), big);
  });
});

describe("buildDefaultBlueprint documented defaults", () => {
  it("keeps the default author, description, debug and compatibility flags", () => {
    const bp = buildDefaultBlueprint({});
    assert.equal(
      bp.$schema.endsWith("/assets/blueprints/blueprint-schema.json"),
      true,
    );
    assert.deepEqual(bp.meta, {
      title: "Nextcloud Playground Blueprint",
      author: "nextcloud-playground",
      description: "Default Nextcloud Playground blueprint.",
    });
    assert.deepEqual(bp.debug, { enabled: false });
    assert.deepEqual(bp.browserCompatibility, { sandboxedIframes: "strict" });
    assert.equal(bp.landingPage, "/index.php/login");
    assert.deepEqual(bp.siteOptions, {
      title: "Nextcloud Playground",
      locale: "en",
      timezone: "UTC",
    });
    assert.deepEqual(bp.admin, {
      username: "admin",
      password: "admin",
      email: "admin@example.com",
    });
    assert.deepEqual(bp.steps, []);
  });
});

describe("normalizeBlueprint strictness and step preservation", () => {
  it("only accepts boolean true for debug and the exact service-worker opt-in", () => {
    assert.equal(
      normalizeBlueprint({ debug: { enabled: "true" } }, {}).debug.enabled,
      false,
    );
    assert.equal(
      normalizeBlueprint(
        { browserCompatibility: { sandboxedIframes: "service-worker" } },
        {},
      ).browserCompatibility.sandboxedIframes,
      "service-worker",
    );
    assert.equal(
      normalizeBlueprint(
        { browserCompatibility: { sandboxedIframes: "loose" } },
        {},
      ).browserCompatibility.sandboxedIframes,
      "strict",
    );
  });

  it("normalizes steps, preserves unknown types and drops malformed entries", () => {
    const bp = normalizeBlueprint(
      {
        steps: [
          { type: " runOcc ", args: ["status"] },
          "nope",
          null,
          [],
          { step: "   " },
          { step: "futureStep", custom: { x: 1 } },
          { step: "createUser", username: "a" },
        ],
      },
      {},
    );
    assert.deepEqual(bp.steps, [
      { step: "runOcc", args: ["status"] },
      { step: "futureStep", custom: { x: 1 } },
      { step: "createUser", username: "a" },
    ]);
  });

  it("expands trimmed apps and falls back to login credentials", () => {
    const bp = normalizeBlueprint(
      {
        apps: [" text ", 3, null, ""],
        login: { username: "root", password: "pw" },
      },
      {},
    );
    assert.deepEqual(bp.steps, [
      { step: "enableApp", app: "text" },
      { step: "enableApp", app: "3" },
    ]);
    assert.deepEqual(bp.admin, {
      username: "root",
      password: "pw",
      email: "admin@example.com",
    });
  });

  it("falls back per field for empty or wrongly typed values", () => {
    const bp = normalizeBlueprint(
      {
        $schema: 42,
        meta: { title: "M" },
        landingPage: 0,
        siteOptions: { title: "", locale: "", timezone: "" },
      },
      {
        siteTitle: "Site",
        locale: "es",
        timezone: "Atlantic/Canary",
        landingPath: "/index.php/login",
      },
    );
    assert.equal(bp.$schema, buildDefaultBlueprint({}).$schema);
    assert.deepEqual(bp.meta, {
      title: "M",
      author: "nextcloud-playground",
      description: "Default Nextcloud Playground blueprint.",
    });
    assert.equal(bp.landingPage, "/index.php/login");
    assert.deepEqual(bp.siteOptions, {
      title: "Site",
      locale: "es",
      timezone: "Atlantic/Canary",
    });
  });

  it("treats null and non-object inputs as an empty blueprint", () => {
    for (const input of [null, undefined, "text", [], 7]) {
      assert.deepEqual(
        normalizeBlueprint(input, config),
        buildDefaultBlueprint(config),
      );
    }
  });
});

describe("knownStepTypes", () => {
  it("exposes every supported Nextcloud step name", () => {
    assert.deepEqual(knownStepTypes().sort(), [
      "addUserToGroup",
      "createGroup",
      "createShare",
      "createUser",
      "disableApp",
      "enableApp",
      "installApp",
      "installNextcloud",
      "login",
      "runOcc",
      "setConfig",
      "unzip",
      "writeFile",
    ]);
  });
});

describe("parseImportedBlueprintPayload without a payload", () => {
  it("normalizes null and undefined as a blueprint instead of throwing", () => {
    for (const input of [null, undefined]) {
      const result = parseImportedBlueprintPayload(input, config);
      assert.equal(result.type, "blueprint");
      assert.deepEqual(result.blueprint, normalizeBlueprint({}, config));
    }
  });
});

describe("resolveBlueprintForShell remote fetch policy", () => {
  const realFetch = globalThis.fetch;
  let fetchCalls;
  let stored;

  beforeEach(() => {
    fetchCalls = [];
    stored = new Map();
    globalThis.window = {
      location: { href: "https://play.example/" },
      sessionStorage: {
        getItem: (key) => stored.get(key) ?? null,
        setItem: (key, value) => stored.set(key, value),
        removeItem: (key) => stored.delete(key),
      },
    };
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url: String(url), init });
      return new Response(JSON.stringify({}), { status: 200 });
    };
  });

  afterEach(() => {
    delete globalThis.window;
    globalThis.fetch = realFetch;
  });

  it("loads the default blueprint with no-store as well", async () => {
    await resolveBlueprintForShell("s1", {
      ...config,
      defaultBlueprintUrl: "default.json",
    });
    assert.deepEqual(fetchCalls, [
      { url: "https://play.example/default.json", init: { cache: "no-store" } },
    ]);
    assert.ok(stored.has("nextcloud-playground:blueprint:s1"));
  });
});
