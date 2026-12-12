import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system/legacy";
import {
  assertCsvSizeWithinLimit,
  isCsvLimitOrTimeoutError,
  readCsvTextWithLimit,
} from "./csv-size-limit";

const PARKING_OK_SHARE_QUEUE_KEY = "parking_ok_shared_csv_queue";
// Tumbas de CSV ya resueltos (importados o descartados): el intent
// nativo podía re-emitirse tarde (recreación de la actividad +
// refresh de AppState) cuando la cola ya estaba vacía, y la
// deduplicación contra pendientes ya no lo frenaba: se encolaba
// otra copia y aparecía un diálogo duplicado debajo. La huella
// incluye el nombre, así que una exportación nueva (nombre con
// timestamp) no se bloquea; el mismo archivo re-compartido dentro
// del TTL se trata como re-emisión.
const PARKING_OK_RESOLVED_KEYS_KEY = "parking_ok_shared_csv_resolved_keys";
const RESOLVED_KEY_TTL_MS = 5 * 60_000;
const RESOLVED_KEYS_MAX = 20;

type ResolvedShareKey = { key: string; resolvedAt: number };

async function readResolvedKeys(now: number): Promise<ResolvedShareKey[]> {
  try {
    const stored = await AsyncStorage.getItem(PARKING_OK_RESOLVED_KEYS_KEY);
    if (!stored) return [];
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is ResolvedShareKey =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as ResolvedShareKey).key === "string" &&
        typeof (item as ResolvedShareKey).resolvedAt === "number" &&
        now - (item as ResolvedShareKey).resolvedAt < RESOLVED_KEY_TTL_MS
    );
  } catch {
    return [];
  }
}

async function writeResolvedKeys(keys: ResolvedShareKey[]): Promise<void> {
  const trimmed = keys.slice(-RESOLVED_KEYS_MAX);
  if (trimmed.length === 0) {
    await AsyncStorage.removeItem(PARKING_OK_RESOLVED_KEYS_KEY);
  } else {
    await AsyncStorage.setItem(
      PARKING_OK_RESOLVED_KEYS_KEY,
      JSON.stringify(trimmed)
    );
  }
}

async function registerResolvedKey(contentKey: string): Promise<void> {
  const now = Date.now();
  const keys = (await readResolvedKeys(now)).filter(
    (item) => item.key !== contentKey
  );
  keys.push({ key: contentKey, resolvedAt: now });
  await writeResolvedKeys(keys);
}

export type PendingParkingOkShare = {
  uri: string;
  name: string;
  createdAt: number;
  // Huella del contenido (nombre + tamaño + hash no criptográfico).
  // En caliente, el mismo ACTION_SEND puede emitirse 2-3 veces
  // (OnNewIntent + refresh de AppState de expo-share-intent + reenvío
  // a la tarea original): sin esto cada emisión encolaba una copia y
  // el diálogo "CSV recibido" reaparecía duplicado/triplicado tras
  // importar. Las entradas de versiones anteriores no lo traen.
  contentKey?: string;
};

/**
 * Huella de contenido para deduplicar emisiones del mismo intent.
 * FNV-1a sobre el texto: no es uso criptográfico, solo distinguir
 * "el mismo CSV otra vez" de "otro CSV distinto en cola".
 */
