import assert from "node:assert/strict";
import { lstat, mkdtemp, readdir, rm, symlink, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const home = "https://notebook.google.com/";
const redirectHome = "https://notebooklm.google.com/";
const id = "11111111-2222-4333-8444-555555555555";
const otherId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const notebook = (origin, notebookId = id) => `${origin}notebook/${notebookId}`;

async function fixture(t) {
  const { launchGentleBrowser } = await import("../dist/gentle/browser.js");
  const scratch = await mkdtemp(join(tmpdir(), "gentle-browser-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const config = { profileRoot: join(scratch, "dedicated"), executablePath: join(scratch, "chromium") };
  let closeCount = 0;
  const events = [];
  const stub = {
    current: "about:blank",
    next: (url) => url,
    page: {
      url: () => stub.current,
      async goto(url, options) {
        events.push(["navigate", url, options]);
        stub.current = await stub.next(url);
      },
    },
    async launch(profile, options) {
      events.push(["launch", profile, options]);
      return {
        pages: () => [stub.page],
        async newPage() { assert.fail("unexpected extra page"); },
        async close() { closeCount++; },
      };
    },
  };
  return { scratch, config, launch: () => launchGentleBrowser(config, stub.launch), stub, events, closes: () => closeCount };
}

const ok = { status: "ok" };
const badTarget = { status: "untrusted_target" };
const go = (url) => ["navigate", url, { waitUntil: "domcontentloaded", timeout: 15000 }];
const badProfile = { code: "profile_unavailable", message: "Use a new or previously provisioned dedicated browser directory." };

test("only a provisioned isolated profile is passed to a visible sandboxed launch", async (t) => {
  const { config, launch, events, closes } = await fixture(t);
  const browser = await launch();
  const data = join(config.profileRoot, "browser");
  const args = ["launch", data, {
    executablePath: config.executablePath, headless: false, chromiumSandbox: true,
    timeout: 15000,
  }];
  assert.deepEqual(events, [args]);
  assert.equal((await lstat(config.profileRoot)).mode & 0o777, 0o700);
  assert.equal((await lstat(data)).mode & 0o777, 0o700);
  await browser.close();
  const restarted = await launch();
  assert.deepEqual(events, [args, args]);
  await restarted.close();
  assert.equal(closes(), 2);
});

test("existing or aliased directories are rejected without launching or changing their contents", async (t) => {
  const { scratch, config, launch, events } = await fixture(t);
  const existing = config.profileRoot;
  await mkdir(existing, { mode: 0o700 });
  await writeFile(join(existing, "synthetic-sentinel"), "fixture");
  await assert.rejects(launch(), badProfile);
  config.profileRoot = join(scratch, "alias");
  await symlink(existing, config.profileRoot);
  await assert.rejects(launch(), badProfile);
  config.profileRoot = join(config.profileRoot, "new");
  await assert.rejects(launch(), badProfile);
  assert.deepEqual(await readdir(existing), ["synthetic-sentinel"]);
  assert.deepEqual(events, []);
});

test("launch failures stay generic and are never retried with the sandbox disabled", async (t) => {
  const { config, stub } = await fixture(t);
  const { launchGentleBrowser } = await import("../dist/gentle/browser.js");
  let attempts = 0;
  await assert.rejects(launchGentleBrowser(config, async (...args) => {
    attempts++;
    assert.equal(args[1].chromiumSandbox, true);
    throw new Error("fixture-private-browser-diagnostics");
  }), { code: "launch_failed", message: "Could not launch the dedicated sandboxed browser." });
  assert.equal(attempts, 1);
  assert.equal(stub.current, "about:blank");
});

test("navigation uses only fixed destinations and accepts the known origin change for the same notebook", async (t) => {
  const { launch, stub, events } = await fixture(t);
  const browser = await launch();
  t.after(() => browser.close());
  stub.next = (url) => url.replace(home, redirectHome);
  assert.deepEqual(await browser.openHome(), ok);
  assert.deepEqual(await browser.openNotebook(id), ok);
  assert.deepEqual(events.slice(1), [go(home), go(notebook(home))]);
  assert.equal(stub.current, notebook(redirectHome));
  for (const invalid of ["", "../", notebook(home), `${id}\n`, `${id}?x`, "not-a-uuid"]) {
    assert.deepEqual(await browser.openNotebook(invalid), badTarget);
  }
  assert.deepEqual(events.slice(1), [go(home), go(notebook(home))]);
  assert.equal(stub.current, notebook(redirectHome));
});

test("navigation refuses untrusted starting pages and does not accept untrusted or different-notebook redirects", async (t) => {
  const { launch, stub, events } = await fixture(t);
  const browser = await launch();
  t.after(() => browser.close());
  const untrusted = [
    notebook("http://notebook.google.com/"), notebook("https://notebook.google.com.evil.invalid/"),
    notebook("https://notebook.google.com@evil.invalid/"), notebook("https://x@notebook.google.com/"),
    notebook("https://notebooklm.google.com:443/"), notebook("https://NOTEBOOK.GOOGLE.COM/"),
    notebook("https://notebook.google.com/other/../"), notebook("https://%6eotebook.google.com/"),
    notebook("https://notebook.google.com/", `%31${id.slice(1)}`), `${notebook(home)}/extra`,
    notebook(redirectHome, "not-a-uuid"), `${notebook(home)}?addSource=true`,
  ];
  for (const url of untrusted) {
    stub.current = url;
    assert.deepEqual(await browser.openNotebook(id), badTarget);
  }
  assert.equal(events.length, 1);
  for (const url of [...untrusted, notebook(redirectHome, otherId), redirectHome]) {
    stub.current = home;
    stub.next = () => url;
    assert.deepEqual(await browser.openNotebook(id), badTarget);
    assert.equal(stub.current, url);
  }
  assert.deepEqual(events.slice(1), Array(untrusted.length + 2).fill(go(notebook(home))));
});

test("the exact public entry routes stop navigation and require manual action", async (t) => {
  const { launch, stub, events } = await fixture(t);
  const browser = await launch();
  t.after(() => browser.close());
  const action = { status: "user_action_required" };
  for (const url of [`${home}trynow`, `${home}trynow/`]) {
    stub.current = "about:blank";
    stub.next = () => url;
    const before = events.length;
    assert.deepEqual(await browser.openHome(), action);
    assert.deepEqual(await browser.openHome(), action);
    assert.deepEqual(await browser.openNotebook(id), action);
    assert.deepEqual(events.slice(before), [go(home)]);
    assert.equal(stub.current, url);
  }
});

test("only the exact canonical root with pli=1 can be a dashboard", async (t) => {
  const { launch, stub, events } = await fixture(t);
  const browser = await launch();
  t.after(() => browser.close());
  const dashboard = `${home}?pli=1`;
  stub.current = dashboard;
  stub.next = () => dashboard;
  assert.deepEqual(await browser.openHome(), ok);
  assert.deepEqual(await browser.openNotebook(id), badTarget);
  assert.equal(stub.current, dashboard);
  assert.deepEqual(events.slice(1), [go(home), go(notebook(home))]);
});

test("public entry and dashboard URL variants remain untrusted before and after navigation", async (t) => {
  const { launch, stub, events } = await fixture(t);
  const browser = await launch();
  t.after(() => browser.close());
  const untrusted = [
    `${home}trynow?pli=1`, `${home}trynow/#section`, `${home}trynow//`, `${home}trynow/other`,
    `${redirectHome}trynow`, `${redirectHome}?pli=1`, "https://elsewhere.invalid/?pli=1",
    "http://notebook.google.com/trynow", "https://notebook.google.com:443/?pli=1",
    `${home}?pli=0`, `${home}?pli=%31`, `${home}?pli=1&x=1`, `${home}?pli=1&pli=1`,
    `${home}?pli=1#`, `${notebook(home)}?pli=1`,
  ];
  for (const url of untrusted) {
    const before = events.length;
    stub.current = url;
    assert.deepEqual(await browser.openHome(), badTarget, url);
    assert.equal(stub.current, url);
    assert.deepEqual(events.slice(before), []);
    stub.current = "about:blank";
    stub.next = () => url;
    assert.deepEqual(await browser.openHome(), badTarget, url);
    assert.equal(stub.current, url);
    assert.deepEqual(events.slice(before), [go(home)]);
  }
});

test("manual authentication and navigation timeouts do not disclose URLs or retry", async (t) => {
  const { launch, stub, events } = await fixture(t);
  const browser = await launch();
  t.after(() => browser.close());
  const signIn = "https://accounts.google.com/synthetic-sign-in?fixture-private-value";
  const action = { status: "user_action_required" };
  stub.next = () => signIn;
  assert.deepEqual(await browser.openHome(), action);
  assert.deepEqual(await browser.openNotebook(id), action);
  assert.deepEqual(events.slice(1), [go(home)]);
  stub.current = home;
  stub.next = () => { throw new Error("fixture-private-timeout-diagnostics"); };
  assert.deepEqual(await browser.openNotebook(id), { status: "navigation_failed" });
  assert.deepEqual(events.slice(1), [go(home), go(notebook(home))]);
});

test("a pending navigation does not admit a second action, and close is idempotent", async (t) => {
  const { launch, stub, events, closes } = await fixture(t);
  const browser = await launch();
  t.after(() => browser.close());
  const { promise, resolve } = Promise.withResolvers();
  stub.next = () => promise;
  const pending = browser.openHome();
  assert.deepEqual(await browser.openNotebook(id), { status: "busy" });
  resolve(home);
  assert.deepEqual(await pending, ok);
  await Promise.all([browser.close(), browser.close()]);
  assert.deepEqual(await browser.openNotebook(id), { status: "navigation_failed" });
  assert.deepEqual(events.slice(1), [go(home)]);
  assert.equal(closes(), 1);
});
