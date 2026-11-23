import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { launchGentleBrowser } from "../dist/gentle/browser.js";

const home = "https://notebook.google.com/";
const id = "11111111-2222-4333-8444-555555555555";
const url = `${home}notebook/${id}`;
const question = "What color is the fixture?";

// Runs the actual browser callbacks against synthetic nodes, without Chromium.
function fakePage(home, url, question) {
  const events = [];
  let location = "about:blank";
  let world = {};
  let createCount = 1;
  let sourceMode = "confirm";
  let createTarget = url;
  let homeRedirect;
  let listed = [];
  let onFill = () => {};
  const create = () => {
    events.push("create");
    location = createTarget;
    setNotebook();
  };
  const node = (attrs = {}) => Object.assign({
    innerText: "", getClientRects: () => [{}], matches(selector) { return selector === `.${this.className}`; },
    closest: () => null, querySelectorAll: () => [], getAttribute: () => null,
  }, attrs);
  const button = (name, click) => node({ innerText: name, click });
  class Textarea {
    get value() { return this.text ?? ""; }
    set value(text) { this.text = text; }
    dispatchEvent() { events.push(["fill", this.value]); onFill(); }
  }
  const field = () => Object.assign(new Textarea(), node());
  const prompt = field();
  const pasted = field();
  const turns = [];
  const sources = [];
  let send = () => reply("The fixture is blue.");
  function reply(text, { user = question, complete = true } = {}) {
    turns.push(node({ className: "from-user-container", innerText: user }), node({
      className: "to-user-container", querySelectorAll: (selector) => ({
        ".message-text-content": [node({ innerText: text })],
        "button": complete ? [button("Save to note")] : [],
      }[selector] ?? []),
    }));
  }
  function chooser() {
    const paste = button("Copied text", () => { events.push("paste"); editor(); });
    world['[role="dialog"]'] = [node({ querySelectorAll: () => [paste] })];
  }
  function editor() {
    const insert = button("Insert", () => {
      events.push("insert");
      if (sourceMode === "confirm") {
        sources.push(node());
        world['[role="dialog"]'] = [];
      }
    });
    world['[role="dialog"]'] = [node({ querySelectorAll: (s) => s === "textarea" ? [pasted] : [insert] })];
  }
  function setNotebook() {
    world = {
      "button.submit-button": [button("Send", () => { events.push("send"); send(); })],
      "textarea.query-box-input": [prompt],
      ".single-source-container": sources,
      ".from-user-container, .to-user-container": turns,
    };
    chooser();
    const dialog = world['[role="dialog"]'][0];
    const existing = dialog.querySelectorAll;
    dialog.querySelectorAll = (s) => [...existing(s), button("Close", () => {
      events.push("close-dialog");
      world['[role="dialog"]'] = [];
    })];
  }
  const locationObject = { get href() { return location; } };
  function evaluate(fn, arg) {
    const keys = ["location", "document", "HTMLTextAreaElement", "getComputedStyle"];
    const saved = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
    const values = [locationObject, { querySelectorAll: (selector) => world[selector] ?? [] }, Textarea, () => ({ visibility: "visible" })];
    for (const [i, key] of keys.entries()) Object.defineProperty(globalThis, key, { value: values[i], configurable: true });
    try { return fn(arg); }
    finally {
      for (const [i, key] of keys.entries()) {
        if (saved[i]) Object.defineProperty(globalThis, key, saved[i]);
        else delete globalThis[key];
      }
    }
  }
  const page = {
    url: () => location,
    async goto(target) {
      events.push(target);
      location = target === home ? homeRedirect ?? target : target;
      world = {
        button: Array.from({ length: createCount }, () => button("Create new notebook", create)),
        "a[href]": listed.map((href) => ({ href })),
      };
    },
    evaluate: async (fn, arg) => evaluate(fn, arg),
    async evaluateHandle(fn, arg) {
      const state = evaluate(fn, arg);
      return { evaluate: async (cb, input) => evaluate((args) => cb(state, args), input), async dispose() {} };
    },
  };
  return {
    page, events, turns, reply, setSend: (fn) => { send = fn; },
    setCreateCount: (count) => { createCount = count; },
    setHomeRedirect: (target) => { homeRedirect = target; },
    setTarget: (target) => { createTarget = target; }, setSourceMode: (mode) => { sourceMode = mode; },
    setLocation: (target) => { location = target; }, setListed: (links) => { listed = links; },
    setOnFill: (fn) => { onFill = fn; }, duplicateSend: () => world["button.submit-button"].push(world["button.submit-button"][0]),
  };
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "gentle-flow-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = fakePage(home, url, question);
  const browser = await launchGentleBrowser({ profileRoot: join(root, "profile"), executablePath: join(root, "fake") },
    async () => ({ pages: () => [fake.page], async close() {} }), { timeoutMs: 40, intervalMs: 1 });
  t.after(() => browser.close());
  return { ...fake, browser };
}

