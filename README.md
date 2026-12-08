# Samin Assistant

A minimal, dark-themed personal AI chatbot that can search the web.

- **Next.js** (App Router), **TypeScript**, **Tailwind CSS**, **Lucide** icons
- **Gemini** through LangChain (`@langchain/google`)
- **LangGraph** agent loop with a **Tavily** web-search tool (`@langchain/tavily`)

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

## Structure

```
src/lib/agent.ts               LangGraph agent: Gemini + Tavily tool
src/lib/chat-events.ts         Stream event types shared by server and UI
src/app/api/chat/route.ts      Validation, model fallback, NDJSON streaming, errors
src/components/chat.tsx        Chat state, streaming, scrolling, new chat, stop, retry
src/components/chat-input.tsx  Auto-growing input (Enter = send, Shift+Enter = new line)
src/components/message.tsx     Messages, search status, sources, copy button
src/components/markdown.tsx    Markdown + syntax-highlighted code blocks
```