export function parkingOkShareContentKey(
  name: string,
  csvText: string
): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < csvText.length; index += 1) {
    hash ^= csvText.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${name}|${csvText.length}|${(hash >>> 0).toString(16)}`;
}

async function contentKeyForFile(
  name: string,
  uri: string
): Promise<string | null> {
  try {
    const csvText = await readCsvTextWithLimit(uri);
    return parkingOkShareContentKey(name, csvText);
  } catch {
    // Si no se puede leer para la huella, no se deduplica: se
    // encola como hasta ahora y la importación dará el error real.
    return null;
  }
}

// Mutaciones de la cola serializadas: encolar un CSV nuevo mientras
// se importa/descarta el anterior no debe pisar la lista guardada.
let queueMutex = Promise.resolve();
const enqueueMutation = <T,>(fn: () => Promise<T>): Promise<T> => {
  const result = queueMutex.then(fn, fn);
  queueMutex = result.then(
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

/**
 * Lee la cola guardada. Acepta el formato anterior (un solo objeto)
 * además de la lista actual, para no perder un CSV encolado por una
 * versión previa de la app.
 */
async function readQueue(): Promise<PendingParkingOkShare[]> {
  const stored = await AsyncStorage.getItem(PARKING_OK_SHARE_QUEUE_KEY);

  if (!stored) {
    return [];
  }

  const parsed: unknown = JSON.parse(stored);
  const list = Array.isArray(parsed) ? parsed : [parsed];

  return list.filter(
    (item): item is PendingParkingOkShare =>
      typeof item === "object" &&
      item !== null &&
      typeof (item as PendingParkingOkShare).uri === "string" &&
      typeof (item as PendingParkingOkShare).name === "string"
  );
}

async function writeQueue(queue: PendingParkingOkShare[]): Promise<void> {
  if (queue.length === 0) {
    await AsyncStorage.removeItem(PARKING_OK_SHARE_QUEUE_KEY);
  } else {
    await AsyncStorage.setItem(
      PARKING_OK_SHARE_QUEUE_KEY,
      JSON.stringify(queue)
    );
  }
}

/**
 * Copia el contenido recibido por Android a una URI local antes de limpiar
 * el Intent. Así la importación ya no depende de que siga viva la URI
 * content:// ni del estado de navegación de Expo Router.
 *
 * El CSV se AÑADE a la cola: si había otro sin procesar, se conserva
 * y se procesará después (antes se borraba en silencio).
 */
export async function enqueueParkingOkShare(file: {
  uri: string;
  name?: string | null;
}): Promise<{
  // null si el CSV ya estaba resuelto (tumba): no hay pendiente que
  // mostrar.
  pending: PendingParkingOkShare | null;
  queueLength: number;
  deduplicated: boolean;
  // true si la huella está en las tumbas de resueltos: re-emisión
  // tardía del intent tras importar/descartar. No mostrar diálogo.
  alreadyResolved: boolean;
}> {
  if (!file.uri) {
    throw new Error("El Intent compartido no contiene una URI válida.");
  }

  const localUri = makeTemporaryUri();

  try {
    // copyAsync conserva mejor el acceso concedido por Android al proveedor
    // de documentos que una lectura posterior de la URI content://.
    await FileSystem.copyAsync({ from: file.uri, to: localUri });
    // Un CSV compartido enorme no se queda ocupando la caché ni
    // llega a la importación: se descarta con mensaje claro.
    const info = await FileSystem.getInfoAsync(localUri);
    if (info.exists && typeof info.size === "number") {
      try {
        assertCsvSizeWithinLimit(info.size);
      } catch (sizeError) {
        await FileSystem.deleteAsync(localUri, { idempotent: true }).catch(
          () => {}
        );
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
  const contentKey = await contentKeyForFile(name, localUri);

  const pending: PendingParkingOkShare = {
    uri: localUri,
    name,
    createdAt: Date.now(),
    ...(contentKey ? { contentKey } : {}),
  };

  const result = await enqueueMutation(async () => {
    const queue = await readQueue();

    // Mismo CSV ya pendiente (re-emisión del intent en caliente):
    // no se encola otra copia. Dos CSV distintos seguidos tienen
    // huella distinta y se encolan ambos, como hasta ahora. Si el
    // primero ya se importó/descartó, su huella queda en las
    // tumbas 5 minutos y una re-emisión tardía no se re-encola.
    if (contentKey) {
      for (const existing of queue) {
        const existingKey =
          existing.contentKey ??
          (await contentKeyForFile(existing.name, existing.uri));
        if (existingKey === contentKey) {
          return {
            pending: existing,
            queueLength: queue.length,
            deduplicated: true,
            alreadyResolved: false,
          };
        }
      }

      // Re-emisión tardía tras importar/descartar: la cola ya no
      // tiene el CSV, pero su huella está en las tumbas.
      const resolvedKeys = await readResolvedKeys(Date.now());
      if (resolvedKeys.some((item) => item.key === contentKey)) {
        return {
          pending: null,
          queueLength: queue.length,
          deduplicated: true,
          alreadyResolved: true,
        };
      }
    }

    queue.push(pending);
    await writeQueue(queue);
    return {
      pending,
      queueLength: queue.length,
      deduplicated: false,
      alreadyResolved: false,
    };
  });

  if (result.deduplicated) {
    await removeTemporaryFile(localUri);
    console.log(
      result.alreadyResolved
        ? "[LPD][CSV-QUEUE] Re-emisión tardía ignorada: el CSV ya estaba importado/descartado"
        : "[LPD][CSV-QUEUE] Intent duplicado ignorado: el mismo CSV ya estaba en cola"
    );
  }

  return result;
}

/**
 * Primer CSV pendiente de la cola, o null si no hay ninguno. Las
 * entradas cuyo fichero temporal ya no existe se retiran de la cola
 * (no hay nada que importar) y se pasa a la siguiente.
 */
export async function loadPendingParkingOkShare(): Promise<PendingParkingOkShare | null> {
  return enqueueMutation(async () => {
    let queue: PendingParkingOkShare[];

    try {
      queue = await readQueue();
    } catch (error) {
      console.error("Error leyendo la cola temporal de Parking OK:", error);
      return null;
    }

    let pruned = false;

    while (queue.length > 0) {
      const fileInfo = await FileSystem.getInfoAsync(queue[0].uri);

      if (fileInfo.exists) {
        break;
      }

      queue = queue.slice(1);
      pruned = true;
    }

    if (pruned) {
      await writeQueue(queue);
    }

    return queue[0] ?? null;
  });
}

/**
 * Retira de la cola el CSV indicado (o el primero si no se indica) y
 * borra su fichero temporal. Solo debe llamarse tras importarlo con
 * éxito o cuando el usuario elige descartarlo: si la importación
 * falla, el CSV se conserva para reintentar.
 */
export async function clearPendingParkingOkShare(
  uri?: string
): Promise<void> {
  const removed = await enqueueMutation(async () => {
    const queue = await readQueue();
    const index = uri
      ? queue.findIndex((item) => item.uri === uri)
      : queue.length > 0
        ? 0
        : -1;

    if (index < 0) {
      return null;
    }

    const [item] = queue.splice(index, 1);
    // Tumba dentro de la misma mutación serializada que retira de
    // la cola: si se registrara después, una re-emisión encolada
    // entre ambas operaciones no vería ni pendiente ni tumba y se
    // colaría como CSV nuevo. La huella se calcula antes de
    // borrar el fichero temporal.
    const contentKey =
      item.contentKey ?? (await contentKeyForFile(item.name, item.uri));
    await writeQueue(queue);
    if (contentKey) {
      await registerResolvedKey(contentKey);
    }
    return item;
  });

  if (removed) {
    await removeTemporaryFile(removed.uri);
  }
}

async function removeTemporaryFile(uri: string): Promise<void> {
  try {
    await FileSystem.deleteAsync(uri, { idempotent: true });
  } catch (error) {
    console.warn("No se pudo eliminar el CSV temporal compartido:", error);
  }
}
