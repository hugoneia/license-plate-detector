import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system/legacy";
import {
  assertCsvSizeWithinLimit,
  isCsvLimitOrTimeoutError,
  readCsvTextWithLimit,
} from "./csv-size-limit";

const PARKING_OK_SHARE_QUEUE_KEY = "parking_ok_shared_csv_queue";

export type PendingParkingOkShare = {
  uri: string;
  name: string;
  createdAt: number;
};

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
}): Promise<{ pending: PendingParkingOkShare; queueLength: number }> {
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

  const pending: PendingParkingOkShare = {
    uri: localUri,
    name: file.name?.trim() || "parking-ok-compartido.csv",
    createdAt: Date.now(),
  };

  const queueLength = await enqueueMutation(async () => {
    const queue = await readQueue();
    queue.push(pending);
    await writeQueue(queue);
    return queue.length;
  });

  return { pending, queueLength };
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
    await writeQueue(queue);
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
