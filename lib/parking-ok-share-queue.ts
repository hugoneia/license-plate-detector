import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system/legacy";
import {
  assertCsvSizeWithinLimit,
  isCsvLimitOrTimeoutError,
  readCsvTextWithLimit,
} from "./csv-size-limit";

/**
 * CSV de Parking OK compartido por intent: UN SOLO HUECO.
 *
 * Simplificación definitiva (2026-12-12). Las capas anteriores
 * (cola persistente multi-entrada + recuperación en primer plano +
 * diálogos FIFO imperativo) preservaban cada duplicado que el
 * intent nativo re-emitía en caliente: el diálogo "CSV recibido"
 * salía dos veces y, al importar ambas copias, la segunda fallaba
 * (fichero ya borrado / importación ocupada) y aparecía un tercer
 * diálogo "No se pudo importar el CSV" con Reintentar/Descartar.
 * La versión base colapsaba todo eso porque solo había un hueco.
 *
 * Ahora hay exactamente un registro persistido:
 *
 *   { pending: {id, uri, name, state, createdAt} | null,
 *     lastResolvedId: string | null, lastResolvedAt: number }
 *
 * - `id` es la huella del CONTENIDO (tamaño + hash), sin el nombre:
 *   la misma emisión con nombre distinto o nulo, o con otra URI,
 *   es el mismo CSV. (Antes el nombre iba en la huella y una
 *   re-emisión con nombre distinto/nulo se colaba como CSV nuevo.)
 * - offer(): si el id coincide con el pendiente o con el último
 *   resuelto (TTL 5 min), la copia nueva se borra y se devuelve el
 *   existente: no hay segundo diálogo posible. Si hay OTRO CSV
 *   pendiente mostrándose/importando, el nuevo no se encola (se
 *   pierde el multi-CSV, como en la versión base) y se avisa con
 *   un toast de "ya hay una importación en curso".
 * - resolve()/claimImport() son idempotentes: resolver dos veces,
 *   reclamar un id ya resuelto o un fichero que ya no existe cierra
 *   en silencio, sin diálogo de reintento.
 * - El diálogo se renderiza desde este estado (ver app/_layout.tsx),
 *   no con showDialog imperativo: un remount lo vuelve a pintar una
 *   sola vez y no puede apilar copias.
 */

const SHARE_SLOT_KEY = "parking_ok_shared_csv_slot";
// Claves de las versiones con cola multi-entrada y tumbas: se migran
// al hueco único en la primera lectura y se borran.
const LEGACY_QUEUE_KEY = "parking_ok_shared_csv_queue";
const LEGACY_RESOLVED_KEYS_KEY = "parking_ok_shared_csv_resolved_keys";
const RESOLVED_TTL_MS = 5 * 60_000;

export type ParkingOkShareState = "pending" | "importing" | "error";

export type PendingParkingOkShare = {
  // Huella del contenido (tamaño + hash), sin nombre.
  id: string;
  uri: string;
  name: string;
  state: ParkingOkShareState;
  createdAt: number;
};

type ShareSlot = {
  pending: PendingParkingOkShare | null;
  lastResolvedId: string | null;
  lastResolvedAt: number;
};

const EMPTY_SLOT: ShareSlot = {
  pending: null,
  lastResolvedId: null,
  lastResolvedAt: 0,
};

/** Hash corto para logs: primeros 8 caracteres hex de la huella. */
export function shareLogId(id: string | null | undefined): string {
  if (!id) return "-";
  const hash = id.split("|")[1] ?? id;
  return hash.slice(0, 8);
}

// Distingue instancias JS (remount/recreación) en los logs.
export const shareInstanceTag = Math.random().toString(36).slice(2, 6);

function logShare(
  decision: string,
  id: string | null | undefined,
  src: string
): void {
  console.log(
    `[LPD][SHARE] id=${shareLogId(id)} inst=${shareInstanceTag} src=${src} decision=${decision}`
  );
}

/**
 * Huella del contenido para identificar un CSV compartido.
 * FNV-1a sobre el texto: no es uso criptográfico, solo distinguir
 * "el mismo CSV otra vez" de "otro CSV distinto". Sin el nombre:
 * la misma emisión puede llegar con nombre distinto o nulo.
 */
