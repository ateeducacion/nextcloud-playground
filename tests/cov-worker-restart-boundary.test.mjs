import assert from "node:assert/strict";
import { it } from "node:test";
import {
  fatal,
  makePhp,
  startWorker,
  warmUp,
} from "./fixtures/cov-worker/harness.mjs";

// A dedicated process: the request counter is module state.
let crashed = false;
const env = await startWorker({
  stubs: {
    php: () =>
      makePhp((request) => {
        if (!crashed && request.url.includes("/crash")) {
          crashed = true;
          throw fatal("unreachable");
        }
        return new Response("ok");
      }),
  },
});

it("restarts when the crash happens exactly at the minimum request count", async () => {
  await warmUp(env, 9);
  const response = await env.fetch({ url: "http://localhost/crash/boundary" });
  // The crashing request is the tenth, so the "too early" guard must not fire.
  assert.equal(response.status, 200);
  assert.equal(
    env.shell.filter((entry) => entry.title === "Runtime rotation").length,
    1,
  );
});
