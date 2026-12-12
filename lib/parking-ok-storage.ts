import {
  decryptPlate,
  encryptPlate,
  isEncryptionEnabled,
  isPlateEncrypted,
  getMasterPassword,
} from "@/lib/crypto";
import {
  decryptHomeEntries,
  encodeHomeState,
  type HomeLocation,
} from "@/lib/home-location-codec";
import type { RawHomeState, RawParkingOkEntry } from "@/lib/sqlite-core";
import {
  loadParkingOkChangeVersionRaw,
  loadRawParkingOk,
  mutateRawParkingOk,
} from "@/lib/sqlite-db";
import type { GeoLocation } from "@/types/license-plate";

/**
 * Parking OK sobre la capa de datos de la Fase 2: SQLite tras la
 * migración (escritura por filas afectadas, reutilizando el
 * ciphertext de las filas que no cambian) y AsyncStorage si la
 * migración aún no se ha podido hacer. Firmas, caché, precarga y
 * notificaciones son las de siempre; las pantallas no cambian.
 *
 * Todas las escrituras pasan por el mutex global y leen el estado
 * autoritativo dentro de la cola. Las cascadas sobre domicilios
 * (borrar Parking OK retira sus HOME) van en la misma transacción:
 * nunca quedan domicilios huérfanos por una escritura a medias.
 */

// La marca durable del último cambio de Parking OK vive en la capa
// de datos (meta de SQLite en la misma transacción que los datos,
// reflejada en la clave histórica de AsyncStorage). La notificación
// en memoria (notifyParkingOkChanges) solo llega a los listeners
// registrados en ese instante: si Historial no estaba montado
// cuando se importó, el aviso se pierde sin replay. La marca
// durable permite que Historial detecte el cambio al recuperar el
// foco o al teclear un comando, aunque no hubiera listener.

type ParkingOkChangeListener = () => void | Promise<void>;

const parkingOkChangeListeners = new Set<ParkingOkChangeListener>();

export function subscribeParkingOkChanges(
  listener: ParkingOkChangeListener
): () => void {
  parkingOkChangeListeners.add(listener);

  return () => {
    parkingOkChangeListeners.delete(listener);
  };
}

let parkingOkChangeVersion = 0;

// Se conservan las notificaciones pendientes para que el flujo
// de importación compartida pueda esperarlas sin serializar
// las actualizaciones normales.
const pendingParkingOkNotifications = new Map<
  number,
  Promise<void>
>();

function notifyParkingOkChanges(): void {
  const version = ++parkingOkChangeVersion;
  const listeners = Array.from(parkingOkChangeListeners);

  const notification = Promise.all(
    listeners.map(async (listener) => {
      try {
        await listener();
      } catch (error) {
        console.error(
          "Error notificando cambios de Parking OK:",
          error
        );
      }
    })
  ).then(() => undefined);

  pendingParkingOkNotifications.set(version, notification);

  void notification.then(() => {
    if (pendingParkingOkNotifications.get(version) === notification) {
      pendingParkingOkNotifications.delete(version);
    }
  });
}

/**
 * Devuelve la versión actual de notificaciones.
 * Se captura antes de iniciar una importación compartida.
 */
export function getParkingOkChangeVersion(): number {
  return parkingOkChangeVersion;
}

/**
 * Lee la marca durable del último cambio de Parking OK.
 * Devuelve 0 si nunca se ha guardado o si el valor no es válido.
 * Nunca lanza: un fallo de lectura se trata como "sin cambios conocidos".
 */
export async function loadParkingOkChangeVersion(): Promise<number> {
  try {
    return await loadParkingOkChangeVersionRaw();
  } catch (error) {
    console.error(
      "No se pudo leer la versión de cambios de Parking OK:",
      error
    );

    return 0;
  }
}

/**
 * Espera las notificaciones producidas durante la importación compartida.
 * Si no hubo ninguna, solicita una actualización explícita.
 */
export async function refreshParkingOkChangesAndWait(
  versionBeforeImport: number
): Promise<void> {
  if (parkingOkChangeVersion === versionBeforeImport) {
    notifyParkingOkChanges();
  }

  const pendingNotifications = Array.from(
    pendingParkingOkNotifications.entries()
  )
    .filter(([version]) => version > versionBeforeImport)
    .map(([, notification]) => notification);

  await Promise.all(pendingNotifications);
}

