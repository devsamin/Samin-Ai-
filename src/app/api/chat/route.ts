import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { createChatAgent, SEARCH_TOOL_NAME } from "@/lib/agent";
import type { ChatStreamEvent, Source } from "@/lib/chat-events";

// Models are tried in order. If one is overloaded, unavailable or too slow to
// start answering, the next one is used. Override in .env.local if you like.
const MODELS = [
  ...new Set([
    process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
    process.env.GEMINI_FALLBACK_MODEL || "gemini-3.1-flash-lite",
  ]),
];

// Give up on a model if it hasn't produced anything within this time.
const FIRST_OUTPUT_TIMEOUT_MS = 20_000;
// HTTP statuses that mean "try the next model" rather than "fail now".
const FALLBACK_STATUSES = new Set([404, 408, 429, 500, 502, 503, 504]);
// Safety net against endless search → answer → search loops.
const RECURSION_LIMIT = 12;

const MAX_MESSAGES = 100;
const MAX_CHARS_PER_MESSAGE = 32_000;

type ChatMessage = { role: "user" | "assistant"; content: string };
type AgentChunk = [string, unknown];

class FirstOutputTimeoutError extends Error {}

function jsonError(message: string, status: number) {
  return Response.json({ error: message }, { status });
}

function isChatMessage(value: unknown): value is ChatMessage {
  if (typeof value !== "object" || value === null) return false;
  const m = value as Record<string, unknown>;
  return (
    (m.role === "user" || m.role === "assistant") &&
    typeof m.content === "string"
  );
}

/** HTTP status of a LangChain / Google request error, if any. */
function statusOf(error: unknown): number | undefined {
  const e = error as { statusCode?: unknown; status?: unknown } | null;
  const status = e?.statusCode ?? e?.status;
  return typeof status === "number" ? status : undefined;
}

/** Turns an error into a status code and a message safe to show users. */
function describeError(error: unknown): { status: number; message: string } {
  if (error instanceof FirstOutputTimeoutError) {
    return { status: 504, message: "Gemini is very busy and didn't respond in time. Please try again." };
  }
  const status = statusOf(error);
  const raw = error instanceof Error ? error.message : "";

  if (/api key not valid|api_key_invalid/i.test(raw)) {
    return { status: 401, message: "The Gemini API key is invalid. Check GEMINI_API_KEY in .env.local." };
  }
  switch (status) {
    case 400:
      return { status: 400, message: "Gemini rejected the request. Try rephrasing your message." };
    case 401:
    case 403:
      return { status, message: "The Gemini API key is invalid or lacks permission for this model." };
    case 404:
      return { status: 404, message: "The configured Gemini model is not available. Set GEMINI_MODEL in .env.local to a current model." };
    case 429:
      return { status: 429, message: "Rate limit or quota reached. Please wait a moment and try again." };
  }
  if (status && status >= 500) {
    return { status: 503, message: "Gemini is temporarily unavailable. Please try again." };
  }
  if (/recursion limit/i.test(raw)) {
    return { status: 500, message: "The assistant got stuck searching. Please try rephrasing your question." };
  }
  return { status: 502, message: "Something went wrong while talking to Gemini. Please try again." };
}

