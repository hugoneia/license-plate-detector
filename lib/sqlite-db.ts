import AsyncStorage from "@react-native-async-storage/async-storage";
import type { SQLiteDatabase } from "expo-sqlite";

import {
  parseStoredHomeValue,
  serializeHomeState,
} from "@/lib/home-location-codec";
import {
  checksumEntries,
  diffEntries,
  parkingOkRowColumns,
  planCollectionMigration,
  planHomeMigration,
  planPositions,
  plateRowColumns,
  POSITION_SPACING,
  SCHEMA_STATEMENTS,
  SQLITE_DB_NAME,
  SQLITE_MIGRATED_KEY,
  validateParkingOkEntry,
  validatePlateEntry,
  type QuarantinedRecord,
  type RawHomeState,
  type RawParkingOkEntry,
} from "@/lib/sqlite-core";
import { enqueueStorageWrite } from "@/lib/storage-mutex";
import type { LicensePlateEntry } from "@/types/license-plate";

/**
 * Capa de datos SQLite (Fase 2) detrás de las APIs existentes
 * (plate-context, parking-ok-storage, home-location-storage).
 * Las pantallas no cambian: siguen viendo las mismas firmas y los
 * mismos registros lógicos.
 *
 * Modos:
 * - "sqlite": migración hecha y verificada. Las escrituras van a
 *   SQLite por filas afectadas en transacción exclusiva, bajo el
 *   mutex global. Las claves viejas de AsyncStorage quedan intactas
 *   como respaldo de esta fase (no se borran ni se actualizan).
 * - "asyncstorage": la migración aún no se ha podido completar
 *   (SQLite no disponible o error al migrar). Se sigue usando el
 *   almacenamiento histórico, sin tocar nada, y se reintenta en el
 *   próximo arranque. El error se expone para avisar con diálogo.
 *
 * Si la marca de migrado ya existe pero la base de datos no se
 * puede abrir o no contiene la migración, NO se vuelve al
 * AsyncStorage obsoleto (perdería todo lo escrito desde la
 * migración): ensureStorageReady rechaza y las operaciones fallan
 * de forma visible, conservando el estado en memoria.
 */

export type StorageMode = "sqlite" | "asyncstorage";

export type StorageInitResult = {
  mode: StorageMode;
  /** La migración se completó en este arranque. */
  migratedNow: boolean;
  /** Error de migración: se sigue en AsyncStorage y se reintentará. */
  migrationError: string | null;
  /** Registros apartados a cuarentena durante la migración. */
  quarantinedCount: number;
  /** Error grave posterior a la migración (p. ej. journal LOPD). */
  fatalError: string | null;
};

const PLATES_KEY = "license_plates";
const PARKING_OK_KEY = "parking_ok_records";
const HOME_KEY = "home_location_records";
const PARKING_OK_CHANGE_VERSION_KEY = "parking_ok_change_version";
const LOPD_JOURNAL_KEY = "lopd_journal_v1";

const META_MIGRATED = "sqlite_migrated_v1";
const META_CHANGE_VERSION = "parking_ok_change_version";
const META_QUARANTINE_REPORTED = "quarantine_reported_count";

let db: SQLiteDatabase | null = null;
let migrationBlockedThisBoot = false;

/**
 * Impide migrar a SQLite en este arranque (p. ej. si la migración
 * previa de ids opacos falló: no se migran ids con matrícula en
 * claro). Si la migración ya estaba hecha, no tiene efecto. Se
 * reintenta en el próximo arranque.
 */
export function blockSqliteMigrationForThisBoot(): void {
  migrationBlockedThisBoot = true;
}
let initPromise: Promise<StorageInitResult> | null = null;
let initResult: StorageInitResult | null = null;

/**
 * El journal LOPD necesita fijar el indicador de cifrado
 * (SecureStore) al recuperarse, pero importar crypto aquí crearía
 * un ciclo y rompería los mocks de tests. El layout registra el
 * setter antes de llamar a ensureStorageReady.
 */
let lopdFlagSetter: ((enabled: boolean) => Promise<void>) | null = null;

export function registerLopdFlagSetter(
  setter: (enabled: boolean) => Promise<void>
): void {
  lopdFlagSetter = setter;
}

export function getStorageInitResult(): StorageInitResult | null {
  return initResult;
}

export function ensureStorageReady(): Promise<StorageInitResult> {
  if (!initPromise) {
    initPromise = initialize().then((result) => {
      initResult = result;
      return result;
    });
  }
  return initPromise;
}

async function loadSqliteModule(): Promise<
  typeof import("expo-sqlite") | null
> {
  // En web no se usa SQLite (la app es Android; el fallback
  // AsyncStorage mantiene el comportamiento web anterior).
  if (typeof document !== "undefined") {
    return null;
  }
  try {
    // Import perezoso: en tests (Node) expo-sqlite no carga y se
    // cae al fallback sin romper los mocks existentes.
    return await import("expo-sqlite");
  } catch {
    return null;
  }
}

