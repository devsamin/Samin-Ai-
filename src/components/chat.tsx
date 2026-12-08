"use client";

import { AlertCircle, ArrowDown, RotateCcw, SquarePen } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatStreamEvent, HistoryMessage } from "@/lib/chat-events";
import ChatInput from "./chat-input";
import Message, { BotAvatar, type ChatMessage } from "./message";

function newId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

const USER_ID_KEY = "samin-assistant:user-id";
const THREAD_ID_KEY = "samin-assistant:thread-id";

/** A random id that also works on plain-http LAN addresses (where crypto.randomUUID is unavailable). */
function randomId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Reads an id from localStorage, creating it if missing. */
function storedId(key: string, { fresh = false } = {}) {
  try {
    const existing = localStorage.getItem(key);
    if (!fresh && existing && /^[A-Za-z0-9_-]{8,64}$/.test(existing)) return existing;
    const id = randomId();
    localStorage.setItem(key, id);
    return id;
  } catch {
    return randomId(); // storage blocked (e.g. some private modes): memory lasts for this page only
  }
}

function toErrorMessage(err: unknown) {
  // fetch / stream read failures surface as TypeErrors with browser-specific text.
  if (err instanceof TypeError) return "Connection lost. Check your network and try again.";
  if (err instanceof Error && err.message) return err.message;
  return "Something went wrong. Please try again.";
}

