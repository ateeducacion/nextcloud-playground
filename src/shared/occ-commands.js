/**
 * What the console may do with each occ command. occ itself lists the commands
 * of the running site for the suggestions, and this policy decides which ones
 * run: the PHP worker enforces it. See docs/console.md.
 */

// They only read, so the page of the site is not reloaded after them.
const READ_COMMANDS = new Set([
  "app:getpath",
  "app:list",
  "background-job:list",
  "check",
  "config:app:get",
  "config:list",
  "config:system:get",
  "dav:list-addressbooks",
  "dav:list-calendar-shares",
  "dav:list-calendars",
  "db:info",
  "encryption:status",
  "files:get",
  "files:list",
  "group:info",
  "group:list",
  "help",
  "info:file",
  "info:file:space",
  "info:storages",
  "list",
  "security:bruteforce:attempts",
  "security:certificates",
  "share:list",
  "status",
  "tag:list",
  "twofactorauth:state",
  "user:auth-tokens:list",
  "user:info",
  "user:lastseen",
  "user:list",
  "user:report",
  "webhook_listeners:list",
  "workflows:list",
]);

const WRITE_COMMANDS = new Set([
  "app:disable",
  "app:enable",
  "background-job:execute",
  "config:app:delete",
  "config:app:set",
  "config:system:delete",
  "config:system:set",
  "dav:create-addressbook",
  "dav:create-calendar",
  "dav:delete-calendar",
  "dav:move-calendar",
  "dav:sync-birthday-calendar",
  "dav:sync-system-addressbook",
  "files:cleanup",
  "files:copy",
  "files:delete",
  "files:mkdir",
  "files:move",
  "files:scan",
  "files:scan-app-data",
  "files:touch",
  "files:transfer-ownership",
  "group:add",
  "group:adduser",
  "group:delete",
  "group:removeuser",
  "log:file",
  "log:manage",
  "maintenance:mode",
  "maintenance:repair",
  "notification:delete",
  "notification:generate",
  "security:bruteforce:reset",
  "tag:add",
  "tag:delete",
  "tag:edit",
  "tag:files:add",
  "tag:files:delete",
  "theming:config",
  "trashbin:cleanup",
  "trashbin:expire",
  "trashbin:restore",
  "trashbin:size",
  "twofactorauth:disable",
  "twofactorauth:enable",
  "twofactorauth:enforce",
  "user:add",
  "user:auth-tokens:add",
  "user:auth-tokens:delete",
  "user:clear-avatar-cache",
  "user:delete",
  "user:disable",
  "user:enable",
  "user:profile",
  "user:resetpassword",
  "user:setting",
  "versions:cleanup",
  "versions:expire",
]);

const APP_FILES =
  "changes the folder of the apps, which is not saved: a reload would undo it. Add apps with the installApp step of a blueprint.";
const INPUT =
  "reads a file or the standard input, and the console has neither.";
const BLOCKED_COMMANDS = new Map([
  ["app:install", APP_FILES],
  ["app:remove", APP_FILES],
  ["app:update", APP_FILES],
  [
    "background-job:worker",
    "does not end, and no page would load meanwhile. Use background-job:execute.",
  ],
  ["config:import", INPUT],
  [
    "db:convert-type",
    "needs a database server, and the Playground only has SQLite.",
  ],
  ["files:put", INPUT],
  [
    "integrity:check-core",
    "would always fail: the Playground adapts the core to run in the browser.",
  ],
  ["security:certificates:import", INPUT],
  [
    "upgrade",
    "is not needed. Choose another version in the side panel to start a new site.",
  ],
]);
const UNLISTED =
  "is not a command of occ, or has not been checked in the Playground. Type list to see the commands of this site.";

// After the name of the command, so that they stay options if the user types
// "--". The first one silences the notice about the missing PCNTL extension.
const FIXED_OPTIONS = ["--no-warnings", "--no-ansi", "--no-interaction"];

/**
 * Turn a typed line into a command to run or an answer that needs no PHP:
 * `{ access, argv, env }` or `{ result: { stderr, exitCode: null, blocked } }`.
 *
 * With the access "app", the name is not in this policy: it only runs if it
 * belongs to an app of the blueprint, which the PHP worker has to check.
 */
export function resolveOccCommand(line) {
  let args;
  try {
    args = parseCommandLine(line);
  } catch (error) {
    return { result: { stderr: error.message, exitCode: null } };
  }

  // user:add and user:resetpassword only take a password from this variable,
  // written as in a terminal: OC_PASS=secret occ user:add ...
  const env = {};
  if (args[0]?.startsWith("OC_PASS=")) {
    env.OC_PASS = args.shift().slice("OC_PASS=".length);
  }
  if (args[0] === "php") {
    args.shift();
  }
  if (args[0] === "occ" || args[0] === "./occ") {
    args.shift();
  }

  const [name = "list", ...rest] = args;
  const access = getOccCommandAccess(name);
  if (access === "blocked") {
    return { result: buildBlockedResult(name) };
  }
  if (name === "files:get" && hasOutputFile(rest)) {
    return {
      result: {
        stderr:
          "files:get only shows a file here. Use files:copy to make a copy.",
        exitCode: null,
        blocked: true,
      },
    };
  }
  if (name === "files:delete" && !hasFlag(rest, "force", "help")) {
    return {
      result: {
        stderr:
          "files:delete asks before it deletes, and the console cannot answer. Add --force to delete without the question.",
        exitCode: null,
        blocked: true,
      },
    };
  }
  return { access, argv: ["occ", name, ...FIXED_OPTIONS, ...rest], env };
}

