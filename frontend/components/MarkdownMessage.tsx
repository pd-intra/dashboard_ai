"use client";

/**
 * MarkdownMessage — renders an assistant message as markdown (spec 02
 * §Frontend rendering, M3bis). Built on `react-markdown` + `remark-gfm`
 * (GitHub-flavored markdown: tables, strikethrough, task lists, autolinks)
 * + `remark-breaks` (a single newline inside a paragraph renders as `<br>` —
 * chat-style line breaks, user decision 2026-12-16).
 *
 * Safety: react-markdown never uses `dangerouslySetInnerHTML` and no
 * `rehype-raw` plugin is loaded, so raw HTML in model output is rendered as
 * inert text (never as executable markup). Links open in a new tab with
 * `rel="noopener noreferrer"`. URLs are sanitized by react-markdown's
 * default `urlTransform` (javascript: etc. are dropped).
 *
 * Styling is hand-written Tailwind (no @tailwindcss/typography): headings are
 * scaled down so they fit inside a chat bubble, and every element matches the
 * light assistant bubble palette used by ChatPanel.
 */

import ReactMarkdown, { type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";

/**
 * Element renderers. Destructured props only (never spread `node`, which is
 * not a DOM attribute) — keeps React free of unknown-prop warnings.
 */
const COMPONENTS: Components = {
  // Headings scaled to fit a chat bubble (base text is text-sm).
  h1: ({ children }) => (
    <h1 className="text-lg font-bold">{children}</h1>
  ),
  h2: ({ children }) => (
    <h2 className="text-base font-bold">{children}</h2>
  ),
  h3: ({ children }) => (
    <h3 className="text-base font-semibold">{children}</h3>
  ),
  h4: ({ children }) => (
    <h4 className="text-sm font-semibold">{children}</h4>
  ),
  h5: ({ children }) => (
    <h5 className="text-sm font-semibold">{children}</h5>
  ),
  h6: ({ children }) => (
    <h6 className="text-sm font-semibold">{children}</h6>
  ),
  p: ({ children }) => <p>{children}</p>,
  ul: ({ children }) => (
    <ul className="list-disc space-y-1 pl-5">{children}</ul>
  ),
  ol: ({ children }) => (
    <ol className="list-decimal space-y-1 pl-5">{children}</ol>
  ),
  li: ({ children }) => <li>{children}</li>,
  strong: ({ children }) => (
    <strong className="font-semibold">{children}</strong>
  ),
  em: ({ children }) => <em className="italic">{children}</em>,
  del: ({ children }) => <del>{children}</del>,
  a: ({ children, href }) => (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-blue-700 underline hover:text-blue-900"
    >
      {children}
    </a>
  ),
  blockquote: ({ children }) => (
    <blockquote className="border-l-2 border-neutral-300 pl-3 text-neutral-600">
      {children}
    </blockquote>
  ),
  // Fenced code block: dark slab, monospace, horizontally scrollable, and the
  // inline `code` styles below are neutralized for the nested <code>.
  pre: ({ children }) => (
    <pre className="overflow-x-auto rounded-lg bg-neutral-800 p-3 text-xs leading-relaxed text-neutral-100 [&_code]:m-0 [&_code]:bg-transparent [&_code]:p-0 [&_code]:text-inherit">
      {children}
    </pre>
  ),
  code: ({ children }) => (
    <code className="rounded bg-neutral-200 px-1 py-0.5 font-mono text-[0.9em]">
      {children}
    </code>
  ),
  table: ({ children }) => (
    <div className="overflow-x-auto">
      <table className="min-w-full border-collapse text-xs">
        {children}
      </table>
    </div>
  ),
  th: ({ children }) => (
    <th className="border border-neutral-300 bg-neutral-200 px-2 py-1 text-left font-semibold">
      {children}
    </th>
  ),
  td: ({ children }) => (
    <td className="border border-neutral-300 px-2 py-1">{children}</td>
  ),
  hr: () => <hr className="border-neutral-300" />,
};

interface MarkdownMessageProps {
  /** Raw markdown source (assistant message content, or a streamed partial). */
  content: string;
}

/**
 * Renders `content` as markdown. Incomplete markdown mid-stream (e.g. an
 * unclosed fenced code block) is tolerated by react-markdown: it renders what
 * is parseable so far and never throws, so streaming deltas stay safe.
 * `remark-breaks` is a pure mdast transform (soft line breaks become `Break`
 * nodes), so partial input stays streaming-safe as well.
 */
export default function MarkdownMessage({ content }: MarkdownMessageProps) {
  return (
    <div className="[&>*+*]:mt-2">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkBreaks]}
        components={COMPONENTS}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