async function configuredStdio(t, publicLanding = false) {
  const root = await mkdtemp(join(tmpdir(), "gentle-flow-stdio-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hook = join(root, "fake-playwright.mjs");
  const entry = fileURLToPath(new URL("../dist/gentle/index.js", import.meta.url));
  const fake = `
    import assert from 'node:assert/strict';
    const { page, events, setHomeRedirect, setCreateCount } = (${fakePage.toString()})(${JSON.stringify(home)}, ${JSON.stringify(url)}, ${JSON.stringify(question)});
    if (${publicLanding}) {
      setHomeRedirect(${JSON.stringify(`${home}trynow`)});
      setCreateCount(0);
    }
    let launched = false;
    export const chromium = { async launchPersistentContext(profile, options) {
      assert.equal(launched, false);
      launched = true;
      assert.equal(profile, ${JSON.stringify(join(root, "profile", "browser"))});
      assert.equal(options.executablePath, ${JSON.stringify(join(root, "fake"))});
      assert.equal(options.chromiumSandbox, true);
      return { pages: () => [page], async close() {
        assert.deepEqual(events, ${JSON.stringify(publicLanding ? [home] :
          [home, "create", "paste", ["fill", "Blue fixture"], "insert", ["fill", question], "send"])});
        process.exitCode = 23; // Prove the fake context received close at EOF.
      } };
    } };
  `;
  await writeFile(hook, `
    import { registerHooks } from 'node:module';
    import { ChildProcess } from 'node:child_process';
    ChildProcess.prototype.spawn = () => process.exit(97);
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === 'playwright-core') return { url: ${JSON.stringify(`data:text/javascript,${encodeURIComponent(fake)}`)}, shortCircuit: true };
      return next(specifier, context);
    } });
  `);
  const child = spawn(process.execPath, ["--import", hook, entry], {
    cwd: root, env: { HOME: root, GENTLE_NOTEBOOKLM_CHROMIUM: join(root, "fake"), GENTLE_NOTEBOOKLM_PROFILE: join(root, "profile") },
    stdio: ["pipe", "pipe", "pipe"], timeout: 5000,
  });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  let requestId = 0;
  async function call(name, args) {
    const id = ++requestId;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })}\n`);
    const response = await lines.next();
    assert.equal(response.done, false);
    return { id, message: JSON.parse(response.value) };
  }
  async function expectText(name, args, text) {
    const { id, message } = await call(name, args);
    assert.deepEqual(message, { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
  }
  try {
    await expectText("notebooklm_readiness", {}, "Stdio is ready. No browser was started and NotebookLM account access was not checked.");
    await expectText("notebooklm_ask", { notebookId: id, question }, '{"status":"not_created_here","submission":"not_attempted"}');
    const rejected = await call("notebooklm_create", { ["__proto__"]: true });
    assert.deepEqual(rejected.message, { jsonrpc: "2.0", id: rejected.id, error: {
      code: -32602, message: "MCP error -32602: notebooklm_create accepts only optional nonblank sourceText up to 20000 characters",
    } });
    assert.deepEqual(await readdir(root), ["fake-playwright.mjs"]);
    if (publicLanding) {
      const blocked = '{"status":"user_action_required","creation":"not_attempted"}';
      await expectText("notebooklm_create", { sourceText: "Blue fixture" }, blocked);
      await expectText("notebooklm_create", {}, blocked);
      await expectText("notebooklm_ask", { notebookId: id, question }, '{"status":"not_created_here","submission":"not_attempted"}');
    } else {
      await expectText("notebooklm_create", { sourceText: "Blue fixture" }, JSON.stringify({ status: "ok", notebookId: id, source: "confirmed" }));
      await expectText("notebooklm_ask", { notebookId: id, question }, JSON.stringify({ status: "ok", notebookId: id,
        submission: "confirmed", answer: "The fixture is blue.", truncated: false }));
    }
    child.stdin.end();
    assert.ok((await lines.next()).done);
    assert.deepEqual(await closed, [23, null]);
    assert.equal(stderr, "");
  } finally {
    child.stdin.end();
    await closed;
  }
}

test("configured stdio is lazy and dispatches the flow through the sandboxed launcher", (t) => configuredStdio(t));
test("stdio stops on the public landing without creating or asking and still closes at EOF", (t) => configuredStdio(t, true));

test("the canonical pli=1 dashboard can create but cannot be used as an ask target", async (t) => {
  const f = await fixture(t);
  const dashboard = `${home}?pli=1`;
  f.setHomeRedirect(dashboard);
  assert.deepEqual(await f.browser.createNotebook(), { status: "ok", notebookId: id, source: "not_requested" });
  f.setLocation(dashboard);
  assert.deepEqual(await f.browser.askNotebook(id, question), {
    status: "untrusted_target", submission: "not_attempted",
  });
  f.setLocation(`${home}trynow/`);
  assert.deepEqual(await f.browser.askNotebook(id, question), {
    status: "user_action_required", submission: "not_attempted",
  });
  assert.deepEqual(f.events, [home, "create"]);
});

test("create plus pasted text and ask share one new notebook; output is bounded", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.browser.createNotebook("Blue is the fixture color."), {
    status: "ok", notebookId: id, source: "confirmed",
  });
  f.setSend(() => f.reply("x".repeat(20000)));
  assert.deepEqual(await f.browser.askNotebook(id, question), {
    status: "ok", notebookId: id, submission: "confirmed", answer: "x".repeat(12000), truncated: true,
  });
  assert.deepEqual(f.events, [home, "create", "paste", ["fill", "Blue is the fixture color."], "insert", ["fill", question], "send"]);
});

test("missing or ambiguous create controls never click; outside targets never receive input", async (t) => {
  const f = await fixture(t);
  for (const count of [0, 2]) {
    f.setCreateCount(count);
    assert.deepEqual(await f.browser.createNotebook(), { status: "ui_unavailable", creation: "not_attempted" });
  }
  f.setCreateCount(1);
  f.setTarget(`${url}?unexpected`);
  assert.deepEqual(await f.browser.createNotebook("not inserted"), { status: "untrusted_target", creation: "unknown" });
  assert.deepEqual(f.events, [home, home, home, "create"]);
});

test("an accepted create click without a new notebook remains unknown and is never retried", async (t) => {
  const f = await fixture(t);
  f.setTarget(home);
  assert.deepEqual(await f.browser.createNotebook("not inserted"), { status: "timeout", creation: "unknown" });
  assert.deepEqual(f.events, [home, "create"]);
});

test("a create click that redirects to the public page leaves creation unknown without retrying", async (t) => {
  const f = await fixture(t);
  f.setTarget(`${home}trynow`);
  assert.deepEqual(await f.browser.createNotebook("not inserted"), {
    status: "user_action_required", creation: "unknown",
  });
  assert.deepEqual(f.events, [home, "create"]);
});

test("a known notebook is not treated as a newly created target", async (t) => {
  const f = await fixture(t);
  f.setListed([url.replace(home, "https://notebooklm.google.com/")]);
  assert.deepEqual(await f.browser.createNotebook("not inserted"), { status: "untrusted_target", creation: "unknown" });
  assert.deepEqual(await f.browser.askNotebook(id, question), { status: "not_created_here", submission: "not_attempted" });
  assert.deepEqual(f.events, [home, "create"]);
});

test("only process-created notebook IDs are accepted; unexpected location prevents ask", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.browser.askNotebook(id, question), { status: "not_created_here", submission: "not_attempted" });
  assert.deepEqual(f.events, []);
  assert.deepEqual(await f.browser.createNotebook(), { status: "ok", notebookId: id, source: "not_requested" });
  f.setLocation(`${home}notebook/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee`);
  assert.deepEqual(await f.browser.askNotebook(id, question), { status: "untrusted_target", submission: "not_attempted" });
  assert.deepEqual(f.events, [home, "create"]);
});

test("a redirect in an input handler prevents the submit click", async (t) => {
  const f = await fixture(t);
  await f.browser.createNotebook();
  f.setOnFill(() => f.setLocation("https://accounts.google.com/synthetic"));
  assert.deepEqual(await f.browser.askNotebook(id, question), {
    status: "user_action_required", notebookId: id, submission: "not_attempted",
  });
  assert.deepEqual(f.events, [home, "create", "close-dialog", ["fill", question]]);
});

test("browser navigation and mutations share the same exclusive action boundary", async (t) => {
  const f = await fixture(t);
  const create = f.browser.createNotebook();
  assert.deepEqual(await f.browser.openHome(), { status: "busy" });
  assert.deepEqual(await f.browser.openNotebook(id), { status: "busy" });
  assert.deepEqual(await f.browser.askNotebook(id, question), { status: "busy", submission: "not_attempted" });
  assert.deepEqual(await create, { status: "ok", notebookId: id, source: "not_requested" });
  assert.deepEqual(f.events, [home, "create"]);
});

test("an unconfirmed insert preserves the created ID without retrying", async (t) => {
  const f = await fixture(t);
  f.setSourceMode("unknown");
  assert.deepEqual(await f.browser.createNotebook("fixture"), { status: "timeout", notebookId: id, source: "unknown" });
  assert.deepEqual(f.events, [home, "create", "paste", ["fill", "fixture"], "insert"]);
});

test("room for a new turn: refuses stale text, incomplete responses, and unrelated turns", async (t) => {
  const f = await fixture(t);
  await f.browser.createNotebook();
  f.reply("Previous answer", { user: "Previous question" });
  f.setSend(() => {
    f.turns.splice(1);
    f.reply("Unrelated answer", { user: "Something else" });
  });
  assert.deepEqual(await f.browser.askNotebook(id, question), { status: "timeout", notebookId: id, submission: "unknown" });
  assert.deepEqual(f.events, [home, "create", "close-dialog", ["fill", question], "send"]);
});

test("an ambiguous send control does not fill or submit the question", async (t) => {
  const f = await fixture(t);
  await f.browser.createNotebook("Fixture source");
  f.duplicateSend();
  const before = [...f.events];
  assert.deepEqual(await f.browser.askNotebook(id, question), { status: "ui_unavailable", notebookId: id, submission: "not_attempted" });
  assert.deepEqual(f.events, before);
});

test("a matching new user turn confirms submission but its placeholder is not an answer", async (t) => {
  const f = await fixture(t);
  await f.browser.createNotebook();
  f.setSend(() => f.reply("Thinking…", { complete: false }));
  assert.deepEqual(await f.browser.askNotebook(id, question), { status: "timeout", notebookId: id, submission: "confirmed" });
  assert.deepEqual(await f.browser.askNotebook(id, question), { status: "pending_turn", notebookId: id, submission: "not_attempted" });
  assert.deepEqual(f.events, [home, "create", "close-dialog", ["fill", question], "send"]);
});

test("the NotebookLM refusal is distinct from an answer or timeout", async (t) => {
  const f = await fixture(t);
  await f.browser.createNotebook();
  f.setSend(() => f.reply("The system was unable to answer.", { complete: false }));
  assert.deepEqual(await f.browser.askNotebook(id, question), { status: "refused", notebookId: id, submission: "confirmed" });
  assert.deepEqual(f.events, [home, "create", "close-dialog", ["fill", question], "send"]);
});
