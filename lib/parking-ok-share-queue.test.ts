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
    const content = mocks.files.get(from);
    if (content === undefined) throw new Error("origen no existe");
    mocks.files.set(to, content);
  }),
  readAsStringAsync: vi.fn(async (uri: string) => {
    const content = mocks.files.get(uri);
    if (content === undefined) throw new Error("fichero no existe");
    return content;
  }),
  writeAsStringAsync: vi.fn(async (uri: string, content: string) => {
    mocks.files.set(uri, content);
  }),
  getInfoAsync: vi.fn(async (uri: string) => ({
    exists: mocks.files.has(uri),
    size: mocks.files.get(uri)?.length,
  })),
  deleteAsync: vi.fn(async (uri: string) => {
    mocks.files.delete(uri);
  }),
}));

import {
  claimParkingOkShareImport,
  loadPendingParkingOkShare,
  offerParkingOkShare,
  parkingOkShareContentId,
  resolveParkingOkShare,
  setParkingOkShareState,
} from "./parking-ok-share-queue";

const CSV = "1234BCD,1,2";

describe("parking-ok-share-queue (un solo hueco)", () => {
  beforeEach(() => {
    mocks.storage.clear();
    mocks.files.clear();
  });

  it("la huella es solo contenido: sin nombre", () => {
    expect(parkingOkShareContentId(CSV)).toBe(
      parkingOkShareContentId(CSV)
    );
    expect(parkingOkShareContentId(CSV)).not.toBe(
      parkingOkShareContentId("9999ZZZ,1,2")
    );
  });

  it("misma emisión con nombre distinto o nulo y otra URI: un solo pendiente", async () => {
    mocks.files.set("content://a.csv", CSV);
    mocks.files.set("content://otra-uri.csv", CSV);

    const first = await offerParkingOkShare({
      uri: "content://a.csv",
      name: "parking-ok-20261212-183800.csv",
    });
    // Re-emisiones del mismo intent en caliente: nombre distinto,
    // nombre nulo y URI distinta. Antes el nombre iba en la huella
    // y cada variante se colaba como CSV nuevo (diálogo duplicado).
    const second = await offerParkingOkShare({
      uri: "content://otra-uri.csv",
      name: "otro-nombre.csv",
    });
    const third = await offerParkingOkShare({
      uri: "content://a.csv",
      name: null,
    });

    expect(first.decision).toBe("offer");
    expect(second.decision).toBe("dedup-pending");
    expect(third.decision).toBe("dedup-pending");
    expect(second.pending!.id).toBe(first.pending!.id);
    expect(third.pending!.uri).toBe(first.pending!.uri);

    // Las copias de las re-emisiones se borran: solo queda la del
    // hueco (más los dos orígenes de prueba).
    const cacheFiles = [...mocks.files.keys()].filter((uri) =>
      uri.startsWith("file:///cache/")
    );
    expect(cacheFiles).toEqual([first.pending!.uri]);

    const pending = await loadPendingParkingOkShare();
    expect(pending?.id).toBe(first.pending!.id);
  });

  it("tras resolver, compartir el mismo CSV vuelve a ofrecer diálogo", async () => {
    mocks.files.set("content://a.csv", CSV);

    const first = await offerParkingOkShare({
      uri: "content://a.csv",
      name: "parking-ok.csv",
    });
    await resolveParkingOkShare(first.pending!.id);
    expect(await loadPendingParkingOkShare()).toBeNull();
    expect(mocks.files.has(first.pending!.uri)).toBe(false);

    // Sin ventana de deduplicación tras resolver: el mismo
    // contenido, aunque sea inmediatamente y con nombre nuevo,
    // entra de nuevo y ofrece diálogo. Antes la ventana de 5 min
    // lo suprimía en silencio y parecía que no funcionaba.
    const again = await offerParkingOkShare({
      uri: "content://a.csv",
      name: "parking-ok-20261213-233000.csv",
    });
    expect(again.decision).toBe("offer");
    expect(again.pending!.id).toBe(first.pending!.id);
    expect((await loadPendingParkingOkShare())?.id).toBe(first.pending!.id);

    // La deduplicación que queda es solo dentro del hueco
    // pendiente: otra copia mientras está pendiente no duplica.
    const duplicate = await offerParkingOkShare({
      uri: "content://a.csv",
      name: "parking-ok.csv",
    });
    expect(duplicate.decision).toBe("dedup-pending");
  });

  it("un hueco guardado con la ventana antigua se lee sin resucitarla", async () => {
    mocks.files.set("content://a.csv", CSV);
    // Registro de la versión con lastResolvedId/lastResolvedAt:
    // se ignora y el mismo CSV entra como nuevo.
    mocks.storage.set(
      "parking_ok_shared_csv_slot",
      JSON.stringify({
        pending: null,
        lastResolvedId: parkingOkShareContentId(CSV),
        lastResolvedAt: Date.now(),
      })
    );

    const result = await offerParkingOkShare({
      uri: "content://a.csv",
      name: "parking-ok.csv",
    });
    expect(result.decision).toBe("offer");
  });

  it("otro CSV con el hueco ocupado: busy-drop, no se encola segundo", async () => {
    mocks.files.set("content://a.csv", CSV);
    mocks.files.set("content://b.csv", "9999ZZZ,3,4");

    const first = await offerParkingOkShare({
      uri: "content://a.csv",
      name: "a.csv",
    });
    const second = await offerParkingOkShare({
      uri: "content://b.csv",
      name: "b.csv",
    });

    expect(second.decision).toBe("busy-drop");
    expect(second.pending!.id).toBe(first.pending!.id);

    // El pendiente sigue siendo el primero y la copia del segundo
    // se ha borrado.
    const pending = await loadPendingParkingOkShare();
    expect(pending?.id).toBe(first.pending!.id);
    const cacheFiles = [...mocks.files.keys()].filter((uri) =>
      uri.startsWith("file:///cache/")
    );
    expect(cacheFiles).toEqual([first.pending!.uri]);

    // Al resolver el primero, el segundo ya no está: hay que
    // compartirlo de nuevo (un solo hueco, como la versión base).
    await resolveParkingOkShare(first.pending!.id);
    expect(await loadPendingParkingOkShare()).toBeNull();
    const reshared = await offerParkingOkShare({
      uri: "content://b.csv",
      name: "b.csv",
    });
    expect(reshared.decision).toBe("offer");
  });

  it("claim y resolve son idempotentes: importar una sola vez", async () => {
    mocks.files.set("content://a.csv", CSV);
    const first = await offerParkingOkShare({
      uri: "content://a.csv",
      name: "a.csv",
    });

    const claimed = await claimParkingOkShareImport(first.pending!.id);
    expect(claimed?.state).toBe("importing");
    // Segundo claim (doble toque / diálogo duplicado): null, sin
    // segunda importación y sin diálogo de reintento.
    expect(await claimParkingOkShareImport(first.pending!.id)).toBeNull();

    await resolveParkingOkShare(first.pending!.id);
    // Resolver otra vez y reclamar lo ya resuelto: silencio.
    await resolveParkingOkShare(first.pending!.id);
    expect(await claimParkingOkShareImport(first.pending!.id)).toBeNull();
    expect(await loadPendingParkingOkShare()).toBeNull();
  });

  it("fichero borrado: cierre en silencio, sin reintento", async () => {
    mocks.files.set("content://a.csv", CSV);
    const first = await offerParkingOkShare({
      uri: "content://a.csv",
      name: "a.csv",
    });

    // La copia temporal desaparece (limpieza de caché, etc.).
    mocks.files.delete(first.pending!.uri);

    expect(await claimParkingOkShareImport(first.pending!.id)).toBeNull();
    expect(await loadPendingParkingOkShare()).toBeNull();

    // Y compartirlo de nuevo sí entra: sin ventana tras resolver,
    // el hueco muerto no bloquea el CSV.
    const again = await offerParkingOkShare({
      uri: "content://a.csv",
      name: "a.csv",
    });
    expect(again.decision).toBe("offer");
  });

  it("recuperación al montar: el pendiente vuelve una sola vez", async () => {
    mocks.files.set("content://a.csv", CSV);
    const first = await offerParkingOkShare({
      uri: "content://a.csv",
      name: "a.csv",
    });

    // Montaje y remount con el diálogo visible: el mismo pendiente,
    // un solo diálogo y cero reintentos espurios.
    const mount1 = await loadPendingParkingOkShare({
      recoverImporting: true,
    });
    const mount2 = await loadPendingParkingOkShare({
      recoverImporting: true,
    });
    expect(mount1?.id).toBe(first.pending!.id);
    expect(mount2?.id).toBe(first.pending!.id);
    expect(mount2?.state).toBe("pending");
  });

  it("cierre a mitad de importación: al montar vuelve a pending", async () => {
    mocks.files.set("content://a.csv", CSV);
    const first = await offerParkingOkShare({
      uri: "content://a.csv",
      name: "a.csv",
    });
    await claimParkingOkShareImport(first.pending!.id);

    // Sin recuperación (importación en curso de verdad) sigue
    // en importing; con recuperación al montar, vuelve a pending.
    expect((await loadPendingParkingOkShare())?.state).toBe("importing");
    expect(
      (await loadPendingParkingOkShare({ recoverImporting: true }))?.state
    ).toBe("pending");
  });

  it("estado error y vuelta a pending (busy sin diálogo de reintento)", async () => {
    mocks.files.set("content://a.csv", CSV);
    const first = await offerParkingOkShare({
      uri: "content://a.csv",
      name: "a.csv",
    });
    await claimParkingOkShareImport(first.pending!.id);

    const errored = await setParkingOkShareState(first.pending!.id, "error");
    expect(errored?.state).toBe("error");
    // Desde error se puede reclamar para reintentar.
    expect(
      (await claimParkingOkShareImport(first.pending!.id))?.state
    ).toBe("importing");

    const back = await setParkingOkShareState(first.pending!.id, "pending");
    expect(back?.state).toBe("pending");

    // Un id que no es el pendiente no toca el hueco.
    expect(await setParkingOkShareState("otro-id", "error")).toBeNull();
    expect((await loadPendingParkingOkShare())?.state).toBe("pending");
  });

  it("si la huella no se puede leer, error visible y no se encola a ciegas", async () => {
    // El origen no existe: ni copia ni lectura funcionan.
    await expect(
      offerParkingOkShare({ uri: "content://perdido.csv", name: "x.csv" })
    ).rejects.toThrow();
    expect(await loadPendingParkingOkShare()).toBeNull();
    expect(mocks.storage.has("parking_ok_shared_csv_slot")).toBe(false);
  });

  it("migra la cola antigua: se queda la primera y borra el resto", async () => {
    mocks.files.set("file:///cache/viejo-1.csv", CSV);
    mocks.files.set("file:///cache/viejo-2.csv", "9999ZZZ,3,4");
    mocks.storage.set(
      "parking_ok_shared_csv_queue",
      JSON.stringify([
        { uri: "file:///cache/viejo-1.csv", name: "viejo-1.csv", createdAt: 1 },
        { uri: "file:///cache/viejo-2.csv", name: "viejo-2.csv", createdAt: 2 },
      ])
    );
    mocks.storage.set(
      "parking_ok_shared_csv_resolved_keys",
      JSON.stringify([{ key: "x|1|abc", resolvedAt: Date.now() }])
    );

    const pending = await loadPendingParkingOkShare();
    expect(pending?.uri).toBe("file:///cache/viejo-1.csv");
    expect(pending?.id).toBe(parkingOkShareContentId(CSV));
    expect(pending?.state).toBe("pending");

    // El resto y las claves viejas desaparecen.
    expect(mocks.files.has("file:///cache/viejo-2.csv")).toBe(false);
    expect(mocks.storage.has("parking_ok_shared_csv_queue")).toBe(false);
    expect(
      mocks.storage.has("parking_ok_shared_csv_resolved_keys")
    ).toBe(false);
    expect(mocks.storage.has("parking_ok_shared_csv_slot")).toBe(true);
  });

  it("migra el formato antiguo de un solo objeto", async () => {
    mocks.files.set("file:///cache/viejo.csv", CSV);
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
    expect(pending?.id).toBe(parkingOkShareContentId(CSV));
  });
});
