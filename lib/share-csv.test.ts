import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("expo-file-system/legacy", () => ({
  cacheDirectory: "file:///cache/",
  readDirectoryAsync: vi.fn(async () => []),
  writeAsStringAsync: vi.fn(async () => {}),
  getInfoAsync: vi.fn(async () => ({ exists: false })),
  deleteAsync: vi.fn(async () => {}),
}));

vi.mock("expo-sharing", () => ({
  isAvailableAsync: vi.fn(async () => true),
  shareAsync: vi.fn(async () => {}),
}));

vi.mock("react-native", () => ({
  AppState: {
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
  },
}));

import { shareCsvFile, waitForShareToSettle } from "@/lib/share-csv";
import * as Sharing from "expo-sharing";

function fakeAppState() {
  let listener: ((state: string) => void) | null = null;
  const remove = vi.fn();
  const subscribe = (cb: (state: string) => void) => {
    listener = cb;
    return { remove };
  };
  return {
    subscribe,
    remove,
    emit: (state: string) => listener?.(state),
  };
}

describe("waitForShareToSettle", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("resuelve cuando shareAsync resuelve", async () => {
    const appState = fakeAppState();
    await expect(
      waitForShareToSettle(Promise.resolve(), appState.subscribe)
    ).resolves.toBeUndefined();
    expect(appState.remove).toHaveBeenCalled();
  });

  it("propaga el error si shareAsync rechaza antes de volver", async () => {
    const appState = fakeAppState();
    await expect(
      waitForShareToSettle(
        Promise.reject(new Error("fallo")),
        appState.subscribe
      )
    ).rejects.toThrow("fallo");
  });

  it("desbloquea si la promesa queda colgada tras volver a primer plano (compartir a la propia app y cancelar)", async () => {
    vi.useFakeTimers();
    const appState = fakeAppState();
    const never = new Promise<void>(() => {});
    let settled = false;
    const pending = waitForShareToSettle(never, appState.subscribe).then(
      () => {
        settled = true;
      }
    );

    appState.emit("inactive");
    appState.emit("active");
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(settled).toBe(true);
    expect(appState.remove).toHaveBeenCalled();
  });

  it("no desbloquea solo por seguir en primer plano sin salir", async () => {
    vi.useFakeTimers();
    const appState = fakeAppState();
    const never = new Promise<void>(() => {});
    let settled = false;
    void waitForShareToSettle(never, appState.subscribe, {
      absoluteTimeoutMs: 60_000,
    }).then(() => {
      settled = true;
    });

    appState.emit("active");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(settled).toBe(false);
  });

  it("red de seguridad absoluta si nunca hay transición de AppState", async () => {
    vi.useFakeTimers();
    const appState = fakeAppState();
    const never = new Promise<void>(() => {});
    let settled = false;
    const pending = waitForShareToSettle(never, appState.subscribe, {
      absoluteTimeoutMs: 45_000,
    }).then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(45_000);
    await pending;
    expect(settled).toBe(true);
  });

  it("cancelar desde el overlay desbloquea sin esperar a shareAsync", async () => {
    const appState = fakeAppState();
    const controller = new AbortController();
    const never = new Promise<void>(() => {});
    const pending = waitForShareToSettle(never, appState.subscribe, {
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).resolves.toBeUndefined();
    expect(appState.remove).toHaveBeenCalled();
  });

  it("shareCsvFile cancelado antes de compartir no abre el selector", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      shareCsvFile("matrículas_1.csv", "a,b", "Exportar", {
        signal: controller.signal,
      })
    ).resolves.toBe("cancelled");
    expect(Sharing.shareAsync).not.toHaveBeenCalled();
  });
});
