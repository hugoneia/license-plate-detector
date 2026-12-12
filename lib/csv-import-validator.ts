import Papa from "papaparse";

import { getParkingTypeByCode } from "@/constants/parking-types";
import {
  decryptPlate,
  encryptPlate,
  isPlateEncrypted,
} from "@/lib/crypto-core";
import type { HomeLocation } from "@/lib/home-location-codec";
import {
  isValidSpanishPlate,
  normalizePlateCompact,
} from "@/lib/license-plate";
import { createOpaqueId } from "@/lib/opaque-id";
import type { ParkingOkImportCandidate } from "@/lib/parking-ok-import";
import type { ParkingOkEntry } from "@/lib/parking-ok-storage";
import type { LicensePlateEntry } from "@/types/license-plate";

/**
 * Validador CSV único de importación (Fase 2) para los tres CSV de
 * datos que se intercambian con OCR: matrículas, Parking OK y
 * domicilios. Antes cada pantalla/flujo parseaba y validaba por su
 * cuenta con reglas casi iguales pero no idénticas.
 *
 * No cambia el formato aceptado ni los mensajes de error de cada
 * flujo, salvo rechazar filas claramente inválidas que antes
 * corrompían datos en el CSV de matrículas:
 * - fecha inexistente (31/02) que rodaba al mes siguiente,
 * - hora no numérica o fraccionaria que producía timestamp NaN,
 * - coordenadas fuera de rango (latitud > 90, longitud > 180) o
 *   con un componente vacío que antes se leía como 0.
 * Y corrige la importación de CSV cifrados de matrículas, que
 * pasaba el ciphertext Base64 a mayúsculas y nunca podía
 * descifrarlo.
 * El CSV de Parking OK ya rechazaba todo eso; ahora las reglas son
 * las mismas en los tres.
 *
 * Cada validador devuelve las filas listas para persistir (la
 * escritura va en transacción en la capa de datos) o el mensaje de
 * error exacto que mostraba su flujo, abortando el archivo entero
 * como hasta ahora. El informe de añadidos/duplicados/rechazados
 * lo completan los planes de importación y persistImportedPlates.
 */

export type CsvValidation<T> =
  | { ok: true; value: T }
  | { ok: false; message: string };

function parseCsvRows(csvText: string): {
  rows: Record<string, string>[];
  headers: string[];
  hasParseErrors: boolean;
} {
  const parsed = Papa.parse<Record<string, string>>(csvText, {
    header: true,
    skipEmptyLines: true,
    transformHeader: (header: string) => header.trim().toUpperCase(),
  });
  return {
    rows: parsed.data,
    headers: parsed.meta.fields ?? [],
    hasParseErrors: parsed.errors.length > 0,
  };
}

type DateTimeResult =
  | { ok: true; timestamp: number }
  | { ok: false; kind: "date-format" | "date-invalid" | "time-format" | "time-invalid" };

/**
 * Fecha dd/mm/yyyy + hora hh:mm:ss locales, rechazando fechas
 * inexistentes y componentes no enteros.
 */
function parseCsvDateTime(dateStr: string, timeStr: string): DateTimeResult {
  const dateParts = dateStr.split("/");
  if (dateParts.length !== 3) {
    return { ok: false, kind: "date-format" };
  }
  const [day, month, year] = dateParts.map(Number);
  if (
    !Number.isInteger(day) ||
    !Number.isInteger(month) ||
    !Number.isInteger(year) ||
    year < 1 ||
    day < 1 ||
    day > 31 ||
    month < 1 ||
    month > 12
  ) {
    return { ok: false, kind: "date-invalid" };
  }

  const timeParts = timeStr.split(":");
  if (timeParts.length !== 3) {
    return { ok: false, kind: "time-format" };
  }
  const [hour, minute, second] = timeParts.map(Number);
  if (
    !Number.isInteger(hour) ||
    !Number.isInteger(minute) ||
    !Number.isInteger(second) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return { ok: false, kind: "time-invalid" };
  }

  const timestamp = new Date(year, month - 1, day, hour, minute, second).getTime();
  const parsedDate = new Date(timestamp);
  if (
    parsedDate.getFullYear() !== year ||
    parsedDate.getMonth() !== month - 1 ||
    parsedDate.getDate() !== day ||
    parsedDate.getHours() !== hour ||
    parsedDate.getMinutes() !== minute ||
    parsedDate.getSeconds() !== second
  ) {
    return { ok: false, kind: "date-invalid" };
  }

  return { ok: true, timestamp };
}

