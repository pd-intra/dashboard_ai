/**
 * Typed API client (lib/api.ts) against the frozen M1/M2 contracts.
 * global fetch is stubbed: no real network is ever touched.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  API_BASE,
  ApiError,
  deleteDocument,
  fetchDocument,
  fetchHealth,
  fetchLlmSettings,
  getErrorMessage,
  listDocuments,
  retryDocument,
  updateLlmSettings,
  uploadDocuments,
} from "@/lib/api";
import { makeDocument, makeDocumentDetail } from "@/test/fixtures";
import type { LlmSettings } from "@/lib/types";

/** Frozen M2 GET /api/settings/llm shape (fixtures.ts is not editable here). */
function makeLlmSettings(overrides: Partial<LlmSettings> = {}): LlmSettings {
  return {
    provider: "ollama",
    model: "llama3.2",
    base_url: null,
    api_key_masked: null,
    ...overrides,
  };
}

/** Builds a Response-like object without relying on the global Response. */
function stubResponse(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (body instanceof Error) {
        throw body;
      }
      return body;
    },
  } as unknown as Response;
}

describe("API client", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe("API_BASE", () => {
    it("defaults to the local backend", () => {
      expect(API_BASE).toBe("http://127.0.0.1:8000");
    });
  });

  describe("fetchHealth", () => {
    it("returns the health payload and calls the health endpoint", async () => {
      fetchMock.mockResolvedValueOnce(stubResponse(200, { status: "ok" }));

      await expect(fetchHealth()).resolves.toEqual({ status: "ok" });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://127.0.0.1:8000/api/health",
        expect.objectContaining({ cache: "no-store" }),
      );
    });

    it("throws an ApiError on an unexpected payload shape", async () => {
      fetchMock.mockResolvedValueOnce(stubResponse(200, { status: 42 }));

      await expect(fetchHealth()).rejects.toThrow(ApiError);
    });
  });

  describe("listDocuments", () => {
    it("returns the documents array from GET /api/documents", async () => {
      const documents = [makeDocument(), makeDocument({ id: "doc-2", filename: "b.docx", file_type: "docx" })];
      fetchMock.mockResolvedValueOnce(stubResponse(200, { documents }));

      await expect(listDocuments()).resolves.toEqual(documents);
      expect(fetchMock).toHaveBeenCalledWith(
        "http://127.0.0.1:8000/api/documents",
        expect.objectContaining({ cache: "no-store" }),
      );
    });

    it("throws an ApiError naming the endpoint on a malformed payload", async () => {
      fetchMock.mockResolvedValueOnce(stubResponse(200, { documents: "nope" }));

      await expect(listDocuments()).rejects.toThrow(
        "Unexpected API response for /api/documents",
      );
    });

    it("throws an ApiError with the detail on a non-2xx response", async () => {
      fetchMock.mockResolvedValueOnce(
        stubResponse(500, { detail: "database on fire" }),
      );

      const error = await listDocuments().catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(500);
      expect((error as ApiError).message).toBe("database on fire");
    });

    it("falls back to a generic message when the error body is not JSON", async () => {
      fetchMock.mockResolvedValueOnce(stubResponse(502, new Error("not json")));

      const error = await listDocuments().catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(502);
      expect((error as ApiError).message).toBe("Request failed with status 502");
    });

    it("throws a status-0 ApiError when the request never reaches the server", async () => {
      fetchMock.mockRejectedValueOnce(new Error("network down"));

      const error = await listDocuments().catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(0);
      expect((error as ApiError).message).toContain("Cannot reach the API");
    });
  });

  describe("uploadDocuments", () => {
    it("POSTs a multipart body with the field 'files' to /api/documents", async () => {
      const fileA = new File(["a"], "a.pdf", { type: "application/pdf" });
      const fileB = new File(["b"], "b.png", { type: "image/png" });
      const payload = {
        documents: [makeDocument()],
        rejected: [{ filename: "c.txt", reason: "Unsupported file type" }],
      };
      fetchMock.mockResolvedValueOnce(stubResponse(201, payload));

      await expect(uploadDocuments([fileA, fileB])).resolves.toEqual(payload);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("http://127.0.0.1:8000/api/documents");
      expect(init.method).toBe("POST");
      expect(init.body).toBeInstanceOf(FormData);
      const body = init.body as FormData;
      expect(body.getAll("files")).toEqual([fileA, fileB]);
    });

    it("throws an ApiError on a malformed upload response", async () => {
      fetchMock.mockResolvedValueOnce(stubResponse(201, { documents: [] }));

      await expect(uploadDocuments([new File(["a"], "a.pdf")])).rejects.toThrow(
        ApiError,
      );
    });
  });

  describe("fetchDocument", () => {
    it("returns the detail and URL-encodes the id", async () => {
      const detail = makeDocumentDetail({
        id: "doc 1",
        text: "hello",
        extraction: { metrics: [] },
      });
      fetchMock.mockResolvedValueOnce(stubResponse(200, detail));

      await expect(fetchDocument("doc 1")).resolves.toEqual(detail);
      expect(fetchMock).toHaveBeenCalledWith(
        "http://127.0.0.1:8000/api/documents/doc%201",
        expect.objectContaining({ cache: "no-store" }),
      );
    });

    it("throws an ApiError with the detail on 404", async () => {
      fetchMock.mockResolvedValueOnce(
        stubResponse(404, { detail: "Document not found" }),
      );

      const error = await fetchDocument("missing").catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(404);
      expect((error as ApiError).message).toBe("Document not found");
    });
  });

  describe("deleteDocument", () => {
    it("sends DELETE and resolves on 204", async () => {
      fetchMock.mockResolvedValueOnce(stubResponse(204));

      await expect(deleteDocument("doc-1")).resolves.toBeUndefined();
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("http://127.0.0.1:8000/api/documents/doc-1");
      expect(init.method).toBe("DELETE");
    });

    it("throws an ApiError carrying the backend detail on failure", async () => {
      fetchMock.mockResolvedValueOnce(
        stubResponse(409, { detail: "Document is being processed" }),
      );

      const error = await deleteDocument("doc-1").catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(409);
      expect((error as ApiError).message).toBe("Document is being processed");
    });
  });

  describe("retryDocument", () => {
    it("POSTs to the retry endpoint and returns the updated document", async () => {
      const updated = makeDocument({ status: "pending" });
      fetchMock.mockResolvedValueOnce(stubResponse(200, updated));

      await expect(retryDocument("doc-1")).resolves.toEqual(updated);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("http://127.0.0.1:8000/api/documents/doc-1/retry");
      expect(init.method).toBe("POST");
    });

    it("throws an ApiError on a non-retryable document", async () => {
      fetchMock.mockResolvedValueOnce(
        stubResponse(409, { detail: "Only failed documents can be retried" }),
      );

      const error = await retryDocument("doc-1").catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(409);
      expect((error as ApiError).message).toBe(
        "Only failed documents can be retried",
      );
    });
  });

  describe("fetchLlmSettings", () => {
    it("returns the settings from GET /api/settings/llm", async () => {
      const settings = makeLlmSettings({
        provider: "openai",
        model: "gpt-4o-mini",
        base_url: "https://api.openai.com/v1",
        api_key_masked: "sk-…cdef",
      });
      fetchMock.mockResolvedValueOnce(stubResponse(200, settings));

      await expect(fetchLlmSettings()).resolves.toEqual(settings);
      expect(fetchMock).toHaveBeenCalledWith(
        "http://127.0.0.1:8000/api/settings/llm",
        expect.objectContaining({ cache: "no-store" }),
      );
    });

    it("throws an ApiError on an off-contract payload (zod rejection)", async () => {
      fetchMock.mockResolvedValueOnce(
        stubResponse(200, { ...makeLlmSettings(), provider: "gemini" }),
      );

      const error = await fetchLlmSettings().catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).message).toBe(
        "Unexpected API response for /api/settings/llm",
      );
    });

    it("throws a status-0 ApiError when the API is unreachable", async () => {
      fetchMock.mockRejectedValueOnce(new Error("network down"));

      const error = await fetchLlmSettings().catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(0);
      expect((error as ApiError).message).toContain("Cannot reach the API");
    });
  });

  describe("updateLlmSettings", () => {
    const update = {
      provider: "openai" as const,
      model: "gpt-4o-mini",
      base_url: null,
      api_key: null,
    };

    it("PUTs the JSON body with content-type headers and returns the GET shape", async () => {
      const settings = makeLlmSettings({ provider: "openai" });
      fetchMock.mockResolvedValueOnce(stubResponse(200, settings));

      await expect(updateLlmSettings(update)).resolves.toEqual(settings);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("http://127.0.0.1:8000/api/settings/llm");
      expect(init.method).toBe("PUT");
      expect(init.headers).toEqual({
        "Content-Type": "application/json",
      });
      expect(init.body).toBe(JSON.stringify(update));
    });

    it("joins the msg fields of a 422 FastAPI detail array", async () => {
      fetchMock.mockResolvedValueOnce(
        stubResponse(422, {
          detail: [
            {
              loc: ["body", "model"],
              msg: "String should have at least 1 character",
              type: "string_too_short",
            },
            {
              loc: ["body", "provider"],
              msg: "Input should be 'ollama', 'openai' or 'anthropic'",
              type: "enum",
            },
          ],
        }),
      );

      const error = await updateLlmSettings(update).catch(
        (err: unknown) => err,
      );
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(422);
      expect((error as ApiError).message).toBe(
        "String should have at least 1 character; " +
          "Input should be 'ollama', 'openai' or 'anthropic'",
      );
    });

    it("still surfaces a string detail on 422", async () => {
      fetchMock.mockResolvedValueOnce(
        stubResponse(422, { detail: "Model is not known to the registry" }),
      );

      const error = await updateLlmSettings(update).catch(
        (err: unknown) => err,
      );
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(422);
      expect((error as ApiError).message).toBe(
        "Model is not known to the registry",
      );
    });

    it("falls back to a generic message when the error body is not JSON", async () => {
      fetchMock.mockResolvedValueOnce(stubResponse(422, new Error("not json")));

      const error = await updateLlmSettings(update).catch(
        (err: unknown) => err,
      );
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(422);
      expect((error as ApiError).message).toBe(
        "Request failed with status 422",
      );
    });

    it("throws an ApiError on an off-contract 200 payload", async () => {
      fetchMock.mockResolvedValueOnce(
        stubResponse(200, { provider: "ollama", model: "llama3.2" }),
      );

      await expect(updateLlmSettings(update)).rejects.toThrow(ApiError);
    });
  });

  describe("getErrorMessage", () => {
    it("returns the message of a non-empty Error", () => {
      expect(getErrorMessage(new Error("boom"), "fallback")).toBe("boom");
    });

    it("falls back for an Error without a message", () => {
      expect(getErrorMessage(new Error(""), "fallback")).toBe("fallback");
    });

    it("falls back for non-Error values", () => {
      expect(getErrorMessage("string error", "fallback")).toBe("fallback");
      expect(getErrorMessage(null, "fallback")).toBe("fallback");
    });
  });
});