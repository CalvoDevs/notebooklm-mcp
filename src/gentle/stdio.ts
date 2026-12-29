import { isAbsolute } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { GentleBrowser } from "./browser.js";
import { isNotebookId } from "./notebook-target.js";
import { questionLimit, sourceLimit, validText } from "./notebook-ui.js";

const readiness: Tool = {
  name: "notebooklm_readiness",
  description:
    "Report stdio readiness without starting a browser or checking a NotebookLM account.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

const create: Tool = {
  name: "notebooklm_create",
  description:
    "Create a new NotebookLM notebook. Only provide sourceText if the user authorized sending it to Google NotebookLM.",
  inputSchema: {
    type: "object",
    properties: { sourceText: { type: "string", minLength: 1, maxLength: sourceLimit } },
    additionalProperties: false,
  },
};
const ask: Tool = {
  name: "notebooklm_ask",
  description:
    "Ask a question in the most recent notebook created by this server. Uses the notebookId returned by notebooklm_create.",
  inputSchema: {
    type: "object",
    properties: {
      notebookId: {
        type: "string",
        format: "uuid",
        pattern: "^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$",
        minLength: 36,
        maxLength: 36,
      },
      question: { type: "string", minLength: 1, maxLength: questionLimit },
    },
    required: ["notebookId", "question"],
    additionalProperties: false,
  },
};

// Validate the raw arguments so the SDK's record parser cannot drop unknown keys.
const callTool = CallToolRequestSchema.extend({
  params: CallToolRequestSchema.shape.params.extend({ arguments: z.unknown() }),
});

export async function startGentleStdio(): Promise<void> {
  const server = new Server(
    { name: "gentle-notebooklm", version: "2.0.0" },
    { capabilities: { tools: {} } }
  );

  let browser: GentleBrowser | undefined;
  let busy = false;
  let closed = false;
  const output = (text: string) => ({ content: [{ type: "text" as const, text }] });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [readiness, create, ask] }));
  server.setRequestHandler(callTool, async ({ params }) => {
    const { name, arguments: args } = params;
    const record =
      args !== null && typeof args === "object" && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : undefined;
    const keys = Object.keys(record ?? {});
    if (name === readiness.name) {
      if (args !== undefined && (!record || keys.length > 0)) {
        throw new McpError(ErrorCode.InvalidParams, "notebooklm_readiness takes no arguments");
      }
      return output(
        "Stdio is ready. No browser was started and NotebookLM account access was not checked."
      );
    }

    let action: (browser: GentleBrowser) => Promise<object>;
    let notAttempted: { creation: "not_attempted" } | { submission: "not_attempted" };
    if (name === create.name) {
      const source = record?.sourceText;
      if (
        (args !== undefined && !record) ||
        keys.some((key) => key !== "sourceText") ||
        (keys.includes("sourceText") && !validText(source, sourceLimit))
      ) {
        throw new McpError(
          ErrorCode.InvalidParams,
          "notebooklm_create accepts only optional nonblank sourceText up to 20000 characters"
        );
      }
      action = (browser) => browser.createNotebook(source as string | undefined);
      notAttempted = { creation: "not_attempted" };
    } else if (name === ask.name) {
      const id = record?.notebookId;
      const question = record?.question;
      if (
        keys.length !== 2 ||
        keys.some((key) => key !== "notebookId" && key !== "question") ||
        typeof id !== "string" ||
        !isNotebookId(id) ||
        !validText(question, questionLimit)
      ) {
        throw new McpError(
          ErrorCode.InvalidParams,
          "notebooklm_ask requires a notebookId and nonblank question up to 4000 characters"
        );
      }
      action = (browser) => browser.askNotebook(id, question);
      notAttempted = { submission: "not_attempted" };
    } else {
      throw new McpError(ErrorCode.InvalidParams, "Unknown tool");
    }

    const fail = (status: string) => output(JSON.stringify({ status, ...notAttempted }));
    if (closed) return fail("navigation_failed");
    if (busy) return fail("busy");
    const executablePath = process.env.GENTLE_NOTEBOOKLM_CHROMIUM ?? "";
    const profileRoot = process.env.GENTLE_NOTEBOOKLM_PROFILE ?? "";
    if (!isAbsolute(executablePath) || !isAbsolute(profileRoot))
      return fail("browser_not_configured");
    // A server that has never launched cannot have created a valid ask target.
    if (!browser && name === ask.name) return fail("not_created_here");
    busy = true;
    try {
      if (!browser) {
        try {
          const { launchGentleBrowser } = await import("./browser.js");
          browser = await launchGentleBrowser({ executablePath, profileRoot });
        } catch (error) {
          return fail(
            (error as { code?: string } | null)?.code === "profile_unavailable"
              ? "profile_unavailable"
              : "launch_failed"
          );
        }
      }
      if (closed) {
        await browser.close().catch(() => {});
        return fail("navigation_failed");
      }
      return output(JSON.stringify(await action(browser)));
    } finally {
      busy = false;
    }
  });

  await server.connect(new StdioServerTransport());
  process.stdin.once("end", () => {
    closed = true;
    void browser?.close().catch(() => {});
  });
}
