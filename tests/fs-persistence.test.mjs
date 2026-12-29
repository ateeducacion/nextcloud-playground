import assert from "node:assert/strict";
import { test } from "node:test";

import {
  collapseAndHydrate,
  dropLegacyOpcacheJournals,
  flushPendingOps,
  operationTouchesPathPrefix,
  SQLITE_TEMP_FILE_RE,
} from "../src/runtime/fs-persistence.js";

// The cross-session OPcache store was retired (restored bytecode never passed
// timestamp validation). Boot must delete what older sessions left — the known
// name even without indexedDB.databases(), every legacy name with it — and
// never touch the fs journal.
test("dropLegacyOpcacheJournals deletes only retired nextcloud-opcache stores", async () => {
  const deleted = [];
  const withEnumeration = {
    deleteDatabase: (name) => deleted.push(name),
    databases: async () => [
      { name: "nextcloud-opcache:8.3" },
      { name: "nextcloud-opcache:8.2" },
      { name: "nextcloud-fs-journal:scope-1" },
      { name: "nextcloud-opcache" },
    ],
  };
  const requested = await dropLegacyOpcacheJournals("8.3", withEnumeration);
  assert.deepEqual(requested.sort(), [
    "nextcloud-opcache:8.2",
    "nextcloud-opcache:8.3",
  ]);
  assert.deepEqual(deleted.sort(), requested.sort());

  const deletedWithout = [];
  const withoutEnumeration = {
    deleteDatabase: (name) => deletedWithout.push(name),
  };
  assert.deepEqual(await dropLegacyOpcacheJournals("8.3", withoutEnumeration), [
    "nextcloud-opcache:8.3",
  ]);
  assert.deepEqual(deletedWithout, ["nextcloud-opcache:8.3"]);

  assert.deepEqual(await dropLegacyOpcacheJournals("8.3", undefined), []);
});

// Regression guard for the journal-flush OOM: a heavy install rewrites the same
// (multi-MB) SQLite DB hundreds of times within one debounce window. Hydrating
// the raw, un-collapsed op list read every write's content into memory at once →
// `RangeError: Array buffer allocation failed`. collapseAndHydrate must normalize
// FIRST (collapsing same-path writes) so each changed file is read exactly once.
test("collapseAndHydrate reads each changed file once, not once per write", async () => {
  const path = "/persist/data.sq3";
  const ops = Array.from({ length: 500 }, () => ({
    operation: "WRITE",
    path,
    nodeType: "file",
  }));

  const reads = new Map();
  const fakePhp = {
    readFileAsBuffer(p) {
      reads.set(p, (reads.get(p) || 0) + 1);
      return new Uint8Array(8);
    },
  };

  const hydrated = await collapseAndHydrate(fakePhp, ops);

  // 500 writes to one path collapse to a single WRITE op...
  const writes = hydrated.filter(
    (op) => op.operation === "WRITE" && op.path === path,
  );
  assert.equal(writes.length, 1);
  // ...and the file is read exactly once (the OOM guard), not 500 times.
  assert.equal(reads.get(path), 1);
});

test("operationTouchesPathPrefix matches direct paths and rename targets", () => {
  assert.equal(
    operationTouchesPathPrefix(
      { operation: "WRITE", path: "/www/nextcloud/data/a.txt" },
      "/www/nextcloud/data",
    ),
    true,
  );
  assert.equal(
    operationTouchesPathPrefix(
      {
        operation: "RENAME",
        path: "/tmp/a.txt",
        toPath: "/www/nextcloud/data/a.txt",
      },
      "/www/nextcloud/data",
    ),
    true,
  );
  assert.equal(
    operationTouchesPathPrefix(
      { operation: "WRITE", path: "/persist/mutable/session/sess_1" },
      "/www/nextcloud/data",
    ),
    false,
  );
});