async function openDatabase(): Promise<SQLiteDatabase | null> {
  const sqlite = await loadSqliteModule();
  if (!sqlite) {
    return null;
  }
  const database = await sqlite.openDatabaseAsync(SQLITE_DB_NAME);
  // WAL: las lecturas no bloquean a la escritura ni al revés y el
  // commit de cada transacción es más barato que con el journal
  // clásico (rollback). synchronous se deja en su valor por
  // defecto (FULL): no se cambia la garantía de durabilidad.
  // Si el pragma fallara en algún entorno, se sigue con el modo
  // por defecto en vez de impedir el arranque.
  try {
    await database.execAsync("PRAGMA journal_mode = WAL;");
  } catch {
    // Sin WAL la app funciona igual, solo algo más lenta al escribir.
  }
  // Todo el esquema en una sola llamada: antes eran 13 execAsync
  // secuenciales con su ida y vuelta al puente en cada arranque.
  await database.execAsync(SCHEMA_STATEMENTS.join(";\n") + ";");
  return database;
}

async function getMeta(database: SQLiteDatabase, key: string): Promise<string | null> {
  const row = await database.getFirstAsync<{ value: string }>(
    "SELECT value FROM meta WHERE key = ?",
    [key]
  );
  return row?.value ?? null;
}

async function setMeta(
  executor: SQLiteDatabase,
  key: string,
  value: string
): Promise<void> {
  await executor.runAsync(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [key, value]
  );
}

async function initialize(): Promise<StorageInitResult> {
  const migratedFlag = await AsyncStorage.getItem(SQLITE_MIGRATED_KEY);

  let database: SQLiteDatabase | null = null;
  let openError: string | null = null;
  try {
    database = await openDatabase();
  } catch (error) {
    openError = error instanceof Error ? error.message : String(error);
  }

  if (migratedFlag === "1") {
    if (!database) {
      throw new Error(
        `Los datos ya están migrados a SQLite pero no se pudo abrir la base de datos${openError ? `: ${openError}` : ""}. No se ha vuelto al almacenamiento antiguo para no perder registros.`
      );
    }
    const metaMigrated = await getMeta(database, META_MIGRATED);
    if (metaMigrated !== "1") {
      throw new Error(
        "La marca de migración a SQLite existe pero la base de datos no contiene la migración. No se ha vuelto al almacenamiento antiguo para no perder registros."
      );
    }
    db = database;
    const fatalError = await recoverLopdJournal();
    return {
      mode: "sqlite",
      migratedNow: false,
      migrationError: null,
      quarantinedCount: 0,
      fatalError,
    };
  }

  if (!database) {
    const fatalError = await recoverLopdJournalFallback();
    return {
      mode: "asyncstorage",
      migratedNow: false,
      migrationError:
        openError ??
        "SQLite no está disponible en este entorno; se sigue usando el almacenamiento anterior.",
      quarantinedCount: 0,
      fatalError,
    };
  }

  // La base de datos ya contiene una migración verificada pero la
  // marca en AsyncStorage no llegó a guardarse (muerte del proceso
  // entre el commit y la marca): se repara la marca y se usa
  // SQLite. Nunca se recopia desde AsyncStorage, que ya es obsoleto.
  const metaMigrated = await getMeta(database, META_MIGRATED);
  if (metaMigrated === "1") {
    db = database;
    try {
      await AsyncStorage.setItem(SQLITE_MIGRATED_KEY, "1");
    } catch (error) {
      console.error("No se pudo reparar la marca de migración SQLite:", error);
    }
    const fatalError = await recoverLopdJournal();
    return {
      mode: "sqlite",
      migratedNow: false,
      migrationError: null,
      quarantinedCount: 0,
      fatalError,
    };
  }

  if (migrationBlockedThisBoot) {
    // Una migración previa (ids opacos) falló en este arranque: no
    // se migra a SQLite hasta que aquella se complete. La base de
    // datos aún no contiene datos, así que el fallback es seguro.
    const fatalError = await recoverLopdJournalFallback();
    return {
      mode: "asyncstorage",
      migratedNow: false,
      migrationError: null,
      quarantinedCount: 0,
      fatalError,
    };
  }

  try {
    const quarantinedCount = await migrateFromAsyncStorage(database);
    db = database;
    try {
      await AsyncStorage.setItem(SQLITE_MIGRATED_KEY, "1");
    } catch (error) {
      // La migración está confirmada en la propia base de datos
      // (meta); la marca se repara en el próximo arranque.
      console.error("No se pudo guardar la marca de migración SQLite:", error);
    }
    const fatalError = await recoverLopdJournal();
    return {
      mode: "sqlite",
      migratedNow: true,
      migrationError: null,
      quarantinedCount,
      fatalError,
    };
  } catch (error) {
    // Migración abortada: la transacción se revirtió, AsyncStorage
    // queda intacto y se reintenta en el próximo arranque.
    console.error("[LPD][SQLITE] Migración abortada:", error);
    const fatalError = await recoverLopdJournalFallback();
    return {
      mode: "asyncstorage",
      migratedNow: false,
      migrationError:
        error instanceof Error ? error.message : String(error),
      quarantinedCount: 0,
      fatalError,
    };
  }
}

/**
 * Migración transaccional desde AsyncStorage. Lee las claves
 * viejas sin modificarlas, inserta en una única transacción
 * exclusiva y verifica conteos y checksum por tabla antes de
 * marcar migrado dentro de la misma transacción. Los registros
 * inválidos van a cuarentena sin bloquear al resto. El ciphertext
 * LOPD se copia tal cual, sin descifrar.
 */
