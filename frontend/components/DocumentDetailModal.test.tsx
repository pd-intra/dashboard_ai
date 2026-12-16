/**
 * DocumentDetailModal component (spec 01 acceptance criteria):
 * extracted text rendered per document, extraction JSON section only
 * when non-null (structured rendering for frozen-contract payloads,
 * raw-JSON fallback otherwise), accessible dialog behaviour (aria,
 * Escape, focus).
 */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";

import DocumentDetailModal from "@/components/DocumentDetailModal";
import { fetchDocument } from "@/lib/api";
import { makeDocumentDetail } from "@/test/fixtures";
import type { DocumentDetail } from "@/lib/types";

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

  it("labels a structuring failure 'Structuring warning' in amber (text-only)", async () => {
    fetchDocumentMock.mockResolvedValue(
      makeDocumentDetail({
        status: "extracted_text_only",
        error: "LLM structuring timed out after 300s",
      }),
    );
    renderModal();
    await loaded();

    expect(
      screen.getByText("Structuring warning", { selector: "dt" }),
    ).toBeInTheDocument();
    const reason = screen.getByText("LLM structuring timed out after 300s");
    expect(reason.className).toContain("amber");
    // Not presented as a hard error.
    expect(
      screen.queryByText("Error", { selector: "dt" }),
    ).not.toBeInTheDocument();
  });

  it("labels a processing failure 'Error' in red (unchanged)", async () => {
    fetchDocumentMock.mockResolvedValue(
      makeDocumentDetail({ status: "error", error: "OCR engine unavailable" }),
    );
    renderModal();
    await loaded();

    expect(
      screen.getByText("Error", { selector: "dt" }),
    ).toBeInTheDocument();
    const reason = screen.getByText("OCR engine unavailable");
    expect(reason.className).toContain("red");
    expect(
      screen.queryByText("Structuring warning", { selector: "dt" }),
    ).not.toBeInTheDocument();
  });

  it("renders no warning block when error is null", async () => {
    fetchDocumentMock.mockResolvedValue(
      makeDocumentDetail({ status: "extracted_text_only", error: null }),
    );
    renderModal();
    await loaded();

    expect(
      screen.queryByText("Structuring warning", { selector: "dt" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Error", { selector: "dt" })).not.toBeInTheDocument();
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

describe("DocumentDetailModal — structured extraction rendering", () => {
  /** Renders the modal with a frozen-contract extraction payload. */
  async function renderWithExtraction(
    extraction: NonNullable<DocumentDetail["extraction"]>,
  ): Promise<HTMLElement> {
    fetchDocumentMock.mockResolvedValue(makeDocumentDetail({ extraction }));
    renderModal();
    await loaded();
    return screen.getByRole("region", { name: "Extraction" });
  }

  it("renders metrics with name, value, unit and context", async () => {
    const section = await renderWithExtraction({
      entities: [],
      metrics: [
        {
          name: "Revenue",
          value: 1234.5,
          unit: "EUR",
          context: "Q3 2026, consolidated",
        },
      ],
      tables: [],
      facts: [],
    });

    expect(within(section).getByText("Revenue")).toBeInTheDocument();
    expect(within(section).getByText("1234.5")).toBeInTheDocument();
    expect(within(section).getByText("EUR")).toBeInTheDocument();
    expect(
      within(section).getByText("Q3 2026, consolidated"),
    ).toBeInTheDocument();
  });

  it("renders metrics without unit or context", async () => {
    const section = await renderWithExtraction({
      entities: [],
      metrics: [{ name: "Churn", value: 0.12, unit: null, context: null }],
      tables: [],
      facts: [],
    });

    expect(within(section).getByText("Churn")).toBeInTheDocument();
    expect(within(section).getByText("0.12")).toBeInTheDocument();
    expect(within(section).queryByText("null")).not.toBeInTheDocument();
  });

  it("renders tables with title, headers and rows", async () => {
    const section = await renderWithExtraction({
      entities: [],
      metrics: [],
      tables: [
        {
          title: "Sales",
          headers: ["Quarter", "Amount"],
          rows: [
            ["Q1", "100"],
            ["Q2", "200"],
          ],
        },
      ],
      facts: [],
    });

    expect(within(section).getByText("Sales")).toBeInTheDocument();
    expect(
      within(section).getByRole("columnheader", { name: "Quarter" }),
    ).toBeInTheDocument();
    expect(
      within(section).getByRole("columnheader", { name: "Amount" }),
    ).toBeInTheDocument();
    expect(within(section).getByRole("cell", { name: "Q1" })).toBeInTheDocument();
    expect(within(section).getByRole("cell", { name: "100" })).toBeInTheDocument();
    expect(within(section).getByRole("cell", { name: "200" })).toBeInTheDocument();
  });

  it("falls back to a positional title for untitled tables", async () => {
    const section = await renderWithExtraction({
      entities: [],
      metrics: [],
      tables: [{ title: null, headers: ["a"], rows: [["1"]] }],
      facts: [],
    });

    expect(within(section).getByText("Table 1")).toBeInTheDocument();
  });

  it("renders entities as 'name · type'", async () => {
    const section = await renderWithExtraction({
      entities: [
        { name: "Acme Corp", type: "Organization" },
        { name: "Jane Doe", type: "Person" },
      ],
      metrics: [],
      tables: [],
      facts: [],
    });

    // The name and type live in sibling spans; assert the joined rendering
    // on the list item itself.
    const acme = within(section).getByText("Acme Corp").closest("li");
    expect(acme).toHaveTextContent("Acme Corp · Organization");
    const jane = within(section).getByText("Jane Doe").closest("li");
    expect(jane).toHaveTextContent("Jane Doe · Person");
  });

  it("renders facts as a list", async () => {
    const section = await renderWithExtraction({
      entities: [],
      metrics: [],
      tables: [],
      facts: ["Founded in 1999", "HQ in Paris"],
    });

    expect(within(section).getByText("Founded in 1999")).toBeInTheDocument();
    expect(within(section).getByText("HQ in Paris")).toBeInTheDocument();
  });

  it("shows an empty hint per subsection when every array is empty", async () => {
    const section = await renderWithExtraction({
      entities: [],
      metrics: [],
      tables: [],
      facts: [],
    });

    expect(within(section).getByText("No metrics extracted.")).toBeInTheDocument();
    expect(within(section).getByText("No tables extracted.")).toBeInTheDocument();
    expect(within(section).getByText("No entities extracted.")).toBeInTheDocument();
    expect(within(section).getByText("No facts extracted.")).toBeInTheDocument();
  });

  it("falls back to raw JSON for a malformed extraction without crashing", async () => {
    // Metric value off-contract (string instead of number): the whole payload
    // fails extractionSchema, so the modal must render raw JSON instead.
    const malformed = {
      entities: [],
      metrics: [{ name: "Revenue", value: "1234.5", unit: null, context: null }],
      tables: [],
      facts: [],
    };
    const section = await renderWithExtraction(malformed);

    expect(section).toHaveTextContent('"value": "1234.5"');
    // Structured subsections are not rendered on the fallback path.
    expect(within(section).queryByText("Metrics")).not.toBeInTheDocument();
    expect(within(section).queryByText("Revenue")).not.toBeInTheDocument();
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

  it("traps Tab inside the dialog (the close button is the only focusable)", async () => {
    fetchDocumentMock.mockResolvedValue(makeDocumentDetail());
    renderModal();
    await loaded();

    const close = screen.getByRole("button", {
      name: "Close document details",
    });
    close.focus();
    // Single focusable element: Tab wraps back onto itself, never escaping
    // to the page behind the dialog.
    fireEvent.keyDown(document, { key: "Tab" });
    expect(close).toHaveFocus();
  });

  it("restores focus to the opener when the modal closes", async () => {
    fetchDocumentMock.mockResolvedValue(makeDocumentDetail());

    /** Host page: the document-row trigger plus the conditionally mounted modal. */
    function DetailHost() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open details
          </button>
          {open && (
            <DocumentDetailModal
              documentId="doc-1"
              onClose={() => setOpen(false)}
            />
          )}
        </>
      );
    }

    render(<DetailHost />);
    const opener = screen.getByRole("button", { name: "Open details" });
    opener.focus();
    fireEvent.click(opener);
    await loaded();
    expect(
      screen.getByRole("button", { name: "Close document details" }),
    ).toHaveFocus();

    // Escape closes the modal (caller's handler) -> the trap restores
    // focus to the trigger it was opened from.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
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