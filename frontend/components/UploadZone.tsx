"use client";

/**
 * UploadZone — drag & drop, file picker and folder picker for document
 * ingestion (spec 01). Runs client-side pre-validation (extension + size,
 * mirroring the backend), uploads accepted files as multipart to
 * POST /api/documents, and reports accepted/rejected files with explicit
 * reasons.
 */

import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from "react";
import { getErrorMessage, uploadDocuments } from "@/lib/api";
import {
  ACCEPT_ATTRIBUTE,
  ALLOWED_EXTENSIONS,
  validateFile,
} from "@/lib/validation";

interface UploadZoneProps {
  /** Called after a successful upload so the parent can refresh the list. */
  onUploaded: () => void;
}

interface LocalRejection {
  filename: string;
  reason: string;
}

export default function UploadZone({ onUploaded }: UploadZoneProps) {
  const [dragActive, setDragActive] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [summary, setSummary] = useState<string | null>(null);
  const [rejected, setRejected] = useState<LocalRejection[]>([]);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  // `webkitdirectory` is not a typed React attribute; set it via ref.
  useEffect(() => {
    const input = folderInputRef.current;
    if (input) {
      input.setAttribute("webkitdirectory", "");
      input.setAttribute("directory", "");
    }
  }, []);

  const handleFiles = async (fileList: FileList | File[]) => {
    if (uploading) {
      return;
    }
    const files = Array.from(fileList);
    if (files.length === 0) {
      return;
    }

    const invalid: LocalRejection[] = [];
    const valid: File[] = [];
    for (const file of files) {
      const reason = validateFile(file);
      if (reason === null) {
        valid.push(file);
      } else {
        invalid.push({ filename: file.name, reason });
      }
    }

    setRejected(invalid);
    setSummary(null);
    setUploadError(null);

    if (valid.length === 0) {
      return;
    }

    setUploading(true);
    try {
      const result = await uploadDocuments(valid);
      const accepted = result.documents.length;
      setSummary(
        accepted > 0
          ? `${accepted} file${accepted === 1 ? "" : "s"} accepted — ` +
            "waiting for processing (status: pending)."
          : "No files were accepted by the server.",
      );
      // Merge server-side rejections with client-side ones.
      if (result.rejected.length > 0) {
        setRejected((prev) => [...prev, ...result.rejected]);
      }
      onUploaded();
    } catch (err) {
      setUploadError(getErrorMessage(err, "Upload failed. Please try again."));
    } finally {
      setUploading(false);
    }
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    void handleFiles(event.dataTransfer.files);
  };

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(true);
  };

  const onDragLeave = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
  };

  const onInputChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files;
    if (files) {
      await handleFiles(files);
    }
    // Allow re-selecting the same file/folder afterwards.
    event.target.value = "";
  };

  return (
    <section aria-label="Upload documents" className="w-full">
      <div
        onDrop={onDrop}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        className={`rounded-lg border-2 border-dashed p-8 text-center transition-colors ${
          dragActive
            ? "border-blue-500 bg-blue-50"
            : "border-neutral-300 hover:border-neutral-400"
        }`}
      >
        <p className="text-sm font-medium">
          {dragActive
            ? "Drop files to upload"
            : "Drag & drop files or a folder here"}
        </p>
        <p className="mt-1 text-xs text-neutral-500">
          Supported: {ALLOWED_EXTENSIONS.join(", ")} · max 50 MB per file
        </p>

        <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading}
            className="rounded-md bg-neutral-900 px-4 py-2 text-sm font-medium text-white hover:bg-neutral-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {uploading ? "Uploading…" : "Browse files"}
          </button>
          <button
            type="button"
            onClick={() => folderInputRef.current?.click()}
            disabled={uploading}
            className="rounded-md border border-neutral-300 px-4 py-2 text-sm font-medium hover:bg-neutral-100 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Choose folder
          </button>
        </div>

        {/* Hidden inputs: multi-file picker and folder picker. */}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={ACCEPT_ATTRIBUTE}
          onChange={onInputChange}
          className="sr-only"
          aria-hidden="true"
          tabIndex={-1}
        />
        <input
          ref={folderInputRef}
          type="file"
          multiple
          onChange={onInputChange}
          className="sr-only"
          aria-hidden="true"
          tabIndex={-1}
        />
      </div>

      {/* Feedback: upload errors, accepted summary, rejected files. */}
      <div aria-live="polite" className="mt-3 space-y-2">
        {uploadError !== null && (
          <p role="alert" className="text-sm text-red-700">
            {uploadError}
          </p>
        )}
        {summary !== null && <p className="text-sm text-green-700">{summary}</p>}
        {rejected.length > 0 && (
          <div className="rounded-md border border-amber-300 bg-amber-50 p-3">
            <p className="text-sm font-medium text-amber-800">
              {rejected.length} file{rejected.length === 1 ? "" : "s"} rejected:
            </p>
            <ul className="mt-1 list-inside list-disc text-sm text-amber-800">
              {rejected.map((item, index) => (
                <li key={`${item.filename}-${index}`}>
                  <span className="font-medium">{item.filename}</span>:{" "}
                  {item.reason}
                </li>
              ))}
            </ul>
            <button
              type="button"
              onClick={() => setRejected([])}
              className="mt-2 text-xs underline hover:no-underline"
            >
              Dismiss
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
