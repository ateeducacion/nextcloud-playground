import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  adaptOccResult,
  buildBlockedResult,
  parseAppCommands,
  parseCommandLine,
  parseOccCommandList,
  resolveOccCommand,
} from "../src/shared/occ-commands.js";

const FIXED = ["--no-warnings", "--no-ansi", "--no-interaction"];

describe("parseCommandLine", () => {
  it("splits at spaces and keeps what is quoted or escaped together", () => {
    for (const [line, expected] of [
      ["", []],
      ["  user:list \t --json\n", ["user:list", "--json"]],
      ['user:add "My site"', ["user:add", "My site"]],
      ["user:add 'My \"best\" site'", ["user:add", 'My "best" site']],
      ["user:add My\\ site", ["user:add", "My site"]],
      ['a "b \\"c\\" \\\\ \\n"', ["a", 'b "c" \\ \\n']],
      ["a 'b\\'", ["a", "b\\"]],
      ["a \"\" ''", ["a", "", ""]],
      ["--slug=\"a b\"'c'd", ["--slug=a bcd"]],
      ["a \\", ["a", "\\"]],
    ]) {
      assert.deepEqual(parseCommandLine(line), expected, line);
    }
  });

  it("treats shell syntax as plain text", () => {
    assert.deepEqual(parseCommandLine("a | b; $(c) > d `e` $HOME *"), [
      "a",
      "|",
      "b;",
      "$(c)",
      ">",
      "d",
      "`e`",
      "$HOME",
      "*",
    ]);
  });

  it("rejects quotes that are not closed, and NUL", () => {
    assert.throws(() => parseCommandLine('user:add "My'), /" that is not/);
    assert.throws(() => parseCommandLine("user:add 'My"), /' that is not/);
    assert.throws(() => parseCommandLine("user:list --\0"), /not allowed/);
  });
});

describe("resolveOccCommand", () => {
  it("puts the fixed options before what the user typed", () => {
    for (const line of [
      "user:info ana --output=json",
      "occ user:info ana --output=json",
      "./occ user:info ana --output=json",
      "php occ user:info ana --output=json",
    ]) {
      assert.deepEqual(resolveOccCommand(line), {
        access: "read",
        argv: ["occ", "user:info", ...FIXED, "ana", "--output=json"],
        env: {},
      });
    }
    assert.deepEqual(resolveOccCommand("group:add -- -x").argv, [
      "occ",
      "group:add",
      ...FIXED,
      "--",
      "-x",
    ]);
  });

  it("lists the commands when there is none", () => {
    for (const line of ["", "occ", "php occ"]) {
      assert.equal(resolveOccCommand(line).argv[1], "list");
    }
  });

  it("takes a password from OC_PASS, and no other variable", () => {
    const { access, argv, env } = resolveOccCommand(
      "OC_PASS='a $b=c' php occ user:add --password-from-env ana",
    );
    assert.equal(access, "write");
    assert.deepEqual(env, { OC_PASS: "a $b=c" });
    assert.deepEqual(argv.slice(-2), ["--password-from-env", "ana"]);
    assert.equal(resolveOccCommand("PATH=/ status").result.blocked, true);
  });

  it("does not run what is blocked or not listed, and says why", () => {
    for (const [line, reason] of [
      ["app:install calendar", /^app:install changes the folder/],
      ["background-job:worker", /does not end/],
      ["db:convert-type", /needs a database server/],
      ["--version", /has not been checked/],
      ["a|b", /has not been checked/],
    ]) {
      const { argv, result } = resolveOccCommand(line);
      assert.equal(argv, undefined, line);
      assert.equal(result.blocked, true, line);
      assert.equal(result.exitCode, null, line);
      assert.match(result.stderr, reason, line);
    }
  });

  it("leaves the check of any other name to the worker", () => {
    // occ would complete the abbreviation, so only whole names may run.
    for (const name of [
      "myapp:hello",
      "myapp.hello",
      "app:inst",
      "constructor",
      "USER:LIST",
    ]) {
      const { access, argv } = resolveOccCommand(`${name} x`);
      assert.equal(access, "app", name);
      assert.deepEqual(argv, ["occ", name, ...FIXED, "x"]);
    }
    assert.match(buildBlockedResult("app:inst").stderr, /not been checked/);
  });

  it("does not let files:get write to a file", () => {
    for (const line of [
      "files:get a.txt",
      "files:get a.txt -",
      "files:get -- a.txt -",
    ]) {
      assert.equal(resolveOccCommand(line).access, "read", line);
    }
    for (const line of [
      "files:get a.txt copy.txt",
      "files:get --quiet a.txt copy.txt",
      "files:get a.txt -- copy.txt",
      "files:get -- a.txt -copy.txt",
    ]) {
      const { result } = resolveOccCommand(line);
      assert.match(result?.stderr ?? "", /only shows a file/, line);
    }
  });

  it("asks for --force in files:delete, which would do nothing", () => {
    for (const line of [
      "files:delete admin/files/a.txt",
      "files:delete -v a-file",
      "files:delete -- -f",
    ]) {
      const { result } = resolveOccCommand(line);
      assert.match(result?.stderr ?? "", /Add --force/, line);
    }
    for (const line of [
      "files:delete -f a.txt",
      "files:delete a.txt --force",
      "files:delete a.txt -vf",
      "files:delete --help",
    ]) {
      assert.equal(resolveOccCommand(line).access, "write", line);
    }
  });

  it("counts user:profile as a change, because it can edit", () => {
    assert.equal(resolveOccCommand("user:profile ana").access, "write");
  });

  it("reports quotes that are not closed as an error of the user", () => {
    const { result } = resolveOccCommand('group:add "x');
    assert.equal(result.blocked, undefined);
    assert.match(result.stderr, /not closed/);
  });
});

describe("adaptOccResult", () => {
  const result = (stdout, exitCode = 0, stderr = "") => ({
    stdout,
    stderr,
    exitCode,
  });

  it("leaves a normal result as it is", () => {
    for (const [name, value] of [
      ["files:get", result("ñ text")],
      ["files:copy", result("")],
      ["files:copy", result("file a not found", 1)],
      ["group:add", result("", 1)],
    ]) {
      assert.equal(adaptOccResult(name, value), value);
    }
  });

  it("says why files:copy and files:move ended in silence", () => {
    for (const stdout of ["", "Warning: a is a file, but b is a folder\n"]) {
      const { stderr } = adaptOccResult("files:move", result(stdout, 1));
      assert.match(stderr, /already exists\. Add --force/);
    }
  });

  it("cuts a long output and does not show files that are not text", () => {
    const long = adaptOccResult("list", result("a".repeat(200_001), 0, "log"));
    assert.equal(long.stdout.length, 200_000);
    assert.match(long.stderr, /^log\nOnly the first 200000 of 200001/);
    for (const stdout of ["PK\0", "\uFFFDPNG"]) {
      const { stdout: shown, stderr } = adaptOccResult(
        "files:get",
        result(stdout),
      );
      assert.equal(shown, "");
      assert.match(stderr, /not text/);
    }
  });
});

describe("parseOccCommandList", () => {
  it("marks the commands of the site, those that run first", () => {
    const commands = [
      { name: "_complete", description: "" },
      { name: "completion", description: "" },
      { name: "app:install", description: "install an app" },
      { name: "app:enable", description: "enable an app", usage: [] },
      { name: "app:list", description: "List apps" },
      { name: "db:add-missing-columns", description: "Core" },
      { name: "myapp:hello", description: "Hello" },
    ];
    // An app cannot unblock a command by using its name.
    const appCommands = parseAppCommands('["myapp:hello","app:install"]');
    const json = JSON.stringify({ commands });
    assert.deepEqual(parseOccCommandList(json, appCommands), [
      { name: "app:list", description: "List apps", access: "read" },
      { name: "app:enable", description: "enable an app", access: "write" },
      { name: "myapp:hello", description: "Hello", access: "app" },
      { name: "app:install", description: "install an app", access: "blocked" },
      {
        name: "db:add-missing-columns",
        description: "Core",
        access: "blocked",
      },
    ]);
  });

  it("gives no suggestions when occ does not answer with JSON", () => {
    assert.deepEqual(parseOccCommandList("Fatal error"), []);
    assert.equal(parseAppCommands("Fatal error").size, 0);
  });
});
