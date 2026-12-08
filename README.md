# Samin Assistant

A minimal, dark-themed personal AI chatbot that can search the web and remembers you.

- **Next.js** (App Router), **TypeScript**, **Tailwind CSS**, **Lucide** icons
- **Gemini** through LangChain (`@langchain/google`)
- **LangGraph** agent loop with a **Tavily** web-search tool (`@langchain/tavily`)
- **Memory** on the server: LangGraph checkpointer + store, saved to a local SQLite file

## Setup

```bash
npm install
cp .env.example .env.local   # then fill in your keys
npm run dev                  # http://localhost:3000
```

Production:

```bash
npm run build && npm start
```

## Configuration (`.env.local`)

| Variable | Required | Default |
| --- | --- | --- |
| `GEMINI_API_KEY` | yes | — |
| `TAVILY_API_KEY` | no | Web search is turned off without it |
| `GEMINI_MODEL` | no | `gemini-3.5-flash-lite` |
| `GEMINI_FALLBACK_MODEL` | no | `gemini-3.1-flash-lite` (used when the main model is overloaded, unavailable, or produces nothing within 20 s) |
| `MEMORY_DB_PATH` | no | `./data/memory.sqlite` |

Keys are only read on the server; they are never sent to the browser.

## How it works

```
START → agent (Gemini) ──tool call?──→ tools (Tavily search) ─┐
          ↑    └──────── no ─────────→ END                    │
          └───────────────────────────────────────────────────┘
```

The model decides when to search (news, prices, weather, recent events…) and answers
directly otherwise. `/api/chat` streams newline-delimited JSON events
(`text`, `search`, `sources`, `error`) that the UI renders as streaming text,
a "Searching the web…" status, and source links.

## Memory

Following the [LangGraph memory concepts](https://docs.langchain.com/oss/javascript/concepts/memory):

- **Short-term (per chat):** the graph is compiled with a `SqliteSaver` checkpointer. Each chat is a
  thread (`thread_id`), so the browser only sends the new message and a page refresh restores the chat.
  Long threads are trimmed with `trimMessages` before reaching the model; the full thread stays saved.
- **Long-term (across chats):** a SQLite-backed LangGraph `BaseStore` keeps facts about the user under
  the `[userId, "memories"]` namespace. The agent writes them "in the hot path" with `save_memory` /
  `forget_memory` tools, and they are added to the system prompt on every turn.

There is no login: the browser keeps an anonymous user id and the current chat id in `localStorage`.
Everything is stored in `data/memory.sqlite` (git-ignored). Delete that file to wipe all memory.
This needs a persistent disk, so it suits running locally or on a VPS; serverless hosts such as Vercel
don't keep local files between requests.

## Structure

```
src/lib/agent.ts               LangGraph agent: Gemini + Tavily + memory tools
src/lib/memory.ts              SQLite checkpointer (short-term) + SQLite store (long-term)
src/lib/history.ts             Converts saved threads for the UI; skips unfinished turns
src/lib/chat-events.ts         Stream event types shared by server and UI
src/app/api/chat/route.ts      POST: stream a reply · GET: load a saved chat
src/components/chat.tsx        Chat state, streaming, scrolling, new chat, stop, retry
src/components/chat-input.tsx  Auto-growing input (Enter = send, Shift+Enter = new line)
src/components/message.tsx     Messages, search status, sources, copy button
src/components/markdown.tsx    Markdown + syntax-highlighted code blocks
```
