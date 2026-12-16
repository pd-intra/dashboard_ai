/**
 * LLMSettingsModal component (spec 02 §LLM configuration): loads the current
 * settings on open, masked-key display semantics (empty field keeps the
 * stored key), save flow with "Saving…" state, inline error alerts, and
 * accessible closing behaviour. lib/api is mocked: no real network.
 */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";

import LLMSettingsModal from "@/components/LLMSettingsModal";
import { fetchLlmSettings, updateLlmSettings } from "@/lib/api";
import { makeLlmSettings } from "@/test/fixtures";
import type { LlmSettings } from "@/lib/types";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    fetchLlmSettings: vi.fn(),
    updateLlmSettings: vi.fn(),
  };
});

const fetchLlmSettingsMock = vi.mocked(fetchLlmSettings);
const updateLlmSettingsMock = vi.mocked(updateLlmSettings);

function renderModal(onClose = vi.fn(), onSaved = vi.fn()) {
  const rendered = render(
    <LLMSettingsModal onClose={onClose} onSaved={onSaved} />,
  );
  return { ...rendered, onClose, onSaved };
}

/** Waits until the settings form has been rendered after loading. */
async function formReady(): Promise<void> {
  await screen.findByLabelText("Model");
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("LLMSettingsModal — loading current settings", () => {
  it("shows a loading indicator, then fetches the settings on open", async () => {
    fetchLlmSettingsMock.mockResolvedValue(makeLlmSettings());
    renderModal();

    expect(screen.getByRole("status")).toHaveTextContent("Loading…");

    await formReady();
    expect(fetchLlmSettingsMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("reflects the loaded provider, model and base URL in the fields", async () => {
    fetchLlmSettingsMock.mockResolvedValue(
      makeLlmSettings({
        provider: "openai",
        model: "gpt-4o-mini",
        base_url: "https://api.openai.com/v1",
        api_key_masked: "sk-…cdef",
      }),
    );
    renderModal();
    await formReady();

    expect(screen.getByLabelText("Provider")).toHaveValue("openai");
    expect(screen.getByLabelText("Model")).toHaveValue("gpt-4o-mini");
    expect(screen.getByLabelText("Base URL")).toHaveValue(
      "https://api.openai.com/v1",
    );
  });

  it("shows the masked key as placeholder and hint, never in clear", async () => {
    fetchLlmSettingsMock.mockResolvedValue(
      makeLlmSettings({ api_key_masked: "sk-…cdef" }),
    );
    renderModal();
    await formReady();

    const apiKeyInput = screen.getByLabelText("API key");
    expect(apiKeyInput).toHaveAttribute("placeholder", "sk-…cdef");
    expect(apiKeyInput).toHaveValue(""); // the field itself stays empty
    expect(screen.getByText(/Current key:/)).toBeInTheDocument();
    expect(screen.getByText(/leave empty to keep it/)).toBeInTheDocument();
  });

  it("shows a 'no key stored' hint when api_key_masked is null", async () => {
    fetchLlmSettingsMock.mockResolvedValue(makeLlmSettings());
    renderModal();
    await formReady();

    expect(screen.getByLabelText("API key")).toHaveAttribute(
      "placeholder",
      "Not set",
    );
    expect(screen.getByText(/No key stored yet/)).toBeInTheDocument();
  });

  it("shows an alert and keeps the form usable when the load fails", async () => {
    fetchLlmSettingsMock.mockRejectedValue(
      new Error("Cannot reach the API at http://127.0.0.1:8000"),
    );
    renderModal();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Cannot reach the API",
    );
    // The form still renders with defaults and can be edited.
    // Default provider is now "openai" (local Basalt); see PROVIDER_LABELS.
    await formReady();
    expect(screen.getByLabelText("Provider")).toHaveValue("openai");
    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "mistral-large" },
    });
    expect(screen.getByLabelText("Model")).toHaveValue("mistral-large");
  });
});

