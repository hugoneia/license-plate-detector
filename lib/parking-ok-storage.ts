import AsyncStorage from "@react-native-async-storage/async-storage";

import {
  decryptPlate,
  encryptPlate,
  isEncryptionEnabled,
  isPlateEncrypted,
  getMasterPassword,
} from "@/lib/crypto";
import type { GeoLocation } from "@/types/license-plate";

const PARKING_OK_STORAGE_KEY = "parking_ok_records";

// Marca durable del último cambio de Parking OK (timestamp en ms).
// La notificación en memoria (notifyParkingOkChanges) solo llega a los
// listeners registrados en ese instante: si Historial no estaba montado
// cuando se importó, el aviso se pierde sin replay. Esta marca permite
// que Historial detecte el cambio al recuperar el foco o al teclear
// un comando, aunque no hubiera listener registrado.
const PARKING_OK_CHANGE_VERSION_KEY = "parking_ok_change_version";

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
    const stored = await AsyncStorage.getItem(PARKING_OK_CHANGE_VERSION_KEY);

    if (!stored) {
      return 0;
    }

    const parsed = Number(stored);

    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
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
 * Lee Parking OK desde AsyncStorage y devuelve siempre las matrículas
 * en texto lógico para que el resto de la aplicación no tenga que
 * conocer si el almacenamiento está cifrado.
 */
export async function loadParkingOkEntries(): Promise<ParkingOkEntry[]> {
  const stored = await AsyncStorage.getItem(PARKING_OK_STORAGE_KEY);

  if (!stored) {
    return [];
  }

  const parsed: unknown = JSON.parse(stored);

  if (!Array.isArray(parsed)) {
    throw new Error(
      "Los datos almacenados de Parking OK no tienen un formato válido."
    );
  }

  const entries = parsed as ParkingOkEntry[];
  const password = await getEncryptionPassword();

  if (!password) {
    return entries.map((entry) => ({
      ...entry,
      licensePlate: normalizeLicensePlate(entry.licensePlate),
    }));
  }

  return entries.map((entry) => {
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
 * Guarda Parking OK. Las entradas recibidas deben contener siempre
 * la matrícula en texto lógico; esta función aplica el cifrado LOPD
 * únicamente en el almacenamiento interno.
 */
export async function saveParkingOkEntries(
  entries: ParkingOkEntry[]
): Promise<void> {
  const password = await getEncryptionPassword();

  const entriesToStore = entries.map((entry) => {
    const normalizedPlate = normalizeLicensePlate(entry.licensePlate);

    return {
      ...entry,
      licensePlate: password
        ? encryptPlate(normalizedPlate, password)
        : normalizedPlate,
    };
  });

  // Se guardan entradas y marca de cambio en la misma operación para
  // que ningún lector pueda ver las entradas nuevas con la marca
  // antigua (o viceversa).
  await AsyncStorage.multiSet([
    [PARKING_OK_STORAGE_KEY, JSON.stringify(entriesToStore)],
    [PARKING_OK_CHANGE_VERSION_KEY, String(Date.now())],
  ]);

  notifyParkingOkChanges();
}

/**
 * Cambia explícitamente el estado de cifrado del almacenamiento de
 * Parking OK. Se utiliza al activar o desactivar LOPD para migrar
 * los registros que ya existían.
 *
 * La función no depende de isEncryptionEnabled(): el objetivo es
 * transformar el contenido antes de cambiar el estado global.
 */
export async function migrateParkingOkEncryption(
  encrypted: boolean,
  masterPassword: string
): Promise<void> {
  const stored = await AsyncStorage.getItem(PARKING_OK_STORAGE_KEY);

  if (!stored) {
    return;
  }

  const parsed: unknown = JSON.parse(stored);

  if (!Array.isArray(parsed)) {
    throw new Error(
      "Los datos almacenados de Parking OK no tienen un formato válido."
    );
  }

  if (encrypted && !masterPassword) {
    throw new Error(
      "No se puede cifrar Parking OK sin la contraseña maestra."
    );
  }

  const entries = parsed as ParkingOkEntry[];

  const migratedEntries = entries.map((entry) => {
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

  await AsyncStorage.setItem(
    PARKING_OK_STORAGE_KEY,
    JSON.stringify(migratedEntries)
  );
}

export async function addParkingOkEntries(
  newEntries: ParkingOkEntry[]
): Promise<ParkingOkEntry[]> {
  if (newEntries.length === 0) {
    return loadParkingOkEntries();
  }

  const currentEntries = await loadParkingOkEntries();

  const existingKeys = new Set(
    currentEntries.map(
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
    return currentEntries;
  }

  const updatedEntries = [
    ...currentEntries,
    ...entriesToAdd,
  ];

  await saveParkingOkEntries(updatedEntries);

  return updatedEntries;
}



/**
 * Elimina Parking OK únicamente para las matrículas indicadas.
 * Conserva todos los demás registros.
 */
export async function removeParkingOkEntriesForPlates(
  licensePlates: string[]
): Promise<number> {
  const normalizedPlates = new Set(
    licensePlates
      .map(normalizeLicensePlate)
      .filter(Boolean)
  );

  if (normalizedPlates.size === 0) {
    return 0;
  }

  const currentEntries = await loadParkingOkEntries();

  const remainingEntries = currentEntries.filter(
    (entry) =>
      !normalizedPlates.has(
        normalizeLicensePlate(entry.licensePlate)
      )
  );

  const removedCount =
    currentEntries.length - remainingEntries.length;

  if (removedCount > 0) {
    await saveParkingOkEntries(remainingEntries);
  }

  return removedCount;
}

/**
 * Vacía únicamente los registros de Parking OK.
 * No modifica las matrículas detectadas ni la configuración del cifrado.
 */
export async function clearParkingOkEntries(): Promise<void> {
  await AsyncStorage.multiSet([
    [PARKING_OK_STORAGE_KEY, JSON.stringify([])],
    [PARKING_OK_CHANGE_VERSION_KEY, String(Date.now())],
  ]);
  notifyParkingOkChanges();
}
