# Samin Assistant

A minimal, dark-themed personal AI chatbot built with Next.js (App Router), TypeScript, Tailwind CSS, Lucide icons and the Google Gemini API (`@google/genai`).

## Setup

```bash
npm install
cp .env.example .env.local   # then put your key in GEMINI_API_KEY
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
| `GEMINI_MODEL` | no | `gemini-3.5-flash-lite` |
| `GEMINI_FALLBACK_MODEL` | no | `gemini-3.1-flash-lite` (used when the main model is overloaded, unavailable, or sends no text within 20 s) |

The key is only read on the server in `src/app/api/chat/route.ts`; it is never sent to the browser.

## Structure

```
src/app/api/chat/route.ts   Gemini streaming endpoint + error handling
src/app/page.tsx            Renders the chat
src/components/chat.tsx     Chat state, streaming, new chat, stop, retry
src/components/chat-input.tsx  Auto-growing input (Enter = send, Shift+Enter = new line)
src/components/message.tsx  User / AI message layouts, typing indicator, copy button
src/components/markdown.tsx Markdown + syntax-highlighted code blocks with copy
```
