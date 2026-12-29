import { describe, expect, it } from "vitest";
import {
  formatCsvFileTimestamp,
  hasCsvExtension,
  serializeExclusionZonesCsv,
  serializeHomeLocationsCsv,
  serializePlateCsv,
} from "./csv-serializers";

const ts = new Date(2026, 11, 12, 10, 20, 30).getTime();
const dateStr = new Date(ts).toLocaleDateString("es-ES");
const timeStr = new Date(ts).toLocaleTimeString("es-ES");
const withGps = {
  licensePlate: "1234BCD",
  timestamp: ts,
  location: { latitude: 40.4168, longitude: -3.7038 },
};
const noGps = { licensePlate: "5678XYZ", timestamp: ts, location: "NO GPS" as const };
const noLocation = { licensePlate: "9012JKL", timestamp: ts };

describe("serializePlateCsv (salida byte a byte)", () => {
  it("con comillas (Ajustes/Parking OK)", () => {
    expect(
      serializePlateCsv([withGps, noGps, noLocation], {
        quoteCoordinates: true,
        lugarCode: () => "OK",
      })
    ).toBe(
      "MATRÍCULA,FECHA,HORA,LATITUD/LONGITUD,LUGAR\n" +
        `1234BCD,${dateStr},${timeStr},"40.4168,-3.7038",OK\n` +
        `5678XYZ,${dateStr},${timeStr},NO GPS,OK\n` +
        `9012JKL,${dateStr},${timeStr},"undefined,undefined",OK\n`
    );
  });
  it("sin comillas (Historial, defecto conservado)", () => {
    expect(
      serializePlateCsv([withGps], {
        quoteCoordinates: false,
        lugarCode: () => "PM",
      })
    ).toBe(
      "MATRÍCULA,FECHA,HORA,LATITUD/LONGITUD,LUGAR\n" +
        `1234BCD,${dateStr},${timeStr},40.4168,-3.7038,PM\n`
    );
  });
  it("con IS_HOME (principal en claro): sexta columna SI/NO, comillas y sin comillas", () => {
    expect(
      serializePlateCsv([withGps, noGps], {
        quoteCoordinates: true,
        lugarCode: () => "PM",
        isHomeCode: (entry) =>
          entry.licensePlate === "1234BCD" ? "SI" : "NO",
      })
    ).toBe(
      "MATRÍCULA,FECHA,HORA,LATITUD/LONGITUD,LUGAR,IS_HOME\n" +
        `1234BCD,${dateStr},${timeStr},"40.4168,-3.7038",PM,SI\n` +
        `5678XYZ,${dateStr},${timeStr},NO GPS,PM,NO\n`
    );
    expect(
      serializePlateCsv([withGps], {
        quoteCoordinates: false,
        lugarCode: () => "PM",
        isHomeCode: () => "SI",
      })
    ).toContain(",40.4168,-3.7038,PM,SI\n");
  });
  it("sin isHomeCode (Parking OK / cifrado): cinco columnas como siempre", () => {
    const csv = serializePlateCsv([withGps], {
      quoteCoordinates: true,
      lugarCode: () => "OK",
      plateTransform: () => "CIFRADA",
    });
    expect(csv).not.toContain("IS_HOME");
    expect(csv.split("\n")[0]).toBe(
      "MATRÍCULA,FECHA,HORA,LATITUD/LONGITUD,LUGAR"
    );
  });
  it("plateTransform (cifrado) solo toca la matrícula", () => {
    expect(
      serializePlateCsv([withGps], {
        quoteCoordinates: true,
        lugarCode: () => "DF",
        plateTransform: () => "CIFRADA",
      })
    ).toContain(`CIFRADA,${dateStr},${timeStr},"40.4168,-3.7038",DF\n`);
  });
});

describe("serializePlateCsv fail-closed", () => {
  it("si plateTransform lanza (cifrado sin contraseña), no se genera CSV en claro", () => {
    expect(() =>
      serializePlateCsv([withGps], {
        quoteCoordinates: true,
        lugarCode: () => "OK",
        plateTransform: () => {
          throw new Error("sin contraseña maestra");
        },
      })
    ).toThrow(/sin contraseña/);
  });
});

describe("otros serializadores", () => {
  it("zonas: nombre sin escapar y toFixed(6)", () => {
    expect(
      serializeExclusionZonesCsv([
        { name: "Zona, norte", latitude: 40.4168, longitude: -3.7038, radiusMeters: 500 },
      ])
    ).toBe('ZONAS,GPS,RADIO\nZona, norte,"40.416800,-3.703800",500\n');
  });
  it("domicilios: Papa, \\r\\n sin salto final", () => {
    expect(
      serializeHomeLocationsCsv([
        { "MATRÍCULA": "1234BCD", IS_HOME: "TRUE", "LATITUD/LONGITUD": "40.4168,-3.7038" },
      ])
    ).toBe('MATRÍCULA,IS_HOME,LATITUD/LONGITUD\r\n1234BCD,TRUE,"40.4168,-3.7038"');
  });
  it("hasCsvExtension y marca de fichero", () => {
    expect(hasCsvExtension("a.CSV")).toBe(true);
    expect(hasCsvExtension("a.csv.txt")).toBe(false);
    expect(formatCsvFileTimestamp(new Date(2026, 0, 2, 3, 4, 5))).toBe(
      "20260102_030405"
    );
  });
});
