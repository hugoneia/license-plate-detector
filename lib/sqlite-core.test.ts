import { describe, expect, it } from "vitest";

import {
  checksumEntries,
  diffEntries,
  planCollectionMigration,
  planHomeMigration,
  planPositions,
  validateParkingOkEntry,
  validatePlateEntry,
  type RawParkingOkEntry,
} from "./sqlite-core";
import type { LicensePlateEntry } from "@/types/license-plate";

function plate(id: string, timestamp = 1000): LicensePlateEntry {
  return {
    id,
    licensePlate: "1234BCD",
    timestamp,
    confidence: "high",
    location: "NO GPS",
    parkingLocation: null,
  };
}

describe("planCollectionMigration", () => {
  it("conserva válidos en orden y aparta inválidos y duplicados", () => {
    const plan = planCollectionMigration<LicensePlateEntry>(
      [
        plate("a"),
        { id: "b", licensePlate: "1234BCD" }, // sin timestamp
        plate("c"),
        plate("a", 2000), // id duplicado
        "basura",
        { ...plate("d"), location: { latitude: "x", longitude: 1 } },
      ],
      validatePlateEntry,
      "matrículas"
    );

    expect(plan.valid.map((entry) => entry.id)).toEqual(["a", "c"]);
    expect(plan.sourceCount).toBe(6);
    expect(plan.quarantined).toHaveLength(4);
    expect(plan.quarantined[1].reason).toContain("duplicado");
  });

  it("aborta si el blob no es un array", () => {
    expect(() =>
      planCollectionMigration({ no: "array" }, validatePlateEntry, "matrículas")
    ).toThrow(/abortada sin tocar nada/);
  });

  it("acepta ciphertext LOPD tal cual", () => {
    const encrypted = {
      ...plate("a"),
      licensePlate: "U2FsdGVkX1+abc1234567890+/==",
    };
    const plan = planCollectionMigration<LicensePlateEntry>(
      [encrypted],
      validatePlateEntry,
      "matrículas"
    );
    expect(plan.valid[0].licensePlate).toBe(encrypted.licensePlate);
    expect(plan.quarantined).toHaveLength(0);
  });

  it("valida Parking OK con la misma cuarentena", () => {
    const plan = planCollectionMigration<RawParkingOkEntry>(
      [
        { id: "a", licensePlate: "1234BCD", timestamp: 1 },
        { id: "", licensePlate: "1234BCD", timestamp: 1 },
      ],
      validateParkingOkEntry,
      "Parking OK"
    );
    expect(plan.valid).toHaveLength(1);
    expect(plan.quarantined).toHaveLength(1);
  });
});

describe("planHomeMigration", () => {
  it("aparta domicilios duplicados por matrícula", () => {
    const plan = planHomeMigration([
      { licensePlate: "1234BCD", parkingOkEntryId: "a" },
      { licensePlate: "1234bcd", parkingOkEntryId: "b" },
      { licensePlate: "5678FGH", parkingOkEntryId: "c" },
      { licensePlate: "9999ZZZ" },
    ]);
    expect(plan.valid).toHaveLength(2);
    expect(plan.valid[0].parkingOkEntryId).toBe("a");
    expect(plan.quarantined).toHaveLength(2);
  });
});

describe("checksumEntries", () => {
  it("es estable y sensible a orden y contenido", () => {
    const a = [plate("a"), plate("b")];
    expect(checksumEntries(a)).toBe(checksumEntries([plate("a"), plate("b")]));
    expect(checksumEntries(a)).not.toBe(checksumEntries([plate("b"), plate("a")]));
    expect(checksumEntries(a)).not.toBe(
      checksumEntries([plate("a"), plate("b", 2000)])
    );
    expect(checksumEntries([])).not.toBe(checksumEntries([plate("a")]));
  });
});

describe("planPositions", () => {
  const current = [
    { id: "a", position: 1024 },
    { id: "b", position: 2048 },
    { id: "c", position: 3072 },
  ];

  it("conserva posiciones al anteponer, insertar y añadir", () => {
    const positions = planPositions(current, ["nuevo", "a", "b", "medio", "c", "cola"]);
    expect(positions.get("a")).toBe(1024);
    expect(positions.get("b")).toBe(2048);
    expect(positions.get("c")).toBe(3072);
    expect(positions.get("nuevo")).toBe(0);
    expect(positions.get("medio")).toBeGreaterThan(2048);
    expect(positions.get("medio")).toBeLessThan(3072);
    expect(positions.get("cola")).toBe(4096);
  });

  it("conserva posiciones al borrar en medio", () => {
    const positions = planPositions(current, ["a", "c"]);
    expect(positions.get("a")).toBe(1024);
    expect(positions.get("c")).toBe(3072);
  });

  it("renumera si el orden relativo cambia", () => {
    const positions = planPositions(current, ["c", "a", "b"]);
    expect(positions.get("c")).toBe(1024);
    expect(positions.get("a")).toBe(2048);
    expect(positions.get("b")).toBe(3072);
  });

  it("asigna posiciones desde cero sin existentes", () => {
    const positions = planPositions([], ["a", "b"]);
    expect(positions.get("a")).toBe(1024);
    expect(positions.get("b")).toBe(2048);
  });
});

describe("diffEntries", () => {
  const stored = [plate("a"), plate("b"), plate("c")].map((entry, index) => ({
    id: entry.id,
    position: (index + 1) * 1024,
    entryJson: JSON.stringify(entry),
  }));

  it("solo toca la fila modificada", () => {
    const next = [plate("a"), plate("b", 9999), plate("c")];
    const diff = diffEntries(stored, next);
    expect(diff.upserts.map((item) => item.entry.id)).toEqual(["b"]);
    expect(diff.deleteIds).toEqual([]);
  });

  it("alta al principio no reescribe el resto", () => {
    const next = [plate("nuevo"), plate("a"), plate("b"), plate("c")];
    const diff = diffEntries(stored, next);
    expect(diff.upserts.map((item) => item.entry.id)).toEqual(["nuevo"]);
    expect(diff.deleteIds).toEqual([]);
  });

  it("borrado en medio no reescribe el resto", () => {
    const diff = diffEntries(stored, [plate("a"), plate("c")]);
    expect(diff.upserts).toEqual([]);
    expect(diff.deleteIds).toEqual(["b"]);
  });

  it("sin cambios no escribe nada", () => {
    const diff = diffEntries(stored, [plate("a"), plate("b"), plate("c")]);
    expect(diff.upserts).toEqual([]);
    expect(diff.deleteIds).toEqual([]);
  });
});
