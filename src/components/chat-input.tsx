"use client";

import { ArrowUp, Square } from "lucide-react";
import { useEffect, useRef, type FormEvent, type KeyboardEvent } from "react";

type ChatInputProps = {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onStop: () => void;
  isLoading: boolean;
};

const MAX_HEIGHT = 200;

export default function ChatInput({ value, onChange, onSubmit, onStop, isLoading }: ChatInputProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const canSend = value.trim().length > 0 && !isLoading;

  // Grow the textarea with its content, up to MAX_HEIGHT.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`;
  }, [value]);

  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (canSend) onSubmit();
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // Enter sends, Shift+Enter adds a new line. Ignore Enter while an IME is composing.
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (canSend) onSubmit();
    }
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="relative flex items-end gap-2 rounded-[26px] border border-white/10 bg-zinc-900/80 p-2 pl-4 sm:pl-5 shadow-2xl shadow-black/40 backdrop-blur-xl transition-[border-color,box-shadow] duration-300 focus-within:border-white/20 focus-within:shadow-violet-950/30"
    >
      <textarea
        ref={textareaRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={handleKeyDown}
        placeholder="Ask anything, Samin…"
        rows={1}
        aria-label="Message"
        className="max-h-[200px] flex-1 resize-none bg-transparent py-2.5 text-base leading-6 sm:text-[15px] text-zinc-100 outline-none placeholder:text-zinc-500"
      />
      {isLoading ? (
        <button
          type="button"
          onClick={onStop}
          aria-label="Stop generating"
          title="Stop generating"
          className="grid size-10 shrink-0 place-items-center rounded-full bg-zinc-100 text-zinc-900 transition-transform hover:scale-105 active:scale-95"
        >
          <Square className="size-3.5" fill="currentColor" strokeWidth={0} />
        </button>
      ) : (
        <button
          type="submit"
          disabled={!canSend}
          aria-label="Send message"
          title="Send message"
          className="grid size-10 shrink-0 place-items-center rounded-full bg-zinc-100 text-zinc-900 transition-all duration-200 hover:scale-105 active:scale-95 disabled:scale-100 disabled:bg-zinc-800 disabled:text-zinc-600"
        >
          <ArrowUp className="size-5" strokeWidth={2.25} />
        </button>
      )}
    </form>
  );
}
