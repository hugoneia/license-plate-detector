import Papa from "papaparse";

import { formatCoords, formatDateEs, formatTimeEs } from "./format";

/**
 * Serializadores CSV únicos. IMPORTANTE: reproducen byte a byte la
 * salida que antes construía cada pantalla, incluidos sus defectos
 * (p. ej. la exportación de Historial no entrecomilla coordenadas y
 * la de Ajustes sí). Cambiar cualquiera de esas diferencias es un
 * cambio de formato intercambiado con OCR, no una limpieza.
 */

export type PlateCsvEntry = {
  licensePlate: string;
  timestamp: number;
  location?: { latitude: number; longitude: number } | "NO GPS";
};

export function serializePlateCsv<T extends PlateCsvEntry>(
  entries: T[],
  options: {
    quoteCoordinates: boolean;
    lugarCode: (entry: T) => string;
    plateTransform?: (plate: string) => string;
    /**
     * Solo exportación principal en claro: añade IS_HOME SI/NO como
     * sexta columna para que OCR muestre domicilio. Sin esta opción
     * (Parking OK y exportación cifrada LOPD) el CSV queda en las
     * cinco columnas de siempre.
     */
    isHomeCode?: (entry: T) => "SI" | "NO";
  }
): string {
  let csvContent = `MATRÍCULA,FECHA,HORA,LATITUD/LONGITUD,LUGAR${options.isHomeCode ? ",IS_HOME" : ""}\n`;
  for (const entry of entries) {
    const date = new Date(entry.timestamp);
    const coords = `${entry.location === "NO GPS" ? "" : entry.location?.latitude},${entry.location === "NO GPS" ? "" : entry.location?.longitude}`;
    const locationStr =
      entry.location === "NO GPS"
        ? "NO GPS"
        : options.quoteCoordinates
          ? `"${coords}"`
          : coords;
    const plate = options.plateTransform
      ? options.plateTransform(entry.licensePlate)
      : entry.licensePlate;
    csvContent += `${plate},${formatDateEs(date)},${formatTimeEs(date)},${locationStr},${options.lugarCode(entry)}${options.isHomeCode ? `,${options.isHomeCode(entry)}` : ""}\n`;
  }
  return csvContent;
}

export function serializeExclusionZonesCsv(
  zones: {
    name: string;
    latitude: number;
    longitude: number;
    radiusMeters: number;
  }[]
): string {
  let csvContent = "ZONAS,GPS,RADIO\n";
  for (const zone of zones) {
    const gpsCoords = formatCoords(zone.latitude, zone.longitude, 6, ",");
    csvContent += `${zone.name},"${gpsCoords}",${zone.radiusMeters}\n`;
  }
  return csvContent;
}

export function serializeHomeLocationsCsv(
  rows: Record<string, string>[]
): string {
  // Papa.unparse tal cual: conserva \r\n sin salto final y el
  // entrecomillado automático por la coma de las coordenadas.
  return Papa.unparse(rows, {
    columns: ["MATRÍCULA", "IS_HOME", "LATITUD/LONGITUD"],
  });
}

export function hasCsvExtension(fileName: string): boolean {
  return fileName.toLowerCase().endsWith(".csv");
}

/** Marca para nombres de fichero: YYYYMMDD_HHMMSS (hora local). */
export function formatCsvFileTimestamp(now: Date): string {
  const pad = (value: number) => value.toString().padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}
