import type { LicensePlateEntry } from "@/types/license-plate";
import { normalizePlateCompact } from "./license-plate";

export type HistoryCommand =
  | "OK"
  | "HOME"
  | "PM"
  | "AC"
  | "DF"
  | "OT"
  | "SD"
  // /ESP! patrones especiales (lib/special-patterns.ts);
  // quitar esta línea y la de COMMANDS para eliminarlo.
  | "ESP";

export type HistoryHomeLink = {
  licensePlate: string;
  parkingOkEntryId: string;
};

let activeHistorySearchQuery = "";

const COMMANDS: Record<string, HistoryCommand> = {
  "/OK!": "OK",
  "/HOME!": "HOME",
  "/PM!": "PM",
  "/AC!": "AC",
  "/DF!": "DF",
  "/OT!": "OT",
  "/SD!": "SD",
  "/ESP!": "ESP", // /ESP!: ver lib/special-patterns.ts
};

export function setHistorySearchQuery(query: string): void {
  activeHistorySearchQuery = query.toUpperCase();
}

export function getHistorySearchQuery(): string {
  return activeHistorySearchQuery;
}

export function getHistoryCommand(
  query: string = activeHistorySearchQuery
): HistoryCommand | null {
  if (!query.startsWith("/")) {
    return null;
  }

  return COMMANDS[query.trim().toUpperCase()] ?? null;
}

export function normalizeHistoryPlate(plate: string): string {
  return normalizePlateCompact(plate);
}

export function isValidGpsLocation(location: unknown): boolean {
  if (
    typeof location !== "object" ||
    location === null
  ) {
    return false;
  }

  const value = location as {
    latitude?: unknown;
    longitude?: unknown;
  };

  return (
    typeof value.latitude === "number" &&
    Number.isFinite(value.latitude) &&
    value.latitude >= -90 &&
    value.latitude <= 90 &&
    typeof value.longitude === "number" &&
    Number.isFinite(value.longitude) &&
    value.longitude >= -180 &&
    value.longitude <= 180
  );
}

export function combineParkingOkHistoryEntries<
  T extends {
    id: string;
    licensePlate: string;
    timestamp: number;
    location?: LicensePlateEntry["location"];
  }
>(
  detections: LicensePlateEntry[],
  parkingOkEntries: T[]
): LicensePlateEntry[] {
  // Combina en memoria las detecciones normales de tipo
  // parking_ok con los registros del almacenamiento específico.
  // Cuando coinciden matrícula y fecha, conserva el ID específico
  // para mantener intactos los vínculos HomeOK.
  const result = detections.filter(
    (entry) => entry.parkingLocation === "parking_ok"
  );

  const sourceIndices = new Map<string, number[]>();

  result.forEach((entry, index) => {
    const key =
      normalizeHistoryPlate(entry.licensePlate) +
      "::" +
      entry.timestamp;

    const indices = sourceIndices.get(key) ?? [];
    indices.push(index);
    sourceIndices.set(key, indices);
  });

  for (const entry of parkingOkEntries) {
    const key =
      normalizeHistoryPlate(entry.licensePlate) +
      "::" +
      entry.timestamp;

    const matchingIndices = sourceIndices.get(key);
    const matchingIndex = matchingIndices?.shift();

    const converted: LicensePlateEntry = {
      id: entry.id,
      licensePlate: entry.licensePlate,
      timestamp: entry.timestamp,
      confidence: "high",
      ...(entry.location !== undefined
        ? { location: entry.location }
        : {}),
      parkingLocation: "parking_ok",
    };

    if (matchingIndex !== undefined) {
      result[matchingIndex] = converted;
    } else {
      result.push(converted);
    }
  }

  return result;
}

export function filterEntriesByHistoryCommand(
  entries: LicensePlateEntry[],
  command: HistoryCommand | null
): LicensePlateEntry[] {
  if (!command) {
    return entries;
  }

  switch (command) {
    case "PM":
      return entries.filter(
        (entry) => entry.parkingLocation === "parking_movilidad"
      );

    case "AC":
      return entries.filter(
        (entry) => entry.parkingLocation === "acera"
      );

    case "DF":
      return entries.filter(
        (entry) => entry.parkingLocation === "doble_fila"
      );

    case "OT":
      return entries.filter(
        (entry) => entry.parkingLocation === "otro_tipo"
      );

    case "SD":
      return entries.filter(
        (entry) =>
          entry.parkingLocation == null ||
          entry.parkingLocation === "sin_definir" ||
          !isValidGpsLocation(entry.location)
      );

    case "OK":
    case "HOME":
      return [];

    case "ESP":
      // /ESP! no filtra registros sueltos: HISTORIAL ordena las
      // matrículas especiales con lib/special-patterns.ts.
      return [];

    default:
      return entries;
  }
}

// Domicilio por identidad: doble condición (id del registro
// Parking OK y matrícula normalizada), la misma que usa /HOME!.
// Índice id -> matrículas normalizadas para decidir en O(P+H) en
// vez de O(P×H) con dos normalizaciones por par.
function homeEntryChecker<T extends { id: string; licensePlate: string }>(
  homeLocations: HistoryHomeLink[]
): (entry: T) => boolean {
  const homePlatesByEntryId = new Map<string, Set<string>>();
  for (const home of homeLocations) {
    const plates = homePlatesByEntryId.get(home.parkingOkEntryId) ?? new Set<string>();
    plates.add(normalizeHistoryPlate(home.licensePlate));
    homePlatesByEntryId.set(home.parkingOkEntryId, plates);
  }
  return (entry) =>
    homePlatesByEntryId
      .get(entry.id)
      ?.has(normalizeHistoryPlate(entry.licensePlate)) ?? false;
}

export function filterParkingOkEntriesByHistoryCommand<
  T extends { id: string; licensePlate: string }
>(
  entries: T[],
  command: HistoryCommand | null,
  homeLocations: HistoryHomeLink[]
): T[] {
  if (command !== "OK" && command !== "HOME") {
    return [];
  }

  const isHomeEntry = homeEntryChecker<T>(homeLocations);

  if (command === "OK") {
    return entries.filter((entry) => !isHomeEntry(entry));
  }

  return entries.filter(isHomeEntry);
}

/**
 * Matrículas normalizadas con domicilio (HOME) asignado, con el
 * mismo criterio de identidad que /HOME!: un vínculo huérfano o
 * con la matrícula cambiada no cuenta como domicilio.
 */
export function homeParkingOkPlates<
  T extends { id: string; licensePlate: string }
>(parkingOkEntries: T[], homeLocations: HistoryHomeLink[]): Set<string> {
  const isHomeEntry = homeEntryChecker<T>(homeLocations);
  return new Set(
    parkingOkEntries
      .filter(isHomeEntry)
      .map((entry) => normalizeHistoryPlate(entry.licensePlate))
  );
}

/**
 * Indicador verde del listado de HISTORIAL: ⦾ si la matrícula
 * tiene Parking OK sin domicilio, ⦿ solo si además hay domicilio
 * (HOME) asignado, y ningún indicador sin Parking OK.
 */
export function parkingOkIndicator(
  hasParkingOk: boolean,
  hasHome: boolean
): "⦿" | "⦾" | null {
  if (!hasParkingOk) return null;
  return hasHome ? "⦿" : "⦾";
}
