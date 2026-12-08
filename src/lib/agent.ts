import "server-only";

import { SystemMessage } from "@langchain/core/messages";
import { ChatGoogle } from "@langchain/google/node";
import { MessagesAnnotation, START, StateGraph } from "@langchain/langgraph";
import { ToolNode, toolsCondition } from "@langchain/langgraph/prebuilt";
import { TavilySearch } from "@langchain/tavily";

export const SEARCH_TOOL_NAME = "tavily_search";

function systemPrompt(canSearch: boolean) {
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
    "Format answers with Markdown when it improves readability, " +
      "and always put code in fenced code blocks with a language tag.",
  ].join("\n");
}

type AgentOptions = {
  model: string;
  apiKey: string;
  tavilyApiKey?: string;
};

/**
 * A small LangGraph agent:
 *
 *   START → agent ──(tool calls?)──→ tools ─┐
 *             ↑  └──(no tool calls)──→ END  │
 *             └─────────────────────────────┘
 *
 * The "agent" node is Gemini (via LangChain) and the "tools" node runs Tavily web search.
 */
export function createChatAgent({ model, apiKey, tavilyApiKey }: AgentOptions) {
  const tools = tavilyApiKey
    ? [new TavilySearch({ maxResults: 5, topic: "general", tavilyApiKey })]
    : [];

  // Keep retries low: overloaded models are handled by falling back to another model instead.
  const chatModel = new ChatGoogle({ model, apiKey, maxRetries: 1 });
  const llm = tools.length ? chatModel.bindTools(tools) : chatModel;
  const system = new SystemMessage(systemPrompt(tools.length > 0));

  return new StateGraph(MessagesAnnotation)
    .addNode("agent", async (state) => {
      // LangGraph passes the run's config (streaming callbacks, abort signal) through automatically.
      const response = await llm.invoke([system, ...state.messages]);
      return { messages: [response] };
    })
    .addNode("tools", new ToolNode(tools))
    .addEdge(START, "agent")
    .addConditionalEdges("agent", toolsCondition, ["tools", "__end__"])
    .addEdge("tools", "agent")
    .compile();
}
