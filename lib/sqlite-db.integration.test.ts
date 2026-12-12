import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Integración de la capa SQLite con un expo-sqlite falso respaldado
 * por node:sqlite (SQL real, transacciones reales). Si el entorno
 * no tiene node:sqlite, la suite se salta.
 */

const mocks = vi.hoisted(() => ({
  storage: new Map<string, string>(),
  databases: new Map<string, unknown>(),
  failOpen: { value: false },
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
    multiGet: vi.fn(async (keys: string[]) =>
      keys.map((key) => [key, mocks.storage.get(key) ?? null])
    ),
    multiSet: vi.fn(async (pairs: [string, string][]) => {
      for (const [key, value] of pairs) {
        mocks.storage.set(key, value);
      }
    }),
  },
}));

vi.mock("expo-sqlite", async () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");

  class FakeDatabase {
    private db = new DatabaseSync(":memory:");

    async execAsync(source: string): Promise<void> {
      this.db.exec(source);
    }

    async runAsync(source: string, params: unknown[] = []) {
      const result = this.db
        .prepare(source)
        .run(...(params as (string | number | null)[]));
      return { changes: Number(result.changes), lastInsertRowId: 0 };
    }

    async getFirstAsync<T>(source: string, params: unknown[] = []) {
      const row = this.db
        .prepare(source)
        .get(...(params as (string | number | null)[]));
      return (row ?? null) as T | null;
    }

    async getAllAsync<T>(source: string, params: unknown[] = []) {
      return this.db
        .prepare(source)
        .all(...(params as (string | number | null)[])) as T[];
    }

    async withExclusiveTransactionAsync(
      task: (txn: FakeDatabase) => Promise<void>
    ): Promise<void> {
      this.db.exec("BEGIN EXCLUSIVE");
      try {
        await task(this);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
  }

  return {
    openDatabaseAsync: async (name: string) => {
      if (mocks.failOpen.value) {
        throw new Error("apertura simulada fallida");
      }
      if (!mocks.databases.has(name)) {
        mocks.databases.set(name, new FakeDatabase());
      }
      return mocks.databases.get(name);
    },
  };
});

function hasNodeSqlite(): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require("node:sqlite");
    return true;
  } catch {
    return false;
  }
}

async function freshSqliteDb() {
  vi.resetModules();
  return import("./sqlite-db");
}

function seedLegacyStorage() {
  mocks.storage.set(
    "license_plates",
    JSON.stringify([
      {
        id: "p1",
        licensePlate: "1234BCD",
        timestamp: 1000,
        confidence: "high",
        location: "NO GPS",
        parkingLocation: null,
      },
      {
        id: "p2",
        licensePlate: "5678FGH",
        timestamp: 2000,
        confidence: "high",
        location: { latitude: 40.4, longitude: -3.7 },
        parkingLocation: "acera",
      },
      // Inválido: timestamp textual -> cuarentena
      { id: "p3", licensePlate: "9999ZZZ", timestamp: "ayer" },
      // Id duplicado -> cuarentena
      {
        id: "p1",
        licensePlate: "1111BBB",
        timestamp: 3000,
        confidence: "high",
      },
    ])
  );
  mocks.storage.set(
    "parking_ok_records",
    JSON.stringify([
      { id: "k1", licensePlate: "1234BCD", timestamp: 1000, location: "NO GPS" },
      { id: "k2", licensePlate: "5678FGH", timestamp: 2000, location: "NO GPS" },
    ])
  );
  mocks.storage.set(
    "home_location_records",
    JSON.stringify({
      version: 1,
      encrypted: false,
      entries: [
        { licensePlate: "1234BCD", parkingOkEntryId: "k1" },
        // Domicilio duplicado -> cuarentena
        { licensePlate: "1234BCD", parkingOkEntryId: "k2" },
      ],
    })
  );
}