export default function Chat() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // True until the saved chat (if any) has been loaded from the server.
  const [restoring, setRestoring] = useState(true);
  // Who is chatting (for long-term memory) and which chat thread (for short-term memory).
  const ids = useRef<{ userId: string; threadId: string } | null>(null);
  const scrollToEnd = useRef(false);

  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLElement>(null);
  const latestTurnRef = useRef<HTMLDivElement>(null);
  const scrollToLatestTurn = useRef(false);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [showScrollDown, setShowScrollDown] = useState(false);

  const isEmpty = messages.length === 0;
  const streamingId = isLoading ? messages.at(-1)?.id : undefined;

  // The latest question + answer form one "turn". It is given at least the height
  // of the chat area so the question can sit at the top of the screen while the
  // answer streams in below it (ChatGPT-style). Nothing is auto-scrolled during
  // streaming, so the start of the answer always stays readable, even on mobile.
  const lastUserIndex = messages.findLastIndex((m) => m.role === "user");
  const earlierMessages = lastUserIndex > 0 ? messages.slice(0, lastUserIndex) : [];
  const latestTurn = lastUserIndex > 0 ? messages.slice(lastUserIndex) : messages;
  // 24px top padding + 40px bottom padding of the message list.
  const turnMinHeight = Math.max(viewportHeight - 64, 0);

  function updateScrollDown() {
    const el = scrollRef.current;
    if (!el) return;
    setShowScrollDown(el.scrollHeight - el.scrollTop - el.clientHeight > 120);
  }

  // Track the chat area's height (changes with screen rotation, mobile keyboard, input growth).
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setViewportHeight(el.clientHeight));
    observer.observe(el);
    return () => observer.disconnect();
  }, [isEmpty]);

  // Restore the current chat from server memory, so a refresh doesn't lose it.
  useEffect(() => {
    const userId = storedId(USER_ID_KEY);
    const threadId = storedId(THREAD_ID_KEY);
    ids.current = { userId, threadId };

    const controller = new AbortController();
    const query = new URLSearchParams({ userId, threadId });
    fetch(`/api/chat?${query}`, { signal: controller.signal })
      .then((res) => (res.ok ? (res.json() as Promise<{ messages?: HistoryMessage[] }>) : null))
      .then((data) => {
        if (!data?.messages?.length) return;
        scrollToEnd.current = true;
        setMessages(data.messages.map((m) => ({ ...m, id: newId() })));
      })
      .catch(() => {})
      .finally(() => {
        if (!controller.signal.aborted) setRestoring(false);
      });
    return () => controller.abort();
  }, []);

  // After sending, bring the new question to the top of the chat area.
  // After restoring a saved chat, jump to its end.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const turn = latestTurnRef.current;
    if (scrollToEnd.current && el) {
      scrollToEnd.current = false;
      el.scrollTop = el.scrollHeight;
      return;
    }
    if (!scrollToLatestTurn.current || !el || !turn) return;
    scrollToLatestTurn.current = false;
    el.scrollTo({ top: Math.max(turn.offsetTop - 24, 0), behavior: "smooth" });
  }, [messages, viewportHeight]);

  // Show the "scroll down" button when new content lands below the visible area.
  useEffect(() => {
    const id = requestAnimationFrame(updateScrollDown);
    return () => cancelAnimationFrame(id);
  }, [messages, error, viewportHeight]);

  // Cancel any in-flight request if the page goes away.
  useEffect(() => () => abortRef.current?.abort(), []);

  async function generate(history: ChatMessage[]) {
    if (!ids.current) return;
    const { userId, threadId } = ids.current;
    const assistantId = newId();
    const controller = new AbortController();
    abortRef.current = controller;
    scrollToLatestTurn.current = true;

    setMessages([...history, { id: assistantId, role: "assistant", content: "" }]);
    setIsLoading(true);
    setError(null);

    let received = "";
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Only the new message is sent: the server remembers the rest of the thread.
        body: JSON.stringify({ userId, threadId, message: history.at(-1)?.content ?? "" }),
        signal: controller.signal,
      });

      if (!res.ok || !res.body) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(data?.error ?? `Request failed (${res.status}). Please try again.`);
      }

      const update = (patch: (m: ChatMessage) => Partial<ChatMessage>) =>
        setMessages((prev) => prev.map((m) => (m.id === assistantId ? { ...m, ...patch(m) } : m)));

      // The response is newline-delimited JSON: one ChatStreamEvent per line.
      const handleEvent = (event: ChatStreamEvent) => {
        switch (event.type) {
          case "text":
            received += event.text;
            update(() => ({ content: received }));
            break;
          case "search":
            update((m) => ({ searches: [...(m.searches ?? []), event.query] }));
            break;
          case "sources":
            update((m) => {
              const seen = new Set(m.sources?.map((s) => s.url));
              return { sources: [...(m.sources ?? []), ...event.sources.filter((s) => !seen.has(s.url))] };
            });
            break;
          case "memory":
            update((m) => ({ memories: [...(m.memories ?? []), event.action === "saved" ? (event.text ?? "") : ""] }));
            break;
          case "error":
            throw new Error(event.message);
        }
      };

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        const lines = buffer.split("\n");
        buffer = done ? "" : (lines.pop() ?? "");
        for (const line of lines) {
          if (line.trim()) handleEvent(JSON.parse(line) as ChatStreamEvent);
        }
        if (done) break;
      }

      if (!received.trim()) {
        throw new Error("Gemini returned an empty response. Please try again.");
      }
    } catch (err) {
      if (!controller.signal.aborted) setError(toErrorMessage(err));
    } finally {
      // Drop the placeholder if nothing arrived (error or stopped before the first token).
      if (!received.trim()) {
        setMessages((prev) => prev.filter((m) => m.id !== assistantId));
      }
      if (abortRef.current === controller) {
        abortRef.current = null;
        setIsLoading(false);
      }
    }
  }

  function handleSend() {
    const text = input.trim();
    if (!text || isLoading) return;
    setInput("");
    generate([...messages, { id: newId(), role: "user", content: text }]);
  }

  function handleRetry() {
    const lastUser = messages.findLastIndex((m) => m.role === "user");
    if (lastUser === -1 || isLoading) return;
    generate(messages.slice(0, lastUser + 1));
  }

  function handleStop() {
    abortRef.current?.abort();
  }

  function handleNewChat() {
    abortRef.current?.abort();
    abortRef.current = null;
    // A new thread starts with empty short-term memory; long-term memories carry over.
    if (ids.current) ids.current.threadId = storedId(THREAD_ID_KEY, { fresh: true });
    setMessages([]);
    setInput("");
    setError(null);
    setIsLoading(false);
  }

  function handleScrollDown() {
    const el = scrollRef.current;
    el?.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }

  const inputProps = {
    value: input,
    onChange: setInput,
    onSubmit: handleSend,
    onStop: handleStop,
    isLoading,
  };

  return (
    <div className="relative flex h-dvh flex-col overflow-hidden">
      {/* Ambient glow */}
      <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-[520px] overflow-hidden">
        <div className="animate-glow absolute top-[-300px] left-1/2 h-[560px] w-[900px] max-w-[160vw] -translate-x-1/2 rounded-full bg-[radial-gradient(closest-side,rgba(124,58,237,0.22),rgba(56,189,248,0.07),transparent)] blur-2xl" />
      </div>

      <header className="relative z-10 flex h-14 shrink-0 items-center justify-between px-4 sm:px-6">
        <div className="flex items-center gap-2.5">
          <BotAvatar />
          <span className="text-[15px] font-medium tracking-tight text-zinc-200">Samin Assistant</span>
        </div>
        <button
          type="button"
          onClick={handleNewChat}
          disabled={isEmpty}
          aria-label="New chat"
          title="New chat"
          className="inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/[0.03] px-3.5 py-2 text-sm text-zinc-300 transition-all duration-200 hover:border-white/20 hover:bg-white/[0.07] hover:text-white disabled:pointer-events-none disabled:opacity-0"
        >
          <SquarePen className="size-4" strokeWidth={1.75} />
          <span className="hidden sm:inline">New chat</span>
        </button>
      </header>

      {isEmpty && restoring ? (
        <main className="flex-1" aria-busy="true" />
      ) : isEmpty ? (
        <main className="relative z-10 flex flex-1 flex-col items-center justify-center px-4 pb-[14vh]">
          <div className="animate-fade-up w-full max-w-2xl">
            <h1 className="bg-gradient-to-r from-sky-300 via-violet-300 to-fuchsia-300 bg-clip-text text-center text-4xl font-semibold tracking-tight text-transparent sm:text-5xl">
              Hello, I&rsquo;m Samin Assistant
            </h1>
            <p className="mt-3 text-center text-base text-zinc-400 sm:text-lg">
              How can I help you today?
            </p>
            <div className="mt-10">
              <ChatInput {...inputProps} />
            </div>
          </div>
        </main>
      ) : (
        <>
          <main
            ref={scrollRef}
            onScroll={updateScrollDown}
            className="relative z-10 flex-1 overflow-y-auto overscroll-contain"
          >
            <div className="mx-auto flex w-full max-w-3xl flex-col gap-8 px-4 pt-6 pb-10 sm:px-6">
              {earlierMessages.map((message) => (
                <Message key={message.id} message={message} isStreaming={message.id === streamingId} />
              ))}

              <div ref={latestTurnRef} className="flex flex-col gap-8" style={{ minHeight: turnMinHeight }}>
                {latestTurn.map((message) => (
                  <Message key={message.id} message={message} isStreaming={message.id === streamingId} />
                ))}

                {error && (
                  <div className="animate-fade-up flex items-start gap-3 rounded-2xl border border-red-500/20 bg-red-500/[0.07] px-4 py-3 text-sm text-red-200 sm:ml-12">
                    <AlertCircle className="mt-0.5 size-4 shrink-0 text-red-400" />
                    <p className="flex-1 leading-relaxed">{error}</p>
                    <button
                      type="button"
                      onClick={handleRetry}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-red-100 transition-colors hover:bg-red-500/15"
                    >
                      <RotateCcw className="size-3.5" />
                      Retry
                    </button>
                  </div>
                )}
              </div>
            </div>
          </main>

          <div className="relative z-10 shrink-0 px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6">
            <div aria-hidden className="pointer-events-none absolute inset-x-0 -top-10 h-10 bg-gradient-to-t from-background to-transparent" />
            <button
              type="button"
              onClick={handleScrollDown}
              aria-label="Scroll to bottom"
              tabIndex={showScrollDown ? 0 : -1}
              className={`absolute -top-12 left-1/2 grid size-9 -translate-x-1/2 place-items-center rounded-full border border-white/10 bg-zinc-900/90 text-zinc-300 shadow-lg shadow-black/40 backdrop-blur transition-all duration-200 hover:text-white ${
                showScrollDown ? "opacity-100" : "pointer-events-none translate-y-2 opacity-0"
              }`}
            >
              <ArrowDown className="size-4" />
            </button>
            <div className="mx-auto max-w-3xl">
              <ChatInput {...inputProps} />
              <p className="mt-2.5 text-center text-xs text-zinc-600">
                AI can make mistakes. Check important information.
              </p>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
