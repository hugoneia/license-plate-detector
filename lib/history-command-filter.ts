import type { LicensePlateEntry } from "@/types/license-plate";

export type HistoryCommand =
  | "OK"
  | "HOME"
  | "PM"
  | "AC"
  | "DF"
  | "OT"
  | "SD";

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
  return plate.trim().toUpperCase().replace(/\s+/g, "");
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

    default:
      return entries;
  }
}

export function filterParkingOkEntriesByHistoryCommand<
  T extends { id: string; licensePlate: string }
>(
  entries: T[],
  command: HistoryCommand | null,
  homeLocations: HistoryHomeLink[]
): T[] {
  if (command === "OK") {
    return entries;
  }

  if (command !== "HOME") {
    return [];
  }

  const homeEntryIds = new Set(
    homeLocations
      .filter((home) => Boolean(home.parkingOkEntryId))
      .map((home) => home.parkingOkEntryId)
  );

  return entries.filter(
    (entry) =>
      homeEntryIds.has(entry.id) &&
      homeLocations.some(
        (home) =>
          home.parkingOkEntryId === entry.id &&
          normalizeHistoryPlate(home.licensePlate) ===
            normalizeHistoryPlate(entry.licensePlate)
      )
  );
}
