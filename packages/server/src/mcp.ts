import type { AgentIdentity, CapabilityInfo, Kernel, Principal } from "@glejt/core";
import {
  createMcpHandler,
  McpServer,
  type CallToolResult,
  type McpHttpHandler,
  type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import * as z from "zod";
import type { LogEntry } from "./config.js";
import { executionToWire, outcomeToWire, type WireOutcome } from "./wire.js";

/** Who a request is from. The HTTP layer establishes it; nothing here reads a token. */
export interface McpIdentity {
  readonly principal: Principal;
  readonly agent: AgentIdentity;
}

export const STATUS_TOOL = "glejt_execution_status";

interface Tool {
  readonly name: string;
  readonly capability: CapabilityInfo;
  readonly inputSchema: Record<string, unknown>;
}

/**
 * Tool names are capability names with dots replaced: many model APIs accept
 * only letters, digits, `_` and `-` in a tool name.
 */
export function toolNameOf(capabilityName: string): string {
  return capabilityName.replaceAll(".", "_");
}

/** Works out the tools to offer, or throws if the capabilities cannot be offered as tools. */
export function toolsOf(capabilities: readonly CapabilityInfo[]): Tool[] {
  const tools = new Map<string, Tool>();
  for (const capability of capabilities) {
    const name = toolNameOf(capability.name);
    const taken = tools.get(name);
    if (name === STATUS_TOOL || name.startsWith("glejt_")) {
      throw new Error(`Capability ${capability.name}: names starting with "glejt" are reserved`);
    }
    if (taken !== undefined) {
      throw new Error(
        `Capabilities ${taken.capability.name} and ${capability.name} would both be offered as the tool ${name}`,
      );
    }
    if (name.length > 64) {
      throw new Error(`Capability ${capability.name}: the name is longer than 64 characters`);
    }

    let inputSchema: Record<string, unknown>;
    try {
      inputSchema = z.toJSONSchema(capability.input, { io: "input" });
    } catch (error) {
      throw new Error(
        `Capability ${capability.name}: its input cannot be described to an agent (${error instanceof Error ? error.message : String(error)})`,
        { cause: error },
      );
    }
    if (inputSchema["type"] !== "object") {
      throw new Error(`Capability ${capability.name}: the input of a tool must be an object`);
    }
    tools.set(name, { name, capability, inputSchema });
  }
  return [...tools.values()];
}

/**
 * Serves the registered capabilities as MCP tools. Calling a tool is
 * proposing the operation to the kernel: the kernel validates, decides,
 * executes and records, exactly as it does in library mode.
 */
export function createMcp(options: {
  readonly kernel: Kernel;
  readonly name: string;
  readonly version: string;
  readonly identityOf: (extra: Record<string, unknown> | undefined) => McpIdentity | undefined;
  readonly log: (entry: LogEntry) => void;
}): McpHttpHandler {
  const { kernel, log } = options;
  const tools = toolsOf(kernel.listCapabilities());

  return createMcpHandler(
    (context) => {
      const identity = options.identityOf(context.authInfo?.extra);
      if (identity === undefined) throw new Error("The request reached MCP without an identity");
      const server = new McpServer(
        { name: options.name, version: options.version },
        {
          instructions:
            "Each tool is an operation with real effects. Glejt checks every call against the organization's rules. " +
            "A result with status awaiting_approval means a person has to approve it first: nothing has happened yet, " +
            `so tell the user, do not repeat the call, and look it up later with ${STATUS_TOOL}.`,
        },
      );

      for (const tool of tools) {
        server.registerTool(
          tool.name,
          {
            ...(tool.capability.description !== undefined && {
              description: tool.capability.description,
            }),
            // The arguments go to the kernel untouched. It validates them itself,
            // and a call with bad arguments is refused there, on the record.
            inputSchema: unvalidated(tool.inputSchema),
          },
          async (input: unknown) => {
            try {
              const outcome = await kernel.propose({
                capability: tool.capability.name,
                input,
                principal: identity.principal,
                agent: identity.agent,
              });
              return toolResult(outcomeToWire(outcome));
            } catch (error) {
              log({ level: "error", message: "A proposal could not be processed", error });
              return unavailable();
            }
          },
        );
      }

      server.registerTool(
        STATUS_TOOL,
        {
          description:
            "Looks up an operation you asked for earlier, by its execution_id: whether it is still waiting for approval, was carried out, or was refused.",
          inputSchema: z.strictObject({ execution_id: z.string().min(1).max(200) }),
        },
        async ({ execution_id: executionId }) => {
          try {
            const record = await kernel.getExecution(identity.principal.tenantId, executionId);
            // Only the person and agent that asked for an operation may look it up.
            const own =
              record?.principal.subject === identity.principal.subject &&
              record.agent.id === identity.agent.id;
            if (record === undefined || !own) {
              return toolResult({
                status: "not_found",
                execution_id: executionId,
                reason: { code: "not_found", message: "No such execution" },
              });
            }
            return toolResult(executionToWire(record));
          } catch (error) {
            log({ level: "error", message: "An execution could not be looked up", error });
            return unavailable();
          }
        },
      );
      return server;
    },
    {
      maxRequestBodySize: 1_048_576,
      onerror: (error) => {
        log({ level: "warn", message: "MCP request rejected", error: error.message });
      },
      logger: sdkLogger(log),
    },
  );
}

const NOT_DONE = new Set(["denied", "refused", "failed", "outcome_unknown", "not_found"]);
const NOTES: Readonly<Record<string, string>> = {
  awaiting_approval:
    "A person has to approve this before it is carried out. Nothing has happened yet. Do not repeat the request.",
  rejected: "A person rejected this request. It was not carried out.",
  expired: "Nobody approved this request in time. It was not carried out.",
};

function toolResult(outcome: WireOutcome): CallToolResult {
  const note = NOTES[outcome.status];
  const body = note === undefined ? outcome : { ...outcome, note };
  return {
    content: [{ type: "text", text: JSON.stringify(body) }],
    structuredContent: body,
    isError: NOT_DONE.has(outcome.status),
  };
}

function unavailable(): CallToolResult {
  const body = {
    status: "unavailable",
    reason: {
      code: "unavailable",
      message: "Glejt could not process the request. It is safe to try again later.",
    },
  };
  return {
    content: [{ type: "text", text: JSON.stringify(body) }],
    structuredContent: body,
    isError: true,
  };
}

/** A schema that describes the arguments to the agent but accepts whatever arrives. */
function unvalidated(jsonSchema: Record<string, unknown>): StandardSchemaWithJSON {
  return {
    "~standard": {
      version: 1,
      vendor: "glejt",
      validate: (value) => ({ value }),
      jsonSchema: { input: () => jsonSchema, output: () => jsonSchema },
    },
  };
}

/** The SDK's diagnostics, sent to our log instead of the console. */
function sdkLogger(log: (entry: LogEntry) => void) {
  return {
    debug: () => undefined,
    warn: (...detail: unknown[]) => {
      log({ level: "warn", message: "MCP diagnostics", detail });
    },
  };
}
