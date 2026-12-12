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
    expect(pending?.uri).toBe(first.pending!.uri);
    expect(mocks.files.has(first.pending!.uri)).toBe(true);

    // Al retirar el primero (importado/descartado) aparece el segundo.
    await clearPendingParkingOkShare(first.pending!.uri);
    const next = await loadPendingParkingOkShare();
    expect(next?.uri).toBe(second.pending!.uri);
    expect(mocks.files.has(first.pending!.uri)).toBe(false);
    expect(mocks.files.has(second.pending!.uri)).toBe(true);
  });

  it("el mismo CSV emitido otra vez en caliente no se encola duplicado", async () => {
    mocks.files.set("content://a.csv", "1234BCD,1,2");
    mocks.files.set("content://a-otra-vez.csv", "1234BCD,1,2");

    const first = await enqueueParkingOkShare({
      uri: "content://a.csv",
      name: "parking-ok.csv",
    });
    // Segunda y tercera emisión del mismo intent (OnNewIntent +
    // refresh AppState): mismo contenido, otra URI de origen.
    const second = await enqueueParkingOkShare({
      uri: "content://a-otra-vez.csv",
      name: "parking-ok.csv",
    });
    const third = await enqueueParkingOkShare({
      uri: "content://a.csv",
      name: "parking-ok.csv",
    });

    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(third.deduplicated).toBe(true);
    expect(second.queueLength).toBe(1);
    expect(second.pending!.uri).toBe(first.pending!.uri);

    // Tras importar/descartar, una re-emisión tardía del mismo
    // intent (recreación + refresh AppState) NO se re-encola: la
    // huella queda en las tumbas de resueltos 5 minutos. Antes se
    // encolaba otra copia y aparecía el diálogo duplicado.
    await clearPendingParkingOkShare(first.pending!.uri);
    const again = await enqueueParkingOkShare({
      uri: "content://a.csv",
      name: "parking-ok.csv",
    });
    expect(again.alreadyResolved).toBe(true);
    expect(again.deduplicated).toBe(true);
    expect(again.pending).toBeNull();
    expect(again.queueLength).toBe(0);
    expect(await loadPendingParkingOkShare()).toBeNull();
  });

  it("una exportación nueva con otro nombre no queda bloqueada por la tumba", async () => {
    mocks.files.set("content://a.csv", "1234BCD,1,2");

    const first = await enqueueParkingOkShare({
      uri: "content://a.csv",
      name: "parking-ok-20261212-160000.csv",
    });
    await clearPendingParkingOkShare(first.pending!.uri);

    // Mismo contenido, nombre nuevo con timestamp: es una
    // exportación nueva, no una re-emisión.
    const fresh = await enqueueParkingOkShare({
      uri: "content://a.csv",
      name: "parking-ok-20261212-160500.csv",
    });
    expect(fresh.alreadyResolved).toBe(false);
    expect(fresh.deduplicated).toBe(false);
    expect(fresh.queueLength).toBe(1);
  });

  it("pasado el TTL de la tumba, el mismo archivo se encola de nuevo", async () => {
    mocks.files.set("content://a.csv", "1234BCD,1,2");

    const first = await enqueueParkingOkShare({
      uri: "content://a.csv",
      name: "parking-ok.csv",
    });
    await clearPendingParkingOkShare(first.pending!.uri);

    // Envejecer la tumba más allá de los 5 minutos.
    const raw = mocks.storage.get("parking_ok_shared_csv_resolved_keys");
    expect(raw).toBeTruthy();
    const keys = JSON.parse(raw!) as { key: string; resolvedAt: number }[];
    keys[0].resolvedAt = Date.now() - 6 * 60_000;
    mocks.storage.set(
      "parking_ok_shared_csv_resolved_keys",
      JSON.stringify(keys)
    );

    const again = await enqueueParkingOkShare({
      uri: "content://a.csv",
      name: "parking-ok.csv",
    });
    expect(again.alreadyResolved).toBe(false);
    expect(again.queueLength).toBe(1);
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
    expect(pending?.uri).toBe(second.pending!.uri);
  });
});
