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
const addSource = "?addSource=true";
const creating = `${home}notebook/creating`;

// Runs the actual browser callbacks against synthetic nodes, without Chromium.
function fakePage(home, url, question, language = "en") {
  const labels = language === "es"
    ? { create: "Nuevo cuaderno", paste: "Texto copiado", close: "Cerrar", insert: "Insertar", send: "Enviar",
        note: "Guardar en las notas", noteAria: "Guardar el mensaje en una nota", upload: "Subir archivos" }
    : { create: "New notebook", paste: "Copied text", close: "Close", insert: "Insert", send: "Send",
        note: "Save to note", noteAria: "Save message to a note", upload: "Upload files" };
  const events = [];
  let location = "about:blank";
  let world = {};
  let createCount = 1;
  let createPolls = 0;
  let createControls;
  let sourceMode = "confirm";
  let sourcePolls = 0;
  let sourceState = () => [false, [true]];
  let createTarget = url;
  let postClickLocations = [];
  let remainingLocations = [];
  let homeRedirect;
  let listed = [];
  let onFill = () => {};
  let delayedEnable = false;
  let enabledAfterInput = false;
  let afterInputTick;
  let onPaste = () => {};
  let editorControls;
  let insertPolls = 0;
  let chooserPolls = 0;
  let chooserOnNavigation;
  const create = () => {
    events.push("create");
    location = createTarget;
    remainingLocations = [...postClickLocations];
    setNotebook();
  };
  const node = (attrs = {}) => Object.assign({
    innerText: "", childNodes: [], nodeType: 1, getClientRects: () => [{}],
    matches(selector) { return selector === `.${this.className}`; },
    closest: () => null, querySelectorAll: () => [], getAttribute: () => null,
  }, attrs);
  const textNode = (text) => ({ nodeType: 3, textContent: text });
  const button = (name, click, { icon, aria } = {}) => node({
    innerText: icon ? `${icon} ${name}` : name, click,
    childNodes: icon ? [node({ matches: (selector) => selector.includes("mat-icon"), childNodes: [textNode(icon)] }),
      node({ childNodes: [textNode(name)] })] : [textNode(name)],
    getAttribute: (attr) => attr === "aria-label" ? aria ?? null : null,
  });
  class Textarea {
    get value() { return this.text ?? ""; }
    set value(text) { this.text = text; }
    dispatchEvent() {
      events.push(["fill", this.value]);
      onFill();
      if (delayedEnable && afterInputTick) setTimeout(() => {
        afterInputTick(this);
        enabledAfterInput = true;
      }, 0);
    }
  }
  const field = () => Object.assign(new Textarea(), node());
  const prompt = field();
  const discovery = field();
  const pasted = field();
  if (language === "es") pasted.getAttribute = (attr) => ({ "aria-label": "Texto pegado", placeholder: "Pega texto aquí" }[attr] ?? null);
  const turns = [];
  const sources = [];
  let send = () => reply("The fixture is blue.");
  const submit = button("", () => { events.push("send"); send(); }, { aria: labels.send });
  submit.matches = (selector) => selector.includes(":disabled") &&
    (delayedEnable ? !enabledAfterInput : !prompt.value);
  const chatButtons = [submit];
  const chatForm = node({ querySelectorAll: (s) => s === "button" ? chatButtons : [] });
  prompt.closest = (s) => s === "form" ? chatForm : null;
  prompt.form = submit.form = chatForm;
  const otherSend = button("", () => events.push("discovery-send"), { aria: labels.send });
  const discoveryForm = node({ querySelectorAll: (s) => s === "button" ? [otherSend] : [] });
  discovery.closest = (s) => s === "form" ? discoveryForm : null;
  discovery.form = otherSend.form = discoveryForm;
  function reply(text, { user = question, complete = true, noteAria = true, duplicate = false, content } = {}) {
    const markers = complete ? [button(labels.note, () => events.push("save-note"), {
      icon: "keep_pin", aria: noteAria ? labels.noteAria : undefined,
    })] : [];
    if (duplicate) markers.push(button(labels.note, () => events.push("save-duplicate"), { icon: "keep_pin" }));
    turns.push(node({ className: "from-user-container", innerText: user }), node({
      className: "to-user-container", querySelectorAll: (selector) => ({
        ".message-text-content": [node({ innerText: text, childNodes: content ?? [textNode(text)] })],
        "button": markers,
      }[selector] ?? []),
    }));
  }
  const close = button(labels.close, () => {
    events.push("close-dialog");
    world['[role="dialog"]'] = [];
  }, { icon: "close" });
  function chooser() {
    const paste = button(labels.paste, () => { events.push("paste"); onPaste(); editor(); }, { icon: "content_paste" });
    const upload = button(labels.upload, () => events.push("upload"), { icon: "upload" });
    const drive = button("Drive", () => events.push("drive"), { icon: "drive" });
    world['[role="dialog"]'] = [node({ querySelectorAll: (s) => s === "button" ? [upload, drive, paste, close] : [] })];
  }
  function editor() {
    const insert = button(labels.insert, () => {
      events.push("insert");
      if (sourceMode === "confirm") {
        sources.push(node({
          matches: (selector) => selector === ".shimmer" && sourceState(sourcePolls)[0],
          querySelectorAll: (selector) => selector === 'input[type="checkbox"]'
            ? sourceState(sourcePolls)[1].map((checked) => node({ checked })) : [],
        }));
        world['[role="dialog"]'] = [];
      }
    });
    insert.matches = (selector) => selector.includes(":disabled") && delayedEnable && !enabledAfterInput;
    world['[role="dialog"]'] = [node({ querySelectorAll: (s) => {
      const [fields, buttons] = editorControls?.(insertPolls) ?? [1, 1];
      return s === "textarea" ? Array(fields).fill(pasted) : [
        button("Atrás", () => events.push("back")), ...Array(buttons).fill(insert), close,
      ];
    } })];
  }
  function setNotebook() {
    world = {
      button: [otherSend, ...chatButtons, button("Crear cuaderno", () => events.push("wrong-create"))],
      "textarea.query-box-input": [prompt],
      "textarea.query-box-textarea": [discovery],
      textarea: [discovery, prompt],
      ".single-source-container": sources,
      ".from-user-container, .to-user-container": turns,
    };
    if (!chooserPolls) chooser();
  }
  const locationObject = { get href() { return location; } };
  async function evaluate(fn, arg) {
    if (arg?.operation === "create") {
      createPolls++;
      if (createControls) world.button = Array.from({ length: createControls(createPolls) }, () => button(labels.create, create));
    }
    if (arg?.operation === "insert") insertPolls++;
    if (arg?.operation === "sources" && sources.length) sourcePolls++;
    if (arg?.operation === "sources" && chooserPolls && --chooserPolls === 0) chooser();
    const keys = ["location", "document", "HTMLTextAreaElement", "getComputedStyle"];
    const saved = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
    const values = [locationObject, { querySelectorAll: (selector) => world[selector] ?? [] }, Textarea, () => ({ visibility: "visible" })];
    for (const [i, key] of keys.entries()) Object.defineProperty(globalThis, key, { value: values[i], configurable: true });
    try { return await fn(arg); }
    finally {
      for (const [i, key] of keys.entries()) {
        if (saved[i]) Object.defineProperty(globalThis, key, saved[i]);
        else delete globalThis[key];
      }
    }
  }
  const page = {
    url() {
      if (remainingLocations.length) location = remainingLocations.shift();
      return location;
    },
    async goto(target, options) {
      if (chooserOnNavigation && target !== home) {
        events.push(["navigate-chooser", target, options.waitUntil]);
        assert.equal(options.waitUntil, "domcontentloaded");
        assert.ok(options.timeout > 0);
        location = chooserOnNavigation.destination ?? target;
        if (chooserOnNavigation.show) chooser();
        return;
      }
      events.push(target);
      location = target === home ? homeRedirect ?? target : target;
      world = {
        button: [button("Crear cuaderno", () => events.push("wrong-create")),
          button(`${labels.create} extra`, () => events.push("wrong-create")),
          ...Array.from({ length: createCount }, () => button(labels.create, create, { icon: "add" }))],
        "a[href]": listed.map((href) => ({ href })),
      };
    },
    evaluate: async (fn, arg) => evaluate(fn, arg),
    async evaluateHandle(fn, arg) {
      const state = await evaluate(fn, arg);
      return { evaluate: async (cb, input) => evaluate((args) => cb(state, args), input), async dispose() {} };
    },
  };
  return {
    page, events, turns, reply, setSend: (fn) => { send = fn; },
    setCreateCount: (count) => { createCount = count; },
    setCreateControls: (controls) => { createControls = controls; },
    createPolls: () => createPolls,
    setHomeRedirect: (target) => { homeRedirect = target; },
    setTarget: (target) => { createTarget = target; }, setPostClickLocations: (urls) => { postClickLocations = urls; },
    setSourceMode: (mode) => { sourceMode = mode; },
    setSourceState: (fn) => { sourceState = fn; }, sourcePolls: () => sourcePolls,
    answerPart: (selector, ...children) => node({ matches: (selectors) => selectors.split(", ").includes(selector), childNodes: children.map((child) => typeof child === "string" ? textNode(child) : child) }),
    setLocation: (target) => { location = target; }, setListed: (links) => { listed = links; },
    delayChooser: (polls) => { chooserPolls = polls; },
    setChooserNavigation: (options) => { chooserPolls = Infinity; chooserOnNavigation = options; },
    setOnPaste: (fn) => { onPaste = fn; },
    setEditorControls: (fn) => { editorControls = fn; }, insertPolls: () => insertPolls,
    dropInsert: () => { editorControls = () => [1, 0]; },
    setDelayedEnable: (fn) => { delayedEnable = true; enabledAfterInput = false; afterInputTick = fn; },
    replacePrompt: () => { world["textarea.query-box-input"] = [field()]; },
    setOnFill: (fn) => { onFill = fn; }, duplicateSend: () => chatButtons.push(Object.assign({}, submit)),
    removeChatSend: () => { chatButtons.length = 0; world.button = [otherSend]; },
  };
}