async function migrateFromAsyncStorage(
  database: SQLiteDatabase
): Promise<number> {
  const [platesRaw, parkingRaw, homeRaw] = await Promise.all([
    AsyncStorage.getItem(PLATES_KEY),
    AsyncStorage.getItem(PARKING_OK_KEY),
    AsyncStorage.getItem(HOME_KEY),
  ]);

  const platesPlan = planCollectionMigration<LicensePlateEntry>(
    platesRaw === null ? [] : JSON.parse(platesRaw),
    validatePlateEntry,
    "matrículas"
  );
  const parkingPlan = planCollectionMigration<RawParkingOkEntry>(
    parkingRaw === null ? [] : JSON.parse(parkingRaw),
    validateParkingOkEntry,
    "Parking OK"
  );

  let homeState: RawHomeState = { encrypted: false, entries: [] };
  let homeQuarantined: QuarantinedRecord[] = [];
  let homeSourceCount = 0;
  if (homeRaw !== null) {
    const parsedHome = parseStoredHomeValue(homeRaw);
    if (parsedHome.encrypted) {
      // Payload cifrado: se migra tal cual, sin descifrar ni contar
      // domicilios individuales.
      homeState = parsedHome;
      homeSourceCount = 1;
    } else {
      const homePlan = planHomeMigration(parsedHome.entries);
      homeState = { encrypted: false, entries: homePlan.valid };
      homeQuarantined = homePlan.quarantined;
      homeSourceCount = homePlan.sourceCount;
    }
  }

  const quarantined: { source: string; record: QuarantinedRecord }[] = [
    ...platesPlan.quarantined.map((record) => ({ source: "plates", record })),
    ...parkingPlan.quarantined.map((record) => ({
      source: "parking_ok",
      record,
    })),
    ...homeQuarantined.map((record) => ({
      source: "home_locations",
      record,
    })),
  ];

  const expectedChecksums = {
    plates: checksumEntries(platesPlan.valid),
    parking_ok: checksumEntries(parkingPlan.valid),
    home_locations: homeState.encrypted
      ? checksumEntries([homeState.payload])
      : checksumEntries(homeState.entries),
  };

  await database.withExclusiveTransactionAsync(async (txn) => {
    await txn.execAsync(
      "DELETE FROM plates; DELETE FROM parking_ok; DELETE FROM home_locations; DELETE FROM quarantine;"
    );

    for (let i = 0; i < platesPlan.valid.length; i++) {
      const entry = platesPlan.valid[i];
      const columns = plateRowColumns(entry);
      await txn.runAsync(
        `INSERT INTO plates (id, license_plate, timestamp, parking_location, latitude, longitude, position, entry_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          entry.id,
          columns.licensePlate,
          columns.timestamp,
          columns.parkingLocation,
          columns.latitude,
          columns.longitude,
          (i + 1) * POSITION_SPACING,
          JSON.stringify(entry),
        ]
      );
    }

    for (let i = 0; i < parkingPlan.valid.length; i++) {
      const entry = parkingPlan.valid[i];
      const columns = parkingOkRowColumns(entry);
      await txn.runAsync(
        `INSERT INTO parking_ok (id, license_plate, timestamp, latitude, longitude, position, entry_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          entry.id,
          columns.licensePlate,
          columns.timestamp,
          columns.latitude,
          columns.longitude,
          (i + 1) * POSITION_SPACING,
          JSON.stringify(entry),
        ]
      );
    }

    await writeHomeState(txn, homeState, null);

    const now = Date.now();
    for (const { source, record } of quarantined) {
      await txn.runAsync(
        "INSERT INTO quarantine (source, raw_json, reason, created_at) VALUES (?, ?, ?, ?)",
        [source, record.rawJson, record.reason, now]
      );
    }

    // Verificación antes de marcar migrado: conteos y checksum
    // leídos de vuelta dentro de la misma transacción.
    const platesBackRows = (await readCollectionRows(txn, "plates")).rows;
    const parkingBackRows = (await readCollectionRows(txn, "parking_ok")).rows;
    const platesBack = {
      entries: platesBackRows.map((row) => JSON.parse(row.entryJson) as unknown),
    };
    const parkingBack = {
      entries: parkingBackRows.map((row) => JSON.parse(row.entryJson) as unknown),
    };
    const homeBack = await readHomeState(txn);

    const verify = (
      label: string,
      actualCount: number,
      expectedCount: number,
      actualChecksum: string,
      expectedChecksum: string
    ) => {
      if (actualCount !== expectedCount || actualChecksum !== expectedChecksum) {
        throw new Error(
          `Verificación de migración fallida en ${label}: ${actualCount}/${expectedCount} registros, checksum ${actualChecksum}/${expectedChecksum}. Migración abortada sin tocar el almacenamiento anterior.`
        );
      }
    };

    verify(
      "matrículas",
      platesBack.entries.length,
      platesPlan.valid.length,
      checksumEntries(platesBack.entries),
      expectedChecksums.plates
    );
    verify(
      "Parking OK",
      parkingBack.entries.length,
      parkingPlan.valid.length,
      checksumEntries(parkingBack.entries),
      expectedChecksums.parking_ok
    );
    verify(
      "domicilios",
      homeBack.encrypted ? 1 : homeBack.entries.length,
      homeState.encrypted ? 1 : homeState.entries.length,
      homeBack.encrypted
        ? checksumEntries([homeBack.payload])
        : checksumEntries(homeBack.entries),
      expectedChecksums.home_locations
    );

    await setMeta(txn, META_MIGRATED, "1");
    await setMeta(txn, "sqlite_migrated_at", String(Date.now()));
    await setMeta(
      txn,
      "sqlite_migration_counts",
      JSON.stringify({
        plates: platesPlan.sourceCount,
        parkingOk: parkingPlan.sourceCount,
        homes: homeSourceCount,
        quarantined: quarantined.length,
      })
    );
    await setMeta(
      txn,
      "sqlite_migration_checksums",
      JSON.stringify(expectedChecksums)
    );
    await setMeta(txn, META_QUARANTINE_REPORTED, "0");
  });

  return quarantined.length;
}

