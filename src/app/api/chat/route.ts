import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { createChatAgent } from "@/lib/agent";
import type { ChatStreamEvent } from "@/lib/chat-events";
import { FORGET_MEMORY_TOOL, SAVE_MEMORY_TOOL, SEARCH_TOOL, sourcesFrom, toHistory } from "@/lib/history";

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
// Safety net against endless tool → answer → tool loops.
const RECURSION_LIMIT = 16;

const MAX_CHARS_PER_MESSAGE = 32_000;
const ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

type AgentChunk = [string, unknown];

class FirstOutputTimeoutError extends Error {}

function jsonError(message: string, status: number) {
  return Response.json({ error: message }, { status });
}

/** Threads are namespaced by user so one browser can't read another's chats. */
function threadConfig(userId: string, threadId: string) {
  return { configurable: { thread_id: `${userId}:${threadId}` } };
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
    return { status: 500, message: "The assistant got stuck using its tools. Please try rephrasing your question." };
  }
  return { status: 502, message: "Something went wrong while talking to Gemini. Please try again." };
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
    // Node updates: { nodeName: { messages: [...] } }. Used for tool status and sources.
    for (const [node, update] of Object.entries(chunk as Record<string, { messages?: BaseMessage[] }>)) {
      for (const message of update?.messages ?? []) {
        if (node === "agent" && AIMessage.isInstance(message)) {
          for (const call of message.tool_calls ?? []) {
            if (call.name === SEARCH_TOOL) yield { type: "search", query: String(call.args?.query ?? "") };
            if (call.name === SAVE_MEMORY_TOOL) yield { type: "memory", action: "saved", text: String(call.args?.memory ?? "") };
            if (call.name === FORGET_MEMORY_TOOL) yield { type: "memory", action: "forgotten" };
          }
        }
        if (node === "tools" && ToolMessage.isInstance(message) && message.name === SEARCH_TOOL) {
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

type RunInput = { userId: string; threadId: string; message: string };

/** Starts the agent with the first model that produces output in time. */
async function openRun({ userId, threadId, message }: RunInput, requestSignal: AbortSignal): Promise<OpenedRun> {
  const apiKey = process.env.GEMINI_API_KEY!;
  const tavilyApiKey = process.env.TAVILY_API_KEY;
  let lastError: unknown;

  for (const model of MODELS) {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), FIRST_OUTPUT_TIMEOUT_MS);

    try {
      const agent = createChatAgent({ model, apiKey, userId, tavilyApiKey });
      // Only the new message is sent: the checkpointer already holds the rest of the thread.
      const stream = await agent.stream(
        { messages: [new HumanMessage(message)] },
        {
          ...threadConfig(userId, threadId),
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

/** GET /api/chat?userId=…&threadId=… → the saved messages of a chat thread. */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const userId = params.get("userId") ?? "";
  const threadId = params.get("threadId") ?? "";
  if (!ID_PATTERN.test(userId) || !ID_PATTERN.test(threadId)) {
    return jsonError("Invalid user or thread id.", 400);
  }

  try {
    const agent = createChatAgent({ model: MODELS[0], apiKey: process.env.GEMINI_API_KEY ?? "", userId });
    const state = await agent.getState(threadConfig(userId, threadId));
    const messages: BaseMessage[] = state.values?.messages ?? [];
    return Response.json({ messages: toHistory(messages) });
  } catch (error) {
    console.error("[api/chat] Failed to load thread:", error);
    return jsonError("Could not load this chat.", 500);
  }
}

/** POST /api/chat { userId, threadId, message } → streamed NDJSON events. */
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

  const { userId, threadId, message } = (body ?? {}) as Record<string, unknown>;
  if (typeof userId !== "string" || !ID_PATTERN.test(userId) || typeof threadId !== "string" || !ID_PATTERN.test(threadId)) {
    return jsonError("Invalid user or thread id.", 400);
  }
  if (typeof message !== "string" || !message.trim()) {
    return jsonError("Message must be a non-empty string.", 400);
  }
  if (message.length > MAX_CHARS_PER_MESSAGE) {
    return jsonError("Your message is too long.", 413);
  }

  let run: OpenedRun;
  try {
    run = await openRun({ userId, threadId, message: message.trim() }, request.signal);
  } catch (error) {
    if (request.signal.aborted) return new Response(null, { status: 499 });
    console.error("[api/chat] Agent failed to start:", error);
    const { status, message: errorMessage } = describeError(error);
    return jsonError(errorMessage, status);
  }

  // Stream newline-delimited JSON events (see ChatStreamEvent).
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
