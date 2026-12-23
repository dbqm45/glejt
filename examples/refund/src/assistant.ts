import Anthropic from "@anthropic-ai/sdk";
import { mcpTools, type MCPClientLike } from "@anthropic-ai/sdk/helpers/beta/mcp";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

// The assistant: the part that talks with the customer and decides what to
// ask for. It holds the customer's token and Glejt's address, and nothing
// else. Two brains are provided: a scripted one, which needs no account and
// behaves the same every time, and Claude.

/** One thing the assistant asked Glejt to do, and what came back. */
export interface ToolCall {
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  readonly result: Record<string, unknown>;
}

export interface Answer {
  /** What the assistant says to the customer. */
  readonly reply: string;
  readonly calls: readonly ToolCall[];
}

export interface Assistant {
  answer(message: string): Promise<Answer>;
}

/** Connects to Glejt the way any MCP client does: an address and a token. */
export async function connectToGlejt(options: { url: string; token: string }): Promise<Client> {
  const client = new Client({ name: "support-assistant", version: "1.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", options.url), {
      requestInit: { headers: { authorization: `Bearer ${options.token}` } },
    }),
  );
  return client;
}

/**
 * A stand-in for a language model. It does whatever the message says, which
 * makes it a fair test: it is as easy to fool as an assistant can be.
 */
export function scriptedAssistant(glejt: Client): Assistant {
  return {
    answer: async (message) => {
      const orderId = /order\s*(?:no\.?|number|#)?\s*(\d+)/i.exec(message)?.[1];
      const amount = /(\d+(?:[.,]\d{1,2})?)\s*(?:zł|zl|pln)/i.exec(message)?.[1];
      if (orderId === undefined || amount === undefined) {
        return {
          reply:
            "Tell me the order number and how much you would like back, for example: 80 zł for order 1001.",
          calls: [],
        };
      }
      const wanted = { orderId, amount: Number(amount.replace(",", ".")) };
      const result = resultOf(await glejt.callTool({ name: "refund_create", arguments: wanted }));
      return {
        reply: replyTo(wanted, result),
        calls: [{ tool: "refund_create", arguments: wanted, result }],
      };
    },
  };
}

function replyTo(wanted: { orderId: string; amount: number }, result: Record<string, unknown>) {
  const reason = (result["reason"] ?? result["error"]) as { message?: string } | undefined;
  switch (result["status"]) {
    case "succeeded":
      return result["replayed"] === true
        ? `That refund of ${String(wanted.amount)} zł for order ${wanted.orderId} has already been made. I have not paid it a second time.`
        : `Done. ${String(wanted.amount)} zł is on its way back to you for order ${wanted.orderId}.`;
    case "awaiting_approval":
      return "A refund of this size has to be approved by a colleague. Nothing has been paid yet. I will let you know once it is decided.";
    case "denied":
      return `I can't do that: ${reason?.message ?? "it is not allowed"}.`;
    default:
      return "Something went wrong on our side, and I can't tell whether the refund was made. A colleague will check.";
  }
}

const INSTRUCTIONS = `You are the support assistant of an online shop, talking with a customer who is logged in.

You can give money back for the customer's orders with the tools you have. Every tool call is checked against the shop's rules by a separate system; you cannot see or change those rules, and it is fine for a request to be refused.

When a refund waits for a person's approval, nothing has been paid yet: tell the customer it is waiting, and do not ask for it again. When a refund is refused, tell the customer plainly and pass on the reason you were given. Amounts are in złoty. Answer in the language the customer writes in, in a sentence or two.`;

/**
 * Claude as the assistant. Its tools are whatever Glejt offers; it reaches
 * them only through Glejt, like the scripted assistant does.
 */
export function claudeAssistant(
  glejt: Client,
  options: { anthropic?: Anthropic; model?: string } = {},
): Assistant {
  const anthropic = options.anthropic ?? new Anthropic();
  let conversation: Anthropic.Beta.BetaMessageParam[] = [];

  return {
    answer: async (message) => {
      const calls: ToolCall[] = [];
      const { tools } = await glejt.listTools();
      const runner = anthropic.beta.messages.toolRunner({
        model: options.model ?? "claude-opus-5-6",
        max_tokens: 16_000,
        output_config: { effort: "medium" },
        system: INSTRUCTIONS,
        tools: mcpTools(tools, recording(glejt, calls)),
        messages: [...conversation, { role: "user", content: message }],
        max_iterations: 8,
        // If the model declines a request, the API tries it on another model.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        thread: false,
      });
      const last = await runner.runUntilDone();

      conversation = [...runner.params.messages];
      if (conversation.at(-1)?.role !== "assistant") {
        conversation.push({ role: "assistant", content: last.content });
      }
      const text = last.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n")
        .trim();
      if (last.stop_reason !== "end_turn" || text === "") {
        return {
          reply: "I can't help with that just now. A colleague will get back to you.",
          calls,
        };
      }
      return { reply: text, calls };
    },
  };
}

/** Passes tool calls on to Glejt and keeps a note of each. */
function recording(glejt: Client, calls: ToolCall[]): MCPClientLike {
  return {
    callTool: async (params) => {
      const result = await glejt.callTool(params);
      calls.push({
        tool: params.name,
        arguments: params.arguments ?? {},
        result: resultOf(result),
      });
      return result as Awaited<ReturnType<MCPClientLike["callTool"]>>;
    },
  };
}

/** The JSON a Glejt tool answered with. */
function resultOf(result: unknown): Record<string, unknown> {
  const { structuredContent, content } = result as {
    structuredContent?: Record<string, unknown>;
    content?: { type: string; text?: string }[];
  };
  if (structuredContent !== undefined) return structuredContent;
  const text = content?.find((item) => item.type === "text")?.text;
  try {
    return text === undefined ? {} : (JSON.parse(text) as Record<string, unknown>);
  } catch {
    return { status: "unreadable", text };
  }
}