// ---------------------------------------------------------------------------
// Lecturas internas (ensure ya hecho; sin encolar)
// ---------------------------------------------------------------------------

type CollectionTable = "plates" | "parking_ok";

type StoredRow = {
  id: string;
  position: number;
  entryJson: string;
  // Registro ya parseado y validado, cuando readRawCollection lo
  // ha leído. Permite a diffEntries saltarse el JSON.stringify de
  // las filas que llegan por referencia sin tocar (ver
  // lib/sqlite-core.ts).
  entry?: unknown;
};

async function readCollectionRows(
  executor: SQLiteDatabase,
  table: CollectionTable
): Promise<{ rows: StoredRow[] }> {
  const rawRows = await executor.getAllAsync<{
    id: string;
    position: number;
    entry_json: string;
  }>(`SELECT id, position, entry_json FROM ${table} ORDER BY position ASC`);
  const rows = rawRows.map((row) => ({
    id: row.id,
    position: row.position,
    entryJson: row.entry_json,
  }));
  // Sin JSON.parse aquí: readRawCollection parsea cada fila una
  // sola vez para validarla. Antes esta función parseaba las
  // 8.751 filas y readRawCollection las volvía a parsear, así que
  // cada lectura completa (arranque y cada escritura, que relee
  // todo) pagaba el doble de parseo.
  return { rows };
}

/**
 * Lee una colección validando fila a fila. Una fila corrupta no
 * bloquea la colección entera: se aparta a cuarentena (en la misma
 * operación si ya estamos dentro del mutex, o encolada si es una
 * lectura pública) y el resto se devuelve con normalidad.
 */
async function readRawCollection<T extends { id: string }>(
  table: CollectionTable,
  validate: (value: unknown) => { ok: true; entry: T } | { ok: false; reason: string },
  quarantineInline: boolean
): Promise<{ entries: T[]; rows: StoredRow[] }> {
  const { rows } = await readCollectionRows(db!, table);
  const entries: T[] = [];
  const validRows: StoredRow[] = [];
  const invalid: { row: StoredRow; reason: string }[] = [];

  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.entryJson);
    } catch {
      invalid.push({ row, reason: "JSON almacenado corrupto" });
      continue;
    }
    const result = validate(parsed);
    if (!result.ok) {
      invalid.push({ row, reason: result.reason });
      continue;
    }
    entries.push(result.entry);
    validRows.push({ ...row, entry: result.entry });
  }

  if (invalid.length > 0) {
    const move = async () => {
      await db!.withExclusiveTransactionAsync(async (txn) => {
        for (const { row, reason } of invalid) {
          // Solo se aparta si la fila sigue siendo exactamente la
          // corrupta que se leyó (otra escritura pudo corregirla).
          const deleted = await txn.runAsync(
            `DELETE FROM ${table} WHERE id = ? AND entry_json = ?`,
            [row.id, row.entryJson]
          );
          if (deleted.changes > 0) {
            await txn.runAsync(
              "INSERT INTO quarantine (source, raw_json, reason, created_at) VALUES (?, ?, ?, ?)",
              [table, row.entryJson, reason, Date.now()]
            );
          }
        }
      });
    };
    if (quarantineInline) {
      await move();
    } else {
      void enqueueStorageWrite(move).catch((error) => {
        console.error("No se pudo apartar un registro corrupto:", error);
      });
    }
  }

  return { entries, rows: validRows };
}

async function readHomeState(
  executor: SQLiteDatabase
): Promise<RawHomeState> {
  const rows = await executor.getAllAsync<{
    license_plate: string | null;
    parking_ok_entry_id: string | null;
    encrypted_payload: string | null;
  }>(
    "SELECT license_plate, parking_ok_entry_id, encrypted_payload FROM home_locations ORDER BY position ASC"
  );

  const payloadRow = rows.find((row) => row.encrypted_payload !== null);
  if (payloadRow) {
    return { encrypted: true, payload: payloadRow.encrypted_payload! };
  }

  return {
    encrypted: false,
    entries: rows
      .filter(
        (row) => row.license_plate !== null && row.parking_ok_entry_id !== null
      )
      .map((row) => ({
        licensePlate: row.license_plate!,
        parkingOkEntryId: row.parking_ok_entry_id!,
      })),
  };
}

