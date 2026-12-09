# Mutation testing

Status: **Proposed** (decision record). Mutation testing is an opt-in developer
workflow; it is not part of CI.

## Why line coverage is not enough

`make coverage` reports 99.7 % statements and 96.6 % branches, but coverage only
proves that a line ran, not that a test checked the result. The same suite can
execute the whole blueprint engine and still accept a wrong occ argument, an
empty cache policy, or a persistence prefix that is off by one character.

Mutation testing makes small semantic changes to the production code (negate a
condition, remove a call, change a string or operator) and reruns the tests. A
change no test notices is a *surviving mutant*: behaviour the suite executes but
never checks.

## Decision

Adopt StrykerJS with its TAP test runner, in incremental mode, as a local
command:

- `npm run test:mutation`
- `make test-mutation`

Keep `node:test`/`node:assert/strict` and the existing tests; Stryker runs the
same files unchanged. Do not introduce a second test framework.

### Why StrykerJS and the TAP runner

- StrykerJS is the maintained JavaScript mutation-testing framework with an
  incremental mode and HTML/JSON reports.
- `@stryker-mutator/tap-runner` runs any process that prints TAP, including
  `node --test`, so `tests/*.test.mjs` need no porting.
- The repository already uses `node:test`, `c8` and Playwright. Migrating to
  Jest or Vitest only to get finer mutation reporting would be a larger change
  than the pilot.

### Configuration

`stryker.config.json`:

- mutates the files listed below;
- discovers tests with `tests/*.test.mjs`;
- writes clear-text, progress, HTML and JSON reports under `reports/mutation/`;
- keeps incremental state in `reports/mutation/stryker-incremental.json`;
- uses `.stryker-tmp/` for sandboxes;
- uses informational thresholds of 80 % (high) and 60 % (low) and
  `thresholds.break: null`, so no run fails because of a score.

`src/generated/build-version.js` is generated and git-ignored, but the tests and
several modules import it. `make test-mutation` and `npm run test:mutation` run
`npm run build:version` first, so the file exists on disk before Stryker copies
the project into its sandbox. It is copied but not mutated (it is not in
`mutate`).

Run reports and sandboxes are git-ignored. Do not commit them.

### Scope

Mutated files:

```text
src/shared/**/*.js
src/runtime/blueprint-steps.js
src/runtime/blueprint-step-utils.js
src/runtime/install-script.js
src/runtime/autologin-script.js
src/runtime/share-script.js
src/runtime/fs-persistence.js
src/runtime/crash-recovery.js
src/runtime/php-compat.js
src/runtime/manifest.js
src/runtime/bootstrap-paths.js
src/shell/blueprint-editor-core.js
sw.js
php-worker.js
```

This covers the pure shared helpers, the blueprint/occ/PHP generators, the
persistence and crash-recovery invariants, and the two request entry points.

Deliberately excluded:

- `src/runtime/bootstrap.js`: boot orchestration that mostly composes the
  modules above with PHP and the VFS; its unit tests continue to run normally.
- DOM-heavy shell orchestration (`src/shell/main.js`,
  `src/shell/blueprint-editor.js`), the remote host (`src/remote/main.js`) and
  the sandboxed runtime wrapper.
- Generated worker bundles (`sw.bundle.js`, `dist/`), downloaded Nextcloud core
  (`assets/nextcloud/`, `assets/manifests/`), vendored code (`vendor/`),
  coverage and report output, caches and installed agent skills.
- Browser E2E tests: mutation testing targets the Node unit suite only.

Excluding a file from `mutate` does not remove its tests; `make test` still runs
everything.

### Incremental runs

The first full run evaluates every mutant. Later runs compare source and test
files with the incremental report and reuse results for unchanged code, so an
immediate second run costs seconds instead of minutes. Delete
`reports/mutation/stryker-incremental.json` (or pass `--force`) to force a full
re-run. Re-run a phase from scratch when changing the Stryker configuration or
when results look inconsistent.

### Interpreting survivors

Read the HTML report per file; do not chase the score. Classify each survivor:

- **missing behavioural assertion** — add a focused test for the observable
  effect;
- **untested branch/edge case** — cover empty, null, invalid and boundary input;
- **security-sensitive gap** — prioritise escaping, scoping, persistence prefix
  matching, cache ownership and request replay;
- **equivalent mutant** — the change cannot alter behaviour (for example a
  redundant guard that a later check already enforces);
- **cosmetic** — progress/log wording, diagnostic text, or an incidental label;
- **tooling limitation** — the TAP runner treats a test file as one test and
  cannot detect static mutants.

Do not add tests that merely reproduce production logic, assert incidental
internals, or exist only to kill harmless strings. Do not add blanket
`// Stryker disable` comments or mutations exclusions to raise the score.

### Why there is no enforced threshold

The suite is not at 100 %, and some surviving mutants are equivalent or purely
diagnostic. A hard threshold would either fail on those or push contributors to
add low-value tests. The 80/60 thresholds are informational only. Revisit this
decision when a full run is routinely easy to interpret.

### Why it is not in CI

A full run currently takes about four minutes on the development laptop and
uses most CPU cores; incremental state is a local file. CI should stay focused
on tests, coverage, lint and E2E. If this becomes a scheduled job later, cache
the incremental file and keep it out of required checks.

### Known runner limitations

- A test is always a test file: the report names the file that killed a mutant,
  not the individual test.
- Each test file runs in its own process, so runs are slower than Jest/Vitest.
- Static mutants (executed only while a module loads) are not detected.
- Incremental reuse can hide a changed test if the source/test hashes are
  thought unchanged; `--force` or deleting the incremental file gives a clean
  measurement.

