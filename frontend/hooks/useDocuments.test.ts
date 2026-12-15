/**
 * useDocuments hook: list state, error handling, mutations, and the
 * polling loop (fast 2 s while processing, slow 15 s otherwise, paused
 * on hidden tabs). lib/api is mocked; fake timers make polling
 * deterministic.
 */

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import { deleteDocument, listDocuments, retryDocument } from "@/lib/api";
import { useDocuments } from "@/hooks/useDocuments";
import { makeDocument } from "@/test/fixtures";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    listDocuments: vi.fn(),
    deleteDocument: vi.fn(),
    retryDocument: vi.fn(),
  };
});

const listDocumentsMock = vi.mocked(listDocuments);
const deleteDocumentMock = vi.mocked(deleteDocument);
const retryDocumentMock = vi.mocked(retryDocument);

/** Delay of the most recent setTimeout scheduled by the polling loop. */
let setTimeoutSpy: MockInstance;
function lastScheduledDelay(): number | undefined {
  const known = [0, 2_000, 15_000];
  const calls = setTimeoutSpy.mock.calls.filter(
    (call) =>
      typeof call[0] === "function" && known.includes(call[1] as number),
  );
  return calls.at(-1)?.[1] as number | undefined;
}

/** Runs pending fake timers and flushes React updates inside act. */
async function tick(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
  listDocumentsMock.mockReset();
  deleteDocumentMock.mockReset();
  retryDocumentMock.mockReset();
  listDocumentsMock.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("useDocuments — initial load and refresh", () => {
  it("loads documents on mount and clears the loading flag", async () => {
    const documents = [makeDocument()];
    listDocumentsMock.mockResolvedValue(documents);

    const { result } = renderHook(() => useDocuments());
    expect(result.current.loading).toBe(true);
    expect(result.current.documents).toEqual([]);

    await tick(1);

    expect(listDocumentsMock).toHaveBeenCalledTimes(1);
    expect(result.current.documents).toEqual(documents);
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it("refresh() re-fetches the list on demand", async () => {
    const { result } = renderHook(() => useDocuments());
    await tick(1);
    expect(listDocumentsMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.refresh();
    });
    expect(listDocumentsMock).toHaveBeenCalledTimes(2);
  });

  it("exposes the error message when the list fetch fails", async () => {
    listDocumentsMock.mockRejectedValueOnce(new Error("Backend unavailable"));

    const { result } = renderHook(() => useDocuments());
    await tick(1);

    expect(result.current.error).toBe("Backend unavailable");
    expect(result.current.loading).toBe(false);
  });

  it("clears the error after a successful refresh", async () => {
    listDocumentsMock.mockRejectedValueOnce(new Error("Backend unavailable"));

    const { result } = renderHook(() => useDocuments());
    await tick(1);
    expect(result.current.error).toBe("Backend unavailable");

    listDocumentsMock.mockResolvedValue([makeDocument()]);
    await act(async () => {
      await result.current.refresh();
    });

    expect(result.current.error).toBeNull();
    expect(result.current.documents).toHaveLength(1);
  });
});

describe("useDocuments — polling cadence", () => {
  it("polls every 2 s while a document is still processing", async () => {
    listDocumentsMock.mockResolvedValue([makeDocument({ status: "parsing" })]);

    const { result } = renderHook(() => useDocuments());

    await tick(1);
    expect(listDocumentsMock).toHaveBeenCalledTimes(1);
    expect(result.current.documents[0]?.status).toBe("parsing");

    // Advance past the first rescheduling whichever way it went; the
    // cadence must settle on the fast 2 s interval while processing.
    await tick(15_000);
    expect(lastScheduledDelay()).toBe(2_000);
  });

  it("polls every 15 s once every document reached a final status", async () => {
    listDocumentsMock.mockResolvedValue([makeDocument({ status: "ready" })]);

    renderHook(() => useDocuments());

    await tick(1);
    expect(listDocumentsMock).toHaveBeenCalledTimes(1);
    // Final statuses never trigger the fast cadence.
    expect(lastScheduledDelay()).toBe(15_000);

    await tick(15_000);
    expect(listDocumentsMock).toHaveBeenCalledTimes(2);
    expect(lastScheduledDelay()).toBe(15_000);
  });

  it("pauses polling while the tab is hidden and refreshes when it becomes visible", async () => {
    Object.defineProperty(document, "hidden", {
      value: true,
      configurable: true,
    });

    try {
      renderHook(() => useDocuments());

      // Hidden tab: the tick fires but skips the fetch.
      await tick(1);
      expect(listDocumentsMock).not.toHaveBeenCalled();

      // Visible again: the visibilitychange handler triggers a refresh.
      Object.defineProperty(document, "hidden", {
        value: false,
        configurable: true,
      });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });

      expect(listDocumentsMock).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(document, "hidden", {
        value: false,
        configurable: true,
      });
    }
  });
});

describe("useDocuments — removeDocument", () => {
  it("deletes the document via the API and removes it from the list", async () => {
    const doc1 = makeDocument({ id: "doc-1" });
    const doc2 = makeDocument({
      id: "doc-2",
      filename: "b.png",
      file_type: "image",
    });
    listDocumentsMock.mockResolvedValue([doc1, doc2]);
    deleteDocumentMock.mockResolvedValue(undefined);

    const { result } = renderHook(() => useDocuments());
    await tick(1);

    let message: string | null = null;
    await act(async () => {
      message = await result.current.removeDocument("doc-2");
    });

    expect(deleteDocumentMock).toHaveBeenCalledWith("doc-2");
    expect(message).toBeNull();
    expect(result.current.documents).toEqual([doc1]);
  });

  it("returns the error message and keeps the list when deletion fails", async () => {
    listDocumentsMock.mockResolvedValue([makeDocument()]);
    deleteDocumentMock.mockRejectedValue(new Error("Cannot delete"));

    const { result } = renderHook(() => useDocuments());
    await tick(1);

    let message: string | null = null;
    await act(async () => {
      message = await result.current.removeDocument("doc-1");
    });

    expect(message).toBe("Cannot delete");
    expect(result.current.documents).toHaveLength(1);
  });
});

describe("useDocuments — retryDocument", () => {
  it("retries via the API and replaces the document in place", async () => {
    const failed = makeDocument({ status: "error", error: "OCR failed" });
    const retried = makeDocument({ status: "pending", error: null });
    listDocumentsMock.mockResolvedValue([failed]);
    retryDocumentMock.mockResolvedValue(retried);

    const { result } = renderHook(() => useDocuments());
    await tick(1);

    let message: string | null = null;
    await act(async () => {
      message = await result.current.retryDocument("doc-1");
    });

    expect(retryDocumentMock).toHaveBeenCalledWith("doc-1");
    expect(message).toBeNull();
    expect(result.current.documents).toEqual([retried]);
  });

  it("returns the error message when the retry fails", async () => {
    listDocumentsMock.mockResolvedValue([
      makeDocument({ status: "error", error: "OCR failed" }),
    ]);
    retryDocumentMock.mockRejectedValue(new Error("Backend busy"));

    const { result } = renderHook(() => useDocuments());
    await tick(1);

    let message: string | null = null;
    await act(async () => {
      message = await result.current.retryDocument("doc-1");
    });

    expect(message).toBe("Backend busy");
    expect(result.current.documents).toHaveLength(1);
  });
});