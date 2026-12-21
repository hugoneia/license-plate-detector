import { describe, expect, it } from "vitest";
import { mapPayloadSignature } from "./map-payload-signature";

describe("mapPayloadSignature", () => {
  it("es estable para el mismo payload", () => {
    const rows = JSON.stringify([
      [40.4168, -3.7038, 0, 0, 0],
      [40.42, -3.7, 1, 0, 1],
    ]);

    expect(mapPayloadSignature(rows, "[]", 2)).toBe(
      mapPayloadSignature(rows, "[]", 2)
    );
  });

  it("cambia si cambia un marcador, una zona o el conteo", () => {
    const rows = JSON.stringify([[40.4168, -3.7038, 0, 0, 0]]);
    const base = mapPayloadSignature(rows, "[]", 1);

    expect(
      mapPayloadSignature(
        JSON.stringify([[40.4169, -3.7038, 0, 0, 0]]),
        "[]",
        1
      )
    ).not.toBe(base);
    expect(
      mapPayloadSignature(
        rows,
        JSON.stringify([
          { latitude: 40.4, longitude: -3.7, radiusMeters: 100 },
        ]),
        1
      )
    ).not.toBe(base);
    expect(mapPayloadSignature(rows, "[]", 2)).not.toBe(base);
  });

  it("es corta aunque el payload sea grande", () => {
    const rows = JSON.stringify(
      Array.from({ length: 8751 }, (_, index) => [
        40 + index / 100000,
        -3.7,
        index % 4,
        0,
        index,
      ])
    );

    expect(rows.length).toBeGreaterThan(200000);
    expect(mapPayloadSignature(rows, "[]", 8751).length).toBeLessThan(40);
  });
});
