import { execFileSync } from "node:child_process";
import { cpSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

test.describe.configure({ timeout: 180_000 });

const app = (page) =>
  page.frameLocator("#site-frame").frameLocator("#remote-frame");

async function openConsole(page) {
  // The buttons work once the shell has started, not when they are painted.
  await expect(page.locator("#runtime-id-value")).not.toHaveText("-");
  await page.locator("#console-toggle-button").click();
  await expect(page.locator("#console-input")).toBeEnabled({
    timeout: 120_000,
  });
}

// Type a command and return the locator of its finished result.
async function run(page, command) {
  const count = await page.locator(".console__entry").count();
  await page.locator("#console-input").fill(command);
  await page.locator("#console-input").press("Enter");
  const entry = page.locator(".console__entry").nth(count);
  await expect(entry.locator(".console__status")).not.toHaveText("running…");
  return entry;
}

test("runs occ against the open site and keeps what it changes", async ({
  page,
}) => {
  await page.goto("/");
  await openConsole(page);

  const status = await run(page, "occ status");
  await expect(status.locator(".console__status")).toContainText("exit 0");
  await expect(status.locator("pre")).toContainText("installed: true");
  // Not the notice about PCNTL that occ prints without --no-warnings.
  await expect(status).not.toContainText("PCNTL");

  // The arguments reach occ as they were typed.
  const password = "a $b {${print(1)}} 'c'";
  await run(page, `config:app:set core console --value "${password}"`);
  await expect(
    (await run(page, "config:app:get core console")).locator("pre"),
  ).toHaveText(password);

  await expect(
    await run(page, "OC_PASS='Sup3r $ecret' user:add --password-from-env ana"),
  ).toContainText('The account "ana" was created successfully');
  // A command that needs an answer fails instead of waiting for it.
  await expect(await run(page, "user:add bob")).toHaveClass(/is-error/);
  await expect(await run(page, "app:install calendar")).toContainText(
    "not run",
  );

  await expect(app(page).getByText("Documents").first()).toBeVisible();
  const added = await run(page, 'files:mkdir "admin/files/Console test"');
  await expect(added).toContainText("The page above was reloaded.");
  const folder = app(page).getByText("Console test").first();
  await expect(folder).toBeVisible();

  // The page stays in the folder that Files opened without loading.
  await folder.click();
  await expect(app(page).getByText("Documents")).toHaveCount(0);
  await run(page, 'files:mkdir "admin/files/Console test/Inside"');
  await expect(app(page).getByText("Inside").first()).toBeVisible();
  await expect(app(page).getByText("Documents")).toHaveCount(0);

  const inside = '"admin/files/Console test/Inside"';
  await expect(await run(page, `files:delete ${inside}`)).toContainText(
    "Add --force",
  );
  await run(page, `files:delete --force ${inside}`);
  await expect(app(page).getByText("Inside")).toHaveCount(0);

  // Wait past the debounced journal flush, as the other persistence tests do.
  await page.waitForTimeout(2500);
  await page.reload({ waitUntil: "commit" });
  await openConsole(page);
  await expect(folder).toBeVisible();
  // Commands and output live in memory only.
  await expect(page.locator(".console__entry")).toHaveCount(0);
  await expect((await run(page, "user:list")).locator("pre")).toContainText(
    "ana: ana",
  );
});

test("suggests the commands of the site, and survives maintenance mode", async ({
  page,
}) => {
  await page.goto("/");
  await openConsole(page);
  const suggestions = page.locator(".console__suggestion");
  await page.locator("#console-input").pressSequentially("activity:");
  await expect(suggestions.first()).toContainText("activity:send-mails");
  await expect(suggestions.first()).toContainText("not available here");

  // A disabled app takes its commands with it.
  await run(page, "app:disable activity");
  await page.locator("#console-input").fill("");
  await expect(async () => {
    await page.locator("#console-input").fill("activity");
    await expect(suggestions).toHaveCount(0, { timeout: 500 });
  }).toPass();

  await run(page, "maintenance:mode --on");
  await page.waitForTimeout(2500);
  await page.reload({ waitUntil: "commit" });
  await openConsole(page);
  await expect(await run(page, "maintenance:mode --off")).toContainText(
    "Maintenance mode disabled",
  );
  await expect(app(page).getByText("Documents").first()).toBeVisible();
});

test("leaves room for the site and works next to the side panel", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 500 });
  await page.goto("/");
  await openConsole(page);
  const height = async (selector) =>
    (await page.locator(selector).boundingBox()).height;
  expect(await height("#site-frame")).toBeGreaterThan(150);
  await page.locator("#console-expand").click();
  expect(await height("#site-frame")).toBeGreaterThan(120);
  expect(await height("#console")).toBeCloseTo((500 - 54) * 0.7, 0);

  await page.locator("#panel-toggle-button").click();
  await page.locator("#logs-tab").click();
  await expect(page.locator("#log-panel")).toBeVisible();
  await expect(page.locator("#console-input")).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#panel-toggle-button").click();
  await expect(page.locator("#console")).toBeHidden();
  await page.locator("#console-toggle-button").click();
  expect(await page.locator("#console").boundingBox()).toEqual({
    x: 0,
    y: 54,
    width: 390,
    height: 790,
  });
});

test("runs the commands of an app of the blueprint", async ({
  page,
  baseURL,
}, info) => {
  // One directory for each worker: two of them must not write the same ZIP.
  const build = `dist/e2e/console-${info.project.name}-${info.workerIndex}`;
  const repoPath = (path) =>
    fileURLToPath(new URL(`../../${path}`, import.meta.url));
  rmSync(repoPath(build), { recursive: true, force: true });
  cpSync(
    repoPath("tests/e2e/fixtures/consoleprobe"),
    repoPath(`${build}/consoleprobe`),
    { recursive: true },
  );
  execFileSync("zip", ["-qr", "consoleprobe.zip", "consoleprobe"], {
    cwd: repoPath(build),
  });
  const url = new URL(`${build}/consoleprobe.zip`, baseURL).href;
  const steps = [{ step: "installApp", appId: "consoleprobe", url }];
  const payload = Buffer.from(JSON.stringify({ steps })).toString("base64url");
  await page.goto(`/?blueprint=${payload}`);
  await openConsole(page);

  await page.locator("#console-input").pressSequentially("probe:");
  await expect(page.locator(".console__suggestion").first()).toContainText(
    "app command, not checked",
  );
  const hello = await run(page, "probe:hello 'a $b'");
  await expect(hello.locator(".console__status")).toContainText("exit 0");
  await expect(hello.locator("pre")).toHaveText("Hello, a $b");
  await expect((await run(page, "probe:attribute")).locator("pre")).toHaveText(
    "From an attribute",
  );
  // An abbreviation and an unchecked command of Nextcloud still do not run.
  for (const command of ["probe:hel x", "db:add-missing-columns"]) {
    await expect(await run(page, command)).toContainText("not run");
  }
  await run(page, "app:disable consoleprobe");
  await expect(await run(page, "probe:hello x")).toContainText("not run");
});
