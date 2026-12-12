import type { GeoLocation, LicensePlateEntry } from "@/types/license-plate";

/**
 * Núcleo puro de la capa SQLite (Fase 2): esquema, validación de
 * registros, planificación de la migración desde AsyncStorage,
 * checksum de verificación, diff de filas y asignación de
 * posiciones. Sin imports nativos: todo esto se prueba en vitest
 * sin expo-sqlite ni AsyncStorage.
 *
 * Formato de fila: columnas extraídas e indexadas (matrícula,
 * timestamp, tipo de parking, coordenadas) para consultas, más
 * `entry_json` con el registro completo tal cual estaba en
 * AsyncStorage. entry_json es la fuente autoritativa al reconstruir:
 * garantiza ida y vuelta idéntica (campos opcionales ausentes vs
 * null, campos heredados desconocidos, ciphertext LOPD sin tocar)
 * mientras las columnas sirven para índices, conteos y búsquedas.
 * Con LOPD activo la columna license_plate guarda el ciphertext,
 * igual que entry_json: nunca la matrícula en claro.
 */

export type RawParkingOkEntry = {
  id: string;
  licensePlate: string;
  timestamp: number;
  location?: GeoLocation | "NO GPS";
};

export type RawHomeEntry = {
  licensePlate: string;
  parkingOkEntryId: string;
};

/**
 * Estado almacenado de domicilios. Con LOPD activo el formato
 * histórico cifra el conjunto entero en un único payload AES; se
 * migra tal cual, sin descifrar, a una única fila con
 * encrypted_payload. Sin LOPD, una fila por domicilio.
 */
export type RawHomeState =
  | { encrypted: false; entries: RawHomeEntry[] }
  | { encrypted: true; payload: string };

export const SQLITE_DB_NAME = "lpd.db";
export const SQLITE_MIGRATED_KEY = "sqlite_migrated_v1";

