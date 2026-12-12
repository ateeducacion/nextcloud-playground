import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isCacheableAssetResponse,
  isStaticAssetPath,
  shouldInterceptRequest,
} from "../src/shared/sw-asset-cache.js";

const response = (headers = {}, status = 200) =>
  new Response("x", {
    status,
    headers: { "content-type": "application/javascript", ...headers },
  });

describe("service worker asset cache policy", () => {
  it("only considers paths with a static extension", () => {
    assert.equal(isStaticAssetPath("/core/js/files.js?v=abc"), true);
    assert.equal(isStaticAssetPath("/index.php/apps/files/"), false);
    assert.equal(isStaticAssetPath("/ocs/v2.php/cloud/user"), false);
  });

  it("keeps caching real static files and app-declared cacheable PHP assets", () => {
    assert.equal(
      isCacheableAssetResponse("/core/js/files.js?v=abc", response()),
      true,
    );
    // Previews and theming CSS declare a max-age (cacheFor) themselves.
    for (const [path, cacheControl] of [
      [
        "/index.php/core/preview.png?fileId=4&c=etag",
        "private, max-age=86400, immutable",
      ],
      [
        "/index.php/apps/theming/theme/default.css?v=1",
        "private, max-age=86400, must-revalidate",
      ],
      ["/index.php/css/core/abc-server.css", "max-age=31536000, immutable"],
    ]) {
      assert.equal(
        isCacheableAssetResponse(
          path,
          response({ "cache-control": cacheControl }),
        ),
        true,
        path,
      );
    }
  });

  it("does not freeze user files served by PHP at a stable URL", () => {
    // WebDAV downloads carry no max-age: a replaced file keeps the same URL.
    for (const path of [
      "/remote.php/dav/files/admin/Photos/photo.jpg",
      "/remote.php/webdav/Readme.js",
      "/public.php/dav/files/token/logo.png",
    ]) {
      assert.equal(isCacheableAssetResponse(path, response()), false, path);
    }
  });

  it("never stores HTML, partial/error responses or no-store/no-cache", () => {
    const path = "/core/js/files.js";
    assert.equal(
      isCacheableAssetResponse(path, response({ "content-type": "text/html" })),
      false,
    );
    for (const status of [206, 404, 500]) {
      assert.equal(isCacheableAssetResponse(path, response({}, status)), false);
    }
    for (const cacheControl of ["no-store", "no-cache, must-revalidate"]) {
      assert.equal(
        isCacheableAssetResponse(
          path,
          response({ "cache-control": cacheControl }),
        ),
        false,
      );
    }
    assert.equal(
      isCacheableAssetResponse(
        "/index.php/core/preview.png",
        response({ "cache-control": "max-age=0" }),
      ),
      false,
    );
  });
});

describe("service worker request interception", () => {
  const origin = "https://ateeducacion.github.io";

  it("intercepts same-origin requests", () => {
    assert.equal(
      shouldInterceptRequest(
        new URL(`${origin}/nextcloud-playground/playground/s/r/index.php`),
        origin,
      ),
      true,
    );
  });

  // Firefox never settles a respondWith(fetch(event.request)) pass-through when
  // the response is a cross-origin redirect (raw.githubusercontent.com answers
  // `//owner/...` with a relative 307), which hung blueprint downloads.
  it("leaves cross-origin requests to the browser", () => {
    for (const url of [
      "https://raw.githubusercontent.com//HenarLG/Playground_pruebas/refs/heads/main/local_accessibility.zip",
      "https://github.com/nextcloud/server/archive/refs/heads/master.zip",
      "http://ateeducacion.github.io/nextcloud-playground/",
    ]) {
      assert.equal(shouldInterceptRequest(new URL(url), origin), false, url);
    }
  });
});

describe("service worker asset cache policy edge cases", () => {
  it("anchors static extensions at the end of the request path", () => {
    assert.equal(isStaticAssetPath("/core/font.woff"), true);
    assert.equal(isStaticAssetPath("/core/font.woff2"), true);
    assert.equal(isStaticAssetPath("/core/FILES.JS"), true);
    assert.equal(isStaticAssetPath("/core/files.JS?v=1"), true);
    // PATH_INFO after the extension is not a static file.
    assert.equal(
      isStaticAssetPath("/index.php/apps/files/preview.png/64"),
      false,
    );
    assert.equal(isStaticAssetPath("/core/files"), false);
    assert.equal(isStaticAssetPath("/core/files.json"), false);
  });

  it("treats a missing content-type as non-HTML and the header check as case-insensitive", () => {
    assert.equal(
      isCacheableAssetResponse(
        "/core/js/files.js",
        new Response("x", { status: 200 }),
      ),
      true,
    );
    assert.equal(
      isCacheableAssetResponse(
        "/core/js/files.js",
        response({ "content-type": "Application/XHTML+XML" }),
      ),
      false,
    );
  });

  it("requires an explicit max-age only for PHP routes", () => {
    // No ".php" segment: a static file needs no max-age.
    assert.equal(
      isCacheableAssetResponse("/core/js/files.js", response()),
      true,
    );
    // /x.php with no trailing slash is still a PHP route.
    assert.equal(isCacheableAssetResponse("/index.php", response()), false);
    assert.equal(
      isCacheableAssetResponse("/index.php/apps", response()),
      false,
    );
    assert.equal(isCacheableAssetResponse("/x.PHP", response()), false);
  });

  it("accepts only a positive max-age directive at the start of a directive", () => {
    for (const cacheControl of [
      "max-age=1",
      " max-age=60 , immutable",
      "private,max-age=31536000",
    ]) {
      assert.equal(
        isCacheableAssetResponse(
          "/index.php/core/preview.png",
          response({ "cache-control": cacheControl }),
        ),
        true,
        cacheControl,
      );
    }
    for (const cacheControl of [
      "max-age=0",
      "max-age=",
      "x-max-age=60",
      "max-age=60foo",
      "no-cache, max-age=60",
    ]) {
      assert.equal(
        isCacheableAssetResponse(
          "/index.php/core/preview.png",
          response({ "cache-control": cacheControl }),
        ),
        false,
        cacheControl,
      );
    }
  });
});
