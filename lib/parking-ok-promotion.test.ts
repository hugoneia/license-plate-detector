import { describe, expect, it } from "vitest";

import { serializePlateCsv } from "./csv-serializers";
import {
  combineParkingOkHistoryEntries,
  filterParkingOkEntriesByHistoryCommand,
} from "./history-command-filter";
import { normalizePlateCompact } from "./license-plate";
import {
  buildParkingOkEntryFromDetection,
  manualParkingOkPromotion,
  parkingOkEntryWasSaved,
} from "./parking-ok-promotion";
import type { ParkingOkEntry } from "./parking-ok-storage";
import type { LicensePlateEntry } from "@/types/license-plate";

describe("manualParkingOkPromotion", () => {
  it("con opciones especiales, Parking OK se promueve al almacén en ambas vías", () => {
    // Editor de tipo y Editar Matrícula comparten esta decisión.
    expect(manualParkingOkPromotion("parking_ok", true, "acera")).toBe(
      "promote"
    );
    expect(manualParkingOkPromotion("parking_ok", true, null)).toBe(
      "promote"
    );
    expect(manualParkingOkPromotion("parking_ok", true, undefined)).toBe(
      "promote"
    );
  });

  it("sin opciones especiales no se ofrece Parking OK nuevo", () => {
    expect(manualParkingOkPromotion("parking_ok", false, "acera")).toBe(
      "blocked"
    );
    expect(manualParkingOkPromotion("parking_ok", false, null)).toBe(
      "blocked"
    );
  });

  it("un registro antiguo ya parking_ok se promueve aunque las opciones estén desactivadas", () => {
    expect(manualParkingOkPromotion("parking_ok", false, "parking_ok")).toBe(
      "promote"
    );
  });

  it("cualquier otro tipo es guardado normal", () => {
    expect(manualParkingOkPromotion("otro_tipo", true, "acera")).toBeNull();
    expect(manualParkingOkPromotion(null, true, "parking_ok")).toBeNull();
  });
});

describe("flujo usuario: duplicar, editar GPS y establecer Parking OK", () => {
  it("la entrada promovida queda en el almacén: sale en /OK!, marca verde y se exporta", () => {
    // Duplicado en HISTORIAL con el GPS ya editado a mano.
    const duplicated: LicensePlateEntry = {
      id: "duplicado",
      licensePlate: "1234BCD",
      timestamp: 1_700_000_000_000,
      confidence: "high",
      location: { latitude: 40.4168, longitude: -3.7038 },
      parkingLocation: "acera",
    };

    const promoted = buildParkingOkEntryFromDetection(
      duplicated,
      "parking-ok-1"
    );

    expect(promoted).toEqual({
      id: "parking-ok-1",
      licensePlate: "1234BCD",
      timestamp: duplicated.timestamp,
      location: { latitude: 40.4168, longitude: -3.7038 },
    });

    // Tras addParkingOkEntries + borrar la detección normal, el
    // almacén es la única fuente.
    const store: ParkingOkEntry[] = [promoted];
    expect(parkingOkEntryWasSaved(store, promoted)).toBe(true);

    const okView = filterParkingOkEntriesByHistoryCommand(
      combineParkingOkHistoryEntries([], store),
      "OK",
      []
    );
    expect(okView).toHaveLength(1);
    expect(okView[0].id).toBe("parking-ok-1");
    expect(okView[0].parkingLocation).toBe("parking_ok");
    expect(okView[0].location).toEqual({
      latitude: 40.4168,
      longitude: -3.7038,
    });

    // Indicador verde de HISTORIAL: conjunto de matrículas del almacén.
    const greenPlates = new Set(
      store.map((entry) => normalizePlateCompact(entry.licensePlate))
    );
    expect(greenPlates.has("1234BCD")).toBe(true);

    // Exportación Parking OK de Ajustes: lee solo el almacén.
    const csv = serializePlateCsv(store, {
      quoteCoordinates: true,
      lugarCode: () => "OK",
    });
    expect(csv).toContain("1234BCD");
    expect(csv).toContain(",OK\n");
  });

  it("Editar Matrícula puede cambiar la matrícula en la misma promoción", () => {
    const detection: LicensePlateEntry = {
      id: "original",
      licensePlate: "1234BCD",
      timestamp: 1_700_000_000_000,
      confidence: "high",
      location: "NO GPS",
      parkingLocation: "doble_fila",
    };

    const promoted = buildParkingOkEntryFromDetection(
      detection,
      "parking-ok-2",
      "5678XYZ"
    );

    expect(promoted.licensePlate).toBe("5678XYZ");
    expect(promoted.location).toBe("NO GPS");
    expect(promoted.timestamp).toBe(detection.timestamp);
  });

  it("sin GPS en la detección no se inventa ubicación", () => {
    const promoted = buildParkingOkEntryFromDetection(
      { licensePlate: "1234BCD", timestamp: 1 },
      "parking-ok-3"
    );

    expect(promoted).toEqual({
      id: "parking-ok-3",
      licensePlate: "1234BCD",
      timestamp: 1,
    });
  });

  it("parkingOkEntryWasSaved: dedupe por matrícula+fecha y falsos negativos no", () => {
    const store: ParkingOkEntry[] = [
      { id: "existente", licensePlate: "1234 BCD", timestamp: 10 },
    ];

    // Ya existía esa matrícula+fecha: addParkingOkEntries no crea
    // copia con el id nuevo, pero el guardado es válido.
    expect(
      parkingOkEntryWasSaved(store, {
        licensePlate: "1234bcd",
        timestamp: 10,
      })
    ).toBe(true);
    expect(
      parkingOkEntryWasSaved(store, {
        licensePlate: "1234BCD",
        timestamp: 11,
      })
    ).toBe(false);
    expect(
      parkingOkEntryWasSaved(store, {
        licensePlate: "5678XYZ",
        timestamp: 10,
      })
    ).toBe(false);
    expect(
      parkingOkEntryWasSaved([], { licensePlate: "1234BCD", timestamp: 10 })
    ).toBe(false);
  });
});
