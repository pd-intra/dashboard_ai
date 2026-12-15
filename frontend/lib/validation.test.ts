/**
 * Client-side upload pre-validation (lib/validation.ts).
 * Maps to spec 01: allowed formats (.pdf, .docx, .png, .jpg, .jpeg),
 * 50 MB max size per file with an explicit rejection message.
 */

import { describe, expect, it } from "vitest";

import {
  ACCEPT_ATTRIBUTE,
  ALLOWED_EXTENSIONS,
  MAX_FILE_SIZE_BYTES,
  fileTypeFromFilename,
  getExtension,
  validateFile,
} from "@/lib/validation";

describe("ALLOWED_EXTENSIONS", () => {
  it("covers exactly the MVP formats from spec 01", () => {
    expect([...ALLOWED_EXTENSIONS]).toEqual([".pdf", ".docx", ".png", ".jpg", ".jpeg"]);
  });

  it("accept attribute lists every allowed extension", () => {
    for (const ext of ALLOWED_EXTENSIONS) {
      expect(ACCEPT_ATTRIBUTE).toContain(ext);
    }
  });
});

describe("MAX_FILE_SIZE_BYTES", () => {
  it("is 50 MB", () => {
    expect(MAX_FILE_SIZE_BYTES).toBe(50 * 1024 * 1024);
  });
});

describe("getExtension", () => {
  it("returns the lowercased extension including the dot", () => {
    expect(getExtension("REPORT.PDF")).toBe(".pdf");
    expect(getExtension("photo.JPEG")).toBe(".jpeg");
  });

  it("returns an empty string when there is no dot", () => {
    expect(getExtension("README")).toBe("");
  });

  it("uses the last dot for compound extensions", () => {
    expect(getExtension("archive.tar.gz")).toBe(".gz");
  });
});

describe("fileTypeFromFilename", () => {
  it.each([
    ["spec.pdf", "pdf"],
    ["notes.docx", "docx"],
    ["scan.png", "image"],
    ["photo.jpg", "image"],
    ["photo.jpeg", "image"],
  ] as const)("maps %s to %s", (filename, expected) => {
    expect(fileTypeFromFilename(filename)).toBe(expected);
  });

  it("is case-insensitive", () => {
    expect(fileTypeFromFilename("REPORT.PDF")).toBe("pdf");
    expect(fileTypeFromFilename("Scan.PNG")).toBe("image");
  });

  it("returns null for unsupported or missing extensions", () => {
    expect(fileTypeFromFilename("notes.txt")).toBeNull();
    expect(fileTypeFromFilename("app.exe")).toBeNull();
    expect(fileTypeFromFilename("README")).toBeNull();
  });
});

describe("validateFile", () => {
  it("accepts a small file of every allowed type", () => {
    expect(validateFile({ name: "a.pdf", size: 1024 })).toBeNull();
    expect(validateFile({ name: "b.docx", size: 1024 })).toBeNull();
    expect(validateFile({ name: "c.png", size: 1024 })).toBeNull();
    expect(validateFile({ name: "d.jpg", size: 1024 })).toBeNull();
    expect(validateFile({ name: "e.jpeg", size: 1024 })).toBeNull();
  });

  it("accepts a file exactly at the 50 MB limit", () => {
    expect(validateFile({ name: "big.pdf", size: MAX_FILE_SIZE_BYTES })).toBeNull();
  });

  it("rejects a file one byte over the limit with an explicit message", () => {
    const message = validateFile({ name: "big.pdf", size: MAX_FILE_SIZE_BYTES + 1 });
    expect(message).toBe("File exceeds the 50 MB size limit.");
  });

  it("rejects an unsupported extension with the allowed list in the message", () => {
    const message = validateFile({ name: "notes.txt", size: 10 });
    expect(message).toContain("Unsupported file type");
    expect(message).toContain('".txt"');
    for (const ext of ALLOWED_EXTENSIONS) {
      expect(message).toContain(ext);
    }
  });

  it("rejects a file without extension", () => {
    const message = validateFile({ name: "README", size: 10 });
    expect(message).toContain("Unsupported file type");
  });

  it("checks the extension before the size", () => {
    const message = validateFile({ name: "huge.exe", size: MAX_FILE_SIZE_BYTES + 1 });
    expect(message).toContain("Unsupported file type");
  });
});