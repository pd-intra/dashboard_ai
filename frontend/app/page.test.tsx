/**
 * Home page (app/page.tsx) M2 behaviour: the settings gear button opens the
 * LLMSettingsModal, and a successful save closes it and shows the
 * "LLM settings saved." notice (role="status"). lib/api is fully mocked:
 * no real network is ever touched.
 */

import {
  act,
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
import { makeDocument, makeLlmSettings } from "@/test/fixtures";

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
  // The auto-dismiss tests install fake timers; always hand real ones back.
  vi.useRealTimers();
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

describe("Home — saved notice auto-dismiss (M5 polish)", () => {
  /** Saves the settings form and waits until the notice is on screen. */
  async function saveSettings(): Promise<HTMLElement> {
    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "llama3.1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    return screen.findByText("LLM settings saved.");
  }

  it("dismisses the notice automatically after 4 seconds", async () => {
    // shouldAdvanceTime keeps waitFor/findBy polling alive under fake
    // timers while the mocked clock stays fully controllable.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<Home />);
    await openSettingsModal();

    const notice = await saveSettings();
    expect(notice).toHaveAttribute("role", "status");

    // Still visible well inside the 4 s window… (wide margins: the mocked
    // clock also tracks the few real ms an async advance takes, so exact
    // boundary arithmetic would be flaky — the 4 s contract is pinned by
    // "gone after a full window elapses". Each advance is act-wrapped so
    // the state update React performs from the timer flushes to the DOM.)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(screen.getByText("LLM settings saved.")).toBeInTheDocument();

    // …and gone once the window has fully elapsed.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(
      screen.queryByText("LLM settings saved."),
    ).not.toBeInTheDocument();
  });

  it("restarts the dismiss window when the notice is shown again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<Home />);
    await openSettingsModal();
    await saveSettings();

    // Inside the first window the user reopens and re-saves: reopening
    // clears the notice (and its pending timer), the second save starts a
    // fresh 4 s window — the old timer must not cut it short.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    await openSettingsModal();
    expect(
      screen.queryByText("LLM settings saved."),
    ).not.toBeInTheDocument();

    await saveSettings();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(screen.getByText("LLM settings saved.")).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(
      screen.queryByText("LLM settings saved."),
    ).not.toBeInTheDocument();
  });
});
