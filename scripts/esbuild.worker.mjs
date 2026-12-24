#!/usr/bin/env node

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const scriptDir = dirname(fileURLToPath(import.meta.url));
const defaultRepoDir = resolvePath(scriptDir, "..");

// Only bundle the PHP runtime versions this playground actually offers. The
// monolithic @php-wasm/web's loadWebRuntime() switch dynamically imports every
// @php-wasm/web-X-Y package, so esbuild can't tree-shake and would emit all 8
// versions' .wasm (290 MB) into dist/ — even though the browser only ever
// downloads the one version a session selects. Stub the non-offered version
// packages so their assets are never emitted (a deploy/CI/disk reduction;
// runtime behavior for the offered versions is unchanged).
const ALL_PHP_VERSIONS = [
  "5-2",
  "7-4",
  "8-0",
  "8-1",
  "8-2",
  "8-3",
  "8-4",
  "8-5",
];
export function phpVersionsToBundle(repoDir) {
  const offeredPhp = [
    ...new Set(
      (
        JSON.parse(
          readFileSync(resolvePath(repoDir, "playground.config.json"), "utf8"),
        ).runtimes || []
      )
        .map((r) => r.phpVersion)
        .filter(Boolean),
    ),
  ];
  const keepVersions = offeredPhp.map((v) => v.replace(".", "-"));
  const dropVersions = ALL_PHP_VERSIONS.filter(
    (v) => !keepVersions.includes(v),
  );
  return { keepVersions, dropVersions };
}

export function stripUnusedPhpVersions(dropVersions) {
  return {
    name: "strip-unused-php-versions",
    setup(api) {
      if (dropVersions.length === 0) return;
      const filter = new RegExp(
        `@php-wasm/(?:web|node)-(?:${dropVersions.join("|")})(?:/|$)`,
      );
      api.onResolve({ filter }, (args) => ({
        path: args.path,
        namespace: "phpver-stub",
      }));
      api.onLoad({ filter: /.*/, namespace: "phpver-stub" }, (args) => ({
        loader: "js",
        contents:
          `export function getPHPLoaderModule(){throw new Error("PHP runtime not bundled in this build: ${args.path}");}\n` +
          `export function getIntlExtensionPath(){throw new Error("PHP intl not bundled in this build: ${args.path}");}\n`,
      }));
    },
  };
}

const phpWasmWebPackageFile = require.resolve("@php-wasm/web/package.json");
const phpWasmWebPackage = JSON.parse(
  readFileSync(phpWasmWebPackageFile, "utf8"),
);
const ICU_DATA_URLS = ["https://unpkg.com", "https://cdn.jsdelivr.net/npm"].map(
  (cdn) => `${cdn}/@php-wasm/web@${phpWasmWebPackage.version}/shared/icu.dat`,
);
const ICU_DATA_INTEGRITY = `sha256-${createHash("sha256")
  .update(readFileSync(join(dirname(phpWasmWebPackageFile), "shared/icu.dat")))
  .digest("base64")}`;
export const phpWasmIcuDataPlugin = {
  name: "php-wasm-icu-data",
  setup(b) {
    b.onResolve({ filter: /(^|\/)(?:intl\/shared|shared)\/icu\.dat$/ }, () => ({
      path: "external-icu-data-url",
      namespace: "external-icu-data-url",
    }));
    b.onLoad({ filter: /.*/, namespace: "external-icu-data-url" }, () => ({
      loader: "js",
      resolveDir: defaultRepoDir,
      contents:
        `import { loadIcuData } from "./src/runtime/icu-data.js";\n` +
        `export default await loadIcuData(${JSON.stringify(ICU_DATA_URLS)}, ${JSON.stringify({ integrity: ICU_DATA_INTEGRITY })});`,
    }));
  },
};

