"use client";

/**
 * LLMSettingsModal — edits the server-side LLM configuration (spec 02
 * §LLM configuration): provider, model, base URL and API key.
 *
 * The API key is never displayed in clear: the masked value returned by
 * GET /api/settings/llm is shown as a hint/placeholder, and an empty field
 * keeps the stored key (PUT sends `api_key: null`); a typed value replaces
 * it. Saving is hot-reloaded on the backend: the next message uses the new
 * config.
 *
 * Accessibility parity with DocumentDetailModal: dialog role labelled by
 * its title, closes on Escape / overlay click / close button, focus moves
 * to the close button on open, Tab/Shift+Tab are trapped inside the dialog
 * and focus is restored to the opener on close (M5 polish).
 */

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import {
  fetchLlmSettings,
  getErrorMessage,
  updateLlmSettings,
} from "@/lib/api";
import { llmProviderSchema, type LlmProvider } from "@/lib/types";

interface LLMSettingsModalProps {
  /** Closes the modal without saving (Escape, overlay, Cancel, ×). */
  onClose: () => void;
  /** Called after a successful save; the parent closes and confirms. */
  onSaved: () => void;
}

const PROVIDER_VALUES = llmProviderSchema.options;

const PROVIDER_LABELS: Record<LlmProvider, string> = {
  ollama: "Ollama",
  openai: "OpenAI-compatible (default: local Basalt)",
  anthropic: "Anthropic",
};

/**
 * Typical default endpoint per provider, shown as the Base URL placeholder
 * for the currently selected provider.
 */
const BASE_URL_PLACEHOLDERS: Record<LlmProvider, string> = {
  ollama: "http://localhost:11434",
  openai: "http://127.0.0.1:8080/v1",
  anthropic: "https://api.anthropic.com",
};

const INPUT_CLASSES =
  "mt-1 w-full rounded-md border border-neutral-300 px-3 py-2 text-sm";

export default function LLMSettingsModal({
  onClose,
  onSaved,
}: LLMSettingsModalProps) {
  const [provider, setProvider] = useState<LlmProvider>("openai");
  const [model, setModel] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [apiKeyMasked, setApiKeyMasked] = useState<string | null>(null);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  // Trap Tab/Shift+Tab inside the dialog; restore focus to the opener on close.
  useFocusTrap(dialogRef);

  // Load the current configuration when the modal opens. When the fetch
  // fails (e.g. API offline) the form stays usable with defaults: saving
  // with an empty key keeps the stored one (null semantics).
  useEffect(() => {
    let active = true;

    fetchLlmSettings()
      .then((settings) => {
        if (!active) {
          return;
        }
        setProvider(settings.provider);
        setModel(settings.model);
        setBaseUrl(settings.base_url ?? "");
        setApiKeyMasked(settings.api_key_masked);
      })
      .catch((err: unknown) => {
        if (active) {
          setLoadError(
            getErrorMessage(err, "Failed to load the current LLM settings."),
          );
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, []);

  // Close on Escape; focus the close button on open (DocumentDetailModal parity).
  useEffect(() => {
    closeButtonRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || loading) {
      return;
    }
    const trimmedModel = model.trim();
    if (trimmedModel.length === 0) {
      setSaveError("Model is required.");
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      await updateLlmSettings({
        provider,
        model: trimmedModel,
        // An empty base URL / API key means "provider default" / "keep the
        // stored key"; a typed value replaces the stored key.
        base_url: baseUrl.trim() === "" ? null : baseUrl.trim(),
        api_key: apiKey.trim() === "" ? null : apiKey,
      });
      onSaved();
    } catch (err) {
      setSaveError(getErrorMessage(err, "Failed to save the LLM settings."));
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="llm-settings-title"
        className="w-full max-w-md rounded-lg bg-white p-6 shadow-xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4">
          <h2 id="llm-settings-title" className="text-lg font-semibold">
            LLM settings
          </h2>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            aria-label="Close LLM settings"
            className="rounded p-1 text-xl leading-none hover:bg-neutral-100"
          >
            ×
          </button>
        </div>

        {loadError !== null && (
          <p role="alert" className="mt-3 text-sm text-red-700">
            {loadError}
          </p>
        )}

        {loading ? (
          <p role="status" className="mt-4 animate-pulse text-sm text-neutral-500">
            Loading…
          </p>
        ) : (
          <form
            onSubmit={(event) => void handleSubmit(event)}
            className="mt-4 flex flex-col gap-4"
          >
            <div>
              <label htmlFor="llm-provider" className="block text-sm font-medium">
                Provider
              </label>
              <select
                id="llm-provider"
                value={provider}
                onChange={(event) =>
                  setProvider(event.target.value as LlmProvider)
                }
                className={INPUT_CLASSES}
              >
                {PROVIDER_VALUES.map((value) => (
                  <option key={value} value={value}>
                    {PROVIDER_LABELS[value]}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="llm-model" className="block text-sm font-medium">
                Model
              </label>
              <input
                id="llm-model"
                type="text"
                required
                value={model}
                onChange={(event) => setModel(event.target.value)}
                placeholder="e.g. Qwen4-35B-A3B"
                className={INPUT_CLASSES}
              />
            </div>

            <div>
              <label
                htmlFor="llm-base-url"
                className="block text-sm font-medium"
              >
                Base URL
              </label>
              <input
                id="llm-base-url"
                type="text"
                value={baseUrl}
                onChange={(event) => setBaseUrl(event.target.value)}
                placeholder={BASE_URL_PLACEHOLDERS[provider]}
                aria-describedby="llm-base-url-hint"
                className={INPUT_CLASSES}
              />
              <p id="llm-base-url-hint" className="mt-1 text-xs text-neutral-500">
                Optional — provider endpoint. Leave empty to use the provider
                default.
              </p>
            </div>

            <div>
              <label
                htmlFor="llm-api-key"
                className="block text-sm font-medium"
              >
                API key
              </label>
              <input
                id="llm-api-key"
                type="password"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                placeholder={apiKeyMasked ?? "Not set"}
                autoComplete="off"
                aria-describedby="llm-api-key-hint"
                className={INPUT_CLASSES}
              />
              <p id="llm-api-key-hint" className="mt-1 text-xs text-neutral-500">
                {apiKeyMasked !== null ? (
                  <>
                    Current key:{" "}
                    <span className="font-mono">{apiKeyMasked}</span> — leave
                    empty to keep it.
                  </>
                ) : (
                  "No key stored yet. Leave empty for providers that do not need one."
                )}
              </p>
            </div>

            {saveError !== null && (
              <p role="alert" className="text-sm text-red-700">
                {saveError}
              </p>
            )}

            <p className="text-xs text-neutral-500">
              Settings are stored server-side and take effect on the next
              message.
            </p>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-md border border-neutral-300 px-4 py-2 text-sm font-medium hover:bg-neutral-100"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="rounded-md bg-neutral-900 px-4 py-2 text-sm font-medium text-white hover:bg-neutral-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {saving ? "Saving…" : "Save"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}