async function readRawPlatesInternal(
  quarantineInline: boolean
): Promise<{ entries: LicensePlateEntry[]; rows: StoredRow[] | null }> {
  if (!db) {
    const raw = await AsyncStorage.getItem(PLATES_KEY);
    if (raw === null) {
      return { entries: [], rows: null };
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error(
        "Los datos almacenados en disco no tienen un formato de array válido."
      );
    }
    return { entries: parsed as LicensePlateEntry[], rows: null };
  }
  const { entries, rows } = await readRawCollection(
    "plates",
    validatePlateEntry,
    quarantineInline
  );
  return { entries, rows };
}

async function readRawParkingOkInternal(
  quarantineInline: boolean
): Promise<{ entries: RawParkingOkEntry[]; rows: StoredRow[] | null }> {
  if (!db) {
    const raw = await AsyncStorage.getItem(PARKING_OK_KEY);
    if (raw === null) {
      return { entries: [], rows: null };
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error(
        "Los datos almacenados de Parking OK no tienen un formato válido."
      );
    }
    return { entries: parsed as RawParkingOkEntry[], rows: null };
  }
  const { entries, rows } = await readRawCollection(
    "parking_ok",
    validateParkingOkEntry,
    quarantineInline
  );
  return { entries, rows };
}

async function readRawHomeStateInternal(): Promise<RawHomeState> {
  if (!db) {
    const raw = await AsyncStorage.getItem(HOME_KEY);
    if (raw === null) {
      return { encrypted: false, entries: [] };
    }
    return parseStoredHomeValue(raw);
  }
  return readHomeState(db);
}

// ---------------------------------------------------------------------------
// Escrituras internas (dentro del mutex)
// ---------------------------------------------------------------------------

async function applyPlatesDiff(
  txn: SQLiteDatabase,
  currentRows: StoredRow[],
  next: LicensePlateEntry[]
): Promise<void> {
  const diff = diffEntries(currentRows, next);
  for (const id of diff.deleteIds) {
    await txn.runAsync("DELETE FROM plates WHERE id = ?", [id]);
  }
  for (const { entry, position } of diff.upserts) {
    const columns = plateRowColumns(entry);
    await txn.runAsync(
      `INSERT INTO plates (id, license_plate, timestamp, parking_location, latitude, longitude, position, entry_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         license_plate = excluded.license_plate,
         timestamp = excluded.timestamp,
         parking_location = excluded.parking_location,
         latitude = excluded.latitude,
         longitude = excluded.longitude,
         position = excluded.position,
         entry_json = excluded.entry_json`,
      [
        entry.id,
        columns.licensePlate,
        columns.timestamp,
        columns.parkingLocation,
        columns.latitude,
        columns.longitude,
        position,
        JSON.stringify(entry),
      ]
    );
  }
}

async function applyParkingOkDiff(
  txn: SQLiteDatabase,
  currentRows: StoredRow[],
  next: RawParkingOkEntry[]
): Promise<void> {
  const diff = diffEntries(currentRows, next);
  for (const id of diff.deleteIds) {
    await txn.runAsync("DELETE FROM parking_ok WHERE id = ?", [id]);
  }
  for (const { entry, position } of diff.upserts) {
    const columns = parkingOkRowColumns(entry);
    await txn.runAsync(
      `INSERT INTO parking_ok (id, license_plate, timestamp, latitude, longitude, position, entry_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         license_plate = excluded.license_plate,
         timestamp = excluded.timestamp,
         latitude = excluded.latitude,
         longitude = excluded.longitude,
         position = excluded.position,
         entry_json = excluded.entry_json`,
      [
        entry.id,
        columns.licensePlate,
        columns.timestamp,
        columns.latitude,
        columns.longitude,
        position,
        JSON.stringify(entry),
      ]
    );
  }
}

/**
 * Escribe el estado de domicilios. En plano se hace diff por
 * matrícula (solo filas afectadas); el payload cifrado es una
 * única fila. `current` permite el diff; null fuerza reescritura
 * completa (migración).
 */
async function writeHomeState(
  txn: SQLiteDatabase,
  next: RawHomeState,
  current: RawHomeState | null
): Promise<void> {
  if (next.encrypted || !current || current.encrypted) {
    await txn.execAsync("DELETE FROM home_locations");
    if (next.encrypted) {
      await txn.runAsync(
        "INSERT INTO home_locations (license_plate, parking_ok_entry_id, encrypted_payload, position) VALUES (NULL, NULL, ?, ?)",
        [next.payload, POSITION_SPACING]
      );
    } else {
      for (let i = 0; i < next.entries.length; i++) {
        const entry = next.entries[i];
        await txn.runAsync(
          "INSERT INTO home_locations (license_plate, parking_ok_entry_id, encrypted_payload, position) VALUES (?, ?, NULL, ?)",
          [entry.licensePlate, entry.parkingOkEntryId, (i + 1) * POSITION_SPACING]
        );
      }
    }
    return;
  }

  const currentRows = await txn.getAllAsync<{
    license_plate: string;
    parking_ok_entry_id: string;
    position: number;
  }>(
    "SELECT license_plate, parking_ok_entry_id, position FROM home_locations WHERE encrypted_payload IS NULL ORDER BY position ASC"
  );
  const positions = planPositions(
    currentRows.map((row) => ({
      id: row.license_plate,
      position: row.position,
    })),
    next.entries.map((entry) => entry.licensePlate)
  );
  const currentByPlate = new Map(
    currentRows.map((row) => [row.license_plate, row])
  );
  const nextPlates = new Set(next.entries.map((entry) => entry.licensePlate));

  for (const row of currentRows) {
    if (!nextPlates.has(row.license_plate)) {
      await txn.runAsync(
        "DELETE FROM home_locations WHERE license_plate = ? AND encrypted_payload IS NULL",
        [row.license_plate]
      );
    }
  }
  for (const entry of next.entries) {
    const position = positions.get(entry.licensePlate)!;
    const stored = currentByPlate.get(entry.licensePlate);
    if (!stored) {
      await txn.runAsync(
        "INSERT INTO home_locations (license_plate, parking_ok_entry_id, encrypted_payload, position) VALUES (?, ?, NULL, ?)",
        [entry.licensePlate, entry.parkingOkEntryId, position]
      );
    } else if (
      stored.parking_ok_entry_id !== entry.parkingOkEntryId ||
      stored.position !== position
    ) {
      await txn.runAsync(
        "UPDATE home_locations SET parking_ok_entry_id = ?, position = ? WHERE license_plate = ? AND encrypted_payload IS NULL",
        [entry.parkingOkEntryId, position, entry.licensePlate]
      );
    }
  }
}

