import { describe, expect, it } from "vitest";
import { rankSpecialPlates } from "./special-patterns";
import type {
  GroupedLicensePlate,
  LicensePlateEntry,
  ParkingLocation,
} from "@/types/license-plate";

let entryCounter = 0;

// 0,001 grados de latitud son unos 111 m; 0,162 son unos 18 km.
function entry(
  licensePlate: string,
  latitudeOffset: number | null,
  parkingLocation: ParkingLocation = "acera"
): LicensePlateEntry {
  entryCounter += 1;
  return {
    id: `entry-${entryCounter}`,
    licensePlate,
    timestamp: 1_700_000_000_000 + entryCounter * 60_000,
    confidence: "high",
    location:
      latitudeOffset === null
        ? "NO GPS"
        : { latitude: 40 + latitudeOffset, longitude: -3 },
    parkingLocation,
  };
}

function group(
  licensePlate: string,
  entries: LicensePlateEntry[]
): GroupedLicensePlate {
  return {
    licensePlate,
    count: entries.length,
    firstSeen: entries[0]?.timestamp ?? 0,
    lastSeen: entries[entries.length - 1]?.timestamp ?? 0,
    entries,
    parkingLocation: entries[0]?.parkingLocation ?? null,
  };
}

describe("rankSpecialPlates (/ESP!)", () => {
  it("detecta muchas detecciones en sitios muy diferentes", () => {
    // Tres zonas a unos 0, 10 y 18 km, con dos detecciones en
    // cada una y el mismo tipo de estacionamiento.
    const far = group("1111BBB", [
      entry("1111BBB", 0),
      entry("1111BBB", 0.0002),
      entry("1111BBB", 0.09),
      entry("1111BBB", 0.0902),
      entry("1111BBB", 0.162),
      entry("1111BBB", 0.1622),
    ]);

    const ranked = rankSpecialPlates([far]);

    expect(ranked).toHaveLength(1);
    expect(ranked[0].confirmedZones).toBe(3);
    expect(ranked[0].maxZoneDistanceKm).toBeGreaterThan(17);
    expect(ranked[0].maxZoneDistanceKm).toBeLessThan(19);
    expect(ranked[0].reason).toContain("Zonas: 3 · máx. 18 km");
    expect(ranked[0].reason).toContain("6 detecciones");
  });

  it("una zona lejana con una sola detección no cuenta (GPS erróneo)", () => {
    const oneFarGps = group("2222CCC", [
      entry("2222CCC", 0),
      entry("2222CCC", 0.001),
      entry("2222CCC", 0.002),
      entry("2222CCC", 0.003),
      // Una sola detección a unos 20 km: no confirma zona.
      entry("2222CCC", 0.18),
    ]);

    expect(rankSpecialPlates([oneFarGps])).toEqual([]);
  });

  it("detecta mucha variedad de tipo de estacionamiento", () => {
    const types: ParkingLocation[] = [
      "parking_movilidad",
      "doble_fila",
      "acera",
      "parking_movilidad",
      "doble_fila",
      "acera",
    ];
    // Misma zona, separadas más de 60 m entre sí.
    const varied = group(
      "3333DDD",
      types.map((type, index) => entry("3333DDD", index * 0.001, type))
    );

    const ranked = rankSpecialPlates([varied]);

    expect(ranked).toHaveLength(1);
    expect(ranked[0].parkingTypeCodes).toEqual(["PM", "DF", "AC"]);
    expect(ranked[0].reason).toBe("Tipos: PM/DF/AC · 6 detecciones");
  });

  it("la variedad con pocas detecciones o con SD no es patrón", () => {
    const fewDetections = group("4444FFF", [
      entry("4444FFF", 0, "parking_movilidad"),
      entry("4444FFF", 0.001, "doble_fila"),
      entry("4444FFF", 0.002, "acera"),
    ]);
    // SD / sin definir no cuenta como variedad.
    const withUndefined = group("5555GGG", [
      entry("5555GGG", 0, "parking_movilidad"),
      entry("5555GGG", 0.001, "doble_fila"),
      entry("5555GGG", 0.002, "sin_definir"),
      entry("5555GGG", 0.003, null),
      entry("5555GGG", 0.004, "parking_movilidad"),
      entry("5555GGG", 0.005, "doble_fila"),
    ]);

    expect(rankSpecialPlates([fewDetections, withUndefined])).toEqual(
      []
    );
  });

  it("detecta muchas detecciones en un lugar muy próximo (60 m)", () => {
    const close = group(
      "6666HHH",
      Array.from({ length: 12 }, (_, index) =>
        entry("6666HHH", (index % 4) * 0.0001)
      )
    );

    const ranked = rankSpecialPlates([close]);

    expect(ranked).toHaveLength(1);
    expect(ranked[0].maxDetectionsWithinCloseRadius).toBe(12);
    expect(ranked[0].reason).toBe("Cercanía: 12 detecciones en 60 m");
  });

  it("pocas detecciones próximas no bastan y una matrícula normal no sale", () => {
    const fewClose = group(
      "7777JJJ",
      Array.from({ length: 5 }, () => entry("7777JJJ", 0))
    );
    const normal = group("8888KKK", [
      entry("8888KKK", 0),
      entry("8888KKK", 0.001),
    ]);

    expect(rankSpecialPlates([fewClose, normal])).toEqual([]);
    expect(rankSpecialPlates([])).toEqual([]);
  });

  it("la variedad también cuenta sin GPS", () => {
    const types: ParkingLocation[] = [
      "parking_movilidad",
      "doble_fila",
      "acera",
      "otro_tipo",
      "acera",
      "doble_fila",
    ];
    const noGps = group(
      "9999LLL",
      types.map((type) => entry("9999LLL", null, type))
    );

    const ranked = rankSpecialPlates([noGps]);

    expect(ranked).toHaveLength(1);
    expect(ranked[0].reason).toBe("Tipos: PM/DF/AC/OT · 6 detecciones");
  });

  it("rotación distancia/tipos/cercanía sin repetir la combinada", () => {
    // Combinada: dos zonas lejanas confirmadas, tres tipos y
    // seis detecciones en 60 m en la primera zona.
    const combined = group("1111MMM", [
      entry("1111MMM", 0, "parking_movilidad"),
      entry("1111MMM", 0.0001, "doble_fila"),
      entry("1111MMM", 0.0002, "acera"),
      entry("1111MMM", 0.0001, "parking_movilidad"),
      entry("1111MMM", 0.0002, "doble_fila"),
      entry("1111MMM", 0, "acera"),
      entry("1111MMM", 0.162, "acera"),
      entry("1111MMM", 0.1622, "acera"),
    ]);
    const closeOnly = group(
      "2222NNN",
      Array.from({ length: 12 }, (_, index) =>
        entry("2222NNN", (index % 4) * 0.0001)
      )
    );
    const variedOnly = group("3333PPP", [
      entry("3333PPP", 0, "parking_movilidad"),
      entry("3333PPP", 0.001, "doble_fila"),
      entry("3333PPP", 0.002, "acera"),
      entry("3333PPP", 0.003, "parking_movilidad"),
      entry("3333PPP", 0.004, "doble_fila"),
      entry("3333PPP", 0.005, "acera"),
    ]);

    const ranked = rankSpecialPlates([
      variedOnly,
      closeOnly,
      combined,
    ]);

    // La combinada va primera; entre las de una sola señal, la
    // de variedad de tipos se intercala antes que la de
    // cercanía, aunque esta tenga más detecciones agrupadas.
    expect(ranked.map((plate) => plate.group.licensePlate)).toEqual([
      "1111MMM",
      "3333PPP",
      "2222NNN",
    ]);
    expect(ranked[0].reason).toContain("Zonas: 2");
    expect(ranked[0].reason).toContain("Tipos: PM/DF/AC");
    expect(ranked[0].reason).toContain(
      "Cercanía: 6 detecciones en 60 m"
    );
    expect(ranked[0].score).toBeGreaterThan(ranked[1].score);
    expect(ranked[0].score).toBeGreaterThan(ranked[2].score);
  });

  it("la diversidad de tipos no queda enterrada por muchas de cercanía", () => {
    // Diez matrículas con 20 detecciones agrupadas en 60 m:
    // antes ocupaban todo lo alto de la lista.
    const closePlates = Array.from({ length: 10 }, (_, plateIndex) => {
      const plate = `200${plateIndex}CCC`;
      return group(
        plate,
        Array.from({ length: 20 }, (_, index) =>
          entry(plate, (index % 4) * 0.0001)
        )
      );
    });
    // Una con gran diversidad: los cuatro tipos que citó el
    // usuario (PMR, doble fila, acera, otros), repartidos.
    const variedTypes: ParkingLocation[] = [
      "parking_movilidad",
      "doble_fila",
      "acera",
      "otro_tipo",
      "parking_movilidad",
      "doble_fila",
      "acera",
      "otro_tipo",
    ];
    const varied = group(
      "3000DDD",
      variedTypes.map((type, index) =>
        entry("3000DDD", index * 0.001, type)
      )
    );

    const ranked = rankSpecialPlates([...closePlates, varied]);

    expect(ranked[0].group.licensePlate).toBe("3000DDD");
    expect(ranked[0].reason).toContain("Tipos: PM/DF/AC/OT");
    // Y la cercanía sigue apareciendo justo después.
    expect(ranked[1].reason).toContain("Cercanía:");
  });

  it("la cercanía tiene tope: agrupar muchísimo no supera a la máxima variedad", () => {
    const hugeClose = group(
      "4000FFF",
      Array.from({ length: 60 }, (_, index) =>
        entry("4000FFF", (index % 4) * 0.0001)
      )
    );
    const allTypes: ParkingLocation[] = [
      "parking_movilidad",
      "doble_fila",
      "acera",
      "otro_tipo",
      "parking_ok",
      "parking_movilidad",
      "doble_fila",
      "acera",
      "otro_tipo",
      "parking_ok",
    ];
    const maxVaried = group(
      "5000GGG",
      allTypes.map((type, index) =>
        entry("5000GGG", index * 0.001, type)
      )
    );

    const ranked = rankSpecialPlates([hugeClose, maxVaried]);
    const close = ranked.find(
      (plate) => plate.group.licensePlate === "4000FFF"
    );
    const varied = ranked.find(
      (plate) => plate.group.licensePlate === "5000GGG"
    );

    expect(varied?.score).toBeGreaterThan(close?.score ?? 0);
    expect(ranked[0].group.licensePlate).toBe("5000GGG");
  });

  it("las primeras pantallas mezclan las tres clases aunque la cercanía sea legión", () => {
    // Caso real del usuario: decenas de matrículas agrupadas
    // en 60 m no deben copar el principio de la lista.
    const closePlates = Array.from({ length: 30 }, (_, i) => {
      const plate = `6${String(i).padStart(3, "0")}CCC`;
      return group(
        plate,
        Array.from({ length: 15 }, (_, index) =>
          entry(plate, (index % 4) * 0.0001)
        )
      );
    });
    const farPlates = Array.from({ length: 5 }, (_, i) => {
      const plate = `7${String(i).padStart(3, "0")}DDD`;
      return group(plate, [
        entry(plate, 0),
        entry(plate, 0.0002),
        entry(plate, 0.05),
        entry(plate, 0.0502),
      ]);
    });
    const variedPlates = Array.from({ length: 5 }, (_, i) => {
      const plate = `8${String(i).padStart(3, "0")}FFF`;
      const types: ParkingLocation[] = [
        "parking_movilidad",
        "doble_fila",
        "acera",
        "otro_tipo",
      ];
      return group(
        plate,
        types.map((type, index) => entry(plate, index * 0.001, type))
      );
    });

    const ranked = rankSpecialPlates([
      ...closePlates,
      ...farPlates,
      ...variedPlates,
    ]);
    const firstNine = ranked.slice(0, 9);

    expect(firstNine.filter((p) => p.reason.startsWith("Zonas:"))).toHaveLength(3);
    expect(firstNine.filter((p) => p.reason.startsWith("Tipos:"))).toHaveLength(3);
    expect(
      firstNine.filter((p) => p.reason.startsWith("Cercanía:"))
    ).toHaveLength(3);
    // Sin duplicados y sin perder ninguna matrícula.
    expect(new Set(ranked.map((p) => p.group.licensePlate)).size).toBe(
      ranked.length
    );
    expect(ranked).toHaveLength(40);
  });

  it("dispersión realista: 1 km entre zonas o 3 zonas en 700 m ya entra", () => {
    // Dos zonas confirmadas a unos 1,2 km.
    const farKm = group("1111RRR", [
      entry("1111RRR", 0),
      entry("1111RRR", 0.0002),
      entry("1111RRR", 0.011),
      entry("1111RRR", 0.0112),
    ]);
    // Tres zonas confirmadas repartidas en unos 800 m, como los
    // puntos dispersos de las capturas del usuario.
    const dispersed = group("2222SSS", [
      entry("2222SSS", 0),
      entry("2222SSS", 0.0002),
      entry("2222SSS", 0.0036),
      entry("2222SSS", 0.0038),
      entry("2222SSS", 0.0072),
      entry("2222SSS", 0.0074),
    ]);

    const ranked = rankSpecialPlates([farKm, dispersed]);

    expect(ranked.map((p) => p.group.licensePlate).sort()).toEqual([
      "1111RRR",
      "2222SSS",
    ]);
    expect(
      ranked.find((p) => p.group.licensePlate === "2222SSS")?.reason
    ).toContain("Zonas: 3");
  });

  it("variedad con 3 tipos en 4 detecciones ya entra", () => {
    const varied = group("3333TTT", [
      entry("3333TTT", 0, "parking_movilidad"),
      entry("3333TTT", 0.001, "doble_fila"),
      entry("3333TTT", 0.002, "acera"),
      entry("3333TTT", 0.003, "acera"),
    ]);

    const ranked = rankSpecialPlates([varied]);

    expect(ranked).toHaveLength(1);
    expect(ranked[0].reason).toContain("Tipos: PM/DF/AC");
  });
});
