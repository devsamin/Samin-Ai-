"use client";

import { Sparkles } from "lucide-react";
import CopyButton from "./copy-button";
import Markdown from "./markdown";

export type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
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

  return (
    <div className="animate-fade-up group flex gap-3 sm:gap-4">
      <BotAvatar />
      <div className="min-w-0 flex-1 pt-0.5">
        {isThinking ? <TypingDots /> : <Markdown content={message.content} />}
        {!isStreaming && message.content && (
          <div className="mt-2 -ml-2 flex opacity-100 transition-opacity duration-200 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100">
            <CopyButton text={message.content} label="Copy" />
          </div>
        )}
      </div>
    </div>
  );
}