// ---------------------------------------------------------------------------
// API pública de la capa de datos
// ---------------------------------------------------------------------------

export async function loadRawPlates(): Promise<LicensePlateEntry[]> {
  await ensureStorageReady();
  const { entries } = await readRawPlatesInternal(false);
  return entries;
}

export async function loadRawParkingOk(): Promise<RawParkingOkEntry[]> {
  await ensureStorageReady();
  const { entries } = await readRawParkingOkInternal(false);
  return entries;
}

export async function loadRawHomeState(): Promise<RawHomeState> {
  await ensureStorageReady();
  return readRawHomeStateInternal();
}

/**
 * Marca durable del último cambio de Parking OK. En SQLite vive en
 * meta (misma transacción que los datos) y se refleja en la clave
 * histórica de AsyncStorage; se devuelve el máximo de ambas.
 */
export async function loadParkingOkChangeVersionRaw(): Promise<number> {
  await ensureStorageReady();
  let version = 0;
  try {
    const stored = await AsyncStorage.getItem(PARKING_OK_CHANGE_VERSION_KEY);
    const parsed = stored ? Number(stored) : 0;
    if (Number.isFinite(parsed) && parsed > 0) {
      version = parsed;
    }
  } catch {
    // Sin marca legible se trata como "sin cambios conocidos".
  }
  if (db) {
    const metaValue = await getMeta(db, META_CHANGE_VERSION);
    const parsed = metaValue ? Number(metaValue) : 0;
    if (Number.isFinite(parsed) && parsed > version) {
      version = parsed;
    }
  }
  return version;
}

export type PlatesMutation<T> = {
  next: LicensePlateEntry[];
  result: T;
};

/**
 * Lee-modifica-escribe matrículas bajo el mutex global. El mutador
 * recibe el estado almacenado autoritativo (con ciphertext si LOPD
 * está activo) y devuelve el nuevo estado completo; la capa aplica
 * solo el diff de filas en una transacción. Si el mutador lanza,
 * no se escribe nada.
 */
export function mutateRawPlates<T>(
  mutator: (
    current: LicensePlateEntry[]
  ) => PlatesMutation<T> | Promise<PlatesMutation<T>>
): Promise<T> {
  return enqueueStorageWrite(async () => {
    await ensureStorageReady();
    const { entries: current, rows } = await readRawPlatesInternal(true);
    const { next, result } = await mutator(current);
    if (!db) {
      await AsyncStorage.setItem(PLATES_KEY, JSON.stringify(next));
      return result;
    }
    await db.withExclusiveTransactionAsync(async (txn) => {
      await applyPlatesDiff(txn, rows ?? [], next);
    });
    return result;
  });
}

export type ParkingOkMutation<T> = {
  nextParkingOk: RawParkingOkEntry[];
  /** Nuevo estado de domicilios si la cascada lo modifica. */
  nextHomes?: RawHomeState;
  /** Sin cambios: no escribir ni actualizar la marca de cambio. */
  skipWrite?: boolean;
  /** false en la migración LOPD, que no es un cambio de datos. */
  bumpChangeVersion?: boolean;
  result: T;
};

/**
 * Lee-modifica-escribe Parking OK (y domicilios en cascada, si el
 * mutador los devuelve) en una única transacción bajo el mutex:
 * nunca quedan domicilios huérfanos por una escritura a medias.
 * Actualiza la marca durable de cambio en la misma transacción.
 * Devuelve también la marca escrita.
 */