describe("LLMSettingsModal — save flow", () => {
  it("sends PUT with api_key null and base_url null for empty fields", async () => {
    fetchLlmSettingsMock.mockResolvedValue(makeLlmSettings());
    updateLlmSettingsMock.mockResolvedValue(makeLlmSettings());
    const { onSaved } = renderModal();
    await formReady();

    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "llama3.1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(updateLlmSettingsMock).toHaveBeenCalledWith({
        provider: "ollama",
        model: "llama3.1",
        base_url: null, // empty base URL means provider default
        api_key: null, // empty key keeps the stored one
      }),
    );
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("sends the typed API key and base URL when filled", async () => {
    fetchLlmSettingsMock.mockResolvedValue(
      makeLlmSettings({ api_key_masked: "sk-…cdef" }),
    );
    updateLlmSettingsMock.mockResolvedValue(makeLlmSettings());
    renderModal();
    await formReady();

    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "gpt-4o-mini" },
    });
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://api.openai.com/v1" },
    });
    fireEvent.change(screen.getByLabelText("API key"), {
      target: { value: "sk-new-key" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(updateLlmSettingsMock).toHaveBeenCalledWith({
        provider: "ollama",
        model: "gpt-4o-mini",
        base_url: "https://api.openai.com/v1",
        api_key: "sk-new-key",
      }),
    );
  });

  it("changes the provider before saving", async () => {
    fetchLlmSettingsMock.mockResolvedValue(makeLlmSettings());
    updateLlmSettingsMock.mockResolvedValue(makeLlmSettings());
    renderModal();
    await formReady();

    fireEvent.change(screen.getByLabelText("Provider"), {
      target: { value: "anthropic" },
    });
    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "claude-sonnet-4-5" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(updateLlmSettingsMock).toHaveBeenCalledWith({
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        base_url: null,
        api_key: null,
      }),
    );
  });

  it("shows a 'Saving…' disabled state, then calls onSaved on success", async () => {
    fetchLlmSettingsMock.mockResolvedValue(makeLlmSettings());
    let resolveUpdate: ((settings: LlmSettings) => void) | undefined;
    updateLlmSettingsMock.mockReturnValue(
      new Promise<LlmSettings>((resolve) => {
        resolveUpdate = resolve;
      }),
    );
    const { onSaved } = renderModal();
    await formReady();

    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "llama3.1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    const savingButton = await screen.findByRole("button", {
      name: "Saving…",
    });
    expect(savingButton).toBeDisabled();
    expect(onSaved).not.toHaveBeenCalled();

    act(() => {
      resolveUpdate?.(makeLlmSettings({ model: "llama3.1" }));
    });

    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });

  it("blocks a second save while one is in flight", async () => {
    fetchLlmSettingsMock.mockResolvedValue(makeLlmSettings());
    let resolveUpdate: ((settings: LlmSettings) => void) | undefined;
    updateLlmSettingsMock.mockReturnValue(
      new Promise<LlmSettings>((resolve) => {
        resolveUpdate = resolve;
      }),
    );
    renderModal();
    await formReady();

    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "llama3.1" },
    });
    const saveButton = screen.getByRole("button", { name: "Save" });
    fireEvent.click(saveButton);
    await screen.findByRole("button", { name: "Saving…" });

    // The save button is disabled while saving: no second PUT.
    fireEvent.click(saveButton);
    expect(updateLlmSettingsMock).toHaveBeenCalledTimes(1);

    act(() => {
      resolveUpdate?.(makeLlmSettings());
    });
  });

  it("refuses to save an empty model without calling the API", async () => {
    fetchLlmSettingsMock.mockResolvedValue(
      makeLlmSettings({ model: "" }),
    );
    renderModal();
    await formReady();

    fireEvent.submit(screen.getByRole("dialog").querySelector("form")!);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Model is required.",
    );
    expect(updateLlmSettingsMock).not.toHaveBeenCalled();
  });

  it("renders an inline alert on API error and keeps the form usable", async () => {
    fetchLlmSettingsMock.mockResolvedValue(makeLlmSettings());
    updateLlmSettingsMock.mockRejectedValue(
      new Error("Input should be 'ollama', 'openai' or 'anthropic'"),
    );
    const { onSaved } = renderModal();
    await formReady();

    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "llama3.1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Input should be 'ollama', 'openai' or 'anthropic'",
    );
    expect(onSaved).not.toHaveBeenCalled();

    // The form stays usable: the save button is re-enabled and editable.
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "llama3.2" },
    });
    expect(screen.getByLabelText("Model")).toHaveValue("llama3.2");
  });
});

describe("LLMSettingsModal — accessible closing behaviour", () => {
  it("focuses the close button on open", async () => {
    fetchLlmSettingsMock.mockResolvedValue(makeLlmSettings());
    renderModal();
    await formReady();

    expect(
      screen.getByRole("button", { name: "Close LLM settings" }),
    ).toHaveFocus();
  });

  it("traps Tab inside the dialog, cycling from Save to the close button", async () => {
    fetchLlmSettingsMock.mockResolvedValue(makeLlmSettings());
    renderModal();
    await formReady();

    // DOM order: close ×, provider, model, base URL, API key, Cancel,
    // Save — Tab on the last focusable element wraps to the first.
    screen.getByRole("button", { name: "Save" }).focus();
    fireEvent.keyDown(document, { key: "Tab" });

    expect(
      screen.getByRole("button", { name: "Close LLM settings" }),
    ).toHaveFocus();
  });

  it("traps Shift+Tab inside the dialog, cycling from the close button to Save", async () => {
    fetchLlmSettingsMock.mockResolvedValue(makeLlmSettings());
    renderModal();
    await formReady();

    screen.getByRole("button", { name: "Close LLM settings" }).focus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });

    expect(screen.getByRole("button", { name: "Save" })).toHaveFocus();
  });

  it("restores focus to the opener when the modal closes", async () => {
    fetchLlmSettingsMock.mockResolvedValue(makeLlmSettings());

    /** Host page: the gear trigger plus the conditionally mounted modal. */
    function SettingsHost() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open settings
          </button>
          {open && (
            <LLMSettingsModal
              onClose={() => setOpen(false)}
              onSaved={() => setOpen(false)}
            />
          )}
        </>
      );
    }

    render(<SettingsHost />);
    const opener = screen.getByRole("button", { name: "Open settings" });
    opener.focus();
    fireEvent.click(opener);
    await formReady();
    expect(
      screen.getByRole("button", { name: "Close LLM settings" }),
    ).toHaveFocus();

    // Escape closes the modal (caller's handler) -> the trap restores
    // focus to the trigger it was opened from.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it("closes on Escape", async () => {
    fetchLlmSettingsMock.mockResolvedValue(makeLlmSettings());
    const { onClose } = renderModal();
    await formReady();

    fireEvent.keyDown(document, { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes from the × button and from Cancel", async () => {
    fetchLlmSettingsMock.mockResolvedValue(makeLlmSettings());
    const { onClose } = renderModal();
    await formReady();

    fireEvent.click(screen.getByRole("button", { name: "Close LLM settings" }));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("closes on overlay click but not on clicks inside the dialog", async () => {
    fetchLlmSettingsMock.mockResolvedValue(makeLlmSettings());
    const { container, onClose } = renderModal();
    await formReady();

    const overlay = container.firstElementChild;
    expect(overlay).not.toBeNull();

    fireEvent.click(screen.getByRole("dialog"));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(overlay as Element);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