function parseCoordinates(
  locationStr: string
): { latitude: number; longitude: number } | "NO GPS" | null {
  if (!locationStr || locationStr.toUpperCase() === "NO GPS") {
    return "NO GPS";
  }
  const coordParts = locationStr.replace(/^"(.*)"$/, "$1").split(",");
  if (coordParts.length !== 2) {
    return null;
  }
  if (!coordParts[0].trim() || !coordParts[1].trim()) {
    return null;
  }
  const latitude = Number(coordParts[0].trim());
  const longitude = Number(coordParts[1].trim());
  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    latitude < -90 ||
    latitude > 90 ||
    longitude < -180 ||
    longitude > 180
  ) {
    return null;
  }
  return { latitude, longitude };
}

// ---------------------------------------------------------------------------
// Matrículas (Ajustes)
// ---------------------------------------------------------------------------

export type PlatesCsvImport = {
  entries: LicensePlateEntry[];
  /** Duplicados dentro del propio archivo (matrícula+timestamp). */
  duplicatesInFile: number;
};

export function validatePlatesCsv(
  csvText: string,
  options: { masterPassword: string; encryptionEnabled: boolean }
): CsvValidation<PlatesCsvImport> {
  const { rows: data } = parseCsvRows(csvText);

  if (data.length === 0) {
    return { ok: false, message: "El archivo CSV no contiene datos válidos" };
  }

  const firstRow = data[0];
  const requiredHeaders = ["MATRÍCULA", "FECHA", "HORA", "LATITUD/LONGITUD", "LUGAR"];
  for (const header of requiredHeaders) {
    if (!(header in firstRow)) {
      return {
        ok: false,
        message: `Encabezado faltante: "${header}". Encabezados encontrados: ${Object.keys(firstRow).join(", ")}`,
      };
    }
  }

  const entries: LicensePlateEntry[] = [];

  for (let lineIndex = 0; lineIndex < data.length; lineIndex++) {
    const row = data[lineIndex];
    // No pasar a mayúsculas un posible ciphertext Base64: destruiría
    // el cifrado (la importación de CSV cifrados fallaba siempre con
    // "Contraseña incorrecta"). Las matrículas en claro sí se
    // normalizan a mayúsculas, como hasta ahora.
    const rawPlate = (row["MATRÍCULA"] || "").trim();
    const licensePlate = isPlateEncrypted(rawPlate)
      ? rawPlate
      : rawPlate.toUpperCase();
    const dateStr = (row["FECHA"] || "").trim();
    const timeStr = (row["HORA"] || "").trim();
    const locationStr = (row["LATITUD/LONGITUD"] || "").trim();
    const lugarCode = (row["LUGAR"] || "").trim();
    const lineNumber = lineIndex + 2;

    // Validar matrícula: puede ser texto plano o cifrado en Base64
    const isValidPlainPlate = isValidSpanishPlate(licensePlate);
    const isValidEncryptedPlate = isPlateEncrypted(licensePlate);

    if (!licensePlate || (!isValidPlainPlate && !isValidEncryptedPlate)) {
      return {
        ok: false,
        message: `Línea ${lineNumber}: Matrícula inválida "${licensePlate}". Formato esperado: 0000BBB o texto cifrado`,
      };
    }

    const dateTime = parseCsvDateTime(dateStr, timeStr);
    if (!dateTime.ok) {
      const message =
        dateTime.kind === "date-format"
          ? `Línea ${lineNumber}: Formato de fecha inválido "${dateStr}". Esperado: dd/mm/yyyy`
          : dateTime.kind === "date-invalid"
            ? `Línea ${lineNumber}: Fecha inválida "${dateStr}"`
            : dateTime.kind === "time-format"
              ? `Línea ${lineNumber}: Formato de hora inválido "${timeStr}". Esperado: hh:mm:ss`
              : `Línea ${lineNumber}: Hora inválida "${timeStr}"`;
      return { ok: false, message };
    }

    // Matriz de importación: detectar si el CSV está cifrado
    let finalPlate = licensePlate;
    const csvIsCifrado = isValidEncryptedPlate && !isValidPlainPlate;

    if (csvIsCifrado) {
      // CSV cifrado: necesita contraseña
      if (!options.masterPassword) {
        return {
          ok: false,
          message:
            "El CSV está cifrado pero no hay contraseña maestra configurada. Activa el cifrado LOPD primero.",
        };
      }

      const decrypted = decryptPlate(licensePlate, options.masterPassword);
      if (!decrypted) {
        return {
          ok: false,
          message: `Línea ${lineNumber}: No se pudo descifrar la matrícula. Contraseña incorrecta?`,
        };
      }
      finalPlate = decrypted;
    } else if (options.encryptionEnabled) {
      // CSV plano + app cifrada: cifrar. Fail-closed: sin contraseña
      // no se importa en claro.
      if (!options.masterPassword) {
        return {
          ok: false,
          message:
            "El cifrado LOPD está activo, pero no se encontró la contraseña maestra. No se ha importado nada en claro.",
        };
      }
      finalPlate = encryptPlate(licensePlate, options.masterPassword);
    }
    // CSV plano + app plano: no hacer nada

    // Ubicación GPS (una única columna gracias a PapaParse). Un
    // único valor sin coma se sigue tratando como "NO GPS", como
    // hasta ahora.
    let location: LicensePlateEntry["location"] = "NO GPS";
    if (locationStr && locationStr !== "NO GPS" && locationStr !== "") {
      const coordParts = locationStr.split(",");
      if (coordParts.length === 2) {
        const parsed = parseCoordinates(locationStr);
        if (parsed === null || parsed === "NO GPS") {
          return {
            ok: false,
            message: `Línea ${lineNumber}: Coordenadas GPS inválidas "${locationStr}". Esperado: "lat,lng"`,
          };
        }
        location = parsed;
      } else if (coordParts.length !== 1) {
        return {
          ok: false,
          message: `Línea ${lineNumber}: Formato de coordenadas inválido "${locationStr}". Esperado: "lat,lng" o "NO GPS"`,
        };
      }
    }

    // Validar código de ubicación mediante el catálogo central
    const parkingType = getParkingTypeByCode(lugarCode);

    if (parkingType.id === "sin_definir" && lugarCode !== "SD") {
      return {
        ok: false,
        message: `Línea ${lineNumber}: Código de ubicación inválido "${lugarCode}". Válidos: AC, PM, DF, OK, OT, SD`,
      };
    }

    const parkingLocation =
      parkingType.id === "sin_definir" ? null : parkingType.id;

    entries.push({
      id: createOpaqueId(),
      licensePlate: finalPlate,
      timestamp: dateTime.timestamp,
      confidence: "high",
      location,
      parkingLocation: parkingLocation || null,
    });
  }

  if (entries.length === 0) {
    return { ok: false, message: "El archivo CSV no contiene datos válidos" };
  }

  const seenKeys = new Set<string>();
  let duplicatesInFile = 0;
  for (const entry of entries) {
    const key = `${entry.licensePlate}|${entry.timestamp}`;
    if (seenKeys.has(key)) {
      duplicatesInFile += 1;
    } else {
      seenKeys.add(key);
    }
  }

  return { ok: true, value: { entries, duplicatesInFile } };
}

