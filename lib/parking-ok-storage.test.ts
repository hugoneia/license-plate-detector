import { beforeEach, describe, expect, it, vi } from "vitest";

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

vi.mock("@/lib/crypto", async () => {
  const actual = await import("./crypto-core");
  return {
    decryptPlate: actual.decryptPlate,
    encryptPlate: actual.encryptPlate,
    isPlateEncrypted: actual.isPlateEncrypted,
    isEncryptionEnabled: vi.fn(async () => mocks.encryptionEnabled.value),
    getMasterPassword: vi.fn(async () => mocks.masterPassword.value),
  };
});

import {
  addParkingOkEntries,
  clearParkingOkEntries,
  loadParkingOkEntries,
  removeParkingOkEntriesForPlates,
  saveParkingOkEntries,
  type ParkingOkEntry,
} from "./parking-ok-storage";
import {
  loadHomeLocations,
  saveHomeLocations,
} from "./home-location-storage";

function entry(id: string, plate: string, timestamp: number): ParkingOkEntry {
  return { id, licensePlate: plate, timestamp, location: "NO GPS" };
}

describe("parking-ok-storage (fallback AsyncStorage)", () => {
  beforeEach(async () => {
    mocks.storage.clear();
    mocks.encryptionEnabled.value = false;
    await clearParkingOkEntries();
    mocks.storage.clear();
    await clearParkingOkEntries();
  });

  it("añade sin duplicar por matrícula+timestamp", async () => {
    await addParkingOkEntries([entry("a", "1234BCD", 1000)]);
    const updated = await addParkingOkEntries([
      entry("b", "1234BCD", 1000),
      entry("c", "5678FGH", 2000),
    ]);

    expect(updated.map((item) => item.id)).toEqual(["a", "c"]);
    await expect(loadParkingOkEntries()).resolves.toHaveLength(2);
  });

  it("borrar Parking OK retira en cascada sus domicilios", async () => {
    await saveParkingOkEntries([
      entry("a", "1234BCD", 1000),
      entry("b", "5678FGH", 2000),
    ]);
    await saveHomeLocations([
      { licensePlate: "1234BCD", parkingOkEntryId: "a" },
      { licensePlate: "5678FGH", parkingOkEntryId: "b" },
    ]);

    const removed = await removeParkingOkEntriesForPlates(["1234BCD"]);

    expect(removed).toBe(1);
    await expect(loadParkingOkEntries()).resolves.toEqual([
      entry("b", "5678FGH", 2000),
    ]);
    await expect(loadHomeLocations()).resolves.toEqual([
      { licensePlate: "5678FGH", parkingOkEntryId: "b" },
    ]);
  });

  it("vaciar Parking OK vacía también los domicilios", async () => {
    await saveParkingOkEntries([entry("a", "1234BCD", 1000)]);
    await saveHomeLocations([
      { licensePlate: "1234BCD", parkingOkEntryId: "a" },
    ]);

    await clearParkingOkEntries();

    await expect(loadParkingOkEntries()).resolves.toEqual([]);
    await expect(loadHomeLocations()).resolves.toEqual([]);
  });

  it("con LOPD guarda ciphertext y lee en claro", async () => {
    mocks.encryptionEnabled.value = true;

    await saveParkingOkEntries([entry("a", "1234BCD", 1000)]);

    const stored = mocks.storage.get("parking_ok_records")!;
    expect(stored).not.toContain("1234BCD");

    const { reloadParkingOkEntries } = await import("./parking-ok-storage");
    await expect(reloadParkingOkEntries()).resolves.toEqual([
      entry("a", "1234BCD", 1000),
    ]);
  });
});
