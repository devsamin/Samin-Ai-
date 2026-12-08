"use client";

import { Brain, Globe, Sparkles } from "lucide-react";
import type { Source } from "@/lib/chat-events";
import CopyButton from "./copy-button";
import Markdown from "./markdown";

export type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  /** Web searches the assistant ran for this answer. */
  searches?: string[];
  /** Pages returned by those searches. */
  sources?: Source[];
  /** Long-term memory updates: the saved fact, or "" when something was forgotten. */
  memories?: string[];
};

export function BotAvatar() {
  return (
    <div className="grid size-8 shrink-0 place-items-center rounded-full bg-gradient-to-br from-sky-400 via-violet-500 to-fuchsia-500 p-px shadow-lg shadow-violet-900/40">
      <div className="grid size-full place-items-center rounded-full bg-zinc-950">
        <Sparkles className="size-4 text-violet-300" strokeWidth={1.75} />
      </div>
    </div>
  );
}

function TypingDots() {
  return (
    <div className="flex h-7 items-center gap-1" aria-label="Samin Assistant is thinking" role="status">
      {[0, 150, 300].map((delay) => (
        <span
          key={delay}
          className="animate-dot size-1.5 rounded-full bg-zinc-400"
          style={{ animationDelay: `${delay}ms` }}
        />
      ))}
    </div>
  );
}

function SearchStatus({ queries, active }: { queries: string[]; active: boolean }) {
  const query = queries.at(-1);
  const extra = queries.length - 1;
  return (
    <div
      className="mb-3 flex min-h-7 items-center gap-2 text-sm text-zinc-400"
      role={active ? "status" : undefined}
    >
      <Globe className={`size-4 shrink-0 ${active ? "animate-pulse text-violet-300" : "text-zinc-500"}`} strokeWidth={1.75} />
      <span className={`min-w-0 truncate ${active ? "animate-shimmer" : ""}`}>
        {active ? "Searching the web" : "Searched the web"}
        {query && <span className="text-zinc-500"> for &ldquo;{query}&rdquo;</span>}
        {!active && extra > 0 && <span className="text-zinc-600"> +{extra} more</span>}
      </span>
    </div>
  );
}

function hostname(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function SourceList({ sources }: { sources: Source[] }) {
  return (
    <div className="animate-fade-up mt-4 flex flex-wrap gap-2">
      {sources.slice(0, 6).map((source, i) => (
        <a
          key={source.url}
          href={source.url}
          target="_blank"
          rel="noopener noreferrer"
          title={source.title}
          className="inline-flex max-w-[14rem] items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.03] py-1 pr-3 pl-1.5 text-xs text-zinc-400 transition-colors hover:border-white/20 hover:bg-white/[0.07] hover:text-zinc-100"
        >
          <span className="grid size-4 shrink-0 place-items-center rounded-full bg-white/10 text-[10px] text-zinc-300">
            {i + 1}
          </span>
          <span className="truncate">{hostname(source.url)}</span>
        </a>
      ))}
    </div>
  );
}

function MemoryNote({ memories }: { memories: string[] }) {
  const saved = memories.filter(Boolean);
  return (
    <div className="animate-fade-up mt-3 flex items-start gap-2 text-xs text-zinc-500" title={saved.join("\n")}>
      <Brain className="mt-px size-3.5 shrink-0 text-violet-400/80" strokeWidth={1.75} />
      <span className="min-w-0">
        Memory updated
        {saved.length > 0 && <span className="text-zinc-600"> · {saved.join(" · ")}</span>}
      </span>
    </div>
  );
}

type MessageProps = {
  message: ChatMessage;
  isStreaming: boolean;
};

export default function Message({ message, isStreaming }: MessageProps) {
  if (message.role === "user") {
    return (
      <div className="animate-fade-up flex justify-end">
        <div className="max-w-[85%] rounded-3xl rounded-br-lg bg-zinc-800/80 px-4 py-2.5 sm:px-5 sm:py-3 text-[15px] leading-relaxed whitespace-pre-wrap text-zinc-100 ring-1 ring-white/5 sm:max-w-[75%]">
          {message.content}
        </div>
      </div>
    );
  }

  const isThinking = isStreaming && !message.content;
  const searches = message.searches ?? [];
  const sources = message.sources ?? [];
  const memories = message.memories ?? [];

  return (
    <div className="animate-fade-up group flex gap-3 sm:gap-4">
      <BotAvatar />
      <div className="min-w-0 flex-1 pt-0.5">
        {searches.length > 0 && <SearchStatus queries={searches} active={isThinking} />}
        {isThinking ? searches.length === 0 && <TypingDots /> : <Markdown content={message.content} />}
        {!isStreaming && sources.length > 0 && <SourceList sources={sources} />}
        {!isStreaming && memories.length > 0 && <MemoryNote memories={memories} />}
        {!isStreaming && message.content && (
          <div className="mt-2 -ml-2 flex opacity-100 transition-opacity duration-200 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100">
            <CopyButton text={message.content} label="Copy" />
          </div>
        )}
      </div>
    </div>
  );
}