// ---------------------------------------------------------------------------
// Parking OK (Ajustes e intent compartido)
// ---------------------------------------------------------------------------

export function validateParkingOkCsv(
  csvText: string
): CsvValidation<ParkingOkImportCandidate[]> {
  const { rows: data, hasParseErrors } = parseCsvRows(csvText);

  if (hasParseErrors) {
    return { ok: false, message: "Error al leer el archivo CSV de Parking OK" };
  }

  if (data.length === 0) {
    return { ok: false, message: "El archivo CSV no contiene datos" };
  }

  const firstRow = data[0];
  const requiredHeaders = [
    "MATRÍCULA",
    "FECHA",
    "HORA",
    "LATITUD/LONGITUD",
    "LUGAR",
  ];

  for (const header of requiredHeaders) {
    if (!(header in firstRow)) {
      return { ok: false, message: `Encabezado faltante: "${header}"` };
    }
  }

  // IS_HOME es opcional para conservar compatibilidad con CSV antiguos.
  const hasIsHomeColumn = Object.prototype.hasOwnProperty.call(
    firstRow,
    "IS_HOME"
  );
  const candidates: ParkingOkImportCandidate[] = [];

  for (let lineIndex = 0; lineIndex < data.length; lineIndex++) {
    const row = data[lineIndex];

    const licensePlate = normalizePlateCompact(row["MATRÍCULA"] || "");
    const dateStr = (row["FECHA"] || "").trim();
    const timeStr = (row["HORA"] || "").trim();
    const locationStr = (row["LATITUD/LONGITUD"] || "").trim();
    const lugarCode = (row["LUGAR"] || "").trim().toUpperCase();
    const lineNumber = lineIndex + 2;

    if (!licensePlate) {
      return { ok: false, message: `Línea ${lineNumber}: matrícula vacía` };
    }

    if (!isValidSpanishPlate(licensePlate)) {
      return {
        ok: false,
        message: `Línea ${lineNumber}: Matrícula inválida "${licensePlate}"`,
      };
    }

    const isHomeValue = (row["IS_HOME"] || "").trim().toUpperCase();

    if (
      hasIsHomeColumn &&
      isHomeValue !== "" &&
      isHomeValue !== "SI" &&
      isHomeValue !== "NO"
    ) {
      return {
        ok: false,
        message: `Línea ${lineNumber}: IS_HOME debe ser "SI" o "NO"`,
      };
    }

    const isHome = hasIsHomeColumn && isHomeValue === "SI";

    if (lugarCode !== "OK") {
      return {
        ok: false,
        message: `Línea ${lineNumber}: el campo LUGAR debe ser "OK"`,
      };
    }

    const dateTime = parseCsvDateTime(dateStr, timeStr);
    if (!dateTime.ok) {
      const message =
        dateTime.kind === "date-format"
          ? `Línea ${lineNumber}: Formato de fecha inválido "${dateStr}". Esperado: dd/mm/yyyy`
          : dateTime.kind === "date-invalid"
            ? `Línea ${lineNumber}: Fecha inválida "${dateStr}"`
            : dateTime.kind === "time-format"
              ? `Línea ${lineNumber}: Formato de hora inválido "${timeStr}". Esperado: hh:mm:ss`
              : `Línea ${lineNumber}: Hora inválida "${timeStr}"`;
      // La fecha inexistente tenía mensaje propio en este flujo.
      const isNonexistent =
        dateTime.kind === "date-invalid" &&
        /^\d{1,2}\/\d{1,2}\/\d+$/.test(dateStr) &&
        (() => {
          const [day, month, year] = dateStr.split("/").map(Number);
          return (
            Number.isInteger(day) &&
            day >= 1 &&
            day <= 31 &&
            month >= 1 &&
            month <= 12 &&
            year >= 1
          );
        })();
      return {
        ok: false,
        message: isNonexistent
          ? `Línea ${lineNumber}: Fecha u hora inexistente "${dateStr} ${timeStr}"`
          : message,
      };
    }

    let location: ParkingOkEntry["location"] = "NO GPS";

    if (locationStr && locationStr.toUpperCase() !== "NO GPS") {
      const coordParts = locationStr.replace(/^"(.*)"$/, "$1").split(",");

      if (coordParts.length !== 2) {
        return {
          ok: false,
          message: `Línea ${lineNumber}: Formato de coordenadas inválido "${locationStr}". Esperado: "lat,lng" o "NO GPS"`,
        };
      }

      const parsed = parseCoordinates(locationStr);
      if (parsed === null || parsed === "NO GPS") {
        return {
          ok: false,
          message: `Línea ${lineNumber}: Coordenadas GPS inválidas "${locationStr}"`,
        };
      }
      location = parsed;
    }

    candidates.push({
      entry: {
        id: createOpaqueId(),
        licensePlate,
        timestamp: dateTime.timestamp,
        location,
      },
      isHome,
    });
  }

  if (candidates.length === 0) {
    return {
      ok: false,
      message: "El archivo CSV no contiene registros válidos",
    };
  }

  return { ok: true, value: candidates };
}

