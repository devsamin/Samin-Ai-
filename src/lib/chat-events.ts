// Shared between the API route and the chat UI.

export type Source = { title: string; url: string };

/** One line of the /api/chat response stream (newline-delimited JSON). */
export type ChatStreamEvent =
  | { type: "text"; text: string }
  | { type: "search"; query: string }
  | { type: "sources"; sources: Source[] }
  | { type: "error"; message: string };
