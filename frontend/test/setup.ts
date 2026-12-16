import "@testing-library/jest-dom/vitest";

/**
 * jsdom does not implement ResizeObserver — recharts' ResponsiveContainer
 * needs it to measure its host element, which is why chart-rendering test
 * files had to stub recharts per file. Registering a minimal no-op stub
 * globally makes the real components mountable under jsdom (M5 fixtures
 * consolidation); nothing under test asserts on real measurements.
 *
 * The stub is only registered when the environment lacks the real
 * implementation (jsdom today; a future jsdom version would win).
 */
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = ResizeObserverStub;
}