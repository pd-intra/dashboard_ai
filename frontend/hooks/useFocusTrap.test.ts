/**
 * useFocusTrap hook (M5 polish): Tab / Shift+Tab cycling confined to the
 * dialog, escaped focus pulled back in, the no-focusable-element guard, the
 * `hidden`-attribute filter, and focus restoration to the opener on unmount
 * (only while the opener is still connected).
 *
 * Pure DOM harness — no components, no network: the hook listens for
 * keydown on `document` and moves focus through `.focus()`. jsdom does not
 * implement native Tab navigation, so every focus move asserted below is
 * provably the hook's own doing.
 */

import { cleanup, fireEvent, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { RefObject } from "react";

import { useFocusTrap } from "@/hooks/useFocusTrap";

/**
 * Builds the fixture DOM: an opener button (the trigger that opened the
 * modal) plus a dialog with three focusable buttons. Callers focus the
 * opener BEFORE activating the trap to simulate "the trigger had focus
 * when the trap was activated".
 */
function buildFixture(options: { hiddenFirst?: boolean } = {}): {
  ref: RefObject<HTMLElement | null>;
  byId: (id: string) => HTMLElement;
} {
  document.body.innerHTML = `
    <button type="button" id="opener">Open</button>
    <div id="dialog">
      <button type="button" id="first"${options.hiddenFirst ? " hidden" : ""}>First</button>
      <button type="button" id="middle">Middle</button>
      <button type="button" id="last">Last</button>
    </div>`;
  const container = document.body.querySelector<HTMLElement>("#dialog");
  if (container === null) {
    throw new Error("fixture DOM broken: #dialog missing");
  }
  return {
    ref: { current: container },
    byId: (id: string) => document.getElementById(id) as HTMLElement,
  };
}

/** Activates the trap on the fixture DOM and returns its element handles. */
function mountTrap(options: { hiddenFirst?: boolean } = {}) {
  const fixture = buildFixture(options);
  const hook = renderHook(() => useFocusTrap(fixture.ref));
  return { ...fixture, hook };
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("useFocusTrap — Tab cycling", () => {
  it("wraps Tab from the last focusable element back to the first", () => {
    const { byId } = mountTrap();
    byId("last").focus();

    // fireEvent returns false when the event was preventDefault-ed.
    expect(fireEvent.keyDown(document, { key: "Tab" })).toBe(false);
    expect(byId("first")).toHaveFocus();
  });

  it("wraps Shift+Tab from the first focusable element to the last", () => {
    const { byId } = mountTrap();
    byId("first").focus();

    expect(
      fireEvent.keyDown(document, { key: "Tab", shiftKey: true }),
    ).toBe(false);
    expect(byId("last")).toHaveFocus();
  });

  it("leaves Tab navigation untouched in the middle of the dialog", () => {
    const { byId } = mountTrap();
    const middle = byId("middle");
    middle.focus();

    // Not an edge: the hook does not intercept, the browser keeps control
    // (jsdom itself never moves focus on Tab).
    expect(fireEvent.keyDown(document, { key: "Tab" })).toBe(true);
    expect(middle).toHaveFocus();
  });

  it("ignores keys other than Tab", () => {
    const { byId } = mountTrap();
    byId("last").focus();

    expect(fireEvent.keyDown(document, { key: "Enter" })).toBe(true);
    expect(byId("last")).toHaveFocus();
  });
});

describe("useFocusTrap — escaped focus", () => {
  it("pulls focus back to the first element when Tab leaves the dialog", () => {
    const { byId } = mountTrap();
    // Focus sits on the opener, OUTSIDE the dialog (e.g. the user clicked
    // behind the modal): Tab must not walk the page behind the dialog.
    byId("opener").focus();

    expect(fireEvent.keyDown(document, { key: "Tab" })).toBe(false);
    expect(byId("first")).toHaveFocus();
  });

  it("pulls focus back to the last element on Shift+Tab from outside", () => {
    const { byId } = mountTrap();
    byId("opener").focus();

    expect(
      fireEvent.keyDown(document, { key: "Tab", shiftKey: true }),
    ).toBe(false);
    expect(byId("last")).toHaveFocus();
  });

  it("keeps focus inside a dialog with no focusable elements", () => {
    document.body.innerHTML = `<div id="dialog"><p>Nothing to tab.</p></div>`;
    const container = document.body.querySelector<HTMLElement>("#dialog");
    if (container === null) {
      throw new Error("fixture DOM broken: #dialog missing");
    }
    renderHook(() => useFocusTrap({ current: container }));

    // Zero focusables: Tab is prevented outright, focus never leaves.
    expect(fireEvent.keyDown(document, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(document.body);
  });

  it("skips elements hidden with the hidden attribute", () => {
    // The hidden "first" button must not be the wrap target: Tab from the
    // last visible element lands on the first VISIBLE one.
    const { byId } = mountTrap({ hiddenFirst: true });
    byId("last").focus();

    expect(fireEvent.keyDown(document, { key: "Tab" })).toBe(false);
    expect(byId("middle")).toHaveFocus();
  });
});

describe("useFocusTrap — focus restoration", () => {
  it("restores focus to the opener on unmount", () => {
    const { ref, byId } = buildFixture();
    // The trigger had focus when the trap was activated (the modal is
    // mounted from the trigger's click handler).
    byId("opener").focus();
    const hook = renderHook(() => useFocusTrap(ref));

    // The caller moved focus into the dialog on open.
    byId("first").focus();
    hook.unmount();

    expect(byId("opener")).toHaveFocus();
  });

  it("does not restore focus when the opener left the DOM", () => {
    const { ref, byId } = buildFixture();
    byId("opener").focus();
    const opener = byId("opener");
    const hook = renderHook(() => useFocusTrap(ref));

    byId("first").focus();
    // The opener was removed while the modal was open (e.g. the document
    // row behind the modal was deleted): no restoration attempt, no
    // crash — focus simply stays where it is.
    opener.remove();
    expect(() => hook.unmount()).not.toThrow();
    expect(byId("first")).toHaveFocus();
  });
});