/**
 * Home page (app/page.tsx) M2 behaviour: the settings gear button opens the
 * LLMSettingsModal, and a successful save closes it and shows the
 * "LLM settings saved." notice (role="status"). lib/api is fully mocked:
 * no real network is ever touched.
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import Home from "@/app/page";
import {
  deleteDocument,
  fetchHealth,
  fetchLlmSettings,
  listDocuments,
  retryDocument,
  updateLlmSettings,
} from "@/lib/api";
import { makeDocument } from "@/test/fixtures";
import type { LlmSettings } from "@/lib/types";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    fetchHealth: vi.fn(),
    listDocuments: vi.fn(),
    deleteDocument: vi.fn(),
    retryDocument: vi.fn(),
    fetchLlmSettings: vi.fn(),
    updateLlmSettings: vi.fn(),
  };
});

const fetchHealthMock = vi.mocked(fetchHealth);
const listDocumentsMock = vi.mocked(listDocuments);
const fetchLlmSettingsMock = vi.mocked(fetchLlmSettings);
const updateLlmSettingsMock = vi.mocked(updateLlmSettings);

/** Frozen M2 GET /api/settings/llm shape. */
function makeLlmSettings(overrides: Partial<LlmSettings> = {}): LlmSettings {
  return {
    provider: "ollama",
    model: "llama3.2",
    base_url: null,
    api_key_masked: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  fetchHealthMock.mockResolvedValue({ status: "ok" });
  listDocumentsMock.mockResolvedValue([]);
  vi.mocked(deleteDocument).mockResolvedValue(undefined);
  vi.mocked(retryDocument).mockResolvedValue(makeDocument());
  fetchLlmSettingsMock.mockResolvedValue(makeLlmSettings());
  updateLlmSettingsMock.mockResolvedValue(makeLlmSettings());
});

afterEach(() => {
  cleanup();
});

/** Opens the settings modal via the gear button. */
async function openSettingsModal(): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name: "LLM settings" }));
  await screen.findByRole("dialog", { name: "LLM settings" });
  await screen.findByLabelText("Model");
}

describe("Home — chat entry point", () => {
  it("links to the /chat page", () => {
    render(<Home />);

    const chatLink = screen.getByRole("link", { name: "Chat" });
    expect(chatLink).toHaveAttribute("href", "/chat");
  });
});

describe("Home — LLM settings entry point", () => {
  it("exposes a settings gear button labelled 'LLM settings'", () => {
    render(<Home />);

    expect(
      screen.getByRole("button", { name: "LLM settings" }),
    ).toBeInTheDocument();
  });

  it("opens the settings modal from the gear button", async () => {
    render(<Home />);
    await openSettingsModal();

    expect(fetchLlmSettingsMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog", { name: "LLM settings" })).toHaveAttribute(
      "aria-modal",
      "true",
    );
  });

  it("closes the modal and shows the saved notice after a successful save", async () => {
    render(<Home />);
    await openSettingsModal();

    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "llama3.1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(updateLlmSettingsMock).toHaveBeenCalledTimes(1));
    const notice = await screen.findByText("LLM settings saved.");
    expect(notice).toHaveAttribute("role", "status");
    expect(
      screen.queryByRole("dialog", { name: "LLM settings" }),
    ).not.toBeInTheDocument();
  });

  it("clears the notice and reopens the modal from the gear button", async () => {
    render(<Home />);
    await openSettingsModal();

    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "llama3.1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("LLM settings saved.");

    await openSettingsModal();
    expect(
      screen.queryByText("LLM settings saved."),
    ).not.toBeInTheDocument();
  });

  it("keeps the notice hidden while the save fails", async () => {
    updateLlmSettingsMock.mockRejectedValue(new Error("Backend busy"));
    render(<Home />);
    await openSettingsModal();

    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "llama3.1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Backend busy");
    expect(
      screen.queryByText("LLM settings saved."),
    ).not.toBeInTheDocument();
    // The modal stays open so the user can correct the form.
    expect(
      screen.getByRole("dialog", { name: "LLM settings" }),
    ).toBeInTheDocument();
  });
});