export function mutateRawParkingOk<T>(
  mutator: (
    currentParkingOk: RawParkingOkEntry[],
    currentHomes: RawHomeState
  ) => ParkingOkMutation<T> | Promise<ParkingOkMutation<T>>
): Promise<{ result: T; changeVersion: number }> {
  return enqueueStorageWrite(async () => {
    await ensureStorageReady();
    const { entries: currentParkingOk, rows } =
      await readRawParkingOkInternal(true);
    const currentHomes = await readRawHomeStateInternal();
    const mutation = await mutator(currentParkingOk, currentHomes);
    const { nextParkingOk, nextHomes, result } = mutation;
    if (mutation.skipWrite) {
      return { result, changeVersion: 0 };
    }
    const changeVersion = Date.now();
    const bumpChangeVersion = mutation.bumpChangeVersion !== false;

    if (!db) {
      const pairs: [string, string][] = [
        [PARKING_OK_KEY, JSON.stringify(nextParkingOk)],
      ];
      if (bumpChangeVersion) {
        pairs.push([PARKING_OK_CHANGE_VERSION_KEY, String(changeVersion)]);
      }
      if (nextHomes) {
        pairs.push([HOME_KEY, serializeHomeState(nextHomes)]);
      }
      await AsyncStorage.multiSet(pairs);
      return { result, changeVersion };
    }

    await db.withExclusiveTransactionAsync(async (txn) => {
      await applyParkingOkDiff(txn, rows ?? [], nextParkingOk);
      if (nextHomes) {
        await writeHomeState(txn, nextHomes, currentHomes);
      }
      if (bumpChangeVersion) {
        await setMeta(txn, META_CHANGE_VERSION, String(changeVersion));
      }
    });
    // Reflejo en la clave histórica (best effort: la marca
    // autoritativa ya está en meta dentro de la transacción).
    try {
      if (bumpChangeVersion) {
        await AsyncStorage.setItem(
          PARKING_OK_CHANGE_VERSION_KEY,
          String(changeVersion)
        );
      }
    } catch (error) {
      console.error("No se pudo reflejar la marca de Parking OK:", error);
    }
    return { result, changeVersion };
  });
}

export type HomesMutation<T> = {
  next: RawHomeState;
  result: T;
};

/** Lee-modifica-escribe domicilios bajo el mutex global. */
export function mutateRawHomes<T>(
  mutator: (
    current: RawHomeState
  ) => HomesMutation<T> | Promise<HomesMutation<T>>
): Promise<T> {
  return enqueueStorageWrite(async () => {
    await ensureStorageReady();
    const current = await readRawHomeStateInternal();
    const { next, result } = await mutator(current);
    if (!db) {
      await AsyncStorage.setItem(HOME_KEY, serializeHomeState(next));
      return result;
    }
    await db.withExclusiveTransactionAsync(async (txn) => {
      await writeHomeState(txn, next, current);
    });
    return result;
  });
}

export async function getPlatesDiagnosticsRaw(): Promise<{
  count: number;
  sizeBytes: number;
}> {
  await ensureStorageReady();
  if (!db) {
    const raw = await AsyncStorage.getItem(PLATES_KEY);
    if (!raw) {
      return { count: 0, sizeBytes: 0 };
    }
    let count = 0;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        count = parsed.length;
      }
    } catch {
      // Diagnóstico: un blob ilegible cuenta como 0, como antes.
    }
    return { count, sizeBytes: new Blob([raw]).size };
  }
  const row = await db.getFirstAsync<{ count: number; size: number | null }>(
    "SELECT COUNT(*) AS count, SUM(LENGTH(entry_json)) AS size FROM plates"
  );
  return { count: row?.count ?? 0, sizeBytes: row?.size ?? 0 };
}

/**
 * Número de registros en cuarentena aún no informados al usuario.
 * Al leerlo quedan marcados como informados.
 */
export function consumeQuarantineNotice(): Promise<number> {
  return enqueueStorageWrite(async () => {
    await ensureStorageReady();
    if (!db) {
      return 0;
    }
    const row = await db.getFirstAsync<{ count: number }>(
      "SELECT COUNT(*) AS count FROM quarantine"
    );
    const total = row?.count ?? 0;
    const reportedRaw = await getMeta(db, META_QUARANTINE_REPORTED);
    const reported = reportedRaw ? Number(reportedRaw) : 0;
    if (!Number.isFinite(reported) || total <= reported) {
      return 0;
    }
    await db.withExclusiveTransactionAsync(async (txn) => {
      await setMeta(txn, META_QUARANTINE_REPORTED, String(total));
    });
    return total - reported;
  });
}

// ---------------------------------------------------------------------------
// Journal de migración LOPD (activar/desactivar cifrado)
// ---------------------------------------------------------------------------

export type RawCollections = {
  plates: LicensePlateEntry[];
  parkingOk: RawParkingOkEntry[];
  homes: RawHomeState;
};

/**
 * Transforma las tres colecciones (cifrar o descifrar) de forma
 * reanudable:
 * 1. Se escribe el journal en fase "prepared" (commit propio).
 * 2. La transformación se aplica en una única transacción que deja
 *    el journal en fase "applied".
 * 3. El llamador fija el indicador LOPD en SecureStore y llama a
 *    clearLopdJournal().
 * Si el proceso muere en 1, nada cambió y el journal se descarta al
 * arrancar. Si muere entre 2 y 3, al arrancar se fija el indicador
 * al objetivo del journal. Nunca queda una mezcla sin recuperar.
 * Si la transformación lanza, no se escribe nada y el journal se
 * limpia antes de propagar el error.
 */
