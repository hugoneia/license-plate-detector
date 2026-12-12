import { beforeEach, describe, expect, it, vi } from "vitest";

import { encryptPlate } from "./crypto-core";
import {
  createOpaqueId,
  idNeedsOpaqueMigration,
  planOpaqueIdMigration,
} from "./opaque-id";

const mocks = vi.hoisted(() => ({
  storage: new Map<string, string>(),
  encryptionEnabled: { value: false },
  masterPassword: { value: "test-master-password" },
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

vi.mock("@/lib/crypto", () => ({
  isEncryptionEnabled: vi.fn(async () => mocks.encryptionEnabled.value),
  getMasterPassword: vi.fn(async () => mocks.masterPassword.value),
}));

import { runOpaqueIdMigration } from "./opaque-id-migration";
import {
  loadHomeLocations,
  migrateHomeLocationEncryption,
  toggleHomeLocation,
} from "./home-location-storage";

describe("createOpaqueId", () => {
  it("no contiene la matrícula y es único en bloque", () => {
    const ids = new Set<string>();

    for (let i = 0; i < 10000; i += 1) {
      const id = createOpaqueId();
      expect(id).not.toContain("1234BCD");
      ids.add(id);
    }

    expect(ids.size).toBe(10000);
  });
});

describe("idNeedsOpaqueMigration", () => {
  it("detecta ids con matrícula en claro, también con LOPD", () => {
    const encrypted = encryptPlate("1234BCD", "test-master-password");

    expect(idNeedsOpaqueMigration("1234BCD-1699000000000", "1234BCD")).toBe(true);
    // LOPD: licensePlate cifrado pero id con la matrícula en claro.
    expect(idNeedsOpaqueMigration("1234BCD-1699000000000", encrypted)).toBe(true);
    // Importación cifrada: id = ciphertext-timestamp.
    expect(idNeedsOpaqueMigration(`${encrypted}-1699000000000`, encrypted)).toBe(true);
  });

  it("conserva ids ya opacos", () => {
    expect(idNeedsOpaqueMigration(createOpaqueId(), "1234BCD")).toBe(false);
    expect(idNeedsOpaqueMigration("1699000000000-abc123xyz", "1234BCD")).toBe(false);
  });
});

describe("planOpaqueIdMigration", () => {
  it("reescribe solo los ids con matrícula y es idempotente", () => {
    const entries = [
      { id: "1234BCD-1000", licensePlate: "1234BCD", timestamp: 1000 },
      { id: "1699000000000-abc123xyz", licensePlate: "5678FGH", timestamp: 2000 },
    ];

    const plan = planOpaqueIdMigration(entries);

    expect(plan.changedCount).toBe(1);
    expect(plan.entries[0].id).not.toContain("1234BCD");
    expect(plan.entries[1].id).toBe("1699000000000-abc123xyz");
    expect(plan.idMap.get("1234BCD-1000")).toBe(plan.entries[0].id);
    // Ningún otro campo cambia.
    expect(plan.entries[0].licensePlate).toBe("1234BCD");
    expect(plan.entries[0].timestamp).toBe(1000);

    const second = planOpaqueIdMigration(plan.entries);
    expect(second.changedCount).toBe(0);
    expect(second.entries).toEqual(plan.entries);
  });

  it("ids antiguos duplicados reciben ids distintos y el mapa apunta al primero", () => {
    const entries = [
      { id: "1234BCD-1000", licensePlate: "1234BCD", timestamp: 1000 },
      { id: "1234BCD-1000", licensePlate: "1234BCD", timestamp: 1000 },
    ];

    const plan = planOpaqueIdMigration(entries);

    expect(plan.entries[0].id).not.toBe(plan.entries[1].id);
    expect(plan.idMap.get("1234BCD-1000")).toBe(plan.entries[0].id);
  });
});

describe("runOpaqueIdMigration", () => {
  beforeEach(() => {
    mocks.storage.clear();
    mocks.encryptionEnabled.value = false;
    mocks.masterPassword.value = "test-master-password";
  });

  it("migra matrículas, Parking OK y referencias HomeOK en una transacción", async () => {
    mocks.storage.set(
      "license_plates",
      JSON.stringify([
        { id: "1234BCD-1000", licensePlate: "1234BCD", timestamp: 1000 },
      ])
    );
    mocks.storage.set(
      "parking_ok_records",
      JSON.stringify([
        { id: "1234BCD-2000", licensePlate: "1234BCD", timestamp: 2000 },
        { id: "1699000000000-abc123xyz", licensePlate: "5678FGH", timestamp: 3000 },
      ])
    );
    await toggleHomeLocation("1234BCD", "1234BCD-2000");

    const result = await runOpaqueIdMigration();

    expect(result).toEqual({
      alreadyDone: false,
      platesChanged: 1,
      parkingOkChanged: 1,
      homesRemapped: true,
    });

    const plates = JSON.parse(mocks.storage.get("license_plates")!);
    const parking = JSON.parse(mocks.storage.get("parking_ok_records")!);
    expect(plates[0].id).not.toContain("1234BCD");
    expect(parking[0].id).not.toContain("1234BCD");
    expect(parking[1].id).toBe("1699000000000-abc123xyz");

    const homes = await loadHomeLocations();
    expect(homes).toEqual([
      { licensePlate: "1234BCD", parkingOkEntryId: parking[0].id },
    ]);

    // Segunda ejecución: marca hecha, no toca nada.
    const again = await runOpaqueIdMigration();
    expect(again.alreadyDone).toBe(true);
    expect(JSON.parse(mocks.storage.get("license_plates")!)).toEqual(plates);
  });

  it("con LOPD no queda la matrícula en claro en lo persistido", async () => {
    const password = mocks.masterPassword.value;
    mocks.encryptionEnabled.value = true;

    mocks.storage.set(
      "license_plates",
      JSON.stringify([
        {
          id: "1234BCD-1000",
          licensePlate: encryptPlate("1234BCD", password),
          timestamp: 1000,
        },
      ])
    );
    mocks.storage.set(
      "parking_ok_records",
      JSON.stringify([
        {
          id: "1234BCD-2000",
          licensePlate: encryptPlate("1234BCD", password),
          timestamp: 2000,
        },
      ])
    );
    // Domicilio creado en claro y luego cifrado, como hace Ajustes.
    mocks.encryptionEnabled.value = false;
    await toggleHomeLocation("1234BCD", "1234BCD-2000");
    await migrateHomeLocationEncryption(true, password);
    mocks.encryptionEnabled.value = true;

    await runOpaqueIdMigration();

    for (const key of [
      "license_plates",
      "parking_ok_records",
      "home_location_records",
    ]) {
      expect(mocks.storage.get(key)).not.toContain("1234BCD");
    }

    const parking = JSON.parse(mocks.storage.get("parking_ok_records")!);
    const homes = await loadHomeLocations();
    expect(homes[0].parkingOkEntryId).toBe(parking[0].id);
  });

  it("si los domicilios cifrados no se pueden leer, aborta sin tocar nada", async () => {
    const password = mocks.masterPassword.value;

    mocks.storage.set(
      "parking_ok_records",
      JSON.stringify([
        { id: "1234BCD-2000", licensePlate: "1234BCD", timestamp: 2000 },
      ])
    );
    await toggleHomeLocation("1234BCD", "1234BCD-2000");
    await migrateHomeLocationEncryption(true, password);
    mocks.masterPassword.value = "contraseña-incorrecta";

    await expect(runOpaqueIdMigration()).rejects.toThrow();

    // Parking OK intacto y sin marca de migración: se reintentará.
    expect(mocks.storage.get("parking_ok_records")).toContain("1234BCD-2000");
    expect(mocks.storage.has("opaque_ids_migrated_v1")).toBe(false);
  });
});
