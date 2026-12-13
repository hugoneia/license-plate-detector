import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  isNavigationReady,
  runWhenNavigationReady,
} from "@/lib/navigation-guard";

describe("isNavigationReady", () => {
  it("lee isReady en vivo y tolera contenedor ausente o que lanza", () => {
    expect(isNavigationReady({ isReady: () => true })).toBe(true);
    expect(isNavigationReady({ isReady: () => false })).toBe(false);
    expect(isNavigationReady(null)).toBe(false);
    expect(isNavigationReady(undefined)).toBe(false);
    expect(isNavigationReady({})).toBe(false);
    expect(
      isNavigationReady({
        isReady: () => {
          throw new Error("boom");
        },
      }),
    ).toBe(false);
  });
});

describe("runWhenNavigationReady", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("ejecuta de inmediato si el navegador ya está listo, una sola vez", () => {
    const action = vi.fn();
    runWhenNavigationReady({ isReady: () => true, action, label: "test" });
    expect(action).toHaveBeenCalledTimes(1);
    vi.runAllTimers();
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("encola y ejecuta en cuanto el navegador está listo, sin perder ni duplicar", () => {
    let ready = false;
    const action = vi.fn();
    runWhenNavigationReady({
      isReady: () => ready,
      action,
      label: "test",
      intervalMs: 400,
    });
    expect(action).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1200);
    expect(action).not.toHaveBeenCalled();
    ready = true;
    vi.advanceTimersByTime(400);
    expect(action).toHaveBeenCalledTimes(1);
    vi.runAllTimers();
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("si el navegador nunca está listo, abandona sin ejecutar ni lanzar", () => {
    const action = vi.fn();
    expect(() =>
      runWhenNavigationReady({
        isReady: () => false,
        action,
        label: "test",
        intervalMs: 400,
        maxAttempts: 4,
      }),
    ).not.toThrow();
    vi.runAllTimers();
    expect(action).not.toHaveBeenCalled();
  });

  it("si la acción lanza assertIsReady pese a isReady, reintenta y no propaga", () => {
    const action = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error(
          "Attempted to navigate before mounting the Root Layout component.",
        );
      })
      .mockImplementation(() => {});
    expect(() =>
      runWhenNavigationReady({
        isReady: () => true,
        action,
        label: "test",
        intervalMs: 400,
      }),
    ).not.toThrow();
    expect(action).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(400);
    expect(action).toHaveBeenCalledTimes(2);
    vi.runAllTimers();
    expect(action).toHaveBeenCalledTimes(2);
  });

  it("cancelar la espera impide la ejecución posterior", () => {
    let ready = false;
    const action = vi.fn();
    const cancel = runWhenNavigationReady({
      isReady: () => ready,
      action,
      label: "test",
      intervalMs: 400,
    });
    cancel();
    ready = true;
    vi.runAllTimers();
    expect(action).not.toHaveBeenCalled();
  });
});
