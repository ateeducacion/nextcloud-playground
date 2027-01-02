import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildAutologinScript,
  buildLoginScript,
} from "../src/runtime/autologin-script.js";
import {
  parseJsonFromPhpOutput,
  resolveSharePath,
  resolveSharePermissions,
  resolveShareType,
  resolveWriteFileTarget,
  stepAppId,
  stepGroupId,
  stepUsername,
} from "../src/runtime/blueprint-step-utils.js";
import { runsOnReload } from "../src/runtime/blueprint-steps.js";
import {
  NEXTCLOUD_DATA_DIR,
  NEXTCLOUD_ROOT,
} from "../src/runtime/bootstrap-paths.js";
import {
  buildOccInstallScript,
  buildOccScript,
  buildPostInstallConfigScript,
} from "../src/runtime/install-script.js";
import { buildCreateShareScript } from "../src/runtime/share-script.js";

describe("step field helpers", () => {
  it("return empty strings for missing steps and honour fallbacks", () => {
    assert.equal(stepAppId(undefined), "");
    assert.equal(stepGroupId(null), "");
    assert.equal(stepUsername(undefined), "");
    assert.equal(stepUsername({ owner: " carol " }), "carol");
    assert.equal(stepUsername({}, "admin"), "admin");
  });
});

describe("resolveShareType", () => {
  it("defaults to a public link and maps email aliases", () => {
    assert.equal(resolveShareType(undefined), 3);
    assert.equal(resolveShareType(" Mail "), 4);
    assert.equal(resolveShareType("-1"), -1);
  });
});

describe("resolveSharePermissions", () => {
  it("ORs arrays of names and numbers", () => {
    assert.equal(resolveSharePermissions(["read", "write", 4], 3), 7);
    assert.equal(resolveSharePermissions("ALL", 3), 31);
    assert.equal(resolveSharePermissions(8, 3), 8);
    assert.equal(resolveSharePermissions("16", 3), 16);
    assert.equal(resolveSharePermissions(null, 1), 31);
    assert.equal(resolveSharePermissions("", 3), 1);
  });

  it("rejects unknown permission names", () => {
    assert.throws(
      () => resolveSharePermissions(["read", "fly"], 3),
      /Unknown permissions: fly/,
    );
    assert.throws(
      () => resolveSharePermissions([null], 3),
      /Unknown permissions/,
    );
  });
});

describe("resolveSharePath", () => {
  it("handles empty paths, blank owners and absolute data-dir paths", () => {
    assert.deepEqual(resolveSharePath("", ""), {
      owner: "admin",
      userPath: "",
    });
    assert.deepEqual(resolveSharePath(undefined, "bob"), {
      owner: "bob",
      userPath: "",
    });
    assert.deepEqual(resolveSharePath("/www/nextcloud/data/eve/files"), {
      owner: "eve",
      userPath: "",
    });
    assert.deepEqual(resolveSharePath("/bob/files"), {
      owner: "bob",
      userPath: "",
    });
  });

  it("does not treat VFS roots as user ids", () => {
    assert.deepEqual(resolveSharePath("/tmp/files/x", "admin"), {
      owner: "admin",
      userPath: "tmp/files/x",
    });
  });
});