/** The answer to a command that does not run. */
export function buildBlockedResult(name) {
  return {
    stderr: `${name} ${BLOCKED_COMMANDS.get(name) || UNLISTED}`,
    exitCode: null,
    blocked: true,
  };
}

/** The names that buildAppCommandsScript() prints. */
export function parseAppCommands(json) {
  try {
    return new Set(JSON.parse(json));
  } catch {
    return new Set();
  }
}

// A browser takes seconds to lay out more than this.
const MAX_OUTPUT = 200_000;

/** Change the result of a command into what the console can show. */
export function adaptOccResult(name, result) {
  const { stdout, stderr, exitCode } = result;
  const withNote = (note, rest) => ({
    ...result,
    stderr: [stderr.trimEnd(), note].filter(Boolean).join("\n"),
    ...rest,
  });
  const shown = stdout.slice(0, MAX_OUTPUT);
  // U+FFFD: bytes that are not UTF-8.
  if (name === "files:get" && /[\0\uFFFD]/u.test(shown)) {
    return withNote("This file is not text, so it is not shown here.", {
      stdout: "",
    });
  }
  if (shown.length < stdout.length) {
    return withNote(
      `Only the first ${MAX_OUTPUT} of ${stdout.length} characters are shown.`,
      { stdout: shown },
    );
  }
  // They ask before they overwrite, and without an answer they end in silence.
  if (
    (name === "files:copy" || name === "files:move") &&
    exitCode !== 0 &&
    !stderr.trim() &&
    /^(?:Warning|$)/u.test(stdout.trim())
  ) {
    return withNote(
      "Nothing was changed: the target already exists. Add --force to overwrite it.",
    );
  }
  return result;
}

/**
 * The commands in the answer of `occ list --format=json`, for the shell.
 * `appCommands` has the names of those of the apps of the blueprint.
 */
export function parseOccCommandList(json, appCommands = new Set()) {
  let commands;
  try {
    ({ commands } = JSON.parse(json));
  } catch {
    // Without suggestions the console still works.
    return [];
  }
  const order = { read: 0, write: 1, app: 2, blocked: 3 };
  return commands
    .filter(({ name }) => !/^(?:_|completion$)/u.test(name))
    .map(({ name, description }) => {
      const access = getOccCommandAccess(name);
      const runs = access !== "app" || appCommands.has(name);
      return { name, description, access: runs ? access : "blocked" };
    })
    .sort((a, b) => order[a.access] - order[b.access]);
}

// The second argument of files:get is a file of the server to write to, and
// "-" is the output. None of its options takes a value.
function hasOutputFile(args) {
  const end = args.indexOf("--");
  const isValue = (arg) => arg === "-" || !arg.startsWith("-");
  const values =
    end === -1
      ? args.filter(isValue)
      : [...args.slice(0, end).filter(isValue), ...args.slice(end + 1)];
  return values.length > 1 && values[1] !== "-";
}

// Whether an option is there: whole, abbreviated or as a letter, as in "-vf".
function hasFlag(args, ...names) {
  const end = args.indexOf("--");
  const options = end === -1 ? args : args.slice(0, end);
  return options.some((arg) =>
    names.some((name) =>
      arg.startsWith("--")
        ? arg.length > 2 && `--${name}`.startsWith(arg)
        : arg.startsWith("-") && arg.includes(name[0]),
    ),
  );
}

function getOccCommandAccess(name) {
  if (READ_COMMANDS.has(name)) {
    return "read";
  }
  if (WRITE_COMMANDS.has(name)) {
    return "write";
  }
  const isName = /^[\w.:-]+$/u.test(name) && !name.startsWith("-");
  return isName && !BLOCKED_COMMANDS.has(name) ? "app" : "blocked";
}

/**
 * Split a line at its spaces, with single quotes, double quotes and backslash
 * as in a shell. There is no shell: |, ;, > and $() are plain text.
 */
export function parseCommandLine(line) {
  const text = String(line);
  // PHP receives C strings: a NUL would cut an argument after it was checked.
  if (text.includes("\0")) {
    throw new Error("The command contains a character that is not allowed.");
  }

  const args = [];
  let current = null;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];
    if (quote) {
      if (char === quote) {
        quote = null;
      } else if (
        char === "\\" &&
        quote === '"' &&
        (next === '"' || next === "\\")
      ) {
        current += next;
        i += 1;
      } else {
        current += char;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
      current ??= "";
    } else if (/\s/u.test(char)) {
      if (current !== null) {
        args.push(current);
        current = null;
      }
    } else if (char === "\\" && next !== undefined) {
      current = (current ?? "") + next;
      i += 1;
    } else {
      current = (current ?? "") + char;
    }
  }
  if (quote) {
    throw new Error(`The command has a ${quote} that is not closed.`);
  }
  if (current !== null) {
    args.push(current);
  }
  return args;
}