export const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS meta (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS plates (
     id TEXT PRIMARY KEY,
     license_plate TEXT NOT NULL,
     timestamp INTEGER NOT NULL,
     parking_location TEXT,
     latitude REAL,
     longitude REAL,
     position REAL NOT NULL,
     entry_json TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_plates_plate ON plates (license_plate)`,
  `CREATE INDEX IF NOT EXISTS idx_plates_timestamp ON plates (timestamp)`,
  `CREATE INDEX IF NOT EXISTS idx_plates_type ON plates (parking_location)`,
  `CREATE TABLE IF NOT EXISTS parking_ok (
     id TEXT PRIMARY KEY,
     license_plate TEXT NOT NULL,
     timestamp INTEGER NOT NULL,
     latitude REAL,
     longitude REAL,
     position REAL NOT NULL,
     entry_json TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_parking_ok_plate ON parking_ok (license_plate)`,
  `CREATE INDEX IF NOT EXISTS idx_parking_ok_timestamp ON parking_ok (timestamp)`,
  `CREATE TABLE IF NOT EXISTS home_locations (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     license_plate TEXT,
     parking_ok_entry_id TEXT,
     encrypted_payload TEXT,
     position REAL NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_home_plate ON home_locations (license_plate)`,
  `CREATE INDEX IF NOT EXISTS idx_home_entry ON home_locations (parking_ok_entry_id)`,
  `CREATE TABLE IF NOT EXISTS quarantine (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     source TEXT NOT NULL,
     raw_json TEXT NOT NULL,
     reason TEXT NOT NULL,
     created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS lopd_journal (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     target_encrypted INTEGER NOT NULL,
     phase TEXT NOT NULL,
     created_at INTEGER NOT NULL
   )`,
];

// ---------------------------------------------------------------------------
// Validación y cuarentena
// ---------------------------------------------------------------------------

export type ValidationResult<T> =
  | { ok: true; entry: T }
  | { ok: false; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateLocation(value: unknown): string | null {
  if (value === undefined || value === "NO GPS") {
    return null;
  }
  if (
    isRecord(value) &&
    typeof value.latitude === "number" &&
    Number.isFinite(value.latitude) &&
    typeof value.longitude === "number" &&
    Number.isFinite(value.longitude)
  ) {
    return null;
  }
  return "ubicación con formato inválido";
}

export function validatePlateEntry(
  value: unknown
): ValidationResult<LicensePlateEntry> {
  if (!isRecord(value)) {
    return { ok: false, reason: "el registro no es un objeto" };
  }
  if (typeof value.id !== "string" || value.id.length === 0) {
    return { ok: false, reason: "id ausente o no textual" };
  }
  if (typeof value.licensePlate !== "string" || value.licensePlate.length === 0) {
    return { ok: false, reason: "matrícula ausente o no textual" };
  }
  if (typeof value.timestamp !== "number" || !Number.isFinite(value.timestamp)) {
    return { ok: false, reason: "timestamp ausente o no numérico" };
  }
  const locationError = validateLocation(value.location);
  if (locationError) {
    return { ok: false, reason: locationError };
  }
  if (
    value.parkingLocation !== undefined &&
    value.parkingLocation !== null &&
    typeof value.parkingLocation !== "string"
  ) {
    return { ok: false, reason: "tipo de parking con formato inválido" };
  }
  if (value.imageUri !== undefined && typeof value.imageUri !== "string") {
    return { ok: false, reason: "imageUri con formato inválido" };
  }
  return { ok: true, entry: value as LicensePlateEntry };
}

export function validateParkingOkEntry(
  value: unknown
): ValidationResult<RawParkingOkEntry> {
  if (!isRecord(value)) {
    return { ok: false, reason: "el registro no es un objeto" };
  }
  if (typeof value.id !== "string" || value.id.length === 0) {
    return { ok: false, reason: "id ausente o no textual" };
  }
  if (typeof value.licensePlate !== "string" || value.licensePlate.length === 0) {
    return { ok: false, reason: "matrícula ausente o no textual" };
  }
  if (typeof value.timestamp !== "number" || !Number.isFinite(value.timestamp)) {
    return { ok: false, reason: "timestamp ausente o no numérico" };
  }
  const locationError = validateLocation(value.location);
  if (locationError) {
    return { ok: false, reason: locationError };
  }
  return { ok: true, entry: value as RawParkingOkEntry };
}

export function validateHomeEntry(
  value: unknown
): ValidationResult<RawHomeEntry> {
  if (!isRecord(value)) {
    return { ok: false, reason: "el domicilio no es un objeto" };
  }
  if (typeof value.licensePlate !== "string" || value.licensePlate.length === 0) {
    return { ok: false, reason: "matrícula ausente o no textual" };
  }
  if (
    typeof value.parkingOkEntryId !== "string" ||
    value.parkingOkEntryId.length === 0
  ) {
    return { ok: false, reason: "referencia Parking OK ausente o no textual" };
  }
  return {
    ok: true,
    entry: {
      licensePlate: value.licensePlate,
      parkingOkEntryId: value.parkingOkEntryId,
    },
  };
}

export type QuarantinedRecord = {
  rawJson: string;
  reason: string;
};

export type CollectionMigrationPlan<T> = {
  /** Registros válidos en el orden original. */
  valid: T[];
  quarantined: QuarantinedRecord[];
  /** Total de registros en el origen (válidos + cuarentena). */
  sourceCount: number;
};

/**
 * Planifica la migración de una colección almacenada como array
 * JSON. Un blob que no es array aborta (no se puede apartar lo que
 * no se puede ni enumerar; la migración entera se reintenta en el
 * próximo arranque con AsyncStorage intacto). Una fila inválida o
 * con id duplicado no bloquea al resto: va a cuarentena y se
 * informa. La primera aparición de un id gana, como hacía el mapa
 * por id histórico.
 */
export function planCollectionMigration<T extends { id: string }>(
  parsed: unknown,
  validate: (value: unknown) => ValidationResult<T>,
  label: string
): CollectionMigrationPlan<T> {
  if (!Array.isArray(parsed)) {
    throw new Error(
      `Los datos almacenados de ${label} no tienen un formato válido; migración a SQLite abortada sin tocar nada.`
    );
  }

  const valid: T[] = [];
  const quarantined: QuarantinedRecord[] = [];
  const seenIds = new Set<string>();

  for (const item of parsed) {
    const result = validate(item);
    if (!result.ok) {
      quarantined.push({ rawJson: safeStringify(item), reason: result.reason });
      continue;
    }
    if (seenIds.has(result.entry.id)) {
      quarantined.push({
        rawJson: safeStringify(item),
        reason: "id duplicado; se conserva la primera aparición",
      });
      continue;
    }
    seenIds.add(result.entry.id);
    valid.push(result.entry);
  }

  return { valid, quarantined, sourceCount: parsed.length };
}

/**
 * Igual que planCollectionMigration pero para domicilios, cuya
 * clave natural es la matrícula (un domicilio por matrícula).
 */
export function planHomeMigration(
  entries: unknown[]
): CollectionMigrationPlan<RawHomeEntry> {
  const valid: RawHomeEntry[] = [];
  const quarantined: QuarantinedRecord[] = [];
  const seenPlates = new Set<string>();

  for (const item of entries) {
    const result = validateHomeEntry(item);
    if (!result.ok) {
      quarantined.push({ rawJson: safeStringify(item), reason: result.reason });
      continue;
    }
    const plateKey = result.entry.licensePlate.trim().toUpperCase();
    if (seenPlates.has(plateKey)) {
      quarantined.push({
        rawJson: safeStringify(item),
        reason: "domicilio duplicado para la matrícula; se conserva el primero",
      });
      continue;
    }
    seenPlates.add(plateKey);
    valid.push(result.entry);
  }

  return { valid, quarantined, sourceCount: entries.length };
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

// ---------------------------------------------------------------------------
// Checksum de verificación de migración
// ---------------------------------------------------------------------------

/**
 * FNV-1a de 32 bits sobre la serialización canónica de cada
 * registro en orden. Suficiente para detectar una migración
 * incompleta o reordenada antes de marcarla como hecha; no es un
 * hash de seguridad.
 */
export function checksumEntries(entries: readonly unknown[]): string {
  let hash = 0x811c9dc5;
  const mix = (text: string) => {
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
  };
  mix(String(entries.length));
  mix("\n");
  for (const entry of entries) {
    mix(JSON.stringify(entry) ?? "null");
    mix("\n");
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

// ---------------------------------------------------------------------------
// Posiciones y diff de filas
// ---------------------------------------------------------------------------

export const POSITION_SPACING = 1024;

export type PositionedId = { id: string; position: number };

/**
 * Asigna posición a cada id de `nextIds` conservando las de los
 * registros existentes cuando su orden relativo no cambia (caso
 * normal: alta, edición, borrado, append de Parking OK), de modo
 * que el diff solo toque las filas afectadas. Los nuevos se
 * interpolan entre vecinos. Si el orden relativo de los existentes
 * cambia (importación que reordena por fecha) o un hueco se agota,
 * se renumera todo con POSITION_SPACING: es una operación masiva
 * de por sí y ocurre dentro de la misma transacción.
 */
export function planPositions(
  current: readonly PositionedId[],
  nextIds: readonly string[]
): Map<string, number> {
  const currentById = new Map(current.map((item) => [item.id, item.position]));

  // ¿Conservan los existentes su orden relativo?
  let lastExistingPosition = -Infinity;
  let orderPreserved = true;
  for (const id of nextIds) {
    const position = currentById.get(id);
    if (position === undefined) continue;
    if (position <= lastExistingPosition) {
      orderPreserved = false;
      break;
    }
    lastExistingPosition = position;
  }

  const result = new Map<string, number>();

  if (!orderPreserved) {
    nextIds.forEach((id, index) => {
      result.set(id, (index + 1) * POSITION_SPACING);
    });
    return result;
  }

  let index = 0;
  while (index < nextIds.length) {
    const id = nextIds[index];
    const existing = currentById.get(id);
    if (existing !== undefined) {
      result.set(id, existing);
      index += 1;
      continue;
    }

    // Racha de ids nuevos entre dos existentes (o en los extremos).
    let end = index;
    while (end < nextIds.length && !currentById.has(nextIds[end])) {
      end += 1;
    }
    const newCount = end - index;
    const before =
      index > 0 ? result.get(nextIds[index - 1])! : null;
    const after =
      end < nextIds.length ? currentById.get(nextIds[end])! : null;

    if (before === null && after === null) {
      for (let i = 0; i < newCount; i++) {
        result.set(nextIds[index + i], (i + 1) * POSITION_SPACING);
      }
    } else if (before === null) {
      // Altas al principio (addPlate antepone): hacia atrás sin límite.
      for (let i = 0; i < newCount; i++) {
        result.set(
          nextIds[index + i],
          after! - (newCount - i) * POSITION_SPACING
        );
      }
    } else if (after === null) {
      for (let i = 0; i < newCount; i++) {
        result.set(nextIds[index + i], before + (i + 1) * POSITION_SPACING);
      }
    } else {
      const gap = after - before;
      if (gap / (newCount + 1) < 1e-6) {
        // Hueco agotado tras muchas interpolaciones: renumerar todo.
        nextIds.forEach((nextId, positionIndex) => {
          result.set(nextId, (positionIndex + 1) * POSITION_SPACING);
        });
        return result;
      }
      for (let i = 0; i < newCount; i++) {
        result.set(
          nextIds[index + i],
          before + (gap * (i + 1)) / (newCount + 1)
        );
      }
    }
    index = end;
  }

  return result;
}

export type EntryDiff<T> = {
  upserts: { entry: T; position: number }[];
  deleteIds: string[];
};

/**
 * Diff entre el estado almacenado y el nuevo estado completo de una
 * colección: solo se escriben filas nuevas, modificadas (JSON
 * distinto) o renumeradas, y se borran las que ya no están. Nunca
 * se reescribe el blob entero.
 */
export function diffEntries<T extends { id: string }>(
  current: readonly (PositionedId & { entryJson: string; entry?: unknown })[],
  next: readonly T[]
): EntryDiff<T> {
  const positions = planPositions(
    current,
    next.map((entry) => entry.id)
  );
  const currentById = new Map(current.map((item) => [item.id, item]));
  const nextIds = new Set(next.map((entry) => entry.id));

  const upserts: { entry: T; position: number }[] = [];
  for (const entry of next) {
    const position = positions.get(entry.id)!;
    const stored = currentById.get(entry.id);
    if (
      !stored ||
      stored.position !== position ||
      // Atajo por referencia: si el registro que llega es el mismo
      // objeto que se leyó de la fila, no ha cambiado y no hace
      // falta serializarlo para compararlo. Sin esto, cada
      // escritura (un alta, una edición) hacía JSON.stringify de
      // los 8.751 registros para descubrir que solo cambiaba uno.
      // Es seguro porque los registros se tratan como inmutables
      // en toda la app (nadie muta un entry en sitio; los cambios
      // crean objetos nuevos con spread).
      (stored.entry !== entry &&
        stored.entryJson !== JSON.stringify(entry))
    ) {
      upserts.push({ entry, position });
    }
  }

  const deleteIds = current
    .filter((item) => !nextIds.has(item.id))
    .map((item) => item.id);

  return { upserts, deleteIds };
}

// ---------------------------------------------------------------------------
// Columnas extraídas
// ---------------------------------------------------------------------------

function locationColumns(location: GeoLocation | "NO GPS" | undefined): {
  latitude: number | null;
  longitude: number | null;
} {
  if (location && location !== "NO GPS") {
    return { latitude: location.latitude, longitude: location.longitude };
  }
  return { latitude: null, longitude: null };
}

export function plateRowColumns(entry: LicensePlateEntry): {
  licensePlate: string;
  timestamp: number;
  parkingLocation: string | null;
  latitude: number | null;
  longitude: number | null;
} {
  const { latitude, longitude } = locationColumns(entry.location);
  return {
    licensePlate: entry.licensePlate,
    timestamp: entry.timestamp,
    parkingLocation: entry.parkingLocation ?? null,
    latitude,
    longitude,
  };
}

export function parkingOkRowColumns(entry: RawParkingOkEntry): {
  licensePlate: string;
  timestamp: number;
  latitude: number | null;
  longitude: number | null;
} {
  const { latitude, longitude } = locationColumns(entry.location);
  return {
    licensePlate: entry.licensePlate,
    timestamp: entry.timestamp,
    latitude,
    longitude,
  };
}