// Since 3.1.57 the @php-wasm/web-X-Y loaders reference their .wasm through
// `new URL("./x.wasm", import.meta.url)`, which esbuild leaves untouched, so the
// binary never reaches dist/ and the worker fetches a 404. Turn it back into an
// import so the ".wasm" file loader below emits it.
export const phpWasmUrlToImport = {
  name: "php-wasm-url-to-import",
  setup(b) {
    b.onLoad(
      { filter: /@php-wasm[\\/]web-\d-\d[\\/].*php_\d_\d\.js$/ },
      (args) => ({
        loader: "js",
        resolveDir: dirname(args.path),
        contents: readFileSync(args.path, "utf8").replace(
          /const dependencyFilename = new URL\((['"][^'"]+\.wasm['"]), import\.meta\.url\)\s*\.href;?/,
          "import dependencyFilename from $1;",
        ),
      }),
    );
  },
};

// Bundle php-worker.js into <repoDir>/dist and sw.js into <repoDir>/sw.bundle.js.
export async function buildWorkers(repoDir = defaultRepoDir) {
  const { keepVersions, dropVersions } = phpVersionsToBundle(repoDir);

  rmSync(resolvePath(repoDir, "dist"), { force: true, recursive: true });

  await build({
    absWorkingDir: repoDir,
    entryPoints: ["php-worker.js"],
    bundle: true,
    outdir: "dist",
    entryNames: "php-worker.bundle",
    assetNames: "[name]-[hash]",
    format: "esm",
    platform: "browser",
    target: "es2022",
    sourcemap: true,
    banner: {
      js: `const __APP_ROOT__ = new URL("../", import.meta.url).href;`,
    },
    plugins: [
      phpWasmIcuDataPlugin,
      stripUnusedPhpVersions(dropVersions),
      phpWasmUrlToImport,
    ],
    loader: {
      ".wasm": "file",
      ".so": "file",
      ".dat": "file",
    },
    // Node.js built-ins referenced by Emscripten-generated code (conditional,
    // never executed in browser). Mark them as external to avoid resolution errors.
    external: [
      "worker_threads",
      "events",
      "fs",
      "path",
      "crypto",
      "os",
      "url",
      "child_process",
      "net",
      "tls",
      "http",
      "https",
      "stream",
      "zlib",
      "util",
      "assert",
      "buffer",
    ],
    define: {
      "process.env.NODE_ENV": '"production"',
    },
  });

  // Bundle the Service Worker as a classic (IIFE) script: Firefox < 147 cannot
  // run module Service Workers. It must stay at the site root, because a Service
  // Worker's maximum scope is its own directory and it controls "./".
  await build({
    absWorkingDir: repoDir,
    entryPoints: ["sw.js"],
    bundle: true,
    outfile: "sw.bundle.js",
    format: "iife",
    platform: "browser",
    target: "es2022",
    sourcemap: true,
  });

  // Fail the build instead of shipping a worker that 404s on its PHP binary
  // (e.g. if a php-wasm update changes how the loaders reference the .wasm and
  // phpWasmUrlToImport stops matching).
  const emitted = readdirSync(resolvePath(repoDir, "dist"));
  const missingWasm = keepVersions.filter(
    (v) =>
      !emitted.some(
        (f) =>
          f.startsWith(`php_${v.replace("-", "_")}-`) && f.endsWith(".wasm"),
      ),
  );
  if (missingWasm.length > 0) {
    throw new Error(
      `No .wasm emitted for PHP ${missingWasm.join(", ")}; check phpWasmUrlToImport against the installed @php-wasm/web-* loaders`,
    );
  }

  // The cache version lives in src/generated/build-version.js, written by
  // scripts/write-build-version.mjs (`npm run build:version`). It used to be a
  // content hash of this bundle, which could not tell two builds of the same
  // source apart; it is now the deployment Build ID.
  // See docs/development.md ("The Build ID").
  console.log(
    `Built dist/php-worker.bundle.js (bundled PHP runtimes: ${keepVersions.join(", ") || "none"})`,
  );
  return keepVersions;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await buildWorkers();
}
