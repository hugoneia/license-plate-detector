import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/crypto", async () => {
  const actual = await import("./crypto-core");
  return {
    decryptPlate: actual.decryptPlate,
    encryptPlate: actual.encryptPlate,
    isPlateEncrypted: actual.isPlateEncrypted,
    saveMasterPassword: vi.fn(async () => undefined),
    deleteMasterPassword: vi.fn(async () => undefined),
    setEncryptionEnabled: vi.fn(async () => undefined),
  };
});

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
    removeItem: vi.fn(async () => undefined),
    multiSet: vi.fn(async () => undefined),
  },
}));

import { isPlateEncrypted } from "./crypto-core";
import { transformCollectionsForLopd } from "./lopd-migration";
import type { RawCollections } from "./sqlite-db";

const password = "test-master-password";

function plainCollections(): RawCollections {
  return {
    plates: [
      {
        id: "p1",
        licensePlate: "1234BCD",
        timestamp: 1000,
        confidence: "high",
        location: "NO GPS",
        parkingLocation: null,
      },
    ],
    parkingOk: [
      { id: "k1", licensePlate: "5678FGH", timestamp: 2000, location: "NO GPS" },
    ],
    homes: {
      encrypted: false,
      entries: [{ licensePlate: "5678FGH", parkingOkEntryId: "k1" }],
    },
  };
}

describe("transformCollectionsForLopd", () => {
  it("cifra las tres colecciones y descifra de vuelta sin perder datos", () => {
    const plain = plainCollections();
    const encrypted = transformCollectionsForLopd(plain, true, password);

    expect(isPlateEncrypted(encrypted.plates[0].licensePlate)).toBe(true);
    expect(isPlateEncrypted(encrypted.parkingOk[0].licensePlate)).toBe(true);
    expect(encrypted.homes.encrypted).toBe(true);
    if (encrypted.homes.encrypted) {
      expect(encrypted.homes.payload).not.toContain("5678FGH");
    }

    const decrypted = transformCollectionsForLopd(encrypted, false, password);
    expect(decrypted).toEqual(plain);
  });

  it("cifrar dos veces con la misma contraseña es idempotente en contenido lógico", () => {
    const encrypted = transformCollectionsForLopd(
      plainCollections(),
      true,
      password
    );
    const again = transformCollectionsForLopd(encrypted, true, password);
    const decrypted = transformCollectionsForLopd(again, false, password);
    expect(decrypted).toEqual(plainCollections());
  });

  it("con contraseña incorrecta lanza sin transformar", () => {
    const encrypted = transformCollectionsForLopd(
      plainCollections(),
      true,
      password
    );
    expect(() =>
      transformCollectionsForLopd(encrypted, false, "otra-contraseña")
    ).toThrow();
  });

  it("cifrar sin contraseña lanza (fail-closed)", () => {
    expect(() =>
      transformCollectionsForLopd(plainCollections(), true, "")
    ).toThrow();
  });
});