export type ParkingOkEntry = {
  id: string;
  licensePlate: string;
  timestamp: number;
  location?: GeoLocation | "NO GPS";
};

function normalizeLicensePlate(licensePlate: string): string {
  return licensePlate
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "");
}

async function getEncryptionPassword(): Promise<string> {
  const enabled = await isEncryptionEnabled();

  if (!enabled) {
    return "";
  }

  const password = await getMasterPassword();

  if (!password) {
    throw new Error(
      "El cifrado LOPD está activo, pero no se encontró la contraseña maestra."
    );
  }

  return password;
}

/**
 * Descifra entradas almacenadas a texto lógico. Con LOPD activo y
 * sin contraseña, getEncryptionPassword ya ha lanzado (fail-closed).
 */
function decryptParkingOkEntries(
  rawEntries: RawParkingOkEntry[],
  password: string
): ParkingOkEntry[] {
  if (!password) {
    return rawEntries.map((entry) => {
      const normalized = normalizeLicensePlate(entry.licensePlate);
      return normalized === entry.licensePlate
        ? entry
        : { ...entry, licensePlate: normalized };
    });
  }

  return rawEntries.map((entry) => {
    if (!isPlateEncrypted(entry.licensePlate)) {
      return {
        ...entry,
        licensePlate: normalizeLicensePlate(entry.licensePlate),
      };
    }

    const decrypted = decryptPlate(entry.licensePlate, password);

    if (!decrypted) {
      throw new Error(
        `No se pudo descifrar la matrícula de Parking OK del registro ${entry.id}.`
      );
    }

    return {
      ...entry,
      licensePlate: normalizeLicensePlate(decrypted),
    };
  });
}

/**
 * Lee Parking OK desde la capa de datos y devuelve siempre las
 * matrículas en texto lógico para que el resto de la aplicación no
 * tenga que conocer si el almacenamiento está cifrado. Es la única
 * lectura del almacén: el resto pasa por la caché de abajo.
 */
async function loadParkingOkEntriesFromStorage(): Promise<ParkingOkEntry[]> {
  const rawEntries = await loadRawParkingOk();

  if (rawEntries.length === 0) {
    return [];
  }

  const password = await getEncryptionPassword();
  return decryptParkingOkEntries(rawEntries, password);
}

/**
 * Construye las entradas a almacenar desde las lógicas,
 * reutilizando el ciphertext existente cuando la matrícula no
 * cambia: así el diff de filas solo toca lo que realmente cambió
 * (antes cada guardado recifraba y reescribía todo el blob).
 * Fail-closed: con LOPD activo nunca se persiste en claro.
 */
function buildRawParkingOkEntries(
  logicalEntries: ParkingOkEntry[],
  currentRaw: RawParkingOkEntry[],
  currentLogical: ParkingOkEntry[],
  password: string
): RawParkingOkEntry[] {
  const currentRawById = new Map(currentRaw.map((entry) => [entry.id, entry]));
  const currentLogicalById = new Map(
    currentLogical.map((entry) => [entry.id, entry])
  );

  return logicalEntries.map((entry) => {
    const normalizedPlate = normalizeLicensePlate(entry.licensePlate);
    const previousRaw = currentRawById.get(entry.id);
    const previousLogical = currentLogicalById.get(entry.id);

    let storedPlate: string;
    if (
      password &&
      previousRaw &&
      previousLogical &&
      normalizeLicensePlate(previousLogical.licensePlate) === normalizedPlate &&
      isPlateEncrypted(previousRaw.licensePlate)
    ) {
      storedPlate = previousRaw.licensePlate;
    } else if (password) {
      storedPlate = encryptPlate(normalizedPlate, password);
    } else {
      storedPlate = normalizedPlate;
    }

    if (password && !isPlateEncrypted(storedPlate)) {
      throw new Error(
        "No se ha podido cifrar una matrícula de Parking OK. No se ha guardado nada en claro."
      );
    }

    return {
      ...entry,
      licensePlate: storedPlate,
    };
  });
}