describe.skipIf(!hasNodeSqlite())("sqlite-db integración", () => {
  beforeEach(() => {
    mocks.storage.clear();
    mocks.databases.clear();
    mocks.failOpen.value = false;
  });

  it("migra con verificación, cuarentena y claves viejas intactas", async () => {
    seedLegacyStorage();
    const legacyPlates = mocks.storage.get("license_plates");
    const sqliteDb = await freshSqliteDb();

    const init = await sqliteDb.ensureStorageReady();
    expect(init.mode).toBe("sqlite");
    expect(init.migratedNow).toBe(true);
    expect(init.quarantinedCount).toBe(3);
    expect(mocks.storage.get("sqlite_migrated_v1")).toBe("1");
    // Claves viejas intactas como respaldo de esta fase.
    expect(mocks.storage.get("license_plates")).toBe(legacyPlates);

    await expect(sqliteDb.loadRawPlates()).resolves.toHaveLength(2);
    await expect(sqliteDb.loadRawParkingOk()).resolves.toHaveLength(2);
    await expect(sqliteDb.loadRawHomeState()).resolves.toEqual({
      encrypted: false,
      entries: [{ licensePlate: "1234BCD", parkingOkEntryId: "k1" }],
    });

    await expect(sqliteDb.consumeQuarantineNotice()).resolves.toBe(3);
    await expect(sqliteDb.consumeQuarantineNotice()).resolves.toBe(0);

    const diagnostics = await sqliteDb.getPlatesDiagnosticsRaw();
    expect(diagnostics.count).toBe(2);
    expect(diagnostics.sizeBytes).toBeGreaterThan(0);
  });

  it("escrituras por filas y cascada Parking OK -> domicilios en una transacción", async () => {
    seedLegacyStorage();
    const sqliteDb = await freshSqliteDb();
    await sqliteDb.ensureStorageReady();

    await sqliteDb.mutateRawPlates((current) => ({
      next: [
        {
          id: "p9",
          licensePlate: "2222CCC",
          timestamp: 9000,
          confidence: "high" as const,
          location: "NO GPS" as const,
          parkingLocation: null,
        },
        ...current,
      ],
      result: undefined,
    }));
    await expect(sqliteDb.loadRawPlates()).resolves.toHaveLength(3);

    const { changeVersion } = await sqliteDb.mutateRawParkingOk(
      async (currentParkingOk) => ({
        nextParkingOk: currentParkingOk.filter((entry) => entry.id !== "k1"),
        nextHomes: { encrypted: false, entries: [] },
        result: undefined,
      })
    );
    expect(changeVersion).toBeGreaterThan(0);
    await expect(sqliteDb.loadRawParkingOk()).resolves.toHaveLength(1);
    await expect(sqliteDb.loadRawHomeState()).resolves.toEqual({
      encrypted: false,
      entries: [],
    });
    await expect(sqliteDb.loadParkingOkChangeVersionRaw()).resolves.toBe(
      changeVersion
    );
  });

  it("si la migración falla sigue en AsyncStorage y reintenta al próximo arranque", async () => {
    mocks.storage.set("license_plates", JSON.stringify({ no: "array" }));
    let sqliteDb = await freshSqliteDb();

    const failed = await sqliteDb.ensureStorageReady();
    expect(failed.mode).toBe("asyncstorage");
    expect(failed.migrationError).toBeTruthy();
    expect(mocks.storage.get("sqlite_migrated_v1")).toBeUndefined();

    // Se corrige el origen y el próximo arranque migra.
    seedLegacyStorage();
    sqliteDb = await freshSqliteDb();
    const retried = await sqliteDb.ensureStorageReady();
    expect(retried.mode).toBe("sqlite");
    expect(retried.migratedNow).toBe(true);
    await expect(sqliteDb.loadRawPlates()).resolves.toHaveLength(2);
  });

  it("journal LOPD aplicado sin cerrar se recupera al arrancar", async () => {
    seedLegacyStorage();
    let sqliteDb = await freshSqliteDb();
    await sqliteDb.ensureStorageReady();

    // Transformación aplicada pero muerte del proceso antes de
    // fijar el indicador y cerrar el journal.
    await sqliteDb.runLopdTransform(true, (current) => ({
      plates: current.plates.map((entry) => ({
        ...entry,
        licensePlate: "U2FsdGVkX1+cifrado-simulado-123456",
      })),
      parkingOk: current.parkingOk,
      homes: { encrypted: true, payload: "payload-cifrado-simulado" },
    }));

    const flagSetter = vi.fn(async () => undefined);
    sqliteDb = await freshSqliteDb();
    sqliteDb.registerLopdFlagSetter(flagSetter);
    const init = await sqliteDb.ensureStorageReady();

    expect(init.mode).toBe("sqlite");
    expect(init.fatalError).toBeNull();
    expect(flagSetter).toHaveBeenCalledWith(true);
    const plates = await sqliteDb.loadRawPlates();
    expect(plates[0].licensePlate).toContain("cifrado-simulado");
  });

  it("journal LOPD preparado sin aplicar se descarta sin tocar datos", async () => {
    seedLegacyStorage();
    let sqliteDb = await freshSqliteDb();
    await sqliteDb.ensureStorageReady();

    await expect(
      sqliteDb.runLopdTransform(true, () => {
        throw new Error("fallo simulado de transformación");
      })
    ).rejects.toThrow("fallo simulado");

    const flagSetter = vi.fn(async () => undefined);
    sqliteDb = await freshSqliteDb();
    sqliteDb.registerLopdFlagSetter(flagSetter);
    const init = await sqliteDb.ensureStorageReady();

    expect(init.fatalError).toBeNull();
    expect(flagSetter).not.toHaveBeenCalled();
    const plates = await sqliteDb.loadRawPlates();
    expect(plates[0].licensePlate).toBe("1234BCD");
  });

  it("fila corrupta en SQLite va a cuarentena sin bloquear la colección", async () => {
    seedLegacyStorage();
    const sqliteDb = await freshSqliteDb();
    await sqliteDb.ensureStorageReady();
    await sqliteDb.consumeQuarantineNotice();

    // Corromper una fila directamente en la base de datos.
    const database = mocks.databases.get("lpd.db") as {
      runAsync: (sql: string, params: unknown[]) => Promise<unknown>;
    };
    await database.runAsync(
      "UPDATE plates SET entry_json = ? WHERE id = ?",
      ['{"id":"p1","licensePlate":123}', "p1"]
    );

    const plates = await sqliteDb.loadRawPlates();
    expect(plates.map((entry) => entry.id)).toEqual(["p2"]);

    // La cuarentena de lectura pública se encola; esperar a que se
    // procese consumiendo el aviso tras una escritura vacía.
    await sqliteDb.mutateRawPlates((current) => ({
      next: current,
      result: undefined,
    }));
    await expect(sqliteDb.consumeQuarantineNotice()).resolves.toBe(1);
  });
});
