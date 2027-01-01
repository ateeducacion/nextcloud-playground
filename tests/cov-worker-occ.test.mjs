import assert from "node:assert/strict";
import { it } from "node:test";
import {
  fatal,
  makePhp,
  startWorker,
  tick,
  until,
  warmUp,
} from "./fixtures/cov-worker/harness.mjs";

// One worker instance shared by the tests below, in order (module state).
let handler = async () => new Response("ok");
let run;
const scripts = [];
function createPhp() {
  const php = makePhp((request) => handler(request));
  php.run = async (script) => {
    scripts.push(script);
    return run(script);
  };
  return php;
}
const env = await startWorker({ stubs: { php: createPhp } });

const succeed = async () => ({ text: "out", errors: "", exitCode: 0 });
// php.run() rejects when the exit code is not 0.
const failWith = (response) => async () => {
  throw Object.assign(new Error("PHP.run() failed: unreachable"), { response });
};
let count = 0;
function start(command) {
  count += 1;
  const id = `c${count}`;
  env.selfMessage({ kind: "run-occ", id, command });
  return id;
}
const resultOf = (id) =>
  until(
    () => env.shell.find((m) => m.kind === "occ-result" && m.id === id),
    `result of ${id}`,
  );
const occ = (command) => resultOf(start(command));
const lists = () => env.shell.filter((m) => m.kind === "occ-commands");

it("answers what needs no PHP without starting it", async () => {
  const blocked = await occ("app:install calendar");
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.exitCode, null);
  assert.match((await occ('group:add "x')).stderr, /not closed/);
  assert.equal(env.createCalls.length, 0);
});

it("runs a command in the runtime of the site", async () => {
  run = succeed;
  const result = await occ("OC_PASS=pw user:list --output=json");
  assert.equal(result.stdout, "out");
  assert.equal(result.exitCode, 0);
  assert.equal(result.changed, false);
  assert.equal(typeof result.durationMs, "number");
  assert.match(scripts.at(-1), /putenv\('OC_PASS=pw'\)/);
  assert.match(scripts.at(-1), /"user:list","--no-warnings"/);
  assert.equal((await occ("group:add g")).changed, true);
});

it("reports a failed command as a result, not as a crash", async () => {
  run = failWith({ text: "", errors: "no such group", exitCode: 1 });
  const result = await occ("group:delete g");
  assert.equal(result.exitCode, 1);
  assert.equal(result.stderr, "no such group");
  assert.equal(result.changed, false);
  assert.equal(env.createCalls.length, 1);
});

it("runs the commands of the apps of the blueprint, and no other", async () => {
  const ran = [];
  run = async (script) => {
    if (script.includes("isShipped")) return { text: '["myapp:hello"]' };
    ran.push(script);
    return succeed();
  };
  const hello = await occ("myapp:hello --name=x");
  assert.equal(hello.stdout, "out");
  // Nobody checked it, so it may have changed something.
  assert.equal(hello.changed, true);
  assert.equal(ran.length, 1);
  const unknown = await occ("db:add-missing-columns");
  assert.equal(unknown.blocked, true);
  assert.match(unknown.stderr, /has not been checked/);
  assert.equal(ran.length, 1);
});

it("does not run a command cancelled while its app is looked up", async () => {
  let release;
  run = () =>
    new Promise((resolve) => {
      release = () => resolve({ text: '["myapp:hello"]' });
    });
  const before = scripts.length;
  const id = start("myapp:hello");
  await until(() => release, "lookup");
  env.selfMessage({ kind: "cancel-occ", id });
  run = succeed;
  release();
  assert.equal((await resultOf(id)).stderr, "Cancelled.");
  await occ("status");
  // The lookup and "status", but not the cancelled command.
  assert.equal(scripts.length, before + 2);
});

it("leaves the entries of the Nextcloud log out", async () => {
  const entry = '[nextcloud][no app in context][2] {"message":"x"}';
  run = async () => ({
    text: "",
    errors: `${entry}\nreal\n10%${entry}\nend`,
    exitCode: 0,
  });
  assert.equal((await occ("status")).stderr, "real\n10%end");
});

it("lists the commands, again after a change of the apps", async () => {
  run = async () => ({
    text: '{"commands":[{"name":"status","description":"info"}]}',
  });
  env.selfMessage({ kind: "list-occ" });
  await until(() => lists().length === 1, "command list");
  assert.deepEqual(lists()[0].commands, [
    { name: "status", description: "info", access: "read" },
  ]);
  await occ("group:add g");
  // The console is free again before the new list arrives.
  await occ("app:disable activity");
  assert.equal((await occ("status")).exitCode, 0);
  assert.equal(lists().length, 2);
});