/** Decodifica domicilios almacenados a lógicos (para cascadas). */
async function decodeHomesForCascade(
  state: RawHomeState,
  password: string
): Promise<HomeLocation[]> {
  if (!state.encrypted && state.entries.length === 0) {
    return [];
  }
  if (state.encrypted !== Boolean(password)) {
    // password solo viene vacío con LOPD desactivado
    // (getEncryptionPassword lanza si está activo sin contraseña).
    throw new Error(
      "El cifrado de domicilios no coincide con la configuración LOPD."
    );
  }
  if (!state.encrypted) {
    return state.entries;
  }
  return decryptHomeEntries(state.payload, password);
}

function updateCacheAfterWrite(
  logicalEntries: ParkingOkEntry[],
  changeVersion: number
): void {
  parkingOkCacheGeneration += 1;
  cachedParkingOkEntries = logicalEntries.map((entry) => {
    const normalized = normalizeLicensePlate(entry.licensePlate);
    return normalized === entry.licensePlate
      ? entry
      : { ...entry, licensePlate: normalized };
  });
  cachedParkingOkChangeVersion = changeVersion;
  notifyParkingOkChanges();
}

// ---------------------------------------------------------------------------
// Caché en memoria + precarga
//
// Parking OK se precarga al arrancar la app (app/_layout.tsx), en
// paralelo con las matrículas, para que HISTORIAL ya tenga los datos
// (y los identificadores verdes) en la primera pintura en vez de
// leerlos al ganar el foco. Todas las escrituras de este módulo
// actualizan la caché, así que una lectura posterior no vuelve al
// almacenamiento salvo que la marca durable de cambio no coincida.
// ---------------------------------------------------------------------------

let cachedParkingOkEntries: ParkingOkEntry[] | null = null;
let cachedParkingOkChangeVersion: number | null = null;
let parkingOkLoadInFlight: Promise<ParkingOkEntry[]> | null = null;
// Sube en cada escritura: una precarga que empezó antes de escribir
// no debe sobrescribir la caché con datos anteriores a la escritura.
let parkingOkCacheGeneration = 0;

/**
 * Entradas ya precargadas, o null si la precarga aún no terminó.
 * Permite inicializar el estado de una pantalla sin esperar.
 */
export function getCachedParkingOkEntries(): ParkingOkEntry[] | null {
  return cachedParkingOkEntries;
}

/**
 * Marca durable de cambio correspondiente a la caché, o null si
 * la caché aún no está poblada.
 */
export function getCachedParkingOkChangeVersion(): number | null {
  return cachedParkingOkChangeVersion;
}

function startParkingOkLoad(): Promise<ParkingOkEntry[]> {
  if (parkingOkLoadInFlight) {
    return parkingOkLoadInFlight;
  }

  const generationAtStart = parkingOkCacheGeneration;

  const load = (async () => {
    const [entries, changeVersion] = await Promise.all([
      loadParkingOkEntriesFromStorage(),
      loadParkingOkChangeVersion(),
    ]);

    if (generationAtStart === parkingOkCacheGeneration) {
      cachedParkingOkEntries = entries;
      cachedParkingOkChangeVersion = changeVersion;
    }

    return cachedParkingOkEntries ?? entries;
  })();

  parkingOkLoadInFlight = load;

  void load
    .catch(() => undefined)
    .then(() => {
      if (parkingOkLoadInFlight === load) {
        parkingOkLoadInFlight = null;
      }
    });

  return load;
}

/**
 * Precarga Parking OK en memoria. Se lanza al arrancar la app sin
 * bloquear el splash ni CÁMARA; llamadas repetidas comparten la
 * misma lectura en curso y, una vez poblada, devuelven la caché.
 */
export function preloadParkingOkEntries(): Promise<ParkingOkEntry[]> {
  if (cachedParkingOkEntries) {
    return Promise.resolve(cachedParkingOkEntries);
  }

  return startParkingOkLoad();
}

/**
 * Lee Parking OK, desde la caché precargada si ya está poblada.
 * Las escrituras de este módulo mantienen la caché al día, así que
 * no hace falta releer el almacenamiento en cada llamada.
 */
export function loadParkingOkEntries(): Promise<ParkingOkEntry[]> {
  return preloadParkingOkEntries();
}

