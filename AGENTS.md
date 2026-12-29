# AGENTS.md — Nextcloud Playground

Read only the guidance relevant to the task. Keep repository-wide constraints here;
put domain details in the existing skills and documentation. If a guide disagrees
with the implementation, verify the current code before restoring old behavior.

## Working conventions

- Branch names must be English and start with `feature/` or `hotfix/`; rename
  nonconforming branches before pushing or opening a PR. Never use `codex/`.
- For library/API/CLI questions, resolve the library in Context7 and query current
  documentation. General code review and business-logic refactoring do not need it.
- Complete requested edits and relevant local verification without asking between
  routine steps. Report what was checked and any blocker.
- Keep ESM and the existing path helpers: URL paths and POSIX filesystem paths
  are different. Do not add framework dependencies without an explicit requirement.

## Runtime and build map

Nextcloud runs in browser PHP WASM:
`index.html` → `src/shell/main.js` → `remote.html` → `src/remote/main.js` →
`sw.js` → bundled `php-worker.js` → `src/runtime/php-loader.js` →
`php-compat.js` → `bootstrap.js`.

Core streams from `tar.zst` into `/www/nextcloud` through `src/runtime/vfs.js`
and `lib/streaming-tar-extract.js`; the old ZIP core path has no fallback. ZIPs
remain relevant to app installation. See [bundle design](docs/streaming-tar-zst-core-bundle.md)
when changing archive layout or extraction.

| Task | Command |
|------|---------|
| Prepare runtime/worker assets | `make prepare` |
| Build selected release | `make bundle` (`NC_MAJOR`, `NC_RELEASE`) |
| Build supported releases | `make bundle-all` |
| Serve existing assets | `make serve` (port 8085) |
| Build and serve | `make up` |
| Mutation tests (slow, incremental) | `make test-mutation` |

Building needs Node >= 22.15 for native zstd, npm, and the tools listed in
[development](docs/development.md). Nextcloud release tarballs already contain
`3rdparty/` and compiled `dist/`; do not run Composer/npm inside the downloaded
core. Versions/defaults live in `src/shared/nextcloud-versions.js`, not this guide.
Generated output is under `assets/nextcloud/`, `assets/manifests/`, and `dist/`.

`scripts/zip-proxy-worker.js` mirrors `scripts/github-proxy-worker.js` from
`ateeducacion/moodle-playground`. Edit it there and re-sync; do not diverge here.

## Nextcloud invariants

- `PHP_SAPI` is `wasm`. Run occ through the shebang-free `console.php` wrapper
  (`buildOccScript`), with `REQUEST_URI` unset; requiring `occ` emits its shebang
  and breaks `strict_types`. Keep web requests distinguishable from CLI requests.
- The posix polyfill must load before Nextcloud code. Browser prepend path:
  `/internal/shared/auto_prepend_file.php`. The browser loader requests `intl`.
- Preserve the WASM-specific CLI/config-lock/owner-check patches, failed-font
  fallback and argon2-free hasher in `scripts/apply-wasm-patches.sh`. Check the
  script for exact gates: the avatar fallback is guarded by a failed
  `imagettfbbox`, not by SAPI.
- No native subprocesses, real cron, Redis/APCu, or external preview binaries are
  available. Keep the existing safe configuration and spawn-handler behavior.
- `nextcloud-fs-journal:<scope>` journals `/persist`, `/www/nextcloud/config`, and
  `/www/nextcloud/data`; the DB is `data/owncloud.db`. Do not reduce persistence to
  `/persist` alone. See `bootstrap-paths.js` and `fs-persistence.js`.
- OPcache bytecode (`/internal/shared/opcache`) is not persisted: the core is
  re-extracted with fresh mtimes every boot, so a journaled cache never validated.
  Boots delete the retired `nextcloud-opcache:*` stores. OPcache is on by default
  (the runtime reports the `uwsgi` SAPI); `?opcache=0` or the Info panel's OPcache
  checkbox (reloads only the runtime iframe) switches back to the inert `wasm`
  SAPI; see docs/KNOWN-ISSUES.md#opcache.
