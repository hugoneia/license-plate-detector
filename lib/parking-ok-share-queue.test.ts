import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  storage: new Map<string, string>(),
  files: new Map<string, string>(),
}));

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async (key: string) => mocks.storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      mocks.storage.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      mocks.storage.delete(key);
    }),
  },
}));

vi.mock("expo-file-system/legacy", () => ({
  cacheDirectory: "file:///cache/",
  copyAsync: vi.fn(async ({ from, to }: { from: string; to: string }) => {
    mocks.files.set(to, mocks.files.get(from) ?? "csv");
  }),
  readAsStringAsync: vi.fn(async (uri: string) => mocks.files.get(uri) ?? ""),
  writeAsStringAsync: vi.fn(async (uri: string, content: string) => {
    mocks.files.set(uri, content);
  }),
  getInfoAsync: vi.fn(async (uri: string) => ({
    exists: mocks.files.has(uri),
  })),
  deleteAsync: vi.fn(async (uri: string) => {
    mocks.files.delete(uri);
  }),
}));

import {
  clearPendingParkingOkShare,
  enqueueParkingOkShare,
  loadPendingParkingOkShare,
} from "./parking-ok-share-queue";

describe("parking-ok-share-queue", () => {
  beforeEach(() => {
    mocks.storage.clear();
    mocks.files.clear();
  });

  it("encolar un segundo CSV no borra el primero sin procesar", async () => {
    mocks.files.set("content://a.csv", "a");
    mocks.files.set("content://b.csv", "b");

    const first = await enqueueParkingOkShare({
      uri: "content://a.csv",
      name: "a.csv",
    });
    const second = await enqueueParkingOkShare({
      uri: "content://b.csv",
      name: "b.csv",
    });

    expect(first.queueLength).toBe(1);
    expect(second.queueLength).toBe(2);

    // El primero sigue siendo el pendiente y su fichero existe.
    const pending = await loadPendingParkingOkShare();
    expect(pending?.uri).toBe(first.pending.uri);
    expect(mocks.files.has(first.pending.uri)).toBe(true);

    // Al retirar el primero (importado/descartado) aparece el segundo.
    await clearPendingParkingOkShare(first.pending.uri);
    const next = await loadPendingParkingOkShare();
    expect(next?.uri).toBe(second.pending.uri);
    expect(mocks.files.has(first.pending.uri)).toBe(false);
    expect(mocks.files.has(second.pending.uri)).toBe(true);
  });

  it("lee el formato anterior de un solo objeto", async () => {
    mocks.files.set("file:///cache/viejo.csv", "csv");
    mocks.storage.set(
      "parking_ok_shared_csv_queue",
      JSON.stringify({
        uri: "file:///cache/viejo.csv",
        name: "viejo.csv",
        createdAt: 1,
      })
    );

    const pending = await loadPendingParkingOkShare();
    expect(pending?.name).toBe("viejo.csv");
  });

  it("retira entradas cuyo fichero ya no existe y pasa a la siguiente", async () => {
    mocks.files.set("content://b.csv", "b");
    mocks.storage.set(
      "parking_ok_shared_csv_queue",
      JSON.stringify([
        { uri: "file:///cache/perdido.csv", name: "perdido.csv", createdAt: 1 },
      ])
    );

    const second = await enqueueParkingOkShare({
      uri: "content://b.csv",
      name: "b.csv",
    });

    const pending = await loadPendingParkingOkShare();
    expect(pending?.uri).toBe(second.pending.uri);
  });
});
