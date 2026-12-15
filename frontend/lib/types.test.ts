/**
 * Zod schemas and inferred types (lib/types.ts) against the frozen M2
 * contracts: LLM settings (GET/PUT shapes) and the structured extraction
 * JSON. Pure schema tests — no network, no rendering.
 */

import { describe, expect, it } from "vitest";

import {
  documentDetailSchema,
  extractionSchema,
  llmProviderSchema,
  llmSettingsSchema,
  llmSettingsUpdateSchema,
} from "@/lib/types";

/** A valid structured extraction payload (frozen M2 contract). */
function validExtraction() {
  return {
    entities: [{ name: "Acme Corp", type: "Organization" }],
    metrics: [
      { name: "Revenue", value: 1234.5, unit: "EUR", context: "Q3 2026" },
    ],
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
    facts: ["Founded in 1999"],
  };
}

describe("llmProviderSchema", () => {
  it("accepts the three supported providers", () => {
    expect(llmProviderSchema.parse("ollama")).toBe("ollama");
    expect(llmProviderSchema.parse("openai")).toBe("openai");
    expect(llmProviderSchema.parse("anthropic")).toBe("anthropic");
  });

  it("rejects unknown providers", () => {
    expect(llmProviderSchema.safeParse("groq").success).toBe(false);
    expect(llmProviderSchema.safeParse("").success).toBe(false);
    expect(llmProviderSchema.safeParse(null).success).toBe(false);
  });
});