/**
 * Fuerza una relectura del almacenamiento (p. ej. cuando la marca
 * durable de cambio no coincide con la de la caché). Si ya hay una
 * lectura en curso, se comparte en vez de lanzar otra.
 */
export function reloadParkingOkEntries(): Promise<ParkingOkEntry[]> {
  if (parkingOkLoadInFlight) {
    return parkingOkLoadInFlight;
  }

  cachedParkingOkEntries = null;
  cachedParkingOkChangeVersion = null;

  return startParkingOkLoad();
}

/**
 * Guarda Parking OK. Las entradas recibidas deben contener siempre
 * la matrícula en texto lógico; esta función aplica el cifrado LOPD
 * únicamente en el almacenamiento interno. Solo se escriben las
 * filas afectadas, en una transacción con la marca de cambio.
 */
export async function saveParkingOkEntries(
  entries: ParkingOkEntry[]
): Promise<void> {
  const { changeVersion } = await mutateRawParkingOk(
    async (currentRaw) => {
      const password = await getEncryptionPassword();
      const currentLogical =
        currentRaw.length === 0
          ? []
          : decryptParkingOkEntries(currentRaw, password);
      return {
        nextParkingOk: buildRawParkingOkEntries(
          entries,
          currentRaw,
          currentLogical,
          password
        ),
        result: undefined,
      };
    }
  );

  // La caché queda con las entradas lógicas ya guardadas: quien lea
  // después (p. ej. HISTORIAL al recibir la notificación) no vuelve
  // al almacenamiento.
  updateCacheAfterWrite(entries, changeVersion);
}

/**
 * Cambia explícitamente el estado de cifrado del almacenamiento de
 * Parking OK. El flujo de Ajustes usa la migración LOPD completa
 * con journal (lib/lopd-migration.ts); esta función se conserva por
 * compatibilidad de API. No depende de isEncryptionEnabled(): el
 * objetivo es transformar el contenido antes de cambiar el estado
 * global.
 */
export async function migrateParkingOkEncryption(
  encrypted: boolean,
  masterPassword: string
): Promise<void> {
  if (encrypted && !masterPassword) {
    throw new Error(
      "No se puede cifrar Parking OK sin la contraseña maestra."
    );
  }

  await mutateRawParkingOk(async (currentRaw) => {
    if (currentRaw.length === 0) {
      return {
        nextParkingOk: currentRaw,
        skipWrite: true,
        result: undefined,
      };
    }

    const migratedEntries = currentRaw.map((entry) => {
      if (encrypted) {
        const currentPlate = entry.licensePlate;
        const plainPlate = isPlateEncrypted(currentPlate)
          ? decryptPlate(currentPlate, masterPassword)
          : currentPlate;

        if (!plainPlate) {
          throw new Error(
            `No se pudo validar o descifrar la matrícula de Parking OK del registro ${entry.id}.`
          );
        }

        const normalizedPlate = normalizeLicensePlate(plainPlate);
        const encryptedPlate = encryptPlate(normalizedPlate, masterPassword);

        if (!isPlateEncrypted(encryptedPlate)) {
          throw new Error(
            `No se pudo cifrar la matrícula de Parking OK del registro ${entry.id}.`
          );
        }

        return {
          ...entry,
          licensePlate: encryptedPlate,
        };
      }

      const decrypted = isPlateEncrypted(entry.licensePlate)
        ? decryptPlate(entry.licensePlate, masterPassword)
        : entry.licensePlate;

      if (!decrypted) {
        throw new Error(
          `No se pudo descifrar la matrícula de Parking OK del registro ${entry.id}.`
        );
      }

      return {
        ...entry,
        licensePlate: normalizeLicensePlate(decrypted),
      };
    });

    return {
      nextParkingOk: migratedEntries,
      bumpChangeVersion: false,
      result: undefined,
    };
  });

  // El contenido almacenado cambió de forma (cifrado/descifrado):
  // la próxima lectura vuelve al almacenamiento y repuebla la caché.
  parkingOkCacheGeneration += 1;
  cachedParkingOkEntries = null;
  cachedParkingOkChangeVersion = null;
}

