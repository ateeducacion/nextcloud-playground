# occ console

The **Console** button of the toolbar (or Ctrl + backtick) opens a console below
the site. It runs [`occ`](https://docs.nextcloud.com/server/latest/admin_manual/occ_command.html),
the command line of Nextcloud, against the instance that is open in the tab.

```text
status
app:list
group:add teachers
group:adduser teachers admin
OC_PASS='a password' occ user:add --password-from-env ana
```

- `list` shows all commands, and `help user:add` the arguments of one. A leading
  `occ` or `php occ` is optional.
- Enter runs, Tab completes the suggestion, the arrows move through the
  suggestions or the history, and Escape closes the suggestions.
- Ctrl + backtick works while the focus is outside the page of the site.
- After a command marked "changes the site" exits with 0, the page of the site is
  reloaded.
- There is no shell: quotes and backslash work, but `|`, `;`, `>` and `$()` are
  plain text. `OC_PASS` is the only variable that can be set.
- The history and the output are kept in memory only, and a reload deletes them.

## Limits

- `occ` cannot ask questions here. `files:delete` needs `--force`, and so do
  `files:copy` and `files:move` to overwrite a file. `config:app:set` changes the
  type of a value without asking, and other commands that need an answer fail.
- The output is cut after 200,000 characters, and `files:get` only shows text.
- A running command cannot be cancelled, and pages wait until it ends.
- Some commands do not run, and say why. The rest of the commands that come with
  Nextcloud have not been checked, and do not run either.
- **The commands of the apps of the blueprint run**, marked as "not checked": they can
  fail in the browser, and one that does not end blocks the pages until you reload.
  They have to be in the `<commands>` of `appinfo/info.xml`. Those that an app
  registers in the older `appinfo/register_command.php` do not run.
- `app:enable` only works with the apps of the bundle or of the blueprint.

## How it works

| Part | File |
| --- | --- |
| Interface | `src/shell/occ-console.js`, `src/styles/console.css` |
| Which commands run, and the parser of the typed line | `src/shared/occ-commands.js` |
| Queue and result | `runOcc()` in `php-worker.js` |
| Which commands belong to an app | `src/runtime/app-commands-script.js` |
| The PHP that starts `occ` | `buildOccScript()` in `src/runtime/install-script.js` |

The shell sends `run-occ` with an ID through `remote.html` to the PHP worker, which
answers on the shell channel with `occ-result`. The worker enforces the policy,
waits for its turn in the request queue, and runs `occ` in the PHP runtime of the
site, as the blueprint steps do.

The console comes from the one of
[Omeka S Playground](https://github.com/ateeducacion/omeka-s-playground/pull/323),
with these differences:

- **No isolated runtime and no copy of the data.** `occ` already runs with
  `php.run()`, and user files can be large. A command takes about 0.15 s. As on a
  real server, a command that fails halfway keeps what it had already done.
- **The suggestions come from `occ list --format=json`**, when the console opens and
  after `app:enable` or `app:disable`. They fit the version and the enabled apps.
- If a command crashes PHP, the worker starts a new runtime with the last saved
  data, as it does for a page.

### Allow another command

Run it once in the versions that have it, check that it does not write outside
`config/` and `data/`, wait for input or run forever, and add its name to
`READ_COMMANDS` or `WRITE_COMMANDS`.

### Tests

```bash
node --test tests/occ-commands.test.mjs tests/occ-console.test.mjs \
  tests/cov-worker-occ.test.mjs
npx playwright test tests/e2e/console.spec.mjs
```
