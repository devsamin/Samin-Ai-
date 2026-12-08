import "server-only";

import { SystemMessage, trimMessages, type BaseMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { ChatGoogle } from "@langchain/google/node";
import { MessagesAnnotation, START, StateGraph } from "@langchain/langgraph";
import { ToolNode, toolsCondition } from "@langchain/langgraph/prebuilt";
import { TavilySearch } from "@langchain/tavily";
import { z } from "zod";
import {
  completeTurns,
  FORGET_MEMORY_TOOL as FORGET_MEMORY_TOOL_NAME,
  SAVE_MEMORY_TOOL as SAVE_MEMORY_TOOL_NAME,
  SEARCH_TOOL as SEARCH_TOOL_NAME,
} from "./history";
import { getMemory, memoryNamespace } from "./memory";

// Roughly how much past conversation is sent to the model (the full thread stays saved).
const MAX_CONTEXT_TOKENS = 30_000;
const MAX_MEMORIES_IN_PROMPT = 100;

type Memory = { id: string; text: string };

function systemPrompt({ canSearch, memories }: { canSearch: boolean; memories: Memory[] }) {
  const today = new Date().toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });

  return [
    "Your name is Samin Assistant, an AI assistant created by Samin.",
    "Only introduce yourself when greeted or asked who you are, and then as Samin Assistant (never Samin Bot or Gemini). " +
      "Otherwise answer the question directly without stating your name.",
    "Be helpful, friendly and concise.",
    `Today's date is ${today}.`,
    canSearch
      ? `You can search the web with the ${SEARCH_TOOL_NAME} tool. Use it when the question needs current ` +
        "or recent information (news, prices, weather, sports, releases, events) or facts you are not sure about. " +
        "Do not search for greetings, general knowledge, coding help or creative writing. " +
        "When you use search results, mention the most relevant sources as Markdown links."
      : "You cannot browse the web. If asked about very recent events, say your information may be out of date.",
    "",
    "## Long-term memory",
    `You remember things about the user across all chats. Call ${SAVE_MEMORY_TOOL_NAME} when the user shares a lasting ` +
      "personal fact or preference (name, location, job, interests, goals, how they like answers) or asks you to remember something. " +
      "Save one short fact per call, written in the third person (e.g. \"User's favourite club is Barcelona\"). " +
      "Do not save temporary details, secrets or passwords, or anything already listed below. " +
      `If a fact changes or the user asks you to forget it, call ${FORGET_MEMORY_TOOL_NAME} with its id (then save the new fact if needed). ` +
      "Use memories naturally when relevant; don't list them unless asked.",
    memories.length
      ? "What you remember about the user:\n" + memories.map((m) => `- [${m.id}] ${m.text}`).join("\n")
      : "You don't remember anything about the user yet.",
    "",
    "Format answers with Markdown when it improves readability, " +
      "and always put code in fenced code blocks with a language tag.",
  ].join("\n");
}

/** A rough token estimate (≈4 characters per token) that needs no tokenizer. */
function countTokens(messages: BaseMessage[]) {
  return messages.reduce((total, m) => total + Math.ceil(JSON.stringify(m.content).length / 4) + 4, 0);
}

type AgentOptions = {
  model: string;
  apiKey: string;
  userId: string;
  tavilyApiKey?: string;
};

/**
 * A small LangGraph agent with memory:
 *
 *   START → agent ──(tool calls?)──→ tools ─┐
 *             ↑  └──(no tool calls)──→ END  │
 *             └─────────────────────────────┘
 *
 * - "agent" is Gemini (via LangChain); "tools" runs Tavily web search and the memory tools.
 * - Short-term memory: the checkpointer saves each thread (pass configurable.thread_id).
 * - Long-term memory: the store keeps facts about the user under [userId, "memories"].
 */
export function createChatAgent({ model, apiKey, userId, tavilyApiKey }: AgentOptions) {
  const { checkpointer, store } = getMemory();
  const namespace = memoryNamespace(userId);

  const saveMemory = tool(
    async ({ memory }) => {
      const id = Math.random().toString(36).slice(2, 10);
      await store.put(namespace, id, { text: memory });
      return `Saved memory ${id}.`;
    },
    {
      name: SAVE_MEMORY_TOOL_NAME,
      description: "Save a lasting fact or preference about the user to long-term memory.",
      schema: z.object({
        memory: z.string().describe("One short fact about the user, in the third person."),
      }),
    },
  );

  const forgetMemory = tool(
    async ({ id }) => {
      const existing = await store.get(namespace, id);
      if (!existing) return `No memory with id ${id}.`;
      await store.delete(namespace, id);
      return `Forgot memory ${id}.`;
    },
    {
      name: FORGET_MEMORY_TOOL_NAME,
      description: "Delete a memory that is wrong, outdated, or that the user asked you to forget.",
      schema: z.object({
        id: z.string().describe("The id of the memory, shown in square brackets in your memory list."),
      }),
    },
  );

  const tools = [
    saveMemory,
    forgetMemory,
    ...(tavilyApiKey ? [new TavilySearch({ maxResults: 5, topic: "general", tavilyApiKey })] : []),
  ];

  // Keep retries low: overloaded models are handled by falling back to another model instead.
  const llm = new ChatGoogle({ model, apiKey, maxRetries: 1 }).bindTools(tools);

  return new StateGraph(MessagesAnnotation)
    .addNode("agent", async (state) => {
      const memories = (await store.search(namespace, { limit: MAX_MEMORIES_IN_PROMPT })).map((item) => ({
        id: item.key,
        text: String(item.value.text ?? ""),
      }));
      const system = new SystemMessage(systemPrompt({ canSearch: Boolean(tavilyApiKey), memories }));

      // Skip unfinished earlier turns, and send only the most recent part of a long thread.
      const recent = await trimMessages(completeTurns(state.messages, { keepLast: true }), {
        strategy: "last",
        maxTokens: MAX_CONTEXT_TOKENS,
        tokenCounter: countTokens,
        startOn: "human",
      });

      // LangGraph passes the run's config (streaming callbacks, abort signal) through automatically.
      const response = await llm.invoke([system, ...recent]);
      return { messages: [response] };
    })
    .addNode("tools", new ToolNode(tools))
    .addEdge(START, "agent")
    .addConditionalEdges("agent", toolsCondition, ["tools", "__end__"])
    .addEdge("tools", "agent")
    .compile({ checkpointer, store });
}
