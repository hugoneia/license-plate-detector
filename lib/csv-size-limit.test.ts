import { describe, it, expect, vi } from "vitest";

vi.mock("expo-file-system/legacy", () => ({
  getInfoAsync: vi.fn(async () => ({ exists: true, size: 10 })),
  readAsStringAsync: vi.fn(async () => "a,b\n1,2"),
}));

import {
  MAX_CSV_FILE_BYTES,
  assertCsvSizeWithinLimit,
  csvTooLargeMessage,
  isCsvLimitOrTimeoutError,
  readCsvTextWithLimit,
} from "./csv-size-limit";

describe("límite de tamaño CSV", () => {
  it("acepta tamaños normales y desconocidos", () => {
    expect(() => assertCsvSizeWithinLimit(458_310)).not.toThrow();
    expect(() => assertCsvSizeWithinLimit(MAX_CSV_FILE_BYTES)).not.toThrow();
    expect(() => assertCsvSizeWithinLimit(undefined)).not.toThrow();
    expect(() => assertCsvSizeWithinLimit(null)).not.toThrow();
  });

  it("rechaza por encima del límite con mensaje claro", () => {
    expect(() => assertCsvSizeWithinLimit(MAX_CSV_FILE_BYTES + 1)).toThrow(
      /demasiado grande/
    );
    expect(csvTooLargeMessage(30 * 1024 * 1024)).toContain("30,0 MB");
    expect(csvTooLargeMessage()).toContain("25 MB");
  });

  it("reconoce sus errores para mostrarlos tal cual", () => {
    expect(isCsvLimitOrTimeoutError(new Error(csvTooLargeMessage()))).toBe(true);
    expect(
      isCsvLimitOrTimeoutError(
        new Error("La lectura del archivo CSV tardó demasiado y se ha cancelado. Inténtalo de nuevo.")
      )
    ).toBe(true);
    expect(isCsvLimitOrTimeoutError(new Error("otro"))).toBe(false);
  });

  it("lee un CSV pequeño y rechaza uno declarado enorme sin leerlo", async () => {
    await expect(readCsvTextWithLimit("file:///x.csv", 10)).resolves.toBe(
      "a,b\n1,2"
    );
    await expect(
      readCsvTextWithLimit("file:///x.csv", MAX_CSV_FILE_BYTES + 1)
    ).rejects.toThrow(/demasiado grande/);
  });
});
