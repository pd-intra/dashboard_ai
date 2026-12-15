/**
 * DocumentList component (spec 01 "Document list"): rows with filename,
 * type, size, date and color-coded status badge; loading/empty/error
 * states; view-text, delete-with-confirm and retry (error only) actions.
 */

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import DocumentList from "@/components/DocumentList";
import { DEFAULT_CREATED_AT, makeDocument } from "@/test/fixtures";
import type { Document } from "@/lib/types";

type ListProps = import("react").ComponentProps<typeof DocumentList>;

function renderList(overrides: Partial<ListProps> = {}) {
  const props: ListProps = {
    documents: [],
    loading: false,
    error: null,
    onView: onViewMock,
    onDelete: onDeleteMock,
    onRetry: onRetryMock,
    ...overrides,
  };
  return render(<DocumentList {...props} />);
}

const onViewMock = vi.fn();
const onDeleteMock = vi.fn<(_: string) => Promise<string | null>>();
const onRetryMock = vi.fn<(_: string) => Promise<string | null>>();

function rowOf(filename: string): ReturnType<typeof within> {
  const name = screen.getByText(filename);
  const row = name.closest("li");
  if (!row) {
    throw new Error(`Row for ${filename} not found`);
  }
  return within(row as HTMLElement);
}

beforeEach(() => {
  onViewMock.mockReset();
  onDeleteMock.mockReset();
  onRetryMock.mockReset();
  onDeleteMock.mockResolvedValue(null);
  onRetryMock.mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("DocumentList — states", () => {
  it("shows a loading indicator while the first fetch is in flight", () => {
    renderList({ loading: true });

    expect(screen.getByRole("status")).toHaveTextContent("Loading documents…");
    expect(screen.queryByText(/No documents yet/)).not.toBeInTheDocument();
  });

  it("shows an empty-state message when there are no documents", () => {
    renderList({ documents: [] });

    expect(
      screen.getByText("No documents yet. Upload files above to get started."),
    ).toBeInTheDocument();
  });

  it("shows the list error as an alert", () => {
    renderList({ error: "Cannot reach the API." });

    expect(screen.getByRole("alert")).toHaveTextContent("Cannot reach the API.");
  });

  it("shows the document count next to the heading", () => {
    renderList({ documents: [makeDocument(), makeDocument({ id: "doc-2" })] });

    expect(screen.getByRole("heading", { name: /Documents/ })).toHaveTextContent("2");
  });
});

describe("DocumentList — row rendering", () => {
  it("renders filename, type, size, date and status badge", () => {
    const doc: Document = makeDocument({
      filename: "annual-report.pdf",
      size_bytes: 1536,
      file_type: "pdf",
      status: "ready",
    });
    renderList({ documents: [doc] });

    const row = rowOf("annual-report.pdf");
    expect(row.getByText("PDF")).toBeInTheDocument();
    expect(row.getByText(/1\.5 KB/)).toBeInTheDocument();
    // ISO date rendered through Intl: year is present, raw ISO is not.
    expect(row.getByText(/2026/)).toBeInTheDocument();
    expect(row.queryByText(DEFAULT_CREATED_AT)).not.toBeInTheDocument();
    expect(row.getByText("Ready")).toBeInTheDocument();
    expect(row.getByText("Ready").className).toContain("green");
  });

  it("renders the badge classes for each status family", () => {
    renderList({
      documents: [
        makeDocument({ id: "a", status: "error", error: "OCR failed" }),
        makeDocument({
          id: "b",
          filename: "scan.png",
          file_type: "image",
          status: "extracted_text_only",
        }),
      ],
    });

    expect(rowOf("report.pdf").getByText("Error").className).toContain("red");
    expect(
      rowOf("scan.png").getByText("Text only").className,
    ).toContain("amber");
    expect(rowOf("scan.png").getByText("Image")).toBeInTheDocument();
  });
});

describe("DocumentList — actions", () => {
  it("calls onView when View text is clicked", async () => {
    const user = userEvent.setup();
    renderList({ documents: [makeDocument({ id: "doc-9" })] });

    await user.click(screen.getByRole("button", { name: "View text" }));

    expect(onViewMock).toHaveBeenCalledWith("doc-9");
  });

  it("deletes only after the confirm dialog is accepted", async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    renderList({ documents: [makeDocument({ filename: "keep-me.pdf" })] });

    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(confirmSpy).toHaveBeenCalledWith(
      'Delete "keep-me.pdf"? This removes the file and all derived data.',
    );
    expect(onDeleteMock).not.toHaveBeenCalled();

    confirmSpy.mockReturnValue(true);
    await user.click(screen.getByRole("button", { name: "Delete" }));

    await waitFor(() => {
      expect(onDeleteMock).toHaveBeenCalledWith("doc-1");
    });
  });

  it("surfaces the error returned by a failed deletion", async () => {
    const user = userEvent.setup();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    onDeleteMock.mockResolvedValue("Failed to delete the document.");
    renderList({ documents: [makeDocument()] });

    await user.click(screen.getByRole("button", { name: "Delete" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Failed to delete the document.",
    );
  });

  it("renders Retry with the error reason only for failed documents", async () => {
    const user = userEvent.setup();
    renderList({
      documents: [
        makeDocument({ id: "ok", status: "ready" }),
        makeDocument({
          id: "bad",
          filename: "broken.docx",
          file_type: "docx",
          status: "error",
          error: "PDF parsing failed.",
        }),
      ],
    });

    // The healthy row has no Retry button.
    expect(
      rowOf("report.pdf").queryByRole("button", { name: "Retry" }),
    ).not.toBeInTheDocument();

    // The failed row shows its reason and a Retry button.
    expect(rowOf("broken.docx").getByText("PDF parsing failed.")).toBeInTheDocument();
    await user.click(
      rowOf("broken.docx").getByRole("button", { name: "Retry" }),
    );
    expect(onRetryMock).toHaveBeenCalledWith("bad");
  });

  it("surfaces the error returned by a failed retry", async () => {
    const user = userEvent.setup();
    onRetryMock.mockResolvedValue("Retry failed. Please try again.");
    renderList({
      documents: [
        makeDocument({ status: "error", error: "OCR failed" }),
      ],
    });

    await user.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Retry failed. Please try again.",
    );
  });
});