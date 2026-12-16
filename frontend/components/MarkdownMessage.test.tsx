/**
 * MarkdownMessage (spec 02 §Frontend rendering, M3bis): assistant markdown
 * renders as real HTML (bold/italic/strikethrough, lists, inline + fenced
 * code, GFM tables, blockquotes, links, headings, hr), raw HTML from model
 * output is never executed (no rehype-raw), links open in a new tab with
 * noopener noreferrer, dangerous URLs stay sanitized, incomplete markdown
 * mid-stream does not crash, and empty content is harmless.
 */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import MarkdownMessage from "@/components/MarkdownMessage";

function renderMarkdown(content: string) {
  return render(<MarkdownMessage content={content} />);
}

afterEach(() => {
  cleanup();
});

describe("MarkdownMessage — formatting", () => {
  it("renders bold, italic, and strikethrough as real elements", () => {
    renderMarkdown("This is **bold**, *italic*, and ~~gone~~.");

    expect(screen.getByText("bold").tagName).toBe("STRONG");
    expect(screen.getByText("italic").tagName).toBe("EM");
    expect(screen.getByText("gone").tagName).toBe("DEL");
  });

  it("renders paragraphs and scaled headings", () => {
    const { container } = renderMarkdown("# Title\n\nBody text.");

    expect(
      screen.getByRole("heading", { level: 1, name: "Title" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Body text.")).toBeInTheDocument();
    expect(container.querySelectorAll("p")).toHaveLength(1);
  });

  it("renders bullet lists with nesting", () => {
    const { container } = renderMarkdown("- first\n- second\n  - nested");

    const outerUl = container.querySelector("ul");
    expect(outerUl).not.toBeNull();
    expect(outerUl?.querySelectorAll(":scope > li")).toHaveLength(2);
    // The nested list lives inside a list item.
    expect(outerUl?.querySelector("li ul")).not.toBeNull();
    expect(container.querySelectorAll("li")).toHaveLength(3);
  });

  it("renders ordered lists", () => {
    const { container } = renderMarkdown("1. one\n2. two");

    expect(container.querySelector("ol")).not.toBeNull();
    expect(container.querySelectorAll("ol > li")).toHaveLength(2);
  });

  it("renders inline code and fenced code blocks (whitespace preserved)", () => {
    const { container } = renderMarkdown(
      "Use `npm test` to run.\n\n```js\nconst x = 1;\nconst y = 2;\n```",
    );

    const inlineCode = container.querySelector("p code");
    expect(inlineCode).not.toBeNull();
    expect(inlineCode?.textContent).toBe("npm test");

    const pre = container.querySelector("pre");
    expect(pre).not.toBeNull();
    expect(pre?.querySelector("code")?.textContent).toBe(
      "const x = 1;\nconst y = 2;\n",
    );
  });

  it("renders GFM tables", () => {
    const { container } = renderMarkdown(
      "| Doc | Status |\n| --- | --- |\n| report.pdf | ready |",
    );

    expect(container.querySelector("table")).not.toBeNull();
    expect(container.querySelectorAll("th")).toHaveLength(2);
    expect(container.querySelectorAll("td")).toHaveLength(2);
    expect(screen.getByText("report.pdf")).toBeInTheDocument();
    expect(screen.getByText("ready")).toBeInTheDocument();
  });

  it("renders blockquotes and horizontal rules", () => {
    const { container } = renderMarkdown("> Quoted line\n\n---\n\nAfter.");

    expect(container.querySelector("blockquote")).not.toBeNull();
    expect(screen.getByText("Quoted line")).toBeInTheDocument();
    expect(container.querySelector("hr")).not.toBeNull();
    expect(screen.getByText("After.")).toBeInTheDocument();
  });

  it("autolinks bare URLs (remark-gfm)", () => {
    renderMarkdown("Source: https://example.com/report");

    const link = screen.getByRole("link", { name: "https://example.com/report" });
    expect(link).toHaveAttribute("href", "https://example.com/report");
    expect(link).toHaveAttribute("target", "_blank");
  });
});

describe("MarkdownMessage — line breaks (remark-breaks)", () => {
  it("renders a single newline inside a paragraph as a <br> line break", () => {
    // Chat-style rendering (user decision 2026-12-16): "line one\nline
    // two" stays ONE paragraph with a hard break, not two paragraphs.
    const { container } = renderMarkdown("line one\nline two");

    const paragraphs = container.querySelectorAll("p");
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0].querySelector("br")).not.toBeNull();
    expect(paragraphs[0].textContent).toContain("line one");
    expect(paragraphs[0].textContent).toContain("line two");
  });

  it("keeps a blank line as a paragraph separator without stray breaks", () => {
    const { container } = renderMarkdown("first\n\nsecond");

    expect(container.querySelectorAll("p")).toHaveLength(2);
    expect(container.querySelector("br")).toBeNull();
  });

  it("does not turn a trailing newline into an empty break", () => {
    // A naive split("\n").join("<br>") would leave a dangling <br> here.
    const { container } = renderMarkdown("just one line\n");

    expect(container.querySelector("br")).toBeNull();
    expect(container.textContent).toContain("just one line");
  });
});

describe("MarkdownMessage — links", () => {
  it("opens markdown links in a new tab with noopener noreferrer", () => {
    renderMarkdown("See [the docs](https://example.com/docs) for more.");

    const link = screen.getByRole("link", { name: "the docs" });
    expect(link).toHaveAttribute("href", "https://example.com/docs");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("sanitizes dangerous URLs (default urlTransform)", () => {
    const { container } = renderMarkdown("[click](javascript:alert(1))");

    // react-markdown's default urlTransform empties dangerous protocols, so
    // the javascript: URL never reaches the DOM.
    const anchor = container.querySelector("a");
    expect(anchor?.getAttribute("href") ?? "").not.toContain("javascript:");
    expect(container.textContent).toContain("click");
    // An emptied href also drops the accessible link role: nothing actionable.
    expect(screen.queryAllByRole("link")).toHaveLength(0);
  });
});

describe("MarkdownMessage — safety (no raw HTML)", () => {
  it("never turns raw HTML in model output into elements", () => {
    const { container } = renderMarkdown(
      '<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">',
    );

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("[onerror]")).toBeNull();
    expect(container.querySelector("iframe, object, embed")).toBeNull();
  });

  it("shows raw HTML as inert text instead", () => {
    const { container } = renderMarkdown("<b>not bold</b>");

    // No element was created from the tag; the markup is visible as text.
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toContain("<b>not bold</b>");
  });
});

describe("MarkdownMessage — streaming", () => {
  it("re-renders incrementally as streamed content grows", () => {
    const { container, rerender } = render(
      <MarkdownMessage content="**bo" />,
    );
    // Unclosed emphasis is literal text until the closing marker arrives.
    expect(container.textContent).toContain("**bo");

    rerender(<MarkdownMessage content="**bold**" />);
    expect(screen.getByText("bold").tagName).toBe("STRONG");
  });

  it("tolerates an incomplete fenced code block mid-stream", () => {
    const { container } = renderMarkdown("```js\nconst x = ");

    const pre = container.querySelector("pre");
    expect(pre).not.toBeNull();
    expect(pre?.textContent).toContain("const x =");
  });

  it("tolerates half-received tables and unclosed fences", () => {
    // Markdown source lives in expression containers ({...}) so the \n
    // escapes become real newlines; a JSX attribute string would keep them
    // literal (one long line, no fence structure).
    const { container, rerender } = render(
      <MarkdownMessage content={"| Doc | Status |\n| --- |"} />,
    );
    // A half table never crashes; whatever parses so far stays visible.
    expect(container.textContent).toBeTruthy();

    expect(() =>
      rerender(<MarkdownMessage content={"```js\nconst x = 1;"} />),
    ).not.toThrow();
    // The unclosed fence renders as a (partial) code block, not nothing.
    expect(container.querySelector("pre")?.textContent).toContain(
      "const x = 1;",
    );
  });
});

describe("MarkdownMessage — empty content", () => {
  it("renders nothing harmful for an empty string", () => {
    const { container } = renderMarkdown("");

    expect(container.textContent).toBe("");
    expect(
      container.querySelector("script, img, iframe, object, embed"),
    ).toBeNull();
  });
});