const flowTiming = { timeoutMs: 40, intervalMs: 1 };

async function fixture(t, language, timing = flowTiming) {
  const root = await mkdtemp(join(tmpdir(), "gentle-flow-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = fakePage(home, url, question, language);
  const browser = await launchGentleBrowser({ profileRoot: join(root, "profile"), executablePath: join(root, "fake") },
    async () => ({ pages: () => [fake.page], async close() {} }), timing);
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
  f.setSend(() => f.reply("x".repeat(20000), { noteAria: false }));
  assert.deepEqual(await f.browser.askNotebook(id, question), {
    status: "ok", notebookId: id, submission: "confirmed", answer: "x".repeat(12000), truncated: true,
  });
  assert.deepEqual(f.events, [home, "create", "paste", ["fill", "Blue is the fixture color."], "insert", ["fill", question], "send"]);
});

test("Spanish create and pasted source use exact labels; ask returns only the completed answer text", async (t) => {
  const f = await fixture(t, "es");
  const source = "El color de prueba es el azul.";
  const answer = "El color de prueba es el azul.";
  assert.deepEqual(await f.browser.createNotebook(source), { status: "ok", notebookId: id, source: "confirmed" });
  const part = f.answerPart;
  f.setSend(() => f.reply("Thoughts expand_more El color de prueba es el azul 1 . keep_pin Guardar en las notas", {
    content: [part("mat-expansion-panel", part("mat-expansion-panel-header", "Thoughts", part("mat-icon", "expand_more")), "Thinking trace"),
      part("p", "El color de prueba es el ", part("strong", "azul"), " ", part("button", "1"), " ."),
      part("google-symbols", "keep_pin"), part('[class*="material-symbols"]', "expand_more"),
      part('[aria-hidden="true"]', "extra"), part("button", "Guardar en las notas")],
  }));
  assert.deepEqual(await f.browser.askNotebook(id, question), { status: "ok", notebookId: id, submission: "confirmed", answer, truncated: false });
  assert.deepEqual(f.events, [home, "create", "paste", ["fill", source], "insert", ["fill", question], "send"]);
});

test("Spanish ask closes the chooser and accepts the text-only completion marker", async (t) => {
  const f = await fixture(t, "es");
  assert.deepEqual(await f.browser.createNotebook(), { status: "ok", notebookId: id, source: "not_requested" });
  const answer = "La respuesta de prueba.";
  f.setSend(() => f.reply(answer, { noteAria: false }));
  assert.deepEqual(await f.browser.askNotebook(id, question), { status: "ok", notebookId: id, submission: "confirmed", answer, truncated: false });
  assert.deepEqual(f.events, [home, "create", "close-dialog", ["fill", question], "send"]);
});

test("create waits for a dashboard control that appears after two empty polls, then clicks once", async (t) => {
  const f = await fixture(t, "es");
  f.setCreateControls((poll) => poll < 3 ? 0 : 1);
  assert.deepEqual(await f.browser.createNotebook(), { status: "ok", notebookId: id, source: "not_requested" });
  assert.equal(f.createPolls(), 3);
  assert.deepEqual(f.events, [home, "create"]);
});

test("a missing dashboard control exhausts the budget without clicking", async (t) => {
  const f = await fixture(t);
  f.setCreateControls(() => 0);
  const start = Date.now();
  assert.deepEqual(await f.browser.createNotebook(), { status: "ui_unavailable", creation: "not_attempted" });
  assert.ok(Date.now() - start >= flowTiming.timeoutMs);
  assert.ok(f.createPolls() > 1);
  assert.deepEqual(f.events, [home]);
});

test("create stops at the first ambiguous dashboard poll, even if the next would be unique", async (t) => {
  const f = await fixture(t);
  f.setCreateControls((poll) => poll === 1 ? 0 : poll === 2 ? 2 : 1);
  assert.deepEqual(await f.browser.createNotebook(), { status: "ui_unavailable", creation: "not_attempted" });
  assert.equal(f.createPolls(), 2);
  assert.deepEqual(f.events, [home]);
});

test("create stops when the dashboard redirects during an empty poll", async (t) => {
  for (const [url, status] of [[`${home}trynow`, "user_action_required"], ["https://example.invalid/", "untrusted_target"]]) {
    const f = await fixture(t);
    f.setCreateControls(() => { f.setLocation(url); return 0; });
    assert.deepEqual(await f.browser.createNotebook(), { status, creation: "not_attempted" });
    assert.equal(f.createPolls(), 1);
    assert.deepEqual(f.events, [home]);
  }
});

test("missing or ambiguous create controls never click; outside targets never receive input", async (t) => {
  const f = await fixture(t, "es");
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

test("create waits through the exact creating route before confirming either final notebook URL", async (t) => {
  for (const finalUrl of [url + addSource, url]) {
    const f = await fixture(t);
    f.setTarget(home);
    f.setPostClickLocations([home, creating, creating, finalUrl]);
    f.delayChooser(3);
    assert.deepEqual(await f.browser.createNotebook(), { status: "ok", notebookId: id, source: "not_requested" });
    assert.equal(f.page.url(), finalUrl);
    assert.deepEqual(f.events, [home, "create"]);
  }
});

test("a notebook stuck at creating times out without another click or granting ownership", async (t) => {
  const f = await fixture(t);
  f.setTarget(creating);
  const start = Date.now();
  assert.deepEqual(await f.browser.createNotebook("not inserted"), { status: "timeout", creation: "unknown" });
  assert.ok(Date.now() - start >= flowTiming.timeoutMs);
  assert.deepEqual(await f.browser.askNotebook(id, question), { status: "not_created_here", submission: "not_attempted" });
  assert.deepEqual(f.events, [home, "create"]);
});

test("creating route lookalikes stop create without granting ownership", async (t) => {
  for (const target of [creating + "/", creating + "?x=1", creating + "#a",
    creating.replace(home, "https://notebooklm.google.com/"), `${home}notebook/Creating`]) {
    const f = await fixture(t);
    f.setTarget(target);
    assert.deepEqual(await f.browser.createNotebook("not inserted"), { status: "untrusted_target", creation: "unknown" });
    assert.deepEqual(await f.browser.askNotebook(id, question), { status: "not_created_here", submission: "not_attempted" });
    assert.deepEqual(f.events, [home, "create"]);
  }
});

test("creating is not a dashboard, standalone navigation target, or ask target", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.browser.createNotebook(), { status: "ok", notebookId: id, source: "not_requested" });
  f.setLocation(creating);
  assert.deepEqual(await f.browser.openHome(), { status: "untrusted_target" });
  assert.deepEqual(await f.browser.openNotebook(id), { status: "untrusted_target" });
  assert.deepEqual(await f.browser.askNotebook(id, question), { status: "untrusted_target", submission: "not_attempted" });
  assert.deepEqual(f.events, [home, "create"]);
});

const chooserTiming = { ...flowTiming, timeoutMs: 100, chooserWaitMs: 15 };
const chooserNavigation = ["navigate-chooser", url + addSource, "domcontentloaded"];

test("an empty plain landing opens its chooser once and confirms the pasted source", async (t) => {
  const f = await fixture(t, "en", chooserTiming);
  f.setChooserNavigation({ show: true });
  assert.deepEqual(await f.browser.createNotebook("Fixture"), { status: "ok", notebookId: id, source: "confirmed" });
  assert.deepEqual(f.events, [home, "create", chooserNavigation, "paste", ["fill", "Fixture"], "insert"]);
});

test("a chooser that appears on the plain page needs no additional navigation", async (t) => {
  const f = await fixture(t, "en", chooserTiming);
  f.delayChooser(3);
  assert.deepEqual(await f.browser.createNotebook("Fixture"), { status: "ok", notebookId: id, source: "confirmed" });
  assert.deepEqual(f.events, [home, "create", "paste", ["fill", "Fixture"], "insert"]);
});

test("chooser navigation redirects are untrusted and preserve the ID without granting ask access", async (t) => {
  for (const destination of [`${home}trynow`, `https://example.invalid/`, `${home}notebook/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee`]) {
    const f = await fixture(t, "en", chooserTiming);
    f.setChooserNavigation({ destination, show: true });
    assert.deepEqual(await f.browser.createNotebook("Fixture"), { status: "untrusted_target", notebookId: id, source: "not_attempted" });
    assert.deepEqual(await f.browser.askNotebook(id, question), { status: "not_created_here", submission: "not_attempted" });
    assert.deepEqual(f.events, [home, "create", chooserNavigation]);
  }
});

test("a chooser still absent after navigation to the add-source URL times out with the ID", async (t) => {
  const f = await fixture(t, "en", chooserTiming);
  // A same-notebook redirect back to plain must not trigger another goto.
  f.setChooserNavigation({ destination: url });
  assert.deepEqual(await f.browser.createNotebook("Fixture"), { status: "timeout", notebookId: id, source: "not_attempted" });
  assert.deepEqual(await f.browser.askNotebook(id, question), { status: "not_created_here", submission: "not_attempted" });
  assert.deepEqual(f.events, [home, "create", chooserNavigation]);
});

test("create accepts the exact add-source variant and waits for the chooser", async (t) => {
  const f = await fixture(t);
  f.setTarget(url + addSource);
  f.delayChooser(3);
  assert.deepEqual(await f.browser.createNotebook(), { status: "ok", notebookId: id, source: "not_requested" });
  assert.equal(f.page.url(), url + addSource);
  assert.deepEqual(f.events, [home, "create"]);
});

test("paste, insert and ask stay bound to the new notebook across URL variants", async (t) => {
  for (const changeOn of ["paste", "input", "ask"]) {
    const f = await fixture(t);
    const plain = () => f.setLocation(url);
    f.setTarget(url + addSource);
    if (changeOn === "paste") f.setOnPaste(plain);
    if (changeOn === "input") f.setOnFill(plain);
    assert.deepEqual(await f.browser.createNotebook("Fixture"), { status: "ok", notebookId: id, source: "confirmed" });
    if (changeOn === "ask") {
      assert.equal(f.page.url(), url + addSource);
      f.setOnFill(plain);
    }
    assert.deepEqual(await f.browser.askNotebook(id, question), {
      status: "ok", notebookId: id, submission: "confirmed", answer: "The fixture is blue.", truncated: false,
    });
    assert.equal(f.page.url(), url);
    assert.deepEqual(f.events, [home, "create", "paste", ["fill", "Fixture"], "insert", ["fill", question], "send"]);
  }
});

test("create rejects add-source lookalikes without granting notebook ownership", async (t) => {
  for (const suffix of ["?addSource=false", "?addSource=true&x=1", "?addSource=true#a", "?addsource=true",
    "?addSource=true&addSource=true"]) {
    const f = await fixture(t);
    f.setTarget(url + suffix);
    assert.deepEqual(await f.browser.createNotebook("not inserted"), { status: "untrusted_target", creation: "unknown" });
    assert.deepEqual(await f.browser.askNotebook(id, question), { status: "not_created_here", submission: "not_attempted" });
    assert.deepEqual(f.events, [home, "create"]);
  }
});

test("known notebook links in either variant block creation on the add-source URL", async (t) => {
  for (const suffix of ["", addSource]) {
    const f = await fixture(t);
    f.setListed([url.replace(home, "https://notebooklm.google.com/") + suffix]);
    f.setTarget(url + addSource);
    assert.deepEqual(await f.browser.createNotebook("not inserted"), { status: "untrusted_target", creation: "unknown" });
    assert.deepEqual(await f.browser.askNotebook(id, question), { status: "not_created_here", submission: "not_attempted" });
    assert.deepEqual(f.events, [home, "create"]);
  }
});

test("ask rejects add-source pages for other IDs or hosts", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.browser.createNotebook(), { status: "ok", notebookId: id, source: "not_requested" });
  for (const target of [`${home}notebook/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee`, url.replace(home, "https://notebooklm.google.com/"),
    url.replace(home, "https://example.invalid/")]) {
    f.setLocation(target + addSource);
    assert.deepEqual(await f.browser.askNotebook(id, question), { status: "untrusted_target", submission: "not_attempted" });
  }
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

test("insert waits for a delayed textarea or button and fills only when both are present", async (t) => {
  for (const initial of [[0, 0], [0, 1], [1, 0]]) {
    const f = await fixture(t, "es", chooserTiming);
    f.setEditorControls((poll) => poll < 3 ? initial : [1, 1]);
    assert.deepEqual(await f.browser.createNotebook("Fixture"), { status: "ok", notebookId: id, source: "confirmed" });
    assert.equal(f.insertPolls(), 3);
    assert.deepEqual(f.events, [home, "create", "paste", ["fill", "Fixture"], "insert"]);
  }
});

test("insert times out without filling if the paste controls never appear", async (t) => {
  const f = await fixture(t, "es");
  f.setEditorControls(() => [0, 0]);
  assert.deepEqual(await f.browser.createNotebook("Fixture"), { status: "timeout", notebookId: id, source: "not_attempted" });
  assert.ok(f.insertPolls() > 1);
  assert.deepEqual(f.events, [home, "create", "paste"]);
});

test("insert stops on ambiguous controls or when the input handler removes Insert", async (t) => {
  for (const counts of [[2, 0], [0, 2], [1, 1]]) {
    const f = await fixture(t, "es");
    f.setEditorControls(() => counts);
    f.setOnFill(f.dropInsert);
    assert.deepEqual(await f.browser.createNotebook("Fixture"), { status: "ui_unavailable", notebookId: id, source: "not_attempted" });
    assert.equal(f.insertPolls(), 1);
    assert.deepEqual(f.events, counts[0] === 1 ? [home, "create", "paste", ["fill", "Fixture"]] : [home, "create", "paste"]);
  }
});

test("Insert and Send each write and click once when enabled on a later tick", async (t) => {
  const f = await fixture(t, "es", chooserTiming);
  f.setDelayedEnable(() => {});
  const creation = await f.browser.createNotebook("Fixture");
  f.setDelayedEnable(() => {});
  const ask = await f.browser.askNotebook(id, question);
  assert.deepEqual([creation, ask], [
    { status: "ok", notebookId: id, source: "confirmed" },
    { status: "ok", notebookId: id, submission: "confirmed", answer: "The fixture is blue.", truncated: false },
  ]);
  assert.deepEqual(f.events, [home, "create", "paste", ["fill", "Fixture"], "insert", ["fill", question], "send"]);
});

test("Insert and Send that never enable do not click or report a mutation", async (t) => {
  const f = await fixture(t, "es", { ...chooserTiming, timeoutMs: 5_000 });
  f.setDelayedEnable();
  assert.deepEqual(await f.browser.createNotebook("Fixture"), { status: "ui_unavailable", notebookId: id, source: "not_attempted" });
  assert.deepEqual(f.events, [home, "create", "paste", ["fill", "Fixture"]]);
  const chat = await fixture(t, "es", { ...chooserTiming, timeoutMs: 5_000 });
  assert.deepEqual(await chat.browser.createNotebook(), { status: "ok", notebookId: id, source: "not_requested" });
  chat.setDelayedEnable();
  assert.deepEqual(await chat.browser.askNotebook(id, question), { status: "ui_unavailable", notebookId: id, submission: "not_attempted" });
  assert.deepEqual(chat.events, [home, "create", "close-dialog", ["fill", question]]);
});

test("a late field, value, or target change prevents the click even if the button enables", async (t) => {
  for (const change of ["field", "value", "target"]) {
    const f = await fixture(t, "es", chooserTiming);
    if (change === "field") {
      assert.deepEqual(await f.browser.createNotebook(), { status: "ok", notebookId: id, source: "not_requested" });
      f.setDelayedEnable(f.replacePrompt);
      assert.deepEqual(await f.browser.askNotebook(id, question), { status: "ui_unavailable", notebookId: id, submission: "not_attempted" });
      assert.deepEqual(f.events, [home, "create", "close-dialog", ["fill", question]]);
    } else {
      f.setDelayedEnable((field) => {
        if (change === "value") field.value = "changed";
        else f.setLocation("https://example.invalid/");
      });
      assert.deepEqual(await f.browser.createNotebook("Fixture"), {
        status: change === "value" ? "ui_unavailable" : "untrusted_target", notebookId: id, source: "not_attempted",
      });
      assert.deepEqual(f.events, [home, "create", "paste", ["fill", "Fixture"]]);
    }
  }
});

test("create waits for a non-shimmering source with exactly one checked checkbox", async (t) => {
  const f = await fixture(t, "es", chooserTiming);
  f.setSourceState((poll) => [[true, []], [true, [true]], [false, []], [false, [false]],
    [false, [true, true]], [false, [true]]][Math.min(poll - 1, 5)]);
  assert.deepEqual(await f.browser.createNotebook("Fixture"), { status: "ok", notebookId: id, source: "confirmed" });
  assert.equal(f.sourcePolls(), 6);
  assert.deepEqual(f.events, [home, "create", "paste", ["fill", "Fixture"], "insert"]);
});

test("a row still shimmering at the deadline leaves the source unknown", async (t) => {
  const f = await fixture(t);
  f.setSourceState(() => [true, []]);
  assert.deepEqual(await f.browser.createNotebook("Fixture"), { status: "timeout", notebookId: id, source: "unknown" });
  assert.ok(f.sourcePolls() > 1);
  assert.deepEqual(f.events, [home, "create", "paste", ["fill", "Fixture"], "insert"]);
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

test("a discovery send is never used when the chat form has no send control", async (t) => {
  const f = await fixture(t, "es");
  assert.deepEqual(await f.browser.createNotebook("Fixture source"), { status: "ok", notebookId: id, source: "confirmed" });
  f.removeChatSend();
  const before = [...f.events];
  assert.deepEqual(await f.browser.askNotebook(id, question), { status: "ui_unavailable", notebookId: id, submission: "not_attempted" });
  assert.deepEqual(f.events, before);
});

test("ambiguous completion markers do not confirm an answer", async (t) => {
  const f = await fixture(t, "es");
  assert.deepEqual(await f.browser.createNotebook(), { status: "ok", notebookId: id, source: "not_requested" });
  f.setSend(() => f.reply("La respuesta de prueba.", { duplicate: true }));
  assert.deepEqual(await f.browser.askNotebook(id, question), { status: "timeout", notebookId: id, submission: "confirmed" });
  assert.deepEqual(await f.browser.askNotebook(id, question), { status: "pending_turn", notebookId: id, submission: "not_attempted" });
  assert.deepEqual(f.events, [home, "create", "close-dialog", ["fill", question], "send"]);
});

test("a matching new user turn confirms submission but its placeholder is not an answer", async (t) => {
  for (const [text, complete] of [["Thinking…", false], ["Checking the Details...", true]]) {
    const f = await fixture(t);
    assert.deepEqual(await f.browser.createNotebook(), { status: "ok", notebookId: id, source: "not_requested" });
    f.setSend(() => f.reply(text, { complete }));
    assert.deepEqual(await f.browser.askNotebook(id, question), { status: "timeout", notebookId: id, submission: "confirmed" });
    assert.deepEqual(await f.browser.askNotebook(id, question), { status: "pending_turn", notebookId: id, submission: "not_attempted" });
    assert.deepEqual(f.events, [home, "create", "close-dialog", ["fill", question], "send"]);
  }
});

test("the NotebookLM refusal is distinct from an answer or timeout", async (t) => {
  const f = await fixture(t);
  await f.browser.createNotebook();
  f.setSend(() => f.reply("The system was unable to answer.", { complete: false }));
  assert.deepEqual(await f.browser.askNotebook(id, question), { status: "refused", notebookId: id, submission: "confirmed" });
  assert.deepEqual(f.events, [home, "create", "close-dialog", ["fill", question], "send"]);
});