- Install reuse depends on installed config and matching manifest state. On a
  reused install, blueprint steps run only for the session and volatile code
  (`login`, `installApp`, `writeFile`/`unzip` outside the journal; see
  `runsOnReload`). Failed `installApp` steps prevent caching a fresh install as
  complete. Preserve that retry behavior in `bootstrap.js`.
- Blueprint normalization is already Nextcloud-specific (`admin`, `apps`, `steps`),
  not a pending FacturaScripts migration. Keep [blueprint docs](docs/blueprint-json.md),
  schema, `src/shared/blueprint.js`, and `src/runtime/blueprint-steps.js` aligned.
- Never add AI attribution to commits or PRs.

Use [feasibility notes](docs/feasibility-spike.md) for historical patch rationale
and [known issues](docs/KNOWN-ISSUES.md) for limitations. The Node/NODEFS spike does
not establish browser memory behavior; verify current MEMFS extraction instead.

## Mutation testing

- `make test-mutation` / `npm run test:mutation` run StrykerJS with the TAP
  runner over `tests/*.test.mjs`; configuration and scope live in
  `stryker.config.json`, reports in `reports/mutation/`, and the decision record
  in [mutation testing](docs/mutation-testing.md).
- The command generates `src/generated/build-version.js` first because the tests
  import it; Stryker copies it into the sandbox but does not mutate it.
- Mutation testing is opt-in and not part of CI. Never add a score threshold,
  blanket exclusions or tests written only to kill cosmetic mutants. Triage
  survivors per module and prefer strengthening existing tests.

## Shared runtime constraints

- The shell's `#site-frame` hosts `remote.html`, which hosts `#remote-frame` for
  `/playground/<scope>/<runtime>/...`. Preserve root and subpath hosting, scoped
  redirects, query strings, and HTML-escaped links/forms when changing routing.
- PHP state and PDO connections reset per execution. SQLite must remain a file in
  MEMFS, never `:memory:`. Preserve the core/mutable separation; do not copy the
  entire core into persistent storage on boot.
- Mutable data is journaled to IndexedDB and restored for reloads. Scope normally
  comes from `sessionStorage`; new tabs normally get a new environment. A Web Lock
  allows one active tab per scope: a duplicated tab or repeated `?scope=` reports a
  conflict, and a missing Web Locks API fails closed. Closing a tab does not
  guarantee deletion of the underlying IndexedDB database.
- A different blueprint source or Reset Playground forces a clean boot; reloading
  the same blueprint retains the journal. Keep journaling active after clearing it.
  Source identity is defined in `src/shared/paths.js` and handled by the shell.
- Normalize journal operations before hydration to avoid copying every repeated
  SQLite write. A flush saves only the files that changed, and of an SQLite
  database only the 64 KB blocks that changed: never rewrite the whole store.
  Keep recovery checkpoints coherent; replay only safe GET/HEAD requests after a
  crash, with restart-loop guards intact.
  Reset `forceCleanBoot` after a clean
  boot, or crash recovery wipes the data.
- Worker and Service Worker changes, including their runtime/blueprint imports,
  require `npm run build-worker`. Clear Service Worker caches before manual
  verification; Reset Playground and `?clean=1` clear data, not stale code bundles.
- Keep the classic Service Worker bundle at the app root so its scope covers the
  application. Generated assets and bundles must not be hand-edited unless the
  task specifically concerns build output.

## Verification and debugging

Use `package.json`, `Makefile`, and `playwright.config.mjs` for current commands
and runner settings. `make test` runs Node unit tests; `make lint` checks code;
`make format` applies formatting; `npm run test:e2e` runs browser tests.
Run checks appropriate to the changed behavior. Documentation-only edits need
link/frontmatter checks; they do not require rebuilding PHP or running every E2E.

Run one unit file with `make build-version && node --test tests/<name>.test.mjs`;
`npm test` alone does not generate the ignored `src/generated/build-version.js`.
CI also runs `mkdocs build --strict`, so broken links in `docs/` fail the build.

