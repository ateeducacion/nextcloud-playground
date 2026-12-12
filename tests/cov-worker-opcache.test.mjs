import assert from "node:assert/strict";
import { it } from "node:test";
import { makePhp, startWorker } from "./fixtures/cov-worker/harness.mjs";

// A dedicated process: the worker boots once, so the opcache decision is made
// by the first configure-blueprint message.
const php = makePhp();
const env = await startWorker({
  query: "scope=s1&runtime=php83&opcache=1",
  configure: {
    kind: "configure-blueprint",
    runtimeParams: {
      scopeId: "s1",
      runtimeId: "php83",
      instanceId: "i1",
      opcacheParam: "0",
    },
  },
  stubs: { php: () => php },
});

it("lets an explicit opcache=0 runtime parameter disable the config default", async () => {
  const response = await env.fetch({ url: "http://localhost/" });
  assert.equal(response.status, 200);
  assert.equal(env.createCalls.length, 1);
  assert.equal(env.createCalls[0].options.opcache, false);
  assert.equal(env.createCalls[0].options.forceCleanBoot, false);
});
