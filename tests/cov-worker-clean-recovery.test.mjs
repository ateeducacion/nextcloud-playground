import assert from "node:assert/strict";
import { it } from "node:test";
import {
  fatal,
  makePhp,
  startWorker,
  warmUp,
} from "./fixtures/cov-worker/harness.mjs";

// One worker configured for a clean boot (reset or blueprint change), shared by
// the tests below, in order.
let handler = async () => new Response("ok");
let failNextBoot = true;

const env = await startWorker({
  configure: { kind: "configure-blueprint", blueprint: null, clean: true },
  stubs: {
    php: (index) => makePhp((request) => handler(request, index)),
    bootstrap: async () => {
      if (failNextBoot) {
        failNextBoot = false;
        throw new Error("install exploded");
      }
      return {};
    },
  },
});

const cleanFlags = () => ({
  runtime: env.createCalls.map(({ options }) => options.forceCleanBoot),
  bootstrap: env.bootstrapCalls.map(({ clean }) => clean),
});

it("retries a clean boot that failed as a clean boot", async () => {
  const failed = await env.fetch({ url: "http://localhost/" });
  assert.equal(failed.status, 500);
  const booted = await env.fetch({ url: "http://localhost/" });
  assert.equal(booted.status, 200);
  assert.deepEqual(cleanFlags(), {
    runtime: [true, true],
    bootstrap: [true, true],
  });
});

it("keeps the data when the runtime crashes after a clean boot", async () => {
  let crashed = false;
  handler = async (request, index) => {
    if (request.url.endsWith("/crash") && !crashed) {
      crashed = true;
      throw fatal();
    }
    return new Response(`runtime-${index}`);
  };
  await warmUp(env);
  const replayed = await env.fetch({ url: "http://localhost/crash" });
  assert.equal(replayed.text, "runtime-2");
  assert.ok(
    env.message("trace", "[snapshot] restored state onto fresh runtime"),
  );
  // A clean recovery boot would clear the journal and reinstall over the
  // restored database.
  assert.deepEqual(cleanFlags(), {
    runtime: [true, true, false],
    bootstrap: [true, true, false],
  });
});
