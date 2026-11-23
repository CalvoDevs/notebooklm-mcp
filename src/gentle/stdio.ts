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

const readiness: Tool = {
  name: "notebooklm_readiness",
  description: "Report stdio readiness without starting a browser or checking a NotebookLM account.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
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

  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [readiness] }));
  server.setRequestHandler(callTool, ({ params }) => {
    if (params.name !== readiness.name) {
      throw new McpError(ErrorCode.InvalidParams, "Unknown tool");
    }

    const args = params.arguments;
    if (
      args !== undefined &&
      (args === null || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length > 0)
    ) {
      throw new McpError(ErrorCode.InvalidParams, "notebooklm_readiness takes no arguments");
    }

    return {
      content: [{
        type: "text",
        text: "Stdio is ready. No browser was started and NotebookLM account access was not checked.",
      }],
    };
  });

  await server.connect(new StdioServerTransport());
}