export async function addParkingOkEntries(
  newEntries: ParkingOkEntry[]
): Promise<ParkingOkEntry[]> {
  if (newEntries.length === 0) {
    return loadParkingOkEntries();
  }

  // Dedupe dentro del mutex sobre el estado autoritativo: dos altas
  // concurrentes ya no pueden pisarse.
  const { result, changeVersion } = await mutateRawParkingOk(
    async (currentRaw) => {
      const password = await getEncryptionPassword();
      const currentLogical =
        currentRaw.length === 0
          ? []
          : decryptParkingOkEntries(currentRaw, password);

      const existingKeys = new Set(
        currentLogical.map(
          (entry) =>
            `${normalizeLicensePlate(entry.licensePlate)}|${entry.timestamp}`
        )
      );

      const entriesToAdd: ParkingOkEntry[] = [];

      for (const entry of newEntries) {
        const normalizedPlate = normalizeLicensePlate(entry.licensePlate);
        const key = `${normalizedPlate}|${entry.timestamp}`;

        if (existingKeys.has(key)) {
          continue;
        }

        existingKeys.add(key);

        entriesToAdd.push({
          ...entry,
          licensePlate: normalizedPlate,
        });
      }

      if (entriesToAdd.length === 0) {
        return {
          nextParkingOk: currentRaw,
          skipWrite: true,
          result: { updated: currentLogical, added: 0 },
        };
      }

      const updatedEntries = [...currentLogical, ...entriesToAdd];

      return {
        nextParkingOk: buildRawParkingOkEntries(
          updatedEntries,
          currentRaw,
          currentLogical,
          password
        ),
        result: { updated: updatedEntries, added: entriesToAdd.length },
      };
    }
  );

  if (result.added > 0) {
    updateCacheAfterWrite(result.updated, changeVersion);
  } else if (!cachedParkingOkEntries) {
    // Sin altas no se escribe nada; se siembra la caché con el
    // estado autoritativo leído para no releer en la próxima llamada.
    parkingOkCacheGeneration += 1;
    cachedParkingOkEntries = result.updated;
  }

  return result.updated;
}

/**
 * Elimina Parking OK únicamente para las matrículas indicadas.
 * Conserva todos los demás registros. Los domicilios que apuntaban
 * a los registros eliminados se retiran en la misma transacción.
 */
export async function removeParkingOkEntriesForPlates(
  licensePlates: string[]
): Promise<number> {
  const normalizedPlates = new Set(
    licensePlates.map(normalizeLicensePlate).filter(Boolean)
  );

  if (normalizedPlates.size === 0) {
    return 0;
  }

  const { result, changeVersion } = await mutateRawParkingOk(
    async (currentRaw, currentHomesState) => {
      const password = await getEncryptionPassword();
      const currentLogical =
        currentRaw.length === 0
          ? []
          : decryptParkingOkEntries(currentRaw, password);

      const remainingEntries = currentLogical.filter(
        (entry) =>
          !normalizedPlates.has(normalizeLicensePlate(entry.licensePlate))
      );
      const removedCount = currentLogical.length - remainingEntries.length;

      if (removedCount === 0) {
        return {
          nextParkingOk: currentRaw,
          skipWrite: true,
          result: { removedCount: 0, remainingEntries: currentLogical },
        };
      }

      // Los domicilios que apuntaban a los registros eliminados
      // quedan huérfanos (y con la matrícula en claro si LOPD está
      // apagado): se retiran en la misma transacción.
      const removedIds = new Set(
        currentLogical
          .filter((entry) =>
            normalizedPlates.has(normalizeLicensePlate(entry.licensePlate))
          )
          .map((entry) => entry.id)
      );
      const currentHomes = await decodeHomesForCascade(
        currentHomesState,
        password
      );
      const remainingHomes = currentHomes.filter(
        (home) =>
          !removedIds.has(home.parkingOkEntryId) &&
          !normalizedPlates.has(normalizeLicensePlate(home.licensePlate))
      );
      const homesChanged = remainingHomes.length !== currentHomes.length;

      const remainingIds = new Set(remainingEntries.map((entry) => entry.id));

      return {
        // Se conservan las filas almacenadas tal cual (ciphertext
        // incluido): solo se borran las eliminadas.
        nextParkingOk: currentRaw.filter((entry) =>
          remainingIds.has(entry.id)
        ),
        nextHomes: homesChanged
          ? encodeHomeState(remainingHomes, Boolean(password), password)
          : undefined,
        result: { removedCount, remainingEntries },
      };
    }
  );

  if (result.removedCount > 0) {
    updateCacheAfterWrite(result.remainingEntries, changeVersion);
  }

  return result.removedCount;
}