describe("resolveWriteFileTarget", () => {
  it("returns an empty target for a blank path", () => {
    assert.deepEqual(resolveWriteFileTarget("  "), {
      target: "",
      scanUid: null,
    });
  });

  it("keeps absolute VFS paths and detects user files inside them", () => {
    assert.deepEqual(
      resolveWriteFileTarget(`${NEXTCLOUD_DATA_DIR}/ann/files/a`),
      {
        target: `${NEXTCLOUD_DATA_DIR}/ann/files/a`,
        scanUid: "ann",
      },
    );
    assert.deepEqual(resolveWriteFileTarget("/tmp/x"), {
      target: "/tmp/x",
      scanUid: null,
    });
    assert.deepEqual(
      resolveWriteFileTarget(`${NEXTCLOUD_DATA_DIR}/ann/cache/a`),
      {
        target: `${NEXTCLOUD_DATA_DIR}/ann/cache/a`,
        scanUid: null,
      },
    );
  });

  it("maps the bare /<uid>/files shortcut and root-relative data paths", () => {
    assert.deepEqual(resolveWriteFileTarget("ann/files"), {
      target: `${NEXTCLOUD_DATA_DIR}/ann/files`,
      scanUid: "ann",
    });
    assert.deepEqual(resolveWriteFileTarget("data/ann/files/x"), {
      target: `${NEXTCLOUD_ROOT}/data/ann/files/x`,
      scanUid: "ann",
    });
    assert.deepEqual(resolveWriteFileTarget("/etc/x"), {
      target: "/etc/x",
      scanUid: null,
    });
  });
});

describe("parseJsonFromPhpOutput", () => {
  it("extracts the trailing JSON object and tolerates garbage", () => {
    assert.deepEqual(parseJsonFromPhpOutput('Warning: x\n{"ok":true}\n'), {
      ok: true,
    });
    assert.equal(parseJsonFromPhpOutput(undefined), null);
    assert.equal(parseJsonFromPhpOutput("} {"), null);
    assert.equal(parseJsonFromPhpOutput("{not json}"), null);
  });
});

describe("runsOnReload", () => {
  it("treats steps without a name or path as journaled", () => {
    assert.equal(runsOnReload(undefined), false);
    assert.equal(runsOnReload({ type: "login" }), true);
    assert.equal(runsOnReload({ step: "writeFile" }), true);
    assert.equal(runsOnReload({ step: "unzip", path: "/persist/x" }), false);
    assert.equal(runsOnReload({ step: "unzip" }), true);
  });
});