export function runLopdTransform(
  targetEncrypted: boolean,
  transform: (current: RawCollections) => RawCollections
): Promise<void> {
  return enqueueStorageWrite(async () => {
    await ensureStorageReady();

    if (!db) {
      await AsyncStorage.setItem(
        LOPD_JOURNAL_KEY,
        JSON.stringify({ target: targetEncrypted, phase: "prepared" })
      );
      try {
        const current: RawCollections = {
          plates: (await readRawPlatesInternal(true)).entries,
          parkingOk: (await readRawParkingOkInternal(true)).entries,
          homes: await readRawHomeStateInternal(),
        };
        const next = transform(current);
        await AsyncStorage.multiSet([
          [PLATES_KEY, JSON.stringify(next.plates)],
          [PARKING_OK_KEY, JSON.stringify(next.parkingOk)],
          [HOME_KEY, serializeHomeState(next.homes)],
          [
            LOPD_JOURNAL_KEY,
            JSON.stringify({ target: targetEncrypted, phase: "applied" }),
          ],
        ]);
      } catch (error) {
        try {
          await AsyncStorage.removeItem(LOPD_JOURNAL_KEY);
        } catch {
          // Queda en "prepared": se descarta al próximo arranque.
        }
        throw error;
      }
      return;
    }

    await db.withExclusiveTransactionAsync(async (txn) => {
      await txn.runAsync(
        "INSERT INTO lopd_journal (id, target_encrypted, phase, created_at) VALUES (1, ?, 'prepared', ?) ON CONFLICT(id) DO UPDATE SET target_encrypted = excluded.target_encrypted, phase = 'prepared', created_at = excluded.created_at",
        [targetEncrypted ? 1 : 0, Date.now()]
      );
    });

    try {
      const platesRead = await readRawPlatesInternal(true);
      const parkingRead = await readRawParkingOkInternal(true);
      const current: RawCollections = {
        plates: platesRead.entries,
        parkingOk: parkingRead.entries,
        homes: await readRawHomeStateInternal(),
      };
      const next = transform(current);
      await db.withExclusiveTransactionAsync(async (txn) => {
        await applyPlatesDiff(txn, platesRead.rows ?? [], next.plates);
        await applyParkingOkDiff(txn, parkingRead.rows ?? [], next.parkingOk);
        await writeHomeState(txn, next.homes, current.homes);
        await txn.runAsync(
          "UPDATE lopd_journal SET phase = 'applied' WHERE id = 1"
        );
      });
    } catch (error) {
      try {
        await db.withExclusiveTransactionAsync(async (txn) => {
          await txn.execAsync("DELETE FROM lopd_journal");
        });
      } catch {
        // Queda en "prepared": se descarta al próximo arranque.
      }
      throw error;
    }
  });
}

/** Cierra el journal tras fijar el indicador LOPD. */
export function clearLopdJournal(): Promise<void> {
  return enqueueStorageWrite(async () => {
    await ensureStorageReady();
    if (!db) {
      await AsyncStorage.removeItem(LOPD_JOURNAL_KEY);
      return;
    }
    await db.withExclusiveTransactionAsync(async (txn) => {
      await txn.execAsync("DELETE FROM lopd_journal");
    });
  });
}

async function recoverLopdJournal(): Promise<string | null> {
  if (!db) {
    return null;
  }
  const row = await db.getFirstAsync<{
    target_encrypted: number;
    phase: string;
  }>("SELECT target_encrypted, phase FROM lopd_journal WHERE id = 1");
  if (!row) {
    return null;
  }
  if (row.phase !== "applied") {
    // La transformación no llegó a aplicarse: datos e indicador
    // siguen en el estado anterior.
    await db.withExclusiveTransactionAsync(async (txn) => {
      await txn.execAsync("DELETE FROM lopd_journal");
    });
    return null;
  }
  // Transformación aplicada pero el indicador pudo no fijarse.
  if (!lopdFlagSetter) {
    return "Queda una migración de cifrado LOPD por cerrar. Reinicia la aplicación para completarla.";
  }
  try {
    await lopdFlagSetter(row.target_encrypted === 1);
    await db.withExclusiveTransactionAsync(async (txn) => {
      await txn.execAsync("DELETE FROM lopd_journal");
    });
    return null;
  } catch (error) {
    console.error("No se pudo cerrar el journal LOPD:", error);
    return "No se pudo completar el cambio de cifrado LOPD. Conserva tu contraseña maestra y reinicia la aplicación para reintentarlo.";
  }
}

async function recoverLopdJournalFallback(): Promise<string | null> {
  let raw: string | null;
  try {
    raw = await AsyncStorage.getItem(LOPD_JOURNAL_KEY);
  } catch {
    return null;
  }
  if (!raw) {
    return null;
  }
  let journal: { target?: unknown; phase?: unknown };
  try {
    journal = JSON.parse(raw) as { target?: unknown; phase?: unknown };
  } catch {
    return null;
  }
  if (journal.phase !== "applied") {
    try {
      await AsyncStorage.removeItem(LOPD_JOURNAL_KEY);
    } catch {
      // Se reintenta en el próximo arranque.
    }
    return null;
  }
  if (!lopdFlagSetter) {
    return "Queda una migración de cifrado LOPD por cerrar. Reinicia la aplicación para completarla.";
  }
  try {
    await lopdFlagSetter(journal.target === true);
    await AsyncStorage.removeItem(LOPD_JOURNAL_KEY);
    return null;
  } catch (error) {
    console.error("No se pudo cerrar el journal LOPD:", error);
    return "No se pudo completar el cambio de cifrado LOPD. Conserva tu contraseña maestra y reinicia la aplicación para reintentarlo.";
  }
}