test("flushPendingOps selectively flushes matching paths and leaves others queued", async () => {
  const pendingOps = [
    { operation: "WRITE", path: "/www/nextcloud/data/a.txt", nodeType: "file" },
    {
      operation: "WRITE",
      path: "/persist/mutable/session/sess_1",
      nodeType: "file",
    },
  ];
  let replaced = null;
  const fakePhp = {
    readFileAsBuffer(path) {
      return new TextEncoder().encode(path);
    },
  };

  const result = await flushPendingOps({
    rawPhp: fakePhp,
    pendingOps,
    loadPersistedOps: async () => [],
    replacePersistedOps: async (ops) => {
      replaced = ops;
    },
    shouldFlush: (op) => operationTouchesPathPrefix(op, "/www/nextcloud/data"),
    getFileSize: () => 8,
  });

  assert.equal(result.ok, true);
  assert.equal(result.flushedOps, 1);
  assert.equal(pendingOps.length, 1);
  assert.equal(pendingOps[0].path, "/persist/mutable/session/sess_1");
  assert.equal(replaced.length, 1);
  assert.equal(replaced[0].path, "/www/nextcloud/data/a.txt");
});

test("flushPendingOps rejects oversized checkpoints before reading files", async () => {
  const pendingOps = [
    {
      operation: "WRITE",
      path: "/www/nextcloud/data/big.bin",
      nodeType: "file",
    },
  ];
  let reads = 0;
  const fakePhp = {
    readFileAsBuffer() {
      reads += 1;
      return new Uint8Array(32);
    },
  };

  const result = await flushPendingOps({
    rawPhp: fakePhp,
    pendingOps,
    loadPersistedOps: async () => [],
    replacePersistedOps: async () => {},
    maxBytes: 16,
    getFileSize: () => 32,
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, "size-limit");
  assert.equal(result.estimatedBytes, 32);
  assert.equal(reads, 0);
  assert.equal(pendingOps.length, 1);
  assert.equal(pendingOps[0].path, "/www/nextcloud/data/big.bin");
});

test("flushPendingOps restores selected operations when persistence write fails", async () => {
  const pendingOps = [
    { operation: "WRITE", path: "/www/nextcloud/data/a.txt", nodeType: "file" },
    {
      operation: "WRITE",
      path: "/persist/mutable/session/sess_1",
      nodeType: "file",
    },
  ];
  const fakePhp = {
    readFileAsBuffer() {
      return new Uint8Array([1, 2, 3]);
    },
  };

  const result = await flushPendingOps({
    rawPhp: fakePhp,
    pendingOps,
    loadPersistedOps: async () => [],
    replacePersistedOps: async () => {
      throw new Error("indexeddb unavailable");
    },
    shouldFlush: (op) => operationTouchesPathPrefix(op, "/www/nextcloud/data"),
    getFileSize: () => 3,
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, "flush-failed");
  assert.equal(pendingOps.length, 2);
  assert.deepEqual(
    pendingOps.map((op) => op.path),
    ["/www/nextcloud/data/a.txt", "/persist/mutable/session/sess_1"],
  );
});

test("operationTouchesPathPrefix anchors exact dirs, siblings and rename targets", () => {
  const touches = (operation, prefix) =>
    operationTouchesPathPrefix(operation, prefix);

  assert.equal(
    touches(
      { operation: "WRITE", path: "/www/nextcloud/data" },
      "/www/nextcloud/data",
    ),
    true,
    "the directory itself matches",
  );
  assert.equal(
    touches(
      { operation: "WRITE", path: "/www/nextcloud/data/a" },
      "/www/nextcloud/data/",
    ),
    true,
    "a trailing slash on the prefix is normalised",
  );
  assert.equal(
    touches(
      { operation: "WRITE", path: "/www/nextcloud/data-old/a" },
      "/www/nextcloud/data",
    ),
    false,
    "a sibling with a similar prefix must not match",
  );
  assert.equal(
    touches(
      { operation: "WRITE", path: "/www/nextcloud/database/a" },
      "/www/nextcloud/data",
    ),
    false,
  );
  assert.equal(
    touches(
      { operation: "WRITE", path: "/tmp/a", toPath: "/www/nextcloud/data/a" },
      "/www/nextcloud/data",
    ),
    false,
    "toPath only counts for RENAME operations",
  );
  assert.equal(touches(null, "/www/nextcloud/data"), false);
  assert.equal(touches({ operation: "WRITE", path: "/any" }, ""), true);
});

test("SQLITE_TEMP_FILE_RE only matches the exact sidecar suffix", () => {
  assert.equal(SQLITE_TEMP_FILE_RE.test("/d/x.sqlite-wal.bak"), false);
  assert.equal(SQLITE_TEMP_FILE_RE.test("/d/x.sqlite-journal.tmp"), false);
  assert.equal(SQLITE_TEMP_FILE_RE.test("/d/x.sqlite"), false);
});

test("flushPendingOps accepts exactly maxBytes and rejects one byte more", async () => {
  for (const [size, expected] of [
    [4, true],
    [5, false],
  ]) {
    const pendingOps = [{ operation: "WRITE", path: "/a", nodeType: "file" }];
    const result = await flushPendingOps({
      rawPhp: {
        readFileAsBuffer: () => new Uint8Array(size),
      },
      pendingOps,
      loadPersistedOps: async () => [],
      replacePersistedOps: async () => {},
      maxBytes: 4,
      getFileSize: () => size,
    });
    assert.equal(result.ok, expected, `size ${size}`);
    assert.equal(result.estimatedBytes, size);
    if (!expected) {
      assert.equal(result.reason, "size-limit");
      assert.equal(pendingOps.length, 1);
    }
  }
});

test("flushPendingOps does not estimate non-WRITE operations", async () => {
  let sized = 0;
  const result = await flushPendingOps({
    rawPhp: { readFileAsBuffer: () => new Uint8Array(0) },
    pendingOps: [{ operation: "DELETE", path: "/a", nodeType: "file" }],
    loadPersistedOps: async () => [],
    replacePersistedOps: async () => {},
    maxBytes: 0,
    getFileSize: () => {
      sized += 1;
      return 10;
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.estimatedBytes, 0);
  assert.equal(sized, 0);
});

test("flushPendingOps only estimates sizes when a finite budget is set", async () => {
  const result = await flushPendingOps({
    rawPhp: {
      readFileAsBuffer: () => new Uint8Array([1, 2]),
    },
    pendingOps: [{ operation: "WRITE", path: "/a", nodeType: "file" }],
    loadPersistedOps: async () => [],
    replacePersistedOps: async () => {},
  });
  assert.equal(result.ok, true);
  assert.equal(result.estimatedBytes, 0);
  assert.equal(result.hydratedBytes, 2);
});

test("a saved file that cannot be read keeps its record", async () => {
  const pendingOps = [
    {
      operation: "RENAME",
      path: "/persist/a",
      toPath: "/persist/b",
      nodeType: "file",
    },
  ];
  const flush = (exists) =>
    flushPendingOps({
      rawPhp: {
        readFileAsBuffer() {
          throw new RangeError("Array buffer allocation failed");
        },
        fileExists: () => exists,
      },
      pendingOps,
      loadPersistedOps: async () => [
        { operation: "WRITE", path: "/persist/a", nodeType: "file" },
      ],
      replacePersistedOps: async () => {
        assert.equal(exists, false, "the good record was replaced");
      },
    });

  const failed = await flush(true);
  assert.equal(failed.reason, "flush-failed");
  assert.match(failed.error.message, /Could not read \/persist\/b/u);
  assert.equal(pendingOps.length, 1);

  // A file that is not there any more must not stop every later flush.
  assert.equal((await flush(false)).ok, true);
  assert.equal(pendingOps.length, 0);
});
