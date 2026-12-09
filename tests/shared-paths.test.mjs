import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildScopedSitePath,
  getBasePathFromPathname,
  hasBlueprintUrlOverride,
  joinBasePath,
  resolveAppUrl,
  resolveProjectUrl,
} from "../src/shared/paths.js";

function withWindow(windowLike, fn) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    value: windowLike,
    configurable: true,
    writable: true,
  });

  try {
    return fn();
  } finally {
    if (original) {
      Object.defineProperty(globalThis, "window", original);
    } else {
      delete globalThis.window;
    }
  }
}

describe("shared path helpers", () => {
  it("derives the base path from a pathname", () => {
    assert.equal(getBasePathFromPathname("/"), "/");
    assert.equal(getBasePathFromPathname("/index.html"), "/");
    assert.equal(getBasePathFromPathname("/foo/index.html"), "/foo/");
    assert.equal(getBasePathFromPathname("/foo/bar/page.html"), "/foo/bar/");
  });

  it("joins base paths without duplicate slashes", () => {
    assert.equal(joinBasePath("/", "foo"), "/foo");
    assert.equal(joinBasePath("/playground/", "foo"), "/playground/foo");
    assert.equal(joinBasePath("/playground", "/foo"), "/playground/foo");
  });

  it("resolves app-relative urls against the current location", () => {
    const current = new URL("https://example.com/playground/index.html");
    const resolved = resolveAppUrl("dashboard", current);

    assert.equal(
      resolved.toString(),
      "https://example.com/playground/dashboard",
    );
  });

  it("detects blueprint overrides in the query string", () => {
    // ?blueprint= (inline base64/JSON or URL for backward compat)
    assert.equal(
      hasBlueprintUrlOverride(
        new URL("https://example.com/?blueprint=eyJmb28iOiJiYXIifQ"),
      ),
      true,
    );
    assert.equal(
      hasBlueprintUrlOverride(
        new URL("https://example.com/?blueprint=https%3A%2F%2Fexample.com%2Fa"),
      ),
      true,
    );
    // ?blueprint-url= (remote URL — explicit)
    assert.equal(
      hasBlueprintUrlOverride(
        new URL(
          "https://example.com/?blueprint-url=https%3A%2F%2Fexample.com%2Fb.json",
        ),
      ),
      true,
    );
    // ?blueprint-data= (legacy alias)
    assert.equal(
      hasBlueprintUrlOverride(
        new URL("https://example.com/?blueprint-data=eyJmb28iOiJiYXIifQ"),
      ),
      true,
    );
    // bare URL — no override
    assert.equal(
      hasBlueprintUrlOverride(new URL("https://example.com/")),
      false,
    );
  });

  it("builds scoped site paths from the app root", () => {
    withWindow({ location: { pathname: "/" } }, () => {
      assert.equal(
        buildScopedSitePath("scope-1", "php83", "/dashboard"),
        "/playground/scope-1/php83/dashboard",
      );
    });
  });
});

describe("shared path helper edge cases", () => {
  const withWindowPath = (pathname, fn) =>
    withWindow(
      { location: { pathname, href: `https://x.test${pathname}` } },
      fn,
    );

  it("treats empty and single-segment pathnames as the app root", () => {
    assert.equal(getBasePathFromPathname(""), "/");
    assert.equal(getBasePathFromPathname("/foo"), "/");
    assert.equal(getBasePathFromPathname("foo/bar"), "/foo/");
  });

  it("joins base paths with empty, slashed and doubled inputs", () => {
    assert.equal(joinBasePath("/", ""), "/");
    assert.equal(joinBasePath("/playground/", "/"), "/playground/");
    assert.equal(
      joinBasePath("/playground//", "//foo//bar"),
      "/playground/foo/bar",
    );
  });

  it("resolves app urls from strings, absolute urls and blank input", () => {
    const current = new URL("https://example.com/playground/index.html");
    assert.equal(
      resolveAppUrl(" /dashboard ", current).toString(),
      "https://example.com/playground/dashboard",
    );
    assert.equal(
      resolveAppUrl("https://other.test/x", current).toString(),
      "https://other.test/x",
    );
    assert.equal(resolveAppUrl("", current), current);
    assert.equal(
      resolveAppUrl(
        "/dashboard",
        "https://example.com/sub/page.html",
      ).toString(),
      "https://example.com/sub/dashboard",
    );
  });

  it("builds scoped site paths under a subpath deployment", () => {
    withWindowPath("/nextcloud-playground/index.html", () => {
      assert.equal(
        buildScopedSitePath("s", "r", "apps/files"),
        "/nextcloud-playground/playground/s/r/apps/files",
      );
      assert.equal(
        buildScopedSitePath("s", "r", "//apps//files"),
        "/nextcloud-playground/playground/s/r/apps/files",
      );
    });
  });

  it("resolves project urls against the injected app root when present", () => {
    const descriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      "__APP_ROOT__",
    );
    Object.defineProperty(globalThis, "__APP_ROOT__", {
      value: "https://cdn.test/app/",
      configurable: true,
      writable: true,
    });
    try {
      assert.equal(
        resolveProjectUrl("playground.config.json").toString(),
        "https://cdn.test/app/playground.config.json",
      );
    } finally {
      if (descriptor) {
        Object.defineProperty(globalThis, "__APP_ROOT__", descriptor);
      } else {
        delete globalThis.__APP_ROOT__;
      }
    }
    assert.equal(
      resolveProjectUrl("playground.config.json").pathname.endsWith(
        "/playground.config.json",
      ),
      true,
    );
  });
});