/** Pulls the result list out of a Tavily tool response. */
function sourcesFrom(message: ToolMessage): Source[] {
  try {
    const data = JSON.parse(typeof message.content === "string" ? message.content : message.text);
    const results: unknown[] = Array.isArray(data?.results) ? data.results : [];
    return results
      .map((r) => r as { title?: unknown; url?: unknown })
      .filter((r) => typeof r.url === "string" && /^https?:\/\//.test(r.url))
      .map((r) => ({ title: String(r.title || r.url), url: String(r.url) }));
  } catch {
    return [];
  }
}

/** Converts LangGraph stream output into the small set of events the UI understands. */
function* toEvents([mode, chunk]: AgentChunk): Generator<ChatStreamEvent> {
  if (mode === "messages") {
    // Token stream: [messageChunk, metadata]. Only the agent node's text is shown.
    const [message, metadata] = chunk as [BaseMessage, { langgraph_node?: string }];
    if (metadata?.langgraph_node === "agent" && AIMessageChunk.isInstance(message)) {
      const text = message.text;
      if (text) yield { type: "text", text };
    }
    return;
  }

  if (mode === "updates") {
    // Node updates: { nodeName: { messages: [...] } }. Used for search status and sources.
    for (const [node, update] of Object.entries(chunk as Record<string, { messages?: BaseMessage[] }>)) {
      for (const message of update?.messages ?? []) {
        if (node === "agent" && AIMessage.isInstance(message)) {
          for (const call of message.tool_calls ?? []) {
            if (call.name === SEARCH_TOOL_NAME) {
              yield { type: "search", query: String(call.args?.query ?? "") };
            }
          }
        }
        if (node === "tools" && ToolMessage.isInstance(message) && message.name === SEARCH_TOOL_NAME) {
          const sources = sourcesFrom(message);
          if (sources.length) yield { type: "sources", sources };
        }
      }
    }
  }
}

type OpenedRun = {
  model: string;
  first: AgentChunk;
  rest: AsyncIterator<AgentChunk>;
};

/** Starts the agent with the first model that produces output in time. */
async function openRun(history: BaseMessage[], requestSignal: AbortSignal): Promise<OpenedRun> {
  const apiKey = process.env.GEMINI_API_KEY!;
  const tavilyApiKey = process.env.TAVILY_API_KEY;
  let lastError: unknown;

  for (const model of MODELS) {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), FIRST_OUTPUT_TIMEOUT_MS);

    try {
      const agent = createChatAgent({ model, apiKey, tavilyApiKey });
      const stream = await agent.stream(
        { messages: history },
        {
          streamMode: ["messages", "updates"],
          signal: AbortSignal.any([requestSignal, timeout.signal]),
          recursionLimit: RECURSION_LIMIT,
        },
      );
      const rest = stream[Symbol.asyncIterator]() as AsyncIterator<AgentChunk>;
      const first = await rest.next();
      clearTimeout(timer);
      if (first.done) throw new Error("The agent finished without producing output.");
      return { model, first: first.value, rest };
    } catch (error) {
      clearTimeout(timer);
      if (requestSignal.aborted) throw error;

      const timedOut = timeout.signal.aborted;
      const status = statusOf(error);
      const retryable = timedOut || (status !== undefined && FALLBACK_STATUSES.has(status));
      if (!retryable) throw error;

      lastError = timedOut ? new FirstOutputTimeoutError(`${model} timed out`) : error;
      console.warn(
        `[api/chat] ${model} ${timedOut ? "did not respond in time" : `failed (${status})`}; trying next model`,
      );
    }
  }

  throw lastError;
}

export async function POST(request: Request) {
  if (!process.env.GEMINI_API_KEY) {
    return jsonError("Server is missing GEMINI_API_KEY. Add it to .env.local and restart.", 500);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonError("Request body must be valid JSON.", 400);
  }

  const messages = (body as { messages?: unknown })?.messages;
  if (
    !Array.isArray(messages) ||
    messages.length === 0 ||
    messages.length > MAX_MESSAGES ||
    !messages.every(isChatMessage)
  ) {
    return jsonError("Invalid conversation format.", 400);
  }
  if (messages.at(-1)?.role !== "user" || !messages.at(-1)?.content.trim()) {
    return jsonError("The last message must be a non-empty user message.", 400);
  }
  if (messages.some((m) => m.content.length > MAX_CHARS_PER_MESSAGE)) {
    return jsonError("A message is too long.", 413);
  }

  // Empty turns are dropped (e.g. a reply that was stopped before any text arrived).
  const history: BaseMessage[] = messages
    .filter((m) => m.content.trim())
    .map((m) => (m.role === "assistant" ? new AIMessage(m.content) : new HumanMessage(m.content)));

  let run: OpenedRun;
  try {
    run = await openRun(history, request.signal);
  } catch (error) {
    if (request.signal.aborted) return new Response(null, { status: 499 });
    console.error("[api/chat] Agent failed to start:", error);
    const { status, message } = describeError(error);
    return jsonError(message, status);
  }

  // Stream newline-delimited JSON events: {"type":"text"|"search"|"sources"|"error", ...}
  const encoder = new TextEncoder();
  const send = (controller: ReadableStreamDefaultController<Uint8Array>, event: ChatStreamEvent) =>
    controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for (const event of toEvents(run.first)) send(controller, event);
        while (true) {
          const { done, value } = await run.rest.next();
          if (done) break;
          for (const event of toEvents(value)) send(controller, event);
        }
      } catch (error) {
        if (!request.signal.aborted) {
          console.error("[api/chat] Agent stream failed:", error);
          send(controller, { type: "error", message: describeError(error).message });
        }
      } finally {
        controller.close();
      }
    },
    async cancel() {
      await run.rest.return?.();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Content-Type-Options": "nosniff",
      "X-Gemini-Model": run.model,
    },
  });
}
