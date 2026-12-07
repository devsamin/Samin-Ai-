import { ApiError, GoogleGenAI, type Content, type GenerateContentResponse } from "@google/genai";

// Models are tried in order. If one is overloaded, unavailable or too slow to
// start answering, the next one is used. Override in .env.local if you like.
const MODELS = [
  ...new Set([
    process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
    process.env.GEMINI_FALLBACK_MODEL || "gemini-3.1-flash-lite",
  ]),
];

// Give up on a model if it hasn't produced any text within this time.
const FIRST_TOKEN_TIMEOUT_MS = 20_000;
// HTTP statuses that mean "try the next model" rather than "fail now".
const FALLBACK_STATUSES = new Set([404, 408, 429, 500, 502, 503, 504]);

const SYSTEM_INSTRUCTION =
  "Your name is Samin Assistant, an AI assistant created by Samin. " +
  "When asked who you are, introduce yourself as Samin Assistant (never Samin Bot or Gemini). " +
  "Be helpful, friendly and concise. " +
  "Format answers with Markdown when it improves readability, " +
  "and always put code in fenced code blocks with a language tag.";

const MAX_MESSAGES = 100;
const MAX_CHARS_PER_MESSAGE = 32_000;

type ChatMessage = { role: "user" | "assistant"; content: string };

class FirstTokenTimeoutError extends Error {}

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

/** Turns an SDK / network error into a status code and a message safe to show users. */
function describeError(error: unknown): { status: number; message: string } {
  if (error instanceof FirstTokenTimeoutError) {
    return { status: 504, message: "Gemini is very busy and didn't respond in time. Please try again." };
  }
  if (error instanceof ApiError) {
    const raw = error.message ?? "";
    if (error.status === 400 && /api key/i.test(raw)) {
      return { status: 401, message: "The Gemini API key is invalid. Check GEMINI_API_KEY in .env.local." };
    }
    switch (error.status) {
      case 400:
        return { status: 400, message: "Gemini rejected the request. Try rephrasing your message." };
      case 401:
      case 403:
        return { status: error.status, message: "The Gemini API key is invalid or lacks permission for this model." };
      case 404:
        return { status: 404, message: "The configured Gemini model is not available. Set GEMINI_MODEL in .env.local to a current model." };
      case 429:
        return { status: 429, message: "Rate limit or quota reached. Please wait a moment and try again." };
      default:
        if (error.status >= 500) {
          return { status: 503, message: "Gemini is temporarily unavailable. Please try again." };
        }
        return { status: error.status || 500, message: "Gemini returned an unexpected error." };
    }
  }
  return { status: 502, message: "Could not reach Gemini. Check your network connection and try again." };
}

type OpenedStream = {
  model: string;
  firstText: string;
  rest: AsyncIterator<GenerateContentResponse>;
};

/**
 * Starts streaming from the first model that produces text in time.
 * Returns the first piece of text plus an iterator for the rest.
 */
async function openStream(ai: GoogleGenAI, contents: Content[], requestSignal: AbortSignal): Promise<OpenedStream> {
  let lastError: unknown;

  for (const model of MODELS) {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), FIRST_TOKEN_TIMEOUT_MS);

    try {
      const stream = await ai.models.generateContentStream({
        model,
        contents,
        config: {
          systemInstruction: SYSTEM_INSTRUCTION,
          abortSignal: AbortSignal.any([requestSignal, timeout.signal]),
          // The SDK otherwise retries up to 5 times with long backoff.
          httpOptions: { retryOptions: { attempts: 2, maxDelay: 2 } },
        },
      });

      const rest = stream[Symbol.asyncIterator]();
      let firstText = "";
      while (!firstText) {
        const { done, value } = await rest.next();
        if (done) break;
        firstText = value.text ?? "";
      }
      clearTimeout(timer);
      return { model, firstText, rest };
    } catch (error) {
      clearTimeout(timer);
      if (requestSignal.aborted) throw error;

      const timedOut = timeout.signal.aborted;
      const retryable = timedOut || (error instanceof ApiError && FALLBACK_STATUSES.has(error.status));
      if (!retryable) throw error;

      lastError = timedOut ? new FirstTokenTimeoutError(`${model} timed out`) : error;
      console.warn(
        `[api/chat] ${model} ${timedOut ? "did not respond in time" : `failed (${(error as ApiError).status})`}; trying next model`,
      );
    }
  }

  throw lastError;
}

export async function POST(request: Request) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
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

  // Gemini calls the assistant role "model". Empty turns are dropped (e.g. a stopped reply).
  const contents: Content[] = messages
    .filter((m) => m.content.trim())
    .map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    }));

  const ai = new GoogleGenAI({ apiKey });

  let opened: OpenedStream;
  try {
    opened = await openStream(ai, contents, request.signal);
  } catch (error) {
    if (request.signal.aborted) return new Response(null, { status: 499 });
    console.error("[api/chat] Gemini request failed:", error);
    const { status, message } = describeError(error);
    return jsonError(message, status);
  }

  const { firstText, rest, model } = opened;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        if (firstText) controller.enqueue(encoder.encode(firstText));
        while (true) {
          const { done, value } = await rest.next();
          if (done) break;
          if (value.text) controller.enqueue(encoder.encode(value.text));
        }
        controller.close();
      } catch (error) {
        if (request.signal.aborted) {
          controller.close();
          return;
        }
        console.error("[api/chat] Gemini stream failed:", error);
        controller.error(error);
      }
    },
    async cancel() {
      await rest.return?.();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Content-Type-Options": "nosniff",
      "X-Gemini-Model": model,
    },
  });
}
