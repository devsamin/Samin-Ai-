import "server-only";

import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import type { HistoryMessage, Source } from "./chat-events";

export const SEARCH_TOOL = "tavily_search";
export const SAVE_MEMORY_TOOL = "save_memory";
export const FORGET_MEMORY_TOOL = "forget_memory";

/** True for an assistant message that is a final answer (not a request to run tools). */
export function isFinalAnswer(message: BaseMessage) {
  return AIMessage.isInstance(message) && !message.tool_calls?.length;
}

/** Splits a thread into turns, each starting with a user message. */
function splitTurns(messages: BaseMessage[]) {
  const turns: BaseMessage[][] = [];
  for (const message of messages) {
    if (HumanMessage.isInstance(message) || turns.length === 0) turns.push([]);
    turns[turns.length - 1].push(message);
  }
  return turns;
}

/**
 * Drops turns that never got a final answer (a request that failed, was stopped,
 * or was retried), so the history sent to the model is always valid.
 * The last turn is kept as-is when `keepLast` is set: it is the one being answered.
 */
export function completeTurns(messages: BaseMessage[], { keepLast }: { keepLast: boolean }) {
  const turns = splitTurns(messages);
  return turns
    .filter((turn, i) => (keepLast && i === turns.length - 1) || (turn.length > 0 && isFinalAnswer(turn[turn.length - 1])))
    .flat();
}

/** Pulls the result list out of a Tavily tool response. */
export function sourcesFrom(message: ToolMessage): Source[] {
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

/** Converts a saved LangGraph thread into the messages the chat UI shows. */
export function toHistory(messages: BaseMessage[]): HistoryMessage[] {
  const out: HistoryMessage[] = [];
  for (const turn of splitTurns(completeTurns(messages, { keepLast: false }))) {
    const assistant: HistoryMessage = { role: "assistant", content: "" };
    for (const message of turn) {
      if (HumanMessage.isInstance(message)) {
        out.push({ role: "user", content: message.text });
      } else if (AIMessage.isInstance(message)) {
        for (const call of message.tool_calls ?? []) {
          if (call.name === SEARCH_TOOL) (assistant.searches ??= []).push(String(call.args?.query ?? ""));
          if (call.name === SAVE_MEMORY_TOOL) (assistant.memories ??= []).push(String(call.args?.memory ?? ""));
        }
        if (message.text) assistant.content = message.text;
      } else if (ToolMessage.isInstance(message) && message.name === SEARCH_TOOL) {
        const seen = new Set(assistant.sources?.map((s) => s.url));
        (assistant.sources ??= []).push(...sourcesFrom(message).filter((s) => !seen.has(s.url)));
      }
    }
    if (assistant.content) out.push(assistant);
  }
  return out;
}
