import assert from "node:assert/strict";
import { test } from "node:test";

import { blueprintSourceKey } from "../src/shared/paths.js";

// The shell resets the persisted /persist when the blueprint *source* changes, so
// loading a different blueprint in a tab installs fresh instead of replaying the
// previous env. blueprintSourceKey is the stable per-source identity it compares.
test("blueprintSourceKey: different blueprint => different key, same => same, bare => default", () => {
  const a = "https://x/?blueprint-url=https://h/a.json";
  const b = "https://x/?blueprint-url=https://h/b.json";

  assert.notEqual(blueprintSourceKey(a), blueprintSourceKey(b));
  assert.equal(blueprintSourceKey(a), blueprintSourceKey(a));
  assert.equal(blueprintSourceKey("https://x/"), "default");

  const i1 = "https://x/?blueprint-data=AAAA";
  const i2 = "https://x/?blueprint-data=BBBB";
  assert.notEqual(blueprintSourceKey(i1), blueprintSourceKey(i2));
  assert.notEqual(blueprintSourceKey(i1), blueprintSourceKey(a));
});

test("blueprintSourceKey: exact stable hashes and url precedence", () => {
  // The hash is persisted identity (it decides whether a reload reuses the
  // journal), so the algorithm must stay stable across releases.
  assert.equal(blueprintSourceKey("https://x/?blueprint=x"), "inline:3t3x");
  assert.equal(
    blueprintSourceKey("https://x/?blueprint-data=x"),
    "inline:3t3x",
  );
  assert.equal(
    blueprintSourceKey("https://x/?blueprint-url=https://h/a.json&blueprint=x"),
    "url:https://h/a.json",
  );
});