describe("generated PHP scripts", () => {
  it("escapes credentials in the login script and defaults to admin", () => {
    const script = buildLoginScript({ username: "o'neil", password: "a\\b" });
    assert.match(script, /->login\('o\\'neil', 'a\\\\b'\)/);
    assert.match(buildLoginScript(), /->login\('admin', 'admin'\)/);
    assert.match(
      buildAutologinScript({ admin: { username: "root", password: "pw" } }),
      /->login\('root', 'pw'\)/,
    );
    assert.match(buildAutologinScript({}), /->login\('admin', 'admin'\)/);
  });

  it("resolves server services through the container, not removed \\OC::$server getters", () => {
    // Nextcloud 34 dropped Server::getSession/getUserSession/getRequest/
    // getUserManager (present in 33 at Server.php:1407/1399/1334). Calling them
    // threw inside the try/catch, so autologin silently returned ok:false and
    // the playground landed on the login form. Resolve via the PSR container
    // instead, which SimpleContainer::get has provided across every supported
    // major.
    const scripts = [
      buildLoginScript(),
      buildCreateShareScript({ uid: "admin", path: "f" }),
    ];
    for (const script of scripts) {
      assert.doesNotMatch(script, /\$server->get[A-Z]/);
    }
    assert.match(buildLoginScript(), /get\(\\OCP\\ISession::class\)/);
    assert.match(buildLoginScript(), /get\(\\OCP\\IUserSession::class\)/);
    assert.match(buildLoginScript(), /get\(\\OCP\\IRequest::class\)/);
    assert.match(
      buildCreateShareScript({ uid: "admin", path: "f" }),
      /get\(\\OCP\\IUserManager::class\)/,
    );
  });

  it("builds the occ install argv from config with defaults", () => {
    const argvOf = (script) =>
      JSON.parse(
        script
          .match(/\$_SERVER\['argv'\] = json_decode\('(.*)', true\);/)[1]
          .replace(/\\([\\'])/g, "$1"),
      );
    const argv = argvOf(buildOccInstallScript({}));
    assert.deepEqual(argv.slice(6, 14), [
      "--admin-user",
      "admin",
      "--admin-pass",
      "admin",
      "--admin-email",
      "admin@example.com",
      "--data-dir",
      NEXTCLOUD_DATA_DIR,
    ]);
    const custom = argvOf(
      buildOccInstallScript({
        admin: { username: "u", password: "p", email: "e@x" },
      }),
    );
    assert.deepEqual([custom[7], custom[9], custom[11]], ["u", "p", "e@x"]);
    assert.match(buildOccScript(["occ"]), /\$_SERVER\['argc'\] = 1;/);
  });

  it("merges host/base URL and log level into the post-install config", () => {
    const defaults = buildPostInstallConfigScript({});
    assert.match(defaults, /\['localhost', 'localhost'\]/);
    assert.match(defaults, /'overwrite\.cli\.url'\] = 'http:\/\/localhost\/';/);
    assert.match(defaults, /'loglevel'\] = 2;/);
    const debug = buildPostInstallConfigScript({
      runtimeHost: "play.example",
      runtimeBaseUrl: "https://play.example/x/",
      debug: { enabled: true },
    });
    assert.match(debug, /\['localhost', 'play\.example'\]/);
    assert.match(debug, /'loglevel'\] = 0;/);
  });

  it("defaults the share script owner, type and permissions", () => {
    const script = buildCreateShareScript();
    assert.match(script, /\$owner = 'admin';/);
    assert.match(script, /setShareType\(3\)/);
    assert.match(script, /setPermissions\(1\)/);
    assert.match(script, /if \('' !== ''\)/);
  });
});

describe("step field helpers trim aliases", () => {
  it("trims every accepted alias instead of passing whitespace to occ", () => {
    assert.equal(stepAppId({ appId: "  text  ", app: "other" }), "text");
    assert.equal(stepAppId({ app: "  text  " }), "text");
    assert.equal(stepGroupId({ group: "  staff  " }), "staff");
    assert.equal(stepGroupId({ gid: " staff " }), "staff");
    assert.equal(stepUsername({ username: " alice ", uid: "bob" }), "alice");
    assert.equal(stepUsername({ uid: " bob ", owner: "carol" }), "bob");
  });
});

describe("resolveShareType numeric handling", () => {
  it("accepts only integer numbers and rejects everything else", () => {
    assert.equal(resolveShareType(0), 0);
    assert.equal(resolveShareType(3), 3);
    assert.equal(resolveShareType(4), 4);
    assert.throws(() => resolveShareType(1.5), /Unknown shareType: 1.5/u);
    assert.throws(
      () => resolveShareType(Number.NaN),
      /Unknown shareType: NaN/u,
    );
    assert.throws(() => resolveShareType("nope"), /Unknown shareType: nope/u);
    assert.equal(resolveShareType("16"), 16);
    assert.throws(() => resolveShareType("16x"), /Unknown shareType: 16x/u);
  });
});

describe("resolveSharePermissions numeric handling", () => {
  it("handles zero, numeric strings and non-integer rejection", () => {
    assert.equal(resolveSharePermissions(0, 3), 0);
    assert.equal(resolveSharePermissions(["1", "16"], 0), 17);
    assert.throws(
      () => resolveSharePermissions(1.5, 3),
      /Unknown permissions: 1\.5/u,
    );
    assert.equal(resolveSharePermissions(undefined, 0), 31);
  });
});

describe("resolveSharePath anchoring and owner fallbacks", () => {
  it("trims the owner fallback and strips every leading slash", () => {
    assert.deepEqual(resolveSharePath("/x/y", "  bob  "), {
      owner: "bob",
      userPath: "x/y",
    });
    assert.deepEqual(resolveSharePath("/x/y", "   "), {
      owner: "admin",
      userPath: "x/y",
    });
    assert.deepEqual(resolveSharePath("///x/y"), {
      owner: "admin",
      userPath: "x/y",
    });
  });

  it("only maps anchored data and user-files paths", () => {
    assert.deepEqual(resolveSharePath("data/eve/files/docs"), {
      owner: "eve",
      userPath: "docs",
    });
    assert.deepEqual(resolveSharePath("/www/nextcloud/data/eve/files/docs"), {
      owner: "eve",
      userPath: "docs",
    });
    // The leading-slash form outside /www/nextcloud is a reserved VFS root,
    // not the documented data/ shortcut.
    assert.deepEqual(resolveSharePath("/data/eve/files"), {
      owner: "admin",
      userPath: "data/eve/files",
    });
    // A near-miss must not be mistaken for a user-files shortcut.
    assert.deepEqual(resolveSharePath("data/eve/filesx"), {
      owner: "admin",
      userPath: "data/eve/filesx",
    });
    assert.deepEqual(resolveSharePath("prefix/data/eve/files"), {
      owner: "admin",
      userPath: "prefix/data/eve/files",
    });
    assert.deepEqual(resolveSharePath("bob/files"), {
      owner: "bob",
      userPath: "",
    });
    assert.deepEqual(resolveSharePath("prefix/bob/files"), {
      owner: "admin",
      userPath: "prefix/bob/files",
    });
  });

  it("does not treat any VFS root as a user id", () => {
    for (const root of ["www", "persist", "tmp", "internal", "data"]) {
      assert.deepEqual(resolveSharePath(`/${root}/files/x`, "admin"), {
        owner: "admin",
        userPath: `${root}/files/x`,
      });
    }
  });
});

describe("resolveWriteFileTarget root detection", () => {
  it("keeps every absolute VFS prefix absolute and trims the path", () => {
    for (const path of [
      "/www/nextcloud/x",
      "/persist/x",
      "/tmp/x",
      "/internal/x",
      "/etc/x",
    ]) {
      assert.deepEqual(resolveWriteFileTarget(path), {
        target: path,
        scanUid: null,
      });
    }
    const absoluteUser = `${NEXTCLOUD_DATA_DIR}/ann/files`;
    assert.deepEqual(resolveWriteFileTarget(`  ${absoluteUser}  `), {
      target: absoluteUser,
      scanUid: "ann",
    });
  });

  it("treats reserved top-level folders as Nextcloud-root paths", () => {
    for (const root of ["www", "persist", "tmp", "internal", "data"]) {
      assert.deepEqual(resolveWriteFileTarget(`${root}/files/x`), {
        target: `${NEXTCLOUD_ROOT}/${root}/files/x`,
        scanUid: null,
      });
    }
    assert.deepEqual(resolveWriteFileTarget("/data/files/x"), {
      target: "/data/files/x",
      scanUid: null,
    });
    assert.deepEqual(resolveWriteFileTarget("/tmp/bob/files/x"), {
      target: "/tmp/bob/files/x",
      scanUid: null,
    });
  });

  it("maps the /<uid>/files shortcut only when it is the whole path", () => {
    assert.deepEqual(resolveWriteFileTarget("/ann/files/a.md"), {
      target: `${NEXTCLOUD_DATA_DIR}/ann/files/a.md`,
      scanUid: "ann",
    });
    assert.deepEqual(resolveWriteFileTarget("ann/filesx"), {
      target: `${NEXTCLOUD_ROOT}/ann/filesx`,
      scanUid: null,
    });
    assert.deepEqual(resolveWriteFileTarget("foo/ann/files"), {
      target: `${NEXTCLOUD_ROOT}/foo/ann/files`,
      scanUid: null,
    });
    assert.deepEqual(resolveWriteFileTarget(undefined), {
      target: "",
      scanUid: null,
    });
  });
});

describe("parseJsonFromPhpOutput brace selection", () => {
  it("uses the last complete JSON object and rejects one-sided braces", () => {
    assert.deepEqual(parseJsonFromPhpOutput('{"a":1}\nnoise {"b":2}'), {
      b: 2,
    });
    assert.deepEqual(parseJsonFromPhpOutput("{}"), {});
    assert.deepEqual(parseJsonFromPhpOutput('prefix {"s":"}"}'), { s: "}" });
    assert.deepEqual(parseJsonFromPhpOutput('{"ok":true} trailing'), {
      ok: true,
    });
    assert.deepEqual(parseJsonFromPhpOutput('x{"a":1}'), { a: 1 });
    assert.equal(parseJsonFromPhpOutput("{"), null);
    assert.equal(parseJsonFromPhpOutput("}"), null);
    assert.equal(parseJsonFromPhpOutput(""), null);
    assert.equal(parseJsonFromPhpOutput(null), null);
  });
});

describe("runsOnReload path classification", () => {
  it("trims session-only paths before deciding mutability", () => {
    assert.equal(
      runsOnReload({ step: "writeFile", path: " /bob/files/a " }),
      false,
    );
    assert.equal(
      runsOnReload({
        step: "writeFile",
        path: ` ${NEXTCLOUD_DATA_DIR}/bob/files/a `,
      }),
      false,
    );
    assert.equal(
      runsOnReload({ step: "writeFile", path: " lib/extra.php " }),
      true,
    );
    assert.equal(
      runsOnReload({ step: "unzip", destination: " /persist/x " }),
      false,
    );
    assert.equal(
      runsOnReload({ step: "unzip", destination: " /tmp/x " }),
      true,
    );
    assert.equal(
      runsOnReload({ step: "unzip", path: "/www/nextcloud/config/x" }),
      false,
    );
    assert.equal(runsOnReload({ step: "runOcc" }), false);
  });
});

describe("generated occ wrapper escaping", () => {
  it("escapes quotes and backslashes in env names and values", () => {
    const script = buildOccScript(["occ", "user:add", "o'neil"], {
      OC_PASS: "a'b\\c",
    });
    assert.ok(script.includes("putenv('OC_PASS=a\\'b\\\\c');"));
    assert.ok(
      script.includes(
        `$_SERVER['argv'] = json_decode('["occ","user:add","o\\'neil"]', true);`,
      ),
    );
    assert.ok(script.includes("$_SERVER['argc'] = 3;"));
    assert.ok(script.includes("unset($_SERVER['REQUEST_URI']);"));
    assert.ok(script.includes(`require '${NEXTCLOUD_ROOT}/console.php';`));
  });
});

describe("generated script invariants", () => {
  it("keeps the full install argv and one putenv line per env var", () => {
    const install = buildOccInstallScript({});
    assert.match(
      install,
      /\$_SERVER\['argv'\] = json_decode\('\["occ","maintenance:install","--database","sqlite","--database-name","nextcloud","--admin-user","admin","--admin-pass","admin","--admin-email","admin@example\.com","--data-dir","\/www\/nextcloud\/data"\]', true\);/u,
    );
    const script = buildOccScript(["occ", "status"], { A: "1", B: "2" });
    assert.ok(script.includes("putenv('A=1');\nputenv('B=2');"));
  });

  it("keeps empty share defaults and escapes backslashes and quotes", () => {
    const defaults = buildCreateShareScript();
    assert.doesNotMatch(defaults, /Stryker/u);
    assert.ok(defaults.includes("$userPath = '';"));
    assert.equal((defaults.match(/if \('' !== ''\)/gu) || []).length, 5);

    const escaped = buildCreateShareScript({
      owner: "o\\neil",
      userPath: "a\\b'c",
      note: "n'ote\\",
    });
    assert.ok(escaped.includes(String.raw`$owner = 'o\\neil';`));
    assert.ok(escaped.includes(String.raw`$userPath = 'a\\b\'c';`));
    assert.ok(escaped.includes(String.raw`setNote('n\'ote\\');`));
  });
});