export function parkingOkShareContentId(csvText: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < csvText.length; index += 1) {
    hash ^= csvText.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${csvText.length}|${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

/**
 * Huella de un fichero ya copiado a local. Si no se puede leer, el
 * error se propaga (visible para el usuario): encolar a ciegas sin
 * huella es lo que permitía que cada re-emisión pareciera un CSV
 * nuevo y se duplicara el diálogo.
 */
async function contentIdForFile(uri: string): Promise<string> {
  const info = await FileSystem.getInfoAsync(uri);
  if (!info.exists) {
    throw new Error("El CSV compartido ya no está disponible.");
  }
  const csvText = await readCsvTextWithLimit(uri);
  return parkingOkShareContentId(csvText);
}

// Mutaciones del hueco serializadas: ofrecer un CSV mientras se
// resuelve el anterior no debe pisar el registro guardado.
let slotMutex = Promise.resolve();
const enqueueMutation = <T,>(fn: () => Promise<T>): Promise<T> => {
  const result = slotMutex.then(fn, fn);
  slotMutex = result.then(
    () => {},
    () => {}
  );
  return result;
};

function makeTemporaryUri(): string {
  const cacheDirectory = FileSystem.cacheDirectory;

  if (!cacheDirectory) {
    throw new Error("No está disponible el almacenamiento temporal de la aplicación.");
  }

  const suffix = Math.random().toString(36).slice(2, 10);
  return `${cacheDirectory}parking-ok-shared-${Date.now()}-${suffix}.csv`;
}

function isPendingShare(value: unknown): value is PendingParkingOkShare {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Partial<PendingParkingOkShare>;
  return (
    typeof item.id === "string" &&
    typeof item.uri === "string" &&
    typeof item.name === "string" &&
    (item.state === "pending" ||
      item.state === "importing" ||
      item.state === "error")
  );
}

async function writeSlot(slot: ShareSlot): Promise<void> {
  await AsyncStorage.setItem(SHARE_SLOT_KEY, JSON.stringify(slot));
}

/**
 * Lee el hueco. En la primera lectura migra el formato antiguo
 * (lista de cola + tumbas de resueltos): se queda la primera
 * entrada, se borran los ficheros del resto y se eliminan las
 * claves viejas. Una entrada antigua sin huella la calcula de su
 * fichero; si el fichero ya no existe, se descarta en silencio.
 */
async function readSlot(): Promise<ShareSlot> {
  const stored = await AsyncStorage.getItem(SHARE_SLOT_KEY);
  if (stored) {
    try {
      const parsed: unknown = JSON.parse(stored);
      if (typeof parsed === "object" && parsed !== null) {
        const slot = parsed as Partial<ShareSlot>;
        return {
          pending: isPendingShare(slot.pending) ? slot.pending : null,
          lastResolvedId:
            typeof slot.lastResolvedId === "string"
              ? slot.lastResolvedId
              : null,
          lastResolvedAt:
            typeof slot.lastResolvedAt === "number"
              ? slot.lastResolvedAt
              : 0,
        };
      }
    } catch {
      // Registro corrupto: se parte de hueco vacío.
    }
    return { ...EMPTY_SLOT };
  }

  const legacyQueue = await AsyncStorage.getItem(LEGACY_QUEUE_KEY);
  const legacyResolved = await AsyncStorage.getItem(
    LEGACY_RESOLVED_KEYS_KEY
  );
  if (!legacyQueue && !legacyResolved) {
    return { ...EMPTY_SLOT };
  }

  const slot: ShareSlot = { ...EMPTY_SLOT };
  try {
    const parsed: unknown = legacyQueue ? JSON.parse(legacyQueue) : [];
    const list = (Array.isArray(parsed) ? parsed : [parsed]).filter(
      (item): item is { uri: string; name: string; createdAt?: number } =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as { uri?: unknown }).uri === "string" &&
        typeof (item as { name?: unknown }).name === "string"
    );
    const [first, ...rest] = list;
    // El resto de la cola antigua se descarta con su fichero: con
    // un solo hueco no hay dónde procesarlos y conservarlos era
    // justo lo que re-mostraba diálogos duplicados.
    for (const extra of rest) {
      await removeTemporaryFile(extra.uri);
    }
    if (first) {
      try {
        slot.pending = {
          id: await contentIdForFile(first.uri),
          uri: first.uri,
          name: first.name,
          state: "pending",
          createdAt:
            typeof first.createdAt === "number"
              ? first.createdAt
              : Date.now(),
        };
      } catch {
        await removeTemporaryFile(first.uri);
      }
    }
  } catch {
    // Cola antigua ilegible: hueco vacío.
  }

  await AsyncStorage.removeItem(LEGACY_QUEUE_KEY).catch(() => {});
  await AsyncStorage.removeItem(LEGACY_RESOLVED_KEYS_KEY).catch(() => {});
  await writeSlot(slot);
  return slot;
}

async function removeTemporaryFile(uri: string): Promise<void> {
  try {
    await FileSystem.deleteAsync(uri, { idempotent: true });
  } catch (error) {
    console.warn("No se pudo eliminar el CSV temporal compartido:", error);
  }
}

export type OfferParkingOkShareResult =
  | {
      // CSV nuevo en el hueco: hay que mostrar su diálogo.
      decision: "offer";
      pending: PendingParkingOkShare;
    }
  | {
      // El mismo CSV ya está en el hueco: el diálogo ya se muestra
      // (o se está importando); la copia nueva se ha borrado.
      decision: "dedup-pending";
      pending: PendingParkingOkShare;
    }
  | {
      // El mismo CSV ya se importó/descartó hace <5 min: re-emisión
      // tardía del intent. Sin diálogo.
      decision: "dedup-resolved";
      pending: null;
    }
  | {
      // Hay OTRO CSV en el hueco: el nuevo no se encola (un solo
      // hueco, como la versión base) y su copia se ha borrado.
      decision: "busy-drop";
      pending: PendingParkingOkShare;
    };

/**
 * Ofrece un CSV compartido por intent al hueco único. Copia el
 * contenido a local antes de limpiar el Intent (la importación no
 * depende de que siga viva la URI content://), calcula su huella
 * y decide: nuevo, duplicado del pendiente, duplicado del último
 * resuelto, o descartado porque hay otro en curso.
 */
export async function offerParkingOkShare(file: {
  uri: string;
  name?: string | null;
}): Promise<OfferParkingOkShareResult> {
  if (!file.uri) {
    throw new Error("El Intent compartido no contiene una URI válida.");
  }

  const localUri = makeTemporaryUri();

  try {
    // copyAsync conserva mejor el acceso concedido por Android al
    // proveedor de documentos que una lectura posterior de la URI
    // content://.
    await FileSystem.copyAsync({ from: file.uri, to: localUri });
    // Un CSV compartido enorme no se queda ocupando la caché ni
    // llega a la importación: se descarta con mensaje claro.
    const info = await FileSystem.getInfoAsync(localUri);
    if (info.exists && typeof info.size === "number") {
      try {
        assertCsvSizeWithinLimit(info.size);
      } catch (sizeError) {
        await removeTemporaryFile(localUri);
        throw sizeError;
      }
    }
  } catch (copyError) {
    if (isCsvLimitOrTimeoutError(copyError)) {
      throw copyError;
    }
    console.warn(
      "No se pudo copiar directamente el URI compartido; se intenta leerlo:",
      copyError
    );
    const csvText = await readCsvTextWithLimit(file.uri);
    await FileSystem.writeAsStringAsync(localUri, csvText);
  }

  const name = file.name?.trim() || "parking-ok-compartido.csv";

  let id: string;
  try {
    id = await contentIdForFile(localUri);
  } catch (error) {
    // Sin huella no se encola a ciegas: error visible y copia fuera.
    await removeTemporaryFile(localUri);
    throw error;
  }

  const result = await enqueueMutation(
    async (): Promise<OfferParkingOkShareResult> => {
      const slot = await readSlot();

      if (slot.pending && slot.pending.id === id) {
        return { decision: "dedup-pending", pending: slot.pending };
      }

      if (
        slot.lastResolvedId === id &&
        Date.now() - slot.lastResolvedAt < RESOLVED_TTL_MS
      ) {
        return { decision: "dedup-resolved", pending: null };
      }

      if (slot.pending) {
        // Otro CSV mostrándose/importando/en error: un solo hueco.
        // Si su fichero ya no existe, el hueco está muerto y se
        // libera en silencio para que entre el nuevo.
        const info = await FileSystem.getInfoAsync(slot.pending.uri);
        if (info.exists) {
          return { decision: "busy-drop", pending: slot.pending };
        }
        slot.lastResolvedId = slot.pending.id;
        slot.lastResolvedAt = Date.now();
        slot.pending = null;
      }

      const pending: PendingParkingOkShare = {
        id,
        uri: localUri,
        name,
        state: "pending",
        createdAt: Date.now(),
      };
      slot.pending = pending;
      await writeSlot(slot);
      return { decision: "offer", pending };
    }
  );

  if (result.decision !== "offer") {
    await removeTemporaryFile(localUri);
  }
  logShare(result.decision, id, "intent");
  return result;
}

/**
 * Pendiente actual del hueco, o null. Si su fichero ya no existe,
 * el hueco se cierra en silencio (queda como resuelto) y devuelve
 * null: nada de diálogo de reintento por un fichero borrado.
 * Con recoverImporting (solo recuperación al montar), un pendiente
 * que quedó en "importing" por un cierre a mitad vuelve a
 * "pending" para poder decidir de nuevo. Sin esa opción no se
 * toca: una importación en curso de verdad sigue en "importing".
 */
export async function loadPendingParkingOkShare(options?: {
  recoverImporting?: boolean;
}): Promise<PendingParkingOkShare | null> {
  return enqueueMutation(async () => {
    let slot: ShareSlot;
    try {
      slot = await readSlot();
    } catch (error) {
      console.error("Error leyendo el CSV compartido de Parking OK:", error);
      return null;
    }

    if (!slot.pending) return null;

    const info = await FileSystem.getInfoAsync(slot.pending.uri);
    if (!info.exists) {
      logShare("import-missing", slot.pending.id, "load");
      slot.lastResolvedId = slot.pending.id;
      slot.lastResolvedAt = Date.now();
      slot.pending = null;
      await writeSlot(slot);
      return null;
    }

    if (options?.recoverImporting && slot.pending.state === "importing") {
      slot.pending = { ...slot.pending, state: "pending" };
      await writeSlot(slot);
    }
    return slot.pending;
  });
}

/**
 * Reclama el hueco para importar: pasa a "importing" solo si el id
 * sigue siendo el pendiente y no estaba ya importándose. Devuelve
 * el pendiente a importar o null si ya estaba resuelto, ya se está
 * importando o el fichero ya no existe (cierre en silencio, sin
 * reintento). Idempotente: reclamar dos veces importa una.
 */
export async function claimParkingOkShareImport(
  id: string
): Promise<PendingParkingOkShare | null> {
  const claimed = await enqueueMutation(async () => {
    const slot = await readSlot();
    if (!slot.pending || slot.pending.id !== id) {
      return null;
    }
    if (slot.pending.state === "importing") {
      return null;
    }
    const info = await FileSystem.getInfoAsync(slot.pending.uri);
    if (!info.exists) {
      slot.lastResolvedId = slot.pending.id;
      slot.lastResolvedAt = Date.now();
      slot.pending = null;
      await writeSlot(slot);
      return "missing" as const;
    }
    slot.pending = { ...slot.pending, state: "importing" };
    await writeSlot(slot);
    return slot.pending;
  });

  if (claimed === "missing") {
    logShare("import-missing", id, "claim");
    return null;
  }
  logShare(claimed ? "claim" : "import-busy", id, "claim");
  return claimed;
}

/** Cambia el estado del pendiente: "error" tras una importación
 * fallida con el fichero presente (el diálogo pasa a
 * Reintentar/Descartar en el mismo sitio) o de vuelta a "pending"
 * si la importación estaba ocupada (busy: sin diálogo de
 * reintento, se decide de nuevo). Si el id ya no es el pendiente,
 * no hace nada. */
export async function setParkingOkShareState(
  id: string,
  state: "pending" | "error"
): Promise<PendingParkingOkShare | null> {
  return enqueueMutation(async () => {
    const slot = await readSlot();
    if (!slot.pending || slot.pending.id !== id) return null;
    slot.pending = { ...slot.pending, state };
    await writeSlot(slot);
    return slot.pending;
  });
}

/**
 * Resuelve el hueco (importado o descartado): lo vacía, recuerda
 * el id como último resuelto (TTL 5 min contra re-emisiones) y
 * borra el fichero temporal. Idempotente: resolver un id que ya
 * no es el pendiente no hace nada.
 */
export async function resolveParkingOkShare(id: string): Promise<void> {
  const removed = await enqueueMutation(async () => {
    const slot = await readSlot();
    if (!slot.pending || slot.pending.id !== id) return null;
    const pending = slot.pending;
    slot.pending = null;
    slot.lastResolvedId = id;
    slot.lastResolvedAt = Date.now();
    await writeSlot(slot);
    return pending;
  });

  if (removed) {
    logShare("resolve", id, "resolve");
    await removeTemporaryFile(removed.uri);
  }
}
