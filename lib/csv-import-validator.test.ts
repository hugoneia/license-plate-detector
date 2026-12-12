import { describe, expect, it } from "vitest";

import {
  validateHomeLocationsCsv,
  validateParkingOkCsv,
  validatePlatesCsv,
} from "./csv-import-validator";
import { encryptPlate, isPlateEncrypted } from "./crypto-core";

const HEADER = "MATRÍCULA,FECHA,HORA,LATITUD/LONGITUD,LUGAR";

describe("validatePlatesCsv", () => {
  it("acepta el formato histórico y cuenta duplicados del archivo", () => {
    const csv = [
      HEADER,
      '1234BCD,01/02/2026,10:30:00,"40.4168,-3.7038",PM',
      "5678FGH,01/02/2026,11:00:00,NO GPS,SD",
      '1234BCD,01/02/2026,10:30:00,"40.4168,-3.7038",PM',
    ].join("\n");

    const result = validatePlatesCsv(csv, {
      masterPassword: "",
      encryptionEnabled: false,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.entries).toHaveLength(3);
      expect(result.value.duplicatesInFile).toBe(1);
      expect(result.value.entries[0].parkingLocation).not.toBeNull();
      expect(result.value.entries[1].parkingLocation).toBeNull();
      expect(result.value.entries[1].location).toBe("NO GPS");
    }
  });

  it("rechaza fecha inexistente, hora no numérica y coordenadas fuera de rango", () => {
    const base = { masterPassword: "", encryptionEnabled: false };
    expect(
      validatePlatesCsv(`${HEADER}\n1234BCD,31/02/2026,10:00:00,NO GPS,PM`, base)
    ).toMatchObject({ ok: false });
    expect(
      validatePlatesCsv(`${HEADER}\n1234BCD,01/02/2026,xx:00:00,NO GPS,PM`, base)
    ).toMatchObject({ ok: false });
    expect(
      validatePlatesCsv(
        `${HEADER}\n1234BCD,01/02/2026,10:00:00,"999,-3.7",PM`,
        base
      )
    ).toMatchObject({ ok: false });
  });

  it("CSV cifrado con contraseña descifra; sin contraseña rechaza", () => {
    const encrypted = encryptPlate("1234BCD", "test-master-password");
    const csv = `${HEADER}\n${encrypted},01/02/2026,10:00:00,NO GPS,PM`;

    const withPassword = validatePlatesCsv(csv, {
      masterPassword: "test-master-password",
      encryptionEnabled: true,
    });
    expect(withPassword.ok).toBe(true);
    if (withPassword.ok) {
      expect(withPassword.value.entries[0].licensePlate).toBe("1234BCD");
    }

    expect(
      validatePlatesCsv(csv, { masterPassword: "", encryptionEnabled: false })
    ).toMatchObject({ ok: false });
  });

  it("CSV plano con LOPD activo cifra; sin contraseña rechaza en claro", () => {
    const csv = `${HEADER}\n1234BCD,01/02/2026,10:00:00,NO GPS,PM`;
    const result = validatePlatesCsv(csv, {
      masterPassword: "test-master-password",
      encryptionEnabled: true,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(isPlateEncrypted(result.value.entries[0].licensePlate)).toBe(true);
    }
    expect(
      validatePlatesCsv(csv, { masterPassword: "", encryptionEnabled: true })
    ).toMatchObject({ ok: false });
  });
});

describe("validateParkingOkCsv", () => {
  it("acepta IS_HOME opcional y marca domicilios", () => {
    const csv = [
      "MATRÍCULA,FECHA,HORA,LATITUD/LONGITUD,LUGAR,IS_HOME",
      '1234BCD,01/02/2026,10:00:00,"40.4168,-3.7038",OK,SI',
      "5678FGH,01/02/2026,10:05:00,NO GPS,OK,NO",
    ].join("\n");

    const result = validateParkingOkCsv(csv);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toHaveLength(2);
      expect(result.value[0].isHome).toBe(true);
      expect(result.value[1].isHome).toBe(false);
    }
  });

  it("rechaza LUGAR distinto de OK y fecha inexistente con sus mensajes", () => {
    expect(
      validateParkingOkCsv(`${HEADER}\n1234BCD,01/02/2026,10:00:00,NO GPS,PM`)
    ).toMatchObject({
      ok: false,
      message: 'Línea 2: el campo LUGAR debe ser "OK"',
    });
    expect(
      validateParkingOkCsv(`${HEADER}\n1234BCD,31/02/2026,10:00:00,NO GPS,OK`)
    ).toMatchObject({
      ok: false,
      message: 'Línea 2: Fecha u hora inexistente "31/02/2026 10:00:00"',
    });
  });
});

describe("validateHomeLocationsCsv", () => {
  const parkingEntries = [
    {
      id: "k1",
      licensePlate: "1234BCD",
      timestamp: 1000,
      location: { latitude: 40.4168, longitude: -3.7038 },
    },
  ];

  it("resuelve el domicilio contra Parking OK por coordenadas", () => {
    const csv = [
      "MATRÍCULA,IS_HOME,LATITUD/LONGITUD",
      '1234BCD,TRUE,"40.4168,-3.7038"',
    ].join("\n");
    const result = validateHomeLocationsCsv(csv, parkingEntries);
    expect(result).toEqual({
      ok: true,
      value: [{ licensePlate: "1234BCD", parkingOkEntryId: "k1" }],
    });
  });

  it("rechaza duplicados y coordenadas sin coincidencia", () => {
    const duplicated = [
      "MATRÍCULA,IS_HOME,LATITUD/LONGITUD",
      '1234BCD,TRUE,"40.4168,-3.7038"',
      '1234BCD,TRUE,"40.4168,-3.7038"',
    ].join("\n");
    expect(validateHomeLocationsCsv(duplicated, parkingEntries)).toMatchObject({
      ok: false,
    });

    const noMatch = [
      "MATRÍCULA,IS_HOME,LATITUD/LONGITUD",
      '1234BCD,TRUE,"41.0,-3.7"',
    ].join("\n");
    expect(validateHomeLocationsCsv(noMatch, parkingEntries)).toMatchObject({
      ok: false,
    });
  });
});
