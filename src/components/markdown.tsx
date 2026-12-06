"use client";

import { memo, useRef, type ComponentProps } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import CopyButton from "./copy-button";

function CodeBlock({ children, ...props }: ComponentProps<"pre">) {
  const ref = useRef<HTMLPreElement>(null);

  // Find the language from the <code class="language-xyz"> child.
  let language = "";
  const child = Array.isArray(children) ? children[0] : children;
  if (child && typeof child === "object" && "props" in child) {
    const className = (child.props as { className?: string }).className ?? "";
    language = /language-([\w-]+)/.exec(className)?.[1] ?? "";
  }

  return (
    <div className="group/code my-4 overflow-hidden rounded-xl border border-white/[0.07] bg-[#0d0d10]">
      <div className="flex items-center justify-between border-b border-white/[0.06] bg-white/[0.02] py-1 pr-1.5 pl-4">
        <span className="font-mono text-xs text-zinc-500">{language || "code"}</span>
        <CopyButton text={() => ref.current?.innerText ?? ""} label="Copy" />
      </div>
      <pre ref={ref} {...props} className="overflow-x-auto p-4">
        {children}
      </pre>
    </div>
  );
}

const components: Components = {
  pre: CodeBlock,
  a: ({ children, ...props }) => (
    <a {...props} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  ),
};

function Markdown({ content }: { content: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[[rehypeHighlight, { detect: true }]]}
        components={components}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}

export default memo(Markdown);