/**
 * Vacía los registros de Parking OK y los domicilios que los
 * referencian (quedarían huérfanos, con la matrícula en claro si
 * LOPD está apagado), en la misma transacción.
 * No modifica las matrículas detectadas ni la configuración del cifrado.
 */
export async function clearParkingOkEntries(): Promise<void> {
  const { changeVersion } = await mutateRawParkingOk(async () => {
    const encryptionEnabled = await isEncryptionEnabled();
    const password = encryptionEnabled ? await getMasterPassword() : null;

    return {
      nextParkingOk: [],
      nextHomes: encodeHomeState([], encryptionEnabled, password ?? undefined),
      result: undefined,
    };
  });

  updateCacheAfterWrite([], changeVersion);
}

/**
 * Importación CSV de Parking OK con sus domicilios en una única
 * transacción: o entran registros y domicilios, o no entra nada
 * (antes eran dos guardados con restauración manual). El dedupe y
 * la fusión de domicilios se rehacen dentro del mutex sobre el
 * estado autoritativo; el domicilio existente tiene prioridad.
 * Devuelve los conteos reales para el informe de importación.
 */
export async function importParkingOkWithHomes(
  entriesToAdd: ParkingOkEntry[],
  homesToCreate: HomeLocation[]
): Promise<{ added: number; homesCreated: number }> {
  const { result, changeVersion } = await mutateRawParkingOk(
    async (currentRaw, currentHomesState) => {
      const password = await getEncryptionPassword();
      const currentLogical =
        currentRaw.length === 0
          ? []
          : decryptParkingOkEntries(currentRaw, password);

      const existingKeys = new Set(
        currentLogical.map(
          (entry) =>
            `${normalizeLicensePlate(entry.licensePlate)}|${entry.timestamp}`
        )
      );
      const actuallyAdded: ParkingOkEntry[] = [];
      for (const entry of entriesToAdd) {
        const normalizedPlate = normalizeLicensePlate(entry.licensePlate);
        const key = `${normalizedPlate}|${entry.timestamp}`;
        if (existingKeys.has(key)) {
          continue;
        }
        existingKeys.add(key);
        actuallyAdded.push({ ...entry, licensePlate: normalizedPlate });
      }

      const currentHomes = await decodeHomesForCascade(
        currentHomesState,
        password
      );
      const homePlates = new Set(
        currentHomes.map((home) => normalizeLicensePlate(home.licensePlate))
      );
      const mergedHomes = [...currentHomes];
      let homesCreated = 0;
      for (const home of homesToCreate) {
        const plate = normalizeLicensePlate(home.licensePlate);
        if (homePlates.has(plate)) {
          continue;
        }
        homePlates.add(plate);
        mergedHomes.push({ ...home, licensePlate: plate });
        homesCreated += 1;
      }

      if (actuallyAdded.length === 0 && homesCreated === 0) {
        return {
          nextParkingOk: currentRaw,
          skipWrite: true,
          result: {
            added: 0,
            homesCreated: 0,
            updated: currentLogical,
          },
        };
      }

      const updatedEntries = [...currentLogical, ...actuallyAdded];
      return {
        nextParkingOk: buildRawParkingOkEntries(
          updatedEntries,
          currentRaw,
          currentLogical,
          password
        ),
        nextHomes:
          homesCreated > 0
            ? encodeHomeState(mergedHomes, Boolean(password), password)
            : undefined,
        result: {
          added: actuallyAdded.length,
          homesCreated,
          updated: updatedEntries,
        },
      };
    }
  );

  if (result.added > 0 || result.homesCreated > 0) {
    updateCacheAfterWrite(result.updated, changeVersion);
  }

  return { added: result.added, homesCreated: result.homesCreated };
}
