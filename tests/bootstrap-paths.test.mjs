import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isMutablePath,
  MUTABLE_PATH_PREFIXES,
  NEXTCLOUD_CONFIG_DIR,
  NEXTCLOUD_DATA_DIR,
  NEXTCLOUD_ROOT,
  PLAYGROUND_CONFIG_PATH,
  PLAYGROUND_DB_PATH,
  PLAYGROUND_PREPEND_PATH,
} from "../src/runtime/bootstrap-paths.js";

describe("Nextcloud runtime paths", () => {
  it("pins the layout the journal and bootstrap rely on", () => {
    assert.equal(NEXTCLOUD_ROOT, "/www/nextcloud");
    assert.equal(NEXTCLOUD_DATA_DIR, "/www/nextcloud/data");
    assert.equal(NEXTCLOUD_CONFIG_DIR, "/www/nextcloud/config");
    assert.equal(PLAYGROUND_DB_PATH, "/www/nextcloud/data/owncloud.db");
    assert.equal(PLAYGROUND_CONFIG_PATH, "/persist/playground-state.json");
    assert.equal(
      PLAYGROUND_PREPEND_PATH,
      "/internal/shared/auto_prepend_file.php",
    );
    assert.deepEqual(MUTABLE_PATH_PREFIXES, [
      "/persist",
      "/www/nextcloud/config",
      "/www/nextcloud/data",
    ]);
  });
});

describe("isMutablePath", () => {
  it("matches each journal root exactly and every descendant", () => {
    for (const root of MUTABLE_PATH_PREFIXES) {
      assert.equal(isMutablePath(root), true, root);
      assert.equal(isMutablePath(`${root}/child`), true, root);
      assert.equal(isMutablePath(`${root}/deep/child`), true, root);
    }
  });

  it("does not match siblings that merely share a prefix", () => {
    for (const path of [
      "/persistent/x",
      "/www/nextcloud/configuration/x",
      "/www/nextcloud/database/x",
      "/www/nextcloud/data-old/x",
      "/www/nextcloud/lib/base.php",
      "/tmp/x",
    ]) {
      assert.equal(isMutablePath(path), false, path);
    }
  });
});