## Measured results

Environment: Node.js 26, 10-core macOS laptop, 9 Stryker workers. Initial
figures were measured when each phase entered the scope; final figures come from
one full run of the final scope (`npx stryker run`, 4 min 14 s).

| Module | Initial | Final |
| --- | ---: | ---: |
| `src/shared/blueprint.js` | 84.52 | 96.19 |
| `src/shared/config.js` | 91.38 | 100.00 |
| `src/shared/monitoring.js` | 78.77 | 90.75 |
| `src/shared/nextcloud-versions.js` | 75.61 | 100.00 |
| `src/shared/paths.js` | 83.02 | 89.62 |
| `src/shared/protocol.js` | 100.00 | 100.00 |
| `src/shared/sandboxed-iframes.js` | 97.37 | 97.37 |
| `src/shared/scope-ownership.js` | 94.44 | 100.00 |
| `src/shared/service-worker-support.js` | 91.89 | 91.89 |
| `src/shared/storage.js` | 96.15 | 100.00 |
| `src/shared/sw-asset-cache.js` | 87.72 | 96.49 |
| `src/runtime/blueprint-steps.js` | 84.04 | 87.57 |
| `src/runtime/blueprint-step-utils.js` | 73.83 | 87.50 |
| `src/runtime/install-script.js` | 90.57 | 98.11 |
| `src/runtime/autologin-script.js` | 88.89 | 88.89 |
| `src/runtime/share-script.js` | 80.00 | 97.50 |
| `src/shell/blueprint-editor-core.js` | 86.92 | 95.38 |
| `src/runtime/fs-persistence.js` | 82.42 | 89.45 |
| `src/runtime/crash-recovery.js` | 80.91 | 88.18 |
| `src/runtime/php-compat.js` | 84.47 | 94.82 |
| `src/runtime/manifest.js` | 100.00 | 100.00 |
| `src/runtime/bootstrap-paths.js` | 88.89 | 100.00 |
| `sw.js` | 81.66 | 85.33 |
| `php-worker.js` | 87.77 | 90.83 |

`sw.js`'s initial figure was measured after the HTML-entity fix and its
regression test were added; the fix was developed before the Phase C
strengthening pass.

Phase aggregates over the final scope (covered score excludes no-coverage
mutants, matching Stryker's covered score):

| Phase | Mutants | Killed | Timeout | Survived | No coverage | Covered score |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A: shared + blueprint | 2,156 | 1,980 | 7 | 162 | 7 | 92.46 |
| B: persistence + runtime | 1,040 | 931 | 14 | 86 | 9 | 91.66 |
| C: `sw.js` + `php-worker.js` | 954 | 825 | 7 | 112 | 10 | 88.14 |
| **Total** | **4,150** | **3,736** | **28** | **360** | **26** | **91.27** |

Overall mutation score including no-coverage mutants: 90.70 %. Instrumentation
and runtime errors: 0. Tests: 849 passing. Coverage: 99.77 % statements,
96.59 % branches.

The immediate unchanged incremental run took 14 s and reused all 4,150 results.

### Remaining survivors

Most remaining survivors fall into three groups and were left in place on
purpose:

- log/progress text in `blueprint-steps.js` and `php-worker.js` (cosmetic);
- redundant defence-in-depth guards in `sw.js` (for example an early `#`/scheme
  check whose outcome the later same-origin `URL` check already enforces);
- IndexedDB plumbing in `fs-persistence.js` whose failure modes the in-memory
  double cannot distinguish, plus unreachable defensive fallbacks.

Real gaps found and fixed are listed below.

## Behavioural gaps found and fixed

- Blueprint input was not asserted to be trimmed for user/group/app names;
  missing anchoring tests let `bob/files` and `prefix/bob/files` be conflated.
- `parseJsonFromPhpOutput` selected the last brace pair without testing a
  prefixed object or trailing text.
- `resolveWriteFileTarget`/`resolveSharePath` reserved roots and absolute VFS
  prefixes were not pinned, and exact byte boundaries in persistence/recovery
  were untested.
- Journal prefix matching now asserts exact directories, descendants, sibling
  prefixes (`/data-old`, `/database`) and rename destinations.
- Cache policy now asserts `.php` without a trailing slash, `max-age=0`,
  `x-max-age`, `max-age=foo`, missing content types and PATH_INFO extensions.
- Service-worker tests now cover every shell prefix, referrer-less requests,
  one bridge per scope, body dropping for GET/HEAD, `data-*-url` attributes and
  CSP nonce fallbacks.
- PHP worker tests now cover the restart boundary at exactly the minimum request
  count, explicit `opcache=0` overrides, GET bodies, progress text and error-page
  headers.

## Production bug fixed

`sw.js`'s `decodeHtmlAttributeEntities()` did not decode `&lt;`/`&gt;` and
decoded `&amp;` before the other named entities. HTML emitted by
`htmlspecialchars()` was therefore re-encoded as `&amp;lt;`, and text like
`&amp;quot;` was decoded twice into a real quote (attribute-injection risk).

The fix decodes every named or numeric entity in a single regular-expression
pass, rejects out-of-range code points without throwing, and keeps the existing
HTML re-encoding. Regression tests cover `&lt;`/`&gt;`, `&amp;lt;`,
`&amp;quot;`, numeric decimal/hex entities, the `0x10FFFF` boundary and
out-of-range input.

## Follow-up work

- Decide whether to add `src/runtime/bootstrap.js` and the remaining pure
  runtime helpers to the scope.
- Consider a scheduled (not required) mutation job with a cached incremental
  file.
- Revisit the tap runner if per-test attribution becomes necessary.
