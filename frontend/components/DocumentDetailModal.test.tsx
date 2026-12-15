/**
 * DocumentDetailModal component (spec 01 acceptance criteria):
 * extracted text rendered per document, extraction JSON section only
 * when non-null, accessible dialog behaviour (aria, Escape, focus).
 */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import DocumentDetailModal from "@/components/DocumentDetailModal";
import { fetchDocument } from "@/lib/api";
import { makeDocumentDetail } from "@/test/fixtures";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    fetchDocument: vi.fn(),
  };
});

const fetchDocumentMock = vi.mocked(fetchDocument);

function renderModal(onClose = vi.fn(), documentId = "doc-1") {
  const rendered = render(
    <DocumentDetailModal documentId={documentId} onClose={onClose} />,
  );
  return { ...rendered, onClose };
}

/** Waits until the detail payload has been rendered. */
async function loaded(): Promise<HTMLElement> {
  return screen.findByRole("region", { name: "Extracted text" });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("DocumentDetailModal — loading and content", () => {
  it("shows a loading indicator, then the document detail", async () => {
    fetchDocumentMock.mockResolvedValue(
      makeDocumentDetail({
        filename: "annual-report.pdf",
        text: "First line\nSecond line",
      }),
    );
    renderModal();

    expect(screen.getByRole("status")).toHaveTextContent("Loading…");

    const textSection = await loaded();
    expect(
      within(textSection).getByText(/First line/).textContent,
    ).toContain("Second line");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("fetches the document by id and exposes it as a labelled dialog", async () => {
    fetchDocumentMock.mockResolvedValue(
      makeDocumentDetail({ filename: "annual-report.pdf" }),
    );
    renderModal();
    await loaded();

    expect(fetchDocumentMock).toHaveBeenCalledWith("doc-1");
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAccessibleName("annual-report.pdf");
  });

  it("renders metadata: type, size, status, dates", async () => {
    fetchDocumentMock.mockResolvedValue(
      makeDocumentDetail({
        file_type: "docx",
        size_bytes: 2048,
        status: "extracted_text_only",
      }),
    );
    renderModal();
    await loaded();

    expect(screen.getByText("docx")).toBeInTheDocument();
    expect(screen.getByText("2.0 KB")).toBeInTheDocument();
    expect(screen.getByText("Text only")).toBeInTheDocument();
    expect(screen.getByText("Created")).toBeInTheDocument();
    expect(screen.getByText("Updated")).toBeInTheDocument();
  });

  it("shows the error reason when the document failed", async () => {
    fetchDocumentMock.mockResolvedValue(
      makeDocumentDetail({ status: "error", error: "OCR engine unavailable" }),
    );
    renderModal();
    await loaded();

    expect(screen.getAllByText("Error").length).toBeGreaterThan(0);
    expect(screen.getByText("OCR engine unavailable")).toBeInTheDocument();
  });

  it("shows a message when the extracted text is null", async () => {
    fetchDocumentMock.mockResolvedValue(makeDocumentDetail({ text: null }));
    renderModal();

    const textSection = await loaded();
    expect(
      within(textSection).getByText(
        "No extracted text available yet.",
      ),
    ).toBeInTheDocument();
  });

  it("shows an alert when the detail fetch fails", async () => {
    fetchDocumentMock.mockRejectedValue(new Error("Document not found"));
    renderModal();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Document not found",
    );
  });
});

describe("DocumentDetailModal — extraction JSON section", () => {
  it("is absent when extraction is null", async () => {
    fetchDocumentMock.mockResolvedValue(
      makeDocumentDetail({ extraction: null }),
    );
    renderModal();
    await loaded();

    expect(
      screen.queryByRole("region", { name: "Extraction" }),
    ).not.toBeInTheDocument();
  });

  it("is present with the JSON payload when extraction is non-null", async () => {
    const extraction = {
      metrics: [{ name: "revenue", value: 42, unit: "EUR" }],
      tables: [{ headers: ["q", "amount"], rows: [["Q1", 10]] }],
    };
    fetchDocumentMock.mockResolvedValue(makeDocumentDetail({ extraction }));
    renderModal();
    await loaded();

    const extractionSection = screen.getByRole("region", {
      name: "Extraction",
    });
    expect(extractionSection).toHaveTextContent('"metrics"');
    expect(extractionSection).toHaveTextContent('"tables"');
    expect(extractionSection).toHaveTextContent("42");
  });
});

describe("DocumentDetailModal — accessible closing behaviour", () => {
  it("focuses the close button on open", async () => {
    fetchDocumentMock.mockResolvedValue(makeDocumentDetail());
    renderModal();
    await loaded();

    expect(
      screen.getByRole("button", { name: "Close document details" }),
    ).toHaveFocus();
  });

  it("closes on Escape", async () => {
    fetchDocumentMock.mockResolvedValue(makeDocumentDetail());
    const { onClose } = renderModal();
    await loaded();

    fireEvent.keyDown(document, { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes from the close button", async () => {
    fetchDocumentMock.mockResolvedValue(makeDocumentDetail());
    const { onClose } = renderModal();
    await loaded();

    fireEvent.click(
      screen.getByRole("button", { name: "Close document details" }),
    );

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on overlay click but not on clicks inside the dialog", async () => {
    fetchDocumentMock.mockResolvedValue(makeDocumentDetail());
    const { container, onClose } = renderModal();
    await loaded();

    const overlay = container.firstElementChild;
    expect(overlay).not.toBeNull();

    fireEvent.click(screen.getByRole("dialog"));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(overlay as Element);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});