For runtime changes, verify clean boot, reload, and the affected UI flow. Reuse the
existing specs in `tests/e2e/`: an enabled `#address-input` is a shell readiness gate,
not proof that application content rendered. Check content in the nested
`#remote-frame` when that is the behavior under test. Default credentials and
runtime choices are in `playground.config.json`.

Do not run sibling playground tests against a shared port: `reuseExistingServer`
can connect tests to the wrong app. For an isolated external server use its own
`PORT`, `PLAYWRIGHT_BASE_URL`, and `PLAYWRIGHT_EXTERNAL_SERVER=1`.

## Skills

Load a skill when the task needs its guidance; apply only relevant checks.

| Skill | Use for |
|-------|---------|
| [nextcloud-internals](.agents/skills/nextcloud-internals/SKILL.md) | Application-specific PHP, install, plugins/addons, and provisioning |
| [wp-playground-php-wasm](.agents/skills/wp-playground-php-wasm/SKILL.md) | PHP lifecycle, ini, prepend, networking |
| [wasm-browser-runtime](.agents/skills/wasm-browser-runtime/SKILL.md) | MEMFS, extraction, journal/recovery, SW routing |
| [blueprint-provisioning](.agents/skills/blueprint-provisioning/SKILL.md) | Nextcloud blueprint normalization and steps |
| [unit-testing](.agents/skills/unit-testing/SKILL.md) | Node unit tests |
| [e2e-playwright](.agents/skills/e2e-playwright/SKILL.md) | Playwright test authoring and debugging |
| [github-actions-hardening](.agents/skills/github-actions-hardening/SKILL.md) | Writing or reviewing .github/workflows/*.yml |
| [playwright-cli](.agents/skills/playwright-cli/SKILL.md) | Terminal-driven browser exploration |

### Skill maintenance

Installed skills live in `.agents/skills/`; `.claude/skills/` contains symlinks to
those directories. Keep one copy. `gh skills` is an alias of `gh skill`.

```bash
gh skill list --scope project
gh skill update --dir .agents/skills --dry-run
```

The two vendored skills are `github-actions-hardening` (github/awesome-copilot)
and `playwright-cli` (microsoft/playwright-cli). Keep their contents and `metadata.github-*` provenance
verbatim. Fix upstream and reinstall; do not edit the local copies. Domain skills
remain local and have no GitHub provenance.

The four technical skills (`wp-playground-php-wasm`, `wasm-browser-runtime`,
`e2e-playwright`, `unit-testing`) are shared from `ateeducacion/moodle-playground`
and installed with `gh skills`. Keep their installed content/provenance unchanged;
fix the source in Moodle, merge it, then update here through the normal PR flow.
Application-specific guidance belongs in [runtime references](.agents/references/php-wasm-runtime.md)
and [testing references](.agents/references/playground-testing.md), outside the
installed folders so updates cannot overwrite it. Domain/blueprint skills stay local.

To install or refresh a shared skill from the merged source, use its exact path:

```bash
gh skills install ateeducacion/moodle-playground .agents/skills/wp-playground-php-wasm --agent github-copilot --force
```

Use the corresponding path for each of the other three skills; do not install all
Moodle skills. Keep matching `.claude/skills/` symlinks to the installed directories.

`.github/workflows/update-agent-skills.yml` opens weekly update PRs. Review prompt
diffs as behavior changes. Scope manual updates to `.agents/skills` so unrelated
user skills are untouched. Keep in-house descriptions short and task-specific;
link to conditional details instead of copying manuals or volatile inventories.

Repository conventions override vendored guidance. For GitHub Actions,
first-party `actions/*` stay on major tags maintained by Dependabot; third-party
actions use commit SHAs with version comments. Apply requested hardening edits.
Use the CLI skill for terminal browser exploration, not its plan/generate flow
for test authoring. Do not install WordPress Blueprint skills: shared step names
hide incompatible schemas; this project's schema and blueprint docs are authoritative.

Exceptions in the skill-update workflow: `peter-evans/create-pull-request` stays on
`@v8`; `erseco/update-agent-skills` is pinned to a reviewed commit SHA (#189).