describe("llmSettingsSchema (GET /api/settings/llm)", () => {
  it("accepts the frozen GET shape", () => {
    const payload = {
      provider: "openai",
      model: "gpt-4o-mini",
      base_url: "https://api.openai.com/v1",
      api_key_masked: "sk-…cdef",
    };
    expect(llmSettingsSchema.parse(payload)).toEqual(payload);
  });

  it("accepts null base_url and api_key_masked (no key stored)", () => {
    const payload = {
      provider: "ollama",
      model: "llama3.2",
      base_url: null,
      api_key_masked: null,
    };
    expect(llmSettingsSchema.parse(payload)).toEqual(payload);
  });

  it("rejects an invalid provider", () => {
    const parsed = llmSettingsSchema.safeParse({
      provider: "gemini",
      model: "m",
      base_url: null,
      api_key_masked: null,
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects a missing model", () => {
    const parsed = llmSettingsSchema.safeParse({
      provider: "ollama",
      base_url: null,
      api_key_masked: null,
    });
    expect(parsed.success).toBe(false);
  });
});

describe("llmSettingsUpdateSchema (PUT /api/settings/llm)", () => {
  it("accepts a full update body", () => {
    const payload = {
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      base_url: "https://api.anthropic.com",
      api_key: "sk-ant-new",
    };
    expect(llmSettingsUpdateSchema.parse(payload)).toEqual(payload);
  });

  it("requires a non-empty model (min length 1)", () => {
    expect(
      llmSettingsUpdateSchema.safeParse({
        provider: "ollama",
        model: "",
        base_url: null,
        api_key: null,
      }).success,
    ).toBe(false);
    expect(
      llmSettingsUpdateSchema.safeParse({
        provider: "ollama",
        model: "llama3.2",
        base_url: null,
        api_key: null,
      }).success,
    ).toBe(true);
  });

  it("rejects a provider outside the enum", () => {
    expect(
      llmSettingsUpdateSchema.safeParse({
        provider: "mistral",
        model: "m",
        base_url: null,
        api_key: null,
      }).success,
    ).toBe(false);
  });

  it("accepts null base_url (provider default) and null api_key (keep stored)", () => {
    const parsed = llmSettingsUpdateSchema.safeParse({
      provider: "ollama",
      model: "llama3.2",
      base_url: null,
      api_key: null,
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects non-string, non-null base_url and api_key", () => {
    expect(
      llmSettingsUpdateSchema.safeParse({
        provider: "ollama",
        model: "m",
        base_url: 42,
        api_key: null,
      }).success,
    ).toBe(false);
    expect(
      llmSettingsUpdateSchema.safeParse({
        provider: "ollama",
        model: "m",
        base_url: null,
        api_key: 42,
      }).success,
    ).toBe(false);
  });
});

describe("extractionSchema (frozen M2 extraction JSON)", () => {
  it("accepts a valid structured payload", () => {
    const payload = validExtraction();
    expect(extractionSchema.parse(payload)).toEqual(payload);
  });

  it("accepts empty arrays for every key", () => {
    const payload = { entities: [], metrics: [], tables: [], facts: [] };
    expect(extractionSchema.parse(payload)).toEqual(payload);
  });

  it("accepts null unit, context and table title", () => {
    const payload = {
      entities: [],
      metrics: [{ name: "Churn", value: 0.12, unit: null, context: null }],
      tables: [{ title: null, headers: ["a"], rows: [["1"]] }],
      facts: [],
    };
    expect(extractionSchema.parse(payload)).toEqual(payload);
  });

  it("rejects a non-numeric metric value", () => {
    const payload = {
      ...validExtraction(),
      metrics: [{ name: "Revenue", value: "1234.5", unit: null, context: null }],
    };
    expect(extractionSchema.safeParse(payload).success).toBe(false);
  });

  it("requires all four keys (all keys always present)", () => {
    const { entities, tables, facts } = validExtraction();
    expect(
      extractionSchema.safeParse({ entities, tables, facts }).success,
    ).toBe(false); // metrics missing
    expect(extractionSchema.safeParse({}).success).toBe(false);
  });

  it("rejects malformed entity and table items", () => {
    expect(
      extractionSchema.safeParse({
        ...validExtraction(),
        entities: [{ name: "Acme" }], // missing type
      }).success,
    ).toBe(false);
    expect(
      extractionSchema.safeParse({
        ...validExtraction(),
        tables: [{ title: null, headers: "a", rows: [] }], // headers not an array
      }).success,
    ).toBe(false);
    expect(
      extractionSchema.safeParse({
        ...validExtraction(),
        tables: [{ title: null, headers: ["a"], rows: [[1]] }], // non-string cell
      }).success,
    ).toBe(false);
  });
});

describe("documentDetailSchema — extraction union", () => {
  const baseDetail = {
    id: "doc-1",
    filename: "report.pdf",
    size_bytes: 1536,
    file_type: "pdf",
    status: "ready",
    error: null,
    created_at: "2026-01-15T12:30:00.000Z",
    updated_at: "2026-01-15T12:30:00.000Z",
  };

  it("accepts a structured extraction payload", () => {
    const parsed = documentDetailSchema.parse({
      ...baseDetail,
      text: "hello",
      extraction: validExtraction(),
    });
    expect(parsed.extraction).toEqual(validExtraction());
  });

  it("falls back to an arbitrary record for a payload off-contract", () => {
    // e.g. metrics with non-numeric values: the union keeps the detail fetch
    // permissive so the modal can render raw JSON instead of failing.
    const offContract = {
      metrics: [{ name: "Revenue", value: "not-a-number" }],
      legacy: true,
    };
    const parsed = documentDetailSchema.parse({
      ...baseDetail,
      text: null,
      extraction: offContract,
    });
    expect(parsed.extraction).toEqual(offContract);
  });

  it("accepts a null extraction", () => {
    const parsed = documentDetailSchema.parse({
      ...baseDetail,
      text: "hello",
      extraction: null,
    });
    expect(parsed.extraction).toBeNull();
  });

  it("rejects an extraction that is neither object nor null", () => {
    expect(
      documentDetailSchema.safeParse({
        ...baseDetail,
        text: null,
        extraction: 42,
      }).success,
    ).toBe(false);
  });
});
