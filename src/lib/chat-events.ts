// Shared between the API route and the chat UI.

export type Source = { title: string; url: string };

/** One line of the POST /api/chat response stream (newline-delimited JSON). */
export type ChatStreamEvent =
  | { type: "text"; text: string }
  | { type: "search"; query: string }
  | { type: "sources"; sources: Source[] }
  | { type: "memory"; action: "saved" | "forgotten"; text?: string }
  | { type: "error"; message: string };

/** A message of a saved chat thread, as returned by GET /api/chat. */
export type HistoryMessage = {
  role: "user" | "assistant";
  content: string;
  searches?: string[];
  sources?: Source[];
  memories?: string[];
};
