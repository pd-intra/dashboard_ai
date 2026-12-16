/**
 * Presentation helpers (lib/format.ts): byte sizes, dates, status metadata.
 * Supports spec 01 "User-visible states": every status has a label, a
 * badge color, and a well-defined active/inactive classification.
 */

import { describe, expect, it } from "vitest";

import {
  STATUS_BADGE_CLASSES,
  STATUS_LABELS,
  formatBytes,
  formatDateTime,
  isActiveStatus,
} from "@/lib/format";
import type { DocumentStatus } from "@/lib/types";

const ALL_STATUSES: DocumentStatus[] = [
  "pending",
  "parsing",
  "extracting",
  "ready",
  "error",
  "extracted_text_only",
];

describe("formatBytes", () => {
  it("formats bytes below 1 KB without a unit conversion", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1023)).toBe("1023 B");
  });

  it("formats KB with one decimal", () => {
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(1536)).toBe("1.5 KB");
  });

  it("formats MB, GB and TB", () => {
    expect(formatBytes(1024 * 1024)).toBe("1.0 MB");
    expect(formatBytes(50 * 1024 * 1024)).toBe("50.0 MB");
    expect(formatBytes(1024 ** 3)).toBe("1.0 GB");
    expect(formatBytes(1024 ** 4)).toBe("1.0 TB");
  });

  it("drops the decimal for values >= 100 in a unit", () => {
    expect(formatBytes(512 * 1024)).toBe("512 KB");
    expect(formatBytes(999 * 1024 * 1024)).toBe("999 MB");
  });

  it("does not overflow past TB", () => {
    expect(formatBytes(5000 * 1024 ** 4)).toContain("TB");
  });

  it("returns an em dash for invalid input", () => {
    expect(formatBytes(-1)).toBe("—");
    expect(formatBytes(Number.NaN)).toBe("—");
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe("—");
  });
});

describe("formatDateTime", () => {
  /** Renders the expected display string for an explicit instant. */
  function expectedFor(date: Date): string {
    return new Intl.DateTimeFormat("en", {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(date);
  }

  it("formats a valid ISO date into a human-readable string", () => {
    const iso = "2026-01-15T12:30:00.000Z";
    const formatted = formatDateTime(iso);
    expect(formatted).not.toBe(iso);
    expect(formatted).toContain("2026");
  });

  it("parses Z-suffixed wire timestamps as UTC instants", () => {
    // Wire contract (spec 03 §API, user decision 2026-12-16): every
    // datetime the backend sends is UTC ISO-8601 with a `Z` suffix. The
    // helper must read it as UTC (NOT as local time) and render it in the
    // viewer's timezone.
    expect(formatDateTime("2026-01-15T12:30:00Z")).toBe(
      expectedFor(new Date(Date.UTC(2026, 0, 15, 12, 30, 0))),
    );
  });

  it("formats every wire variant of the same instant identically", () => {
    const canonical = formatDateTime("2026-01-15T12:30:00Z");
    // Fraction only when microseconds are non-zero (backend utc_isoformat)
    // and equivalent offset spellings denote the same instant — all must
    // display the same string.
    expect(formatDateTime("2026-01-15T12:30:00.000Z")).toBe(canonical);
    expect(formatDateTime("2026-01-15T12:30:00.123456Z")).toBe(canonical);
    expect(formatDateTime("2026-01-15T13:30:00+01:00")).toBe(canonical);
  });

  it("reads offset-less timestamps as local time (why the wire mandates Z)", () => {
    // The naive-input trap the M5 backend change removes: a string
    // without an offset is parsed as LOCAL time by `new Date`.
    expect(formatDateTime("2026-01-15T12:30:00")).toBe(
      expectedFor(new Date(2026, 0, 15, 12, 30, 0)),
    );
  });

  it("falls back to the raw value when the date is invalid", () => {
    expect(formatDateTime("not-a-date")).toBe("not-a-date");
  });
});

describe("STATUS_LABELS", () => {
  it("provides a label for every status", () => {
    expect(Object.keys(STATUS_LABELS).sort()).toEqual([...ALL_STATUSES].sort());
  });

  it.each([
    ["pending", "Pending"],
    ["parsing", "Parsing"],
    ["extracting", "Extracting"],
    ["ready", "Ready"],
    ["error", "Error"],
    ["extracted_text_only", "Text only"],
  ] as const)("labels %s as %s", (status, label) => {
    expect(STATUS_LABELS[status]).toBe(label);
  });
});

describe("STATUS_BADGE_CLASSES", () => {
  it("provides badge classes for every status", () => {
    expect(Object.keys(STATUS_BADGE_CLASSES).sort()).toEqual(
      [...ALL_STATUSES].sort(),
    );
  });

  it.each([
    ["pending", "sky"],
    ["parsing", "sky"],
    ["extracting", "sky"],
  ] as const)("colors in-progress status %s sky", (status, color) => {
    expect(STATUS_BADGE_CLASSES[status]).toContain(color);
  });

  it("colors ready green, error red, text-only amber", () => {
    expect(STATUS_BADGE_CLASSES.ready).toContain("green");
    expect(STATUS_BADGE_CLASSES.error).toContain("red");
    expect(STATUS_BADGE_CLASSES.extracted_text_only).toContain("amber");
  });
});

describe("isActiveStatus", () => {
  it.each(["pending", "parsing", "extracting"] as const)(
    "treats %s as active",
    (status) => {
      expect(isActiveStatus(status)).toBe(true);
    },
  );

  it.each(["ready", "error", "extracted_text_only"] as const)(
    "treats %s as inactive",
    (status) => {
      expect(isActiveStatus(status)).toBe(false);
    },
  );
});