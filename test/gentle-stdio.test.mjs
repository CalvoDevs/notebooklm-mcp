import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const entry = fileURLToPath(new URL("../dist/gentle/index.js", import.meta.url));

function expectJson(actual, expected, label) {
  assert.ok(isDeepStrictEqual(actual, expected), label);
}

test("Gentle stdio advertises the narrow tools and does not start an unconfigured browser", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "gentle-notebooklm-"));
  try {
    const guard = join(scratch, "no-browser.cjs");
    await writeFile(guard, 'require("node:child_process").ChildProcess.prototype.spawn = () => process.exit(97);\n');
    const child = spawn(process.execPath, ["--require", guard, entry], {
      cwd: scratch,
      env: { HOME: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch },
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 5000,
    });
    const closed = once(child, "close");
    let stderrBytes = 0;
    child.stderr.on("data", (chunk) => { stderrBytes += chunk.length; });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();

    function send(method, params, id) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    }

    async function response(id) {
      const line = await lines.next();
      assert.ok(!line.done, `Gentle entry returned no response for request ${id}`);
      let message;
      try {
        message = JSON.parse(line.value);
      } catch {
        assert.fail("stdout was not JSON-RPC");
      }
      assert.ok(message.jsonrpc === "2.0" && message.id === id, "unexpected JSON-RPC envelope");
      return message;
    }

    try {
      send("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "fixture", version: "1" },
      }, 1);
      expectJson((await response(1)).result, {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "gentle-notebooklm", version: "2.0.0" },
      }, "unexpected initialization result");
      send("notifications/initialized");

      send("tools/list", {}, 2);
      expectJson((await response(2)).result, { tools: [{
        name: "notebooklm_readiness",
        description: "Report stdio readiness without starting a browser or checking a NotebookLM account.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      }, {
        name: "notebooklm_create",
        description: "Create a new NotebookLM notebook. Only provide sourceText if the user authorized sending it to Google NotebookLM.",
        inputSchema: { type: "object", properties: { sourceText: { type: "string", minLength: 1, maxLength: 20000 } }, additionalProperties: false },
      }, {
        name: "notebooklm_ask",
        description: "Ask a question in the most recent notebook created by this server. Uses the notebookId returned by notebooklm_create.",
        inputSchema: {
          type: "object", properties: {
            notebookId: { type: "string", format: "uuid", pattern: "^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$", minLength: 36, maxLength: 36 },
            question: { type: "string", minLength: 1, maxLength: 4000 },
          }, required: ["notebookId", "question"], additionalProperties: false,
        },
      }] }, "unexpected tool list or input schema");

      let id = 3;
      for (const args of [{ extra: true }, { ["__proto__"]: true }, [], null]) {
        send("tools/call", { name: "notebooklm_readiness", arguments: args }, id);
        expectJson((await response(id++)).error, {
          code: -32602,
          message: "MCP error -32602: notebooklm_readiness takes no arguments",
        }, "unexpected error for readiness arguments");
      }

      const notebookId = "11111111-2222-4333-8444-555555555555";
      const question = "What color is the fixture?";
      for (const args of [null, [], "bad", { url: "https://example.invalid" }, { file: "/synthetic/file" },
        { ["__proto__"]: true }, { sourceText: " " }, { sourceText: "a".repeat(20001) }]) {
        send("tools/call", { name: "notebooklm_create", arguments: args }, id);
        expectJson((await response(id++)).error, {
          code: -32602,
          message: "MCP error -32602: notebooklm_create accepts only optional nonblank sourceText up to 20000 characters",
        }, "unexpected error for create arguments");
      }
      for (const args of [undefined, null, [], { notebookId }, { notebookId: `https://example.invalid/notebook/${notebookId}`, question },
        { notebookId: `${notebookId}\n`, question }, { notebookId, question, ["__proto__"]: true },
        { notebookId, question: " " }, { notebookId, question: "a".repeat(4001) }]) {
        send("tools/call", { name: "notebooklm_ask", arguments: args }, id);
        expectJson((await response(id++)).error, {
          code: -32602,
          message: "MCP error -32602: notebooklm_ask requires a notebookId and nonblank question up to 4000 characters",
        }, "unexpected error for ask arguments");
      }
      for (const [name, args, text] of [
        ["notebooklm_create", {}, '{"status":"browser_not_configured","creation":"not_attempted"}'],
        ["notebooklm_create", { sourceText: "a".repeat(20000) }, '{"status":"browser_not_configured","creation":"not_attempted"}'],
        ["notebooklm_ask", { notebookId, question: "a".repeat(4000) }, '{"status":"browser_not_configured","submission":"not_attempted"}'],
      ]) {
        send("tools/call", { name, arguments: args }, id);
        expectJson((await response(id++)).result, { content: [{ type: "text", text }] }, "unexpected unconfigured result");
      }

      send("tools/call", { name: "setup_auth" }, id);
      expectJson((await response(id++)).error, {
        code: -32602,
        message: "MCP error -32602: Unknown tool",
      }, "unexpected result for a legacy tool");

      send("tools/call", { name: "notebooklm_readiness" }, id);
      const ready = { content: [{ type: "text", text: "Stdio is ready. No browser was started and NotebookLM account access was not checked." }] };
      expectJson((await response(id++)).result, ready, "unexpected readiness result without arguments");
      send("tools/call", { name: "notebooklm_readiness", arguments: {} }, id);
      expectJson((await response(id)).result, ready, "unexpected readiness result with empty arguments");

      child.stdin.end();
      assert.ok((await lines.next()).done, "unexpected stdout after the final response");
      expectJson(await closed, [0, null], "Gentle entry did not exit cleanly");
      assert.equal(stderrBytes, 0, "Gentle entry wrote to stderr");
      expectJson(await readdir(scratch), ["no-browser.cjs"], "Gentle entry changed the fixture directory");
    } finally {
      child.stdin.end();
      await closed;
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