it("answers once when the new list of commands fails", async () => {
  let failList;
  run = (script) =>
    script.includes('"list"')
      ? new Promise((_resolve, reject) => {
          failList = () => reject(new Error("list failed"));
        })
      : succeed();
  const first = start("app:enable activity");
  await resultOf(first);
  await until(() => failList, "command list");
  // This one waits in the queue behind a page, and can still be cancelled.
  let release;
  handler = () =>
    new Promise((resolve) => {
      release = () => resolve(new Response("ok"));
    });
  const page = env.send({ url: "http://localhost/" });
  const second = start("group:add g");
  failList();
  await until(() => release, "page request");
  const before = scripts.length;
  env.selfMessage({ kind: "cancel-occ", id: second });
  const answers = env.shell.filter(
    (m) => m.kind === "occ-result" && m.id === first,
  );
  assert.equal(answers.length, 1);
  assert.equal((await resultOf(second)).stderr, "Cancelled.");
  release();
  await env.response(page);
  for (let i = 0; i < 20; i += 1) await tick();
  assert.equal(scripts.length, before);
  handler = async () => new Response("ok");
});

it("takes the next command at once after a cancelled one", async () => {
  let release;
  run = () =>
    new Promise((resolve) => {
      release = () => resolve({ text: "late", exitCode: 0 });
    });
  const first = start("status");
  await until(() => release, "command start");
  // The shell gives up when the runtime restarts.
  env.selfMessage({ kind: "cancel-occ", id: first });
  const second = start("user:list");
  release();
  run = succeed;
  assert.equal((await resultOf(second)).stdout, "out");
  const answers = env.shell.filter(
    (m) => m.kind === "occ-result" && m.id === first,
  );
  assert.deepEqual(
    answers.map((m) => m.stderr),
    ["Cancelled."],
  );
});

it("runs one command at a time, in the request queue", async () => {
  let release;
  run = () =>
    new Promise((resolve) => {
      release = () => resolve({ text: "slow", exitCode: 0 });
    });
  const first = start("status");
  await until(() => release, "command start");
  assert.match((await occ("user:list")).stderr, /still running/);
  const page = env.send({ url: "http://localhost/" });
  for (let i = 0; i < 20; i += 1) await tick();
  assert.equal(env.hasResponse(page), false);
  release();
  assert.equal((await resultOf(first)).stdout, "slow");
  assert.equal((await env.response(page)).status, 200);
});

it("does not start a command that was cancelled while it waited", async () => {
  let release;
  handler = () =>
    new Promise((resolve) => {
      release = () => resolve(new Response("ok"));
    });
  const page = env.send({ url: "http://localhost/" });
  await until(() => release, "page request");
  const before = scripts.length;
  const id = start("group:add g");
  env.selfMessage({ kind: "cancel-occ", id: "another" });
  env.selfMessage({ kind: "cancel-occ", id });
  release();
  await env.response(page);
  assert.equal((await resultOf(id)).stderr, "Cancelled.");
  assert.equal(scripts.length, before);
  handler = async () => new Response("ok");
});

it("starts a new runtime when a command crashes PHP", async () => {
  await warmUp(env);
  const runtimes = env.createCalls.length;
  run = async () => {
    throw fatal();
  };
  const crashed = await occ("OC_PASS=secret-9 user:add --password-from-env a");
  assert.equal(crashed.exitCode, null);
  assert.match(crashed.stderr, /could not run: RuntimeError/);
  run = succeed;
  assert.equal((await occ("status")).exitCode, 0);
  assert.equal(env.createCalls.length, runtimes + 1);
  assert.equal((await env.fetch({ url: "http://localhost/" })).status, 200);
});

it("starts a new runtime also when the first command crashes", async () => {
  const runtimes = env.createCalls.length;
  run = async () => {
    throw fatal();
  };
  await occ("status");
  run = succeed;
  assert.equal((await occ("status")).exitCode, 0);
  assert.equal(env.createCalls.length, runtimes + 1);
});

it("keeps the queue usable when the new runtime does not start", async () => {
  await warmUp(env);
  run = async () => {
    throw fatal();
  };
  env.setPhpFactory(() => {
    throw new Error("no memory");
  });
  await occ("status");
  await env.waitShell("error", "Runtime recovery failed: Error: no memory");
  // The progress of the boot locks the toolbar until "ready" or "error".
  const reported = env.shell.length;
  assert.match((await occ("status")).stderr, /no memory/);
  const last = env.shell
    .slice(reported)
    .findLast((m) => ["progress", "error"].includes(m.kind));
  assert.equal(last.kind, "error");
  env.setPhpFactory(createPhp);
  run = succeed;
  assert.equal((await occ("status")).exitCode, 0);
});

it("never puts a command in the log or in an error report", () => {
  const others = env.shell.filter((m) => m.kind !== "occ-result");
  assert.doesNotMatch(JSON.stringify(others), /secret-9|OC_PASS/);
});
