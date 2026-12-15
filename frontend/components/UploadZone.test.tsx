/**
 * UploadZone component (spec 01): dropzone + pickers, client-side
 * pre-validation with explicit messages, multipart upload through the
 * mocked API client, and accepted/rejected feedback.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import UploadZone from "@/components/UploadZone";
import { uploadDocuments } from "@/lib/api";
import { MAX_FILE_SIZE_BYTES } from "@/lib/validation";
import { makeDocument, makeUploadResult } from "@/test/fixtures";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    uploadDocuments: vi.fn(),
  };
});

const uploadDocumentsMock = vi.mocked(uploadDocuments);

/** Minimal File-like stub: validateFile only reads name and size. */
function fakeFile(name: string, size: number): File {
  return { name, size } as File;
}

function renderZone(onUploaded = vi.fn()) {
  const rendered = render(<UploadZone onUploaded={onUploaded} />);
  const inputs = rendered.container.querySelectorAll('input[type="file"]');
  return {
    ...rendered,
    onUploaded,
    fileInput: inputs[0],
    folderInput: inputs[1],
  };
}

function dropzoneOf(): HTMLElement {
  const label = screen.getByText("Drag & drop files or a folder here");
  const zone = label.closest("div");
  if (!zone) {
    throw new Error("Dropzone not found");
  }
  return zone as HTMLElement;
}

beforeEach(() => {
  uploadDocumentsMock.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("UploadZone — rendering", () => {
  it("renders the dropzone, both pickers and the limits", () => {
    renderZone();

    expect(screen.getByRole("region", { name: "Upload documents" })).toBeInTheDocument();
    expect(
      screen.getByText("Drag & drop files or a folder here"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Browse files" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Choose folder" })).toBeInTheDocument();
    expect(screen.getByText(/max 50 MB per file/)).toBeInTheDocument();
  });

  it("marks the folder picker as a directory picker", () => {
    const { folderInput } = renderZone();
    expect(folderInput.getAttribute("webkitdirectory")).toBe("");
  });
});

describe("UploadZone — client-side pre-validation", () => {
  it("blocks an oversize file with an explicit message and does not upload", async () => {
    const { onUploaded, fileInput } = renderZone();

    fireEvent.change(fileInput, {
      target: { files: [fakeFile("huge.pdf", MAX_FILE_SIZE_BYTES + 1)] },
    });

    await waitFor(() => {
      expect(screen.getByText("huge.pdf")).toBeInTheDocument();
    });
    expect(
      screen.getByText(/File exceeds the 50 MB size limit\./),
    ).toBeInTheDocument();
    expect(uploadDocumentsMock).not.toHaveBeenCalled();
    expect(onUploaded).not.toHaveBeenCalled();
  });

  it("blocks an unsupported extension with the allowed list", async () => {
    const { fileInput } = renderZone();

    fireEvent.change(fileInput, {
      target: { files: [fakeFile("notes.txt", 10)] },
    });

    await waitFor(() => {
      expect(screen.getByText("notes.txt")).toBeInTheDocument();
    });
    expect(
      screen.getByText(
        /Unsupported file type "\.txt"\. Allowed: \.pdf, \.docx, \.png, \.jpg, \.jpeg\./,
      ),
    ).toBeInTheDocument();
    expect(uploadDocumentsMock).not.toHaveBeenCalled();
  });

  it("uploads only the valid files when a selection is mixed", async () => {
    const valid = new File(["data"], "spec.pdf", { type: "application/pdf" });
    uploadDocumentsMock.mockResolvedValue(
      makeUploadResult({ documents: [makeDocument()] }),
    );
    const { fileInput } = renderZone();

    fireEvent.change(fileInput, {
      target: { files: [valid, fakeFile("bad.exe", 10)] },
    });

    await waitFor(() => {
      expect(uploadDocumentsMock).toHaveBeenCalledWith([valid]);
      expect(screen.getByText(/1 file accepted/)).toBeInTheDocument();
      expect(screen.getByText("bad.exe")).toBeInTheDocument();
    });
  });
});

describe("UploadZone — upload results", () => {
  it("calls uploadDocuments with the picked file and reports acceptance", async () => {
    const file = new File(["data"], "spec.pdf", { type: "application/pdf" });
    uploadDocumentsMock.mockResolvedValue(
      makeUploadResult({ documents: [makeDocument()] }),
    );
    const { onUploaded, fileInput } = renderZone();

    fireEvent.change(fileInput, { target: { files: [file] } });

    await waitFor(() => {
      expect(uploadDocumentsMock).toHaveBeenCalledWith([file]);
      expect(
        screen.getByText(
          /1 file accepted — waiting for processing \(status: pending\)\./,
        ),
      ).toBeInTheDocument();
      expect(onUploaded).toHaveBeenCalledTimes(1);
    });
  });

  it("accepts files dropped onto the dropzone", async () => {
    const file = new File(["data"], "dropped.pdf", { type: "application/pdf" });
    uploadDocumentsMock.mockResolvedValue(
      makeUploadResult({ documents: [makeDocument()] }),
    );
    const rendered = renderZone();

    fireEvent.drop(dropzoneOf(), { dataTransfer: { files: [file] } });

    await waitFor(() => {
      expect(uploadDocumentsMock).toHaveBeenCalledWith([file]);
      expect(rendered.onUploaded).toHaveBeenCalledTimes(1);
    });
  });

  it("shows server-rejected files with their reasons", async () => {
    uploadDocumentsMock.mockResolvedValue(
      makeUploadResult({
        documents: [],
        rejected: [
          {
            filename: "scan.png",
            reason: "No text could be read from this image.",
          },
        ],
      }),
    );
    const { onUploaded, fileInput } = renderZone();

    fireEvent.change(fileInput, {
      target: { files: [new File(["x"], "scan.png", { type: "image/png" })] },
    });

    await waitFor(() => {
      expect(screen.getByText("scan.png")).toBeInTheDocument();
      expect(
        screen.getByText(/No text could be read from this image\./),
      ).toBeInTheDocument();
      expect(
        screen.getByText("No files were accepted by the server."),
      ).toBeInTheDocument();
      expect(onUploaded).toHaveBeenCalledTimes(1);
    });
  });

  it("shows an alert when the upload request fails", async () => {
    uploadDocumentsMock.mockRejectedValue(new Error("Backend is down"));
    const { onUploaded, fileInput } = renderZone();

    fireEvent.change(fileInput, {
      target: { files: [new File(["x"], "spec.pdf")] },
  });

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Backend is down");
    expect(onUploaded).not.toHaveBeenCalled();
  });
});