// ---------------------------------------------------------------------------
// Domicilios (Ajustes)
// ---------------------------------------------------------------------------

export function validateHomeLocationsCsv(
  csvText: string,
  parkingEntries: ParkingOkEntry[]
): CsvValidation<HomeLocation[]> {
  const { rows: data, headers, hasParseErrors } = parseCsvRows(csvText);

  if (hasParseErrors) {
    return { ok: false, message: "Error al leer el archivo CSV de domicilios" };
  }

  if (data.length === 0) {
    return { ok: false, message: "El archivo CSV no contiene domicilios" };
  }

  const requiredHeaders = ["MATRÍCULA", "IS_HOME", "LATITUD/LONGITUD"];
  for (const header of requiredHeaders) {
    if (!headers.includes(header)) {
      return {
        ok: false,
        message: `Falta la columna obligatoria "${header}"`,
      };
    }
  }

  const imported: HomeLocation[] = [];
  const seenPlates = new Set<string>();
  const tolerance = 0.000001;

  for (let index = 0; index < data.length; index++) {
    const row = data[index];
    const lineNumber = index + 2;
    const licensePlate = normalizePlateCompact(row["MATRÍCULA"] || "");
    const isHome = (row["IS_HOME"] || "").trim().toUpperCase();
    const coordinatesText = (row["LATITUD/LONGITUD"] || "").trim();
    const coordinateParts = coordinatesText.split(",");
    const latitudeText = (coordinateParts[0] || "").trim();
    const longitudeText = (coordinateParts[1] || "").trim();
    const latitude = Number(latitudeText);
    const longitude = Number(longitudeText);

    if (!licensePlate || !isValidSpanishPlate(licensePlate)) {
      return {
        ok: false,
        message: `Línea ${lineNumber}: matrícula vacía o inválida`,
      };
    }

    if (seenPlates.has(licensePlate)) {
      return {
        ok: false,
        message: `Línea ${lineNumber}: matrícula duplicada "${licensePlate}"`,
      };
    }
    seenPlates.add(licensePlate);

    if (!["TRUE", "1", "SI", "SÍ", "YES"].includes(isHome)) {
      return {
        ok: false,
        message: `Línea ${lineNumber}: IS_HOME debe indicar TRUE, 1 o SÍ`,
      };
    }

    if (
      coordinateParts.length !== 2 ||
      !latitudeText ||
      !longitudeText ||
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      latitude < -90 ||
      latitude > 90 ||
      longitude < -180 ||
      longitude > 180
    ) {
      return {
        ok: false,
        message: `Línea ${lineNumber}: coordenadas GPS inválidas`,
      };
    }

    const matches = parkingEntries.filter((entry) => {
      const location = entry.location;

      return (
        normalizePlateCompact(entry.licensePlate) === licensePlate &&
        !!location &&
        location !== "NO GPS" &&
        Math.abs(location.latitude - latitude) <= tolerance &&
        Math.abs(location.longitude - longitude) <= tolerance
      );
    });

    if (matches.length === 0) {
      return {
        ok: false,
        message: `Línea ${lineNumber}: no existe un registro Parking OK con esa matrícula y coordenadas`,
      };
    }

    if (matches.length > 1) {
      return {
        ok: false,
        message: `Línea ${lineNumber}: hay varias coincidencias en Parking OK; no se ha importado nada`,
      };
    }

    imported.push({
      licensePlate,
      parkingOkEntryId: matches[0].id,
    });
  }

  return { ok: true, value: imported };
}
