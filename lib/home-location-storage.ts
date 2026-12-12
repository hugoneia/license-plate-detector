import { normalizePlateCompact as normalizePlate } from "@/lib/license-plate";
import AsyncStorage from "@react-native-async-storage/async-storage";
import CryptoJS from "crypto-js";

import {
  getMasterPassword,
  isEncryptionEnabled,
} from "@/lib/crypto";

const HOME_LOCATION_STORAGE_KEY = "home_location_records";
const STORAGE_VERSION = 1;

export type HomeLocation = {
  licensePlate: string;
  parkingOkEntryId: string;
};

type PlainStorage = {
  version: 1;
  encrypted: false;
  entries: HomeLocation[];
};

type EncryptedStorage = {
  version: 1;
  encrypted: true;
  payload: string;
};

type StoredHomeLocations = PlainStorage | EncryptedStorage;

function validateEntries(value: unknown): HomeLocation[] {
  if (!Array.isArray(value)) {
    throw new Error("El almacenamiento de domicilios no tiene un formato válido.");
  }

  return value.map((item: unknown) => {
    if (
      typeof item !== "object" ||
      item === null ||
      !("licensePlate" in item) ||
      typeof item.licensePlate !== "string" ||
      !("parkingOkEntryId" in item) ||
      typeof item.parkingOkEntryId !== "string"
    ) {
      throw new Error("Se ha encontrado un domicilio almacenado no válido.");
    }

    return {
      licensePlate: normalizePlate(item.licensePlate),
      parkingOkEntryId: item.parkingOkEntryId,
    };
  });
}

function parseStoredValue(raw: string): StoredHomeLocations {
  const value: unknown = JSON.parse(raw);

  if (
    typeof value !== "object" ||
    value === null ||
    !("version" in value) ||
    value.version !== STORAGE_VERSION ||
    !("encrypted" in value)
  ) {
    throw new Error("El almacenamiento de domicilios no tiene una versión válida.");
  }

  if (value.encrypted === true) {
    if (!("payload" in value) || typeof value.payload !== "string") {
      throw new Error("El domicilio cifrado no tiene un formato válido.");
    }

    return {
      version: STORAGE_VERSION,
      encrypted: true,
      payload: value.payload,
    };
  }

  if (
    value.encrypted === false &&
    "entries" in value
  ) {
    return {
      version: STORAGE_VERSION,
      encrypted: false,
      entries: validateEntries(value.entries),
    };
  }

  throw new Error("El almacenamiento de domicilios no tiene un formato válido.");
}

function decryptEntries(
  payload: string,
  password: string
): HomeLocation[] {
  const decrypted = CryptoJS.AES.decrypt(payload, password).toString(
    CryptoJS.enc.Utf8
  );

  if (!decrypted) {
    throw new Error("No se pudieron descifrar los domicilios.");
  }

  return validateEntries(JSON.parse(decrypted));
}

async function encodeEntries(
  entries: HomeLocation[],
  encrypted: boolean,
  password?: string
): Promise<string> {
  if (encrypted) {
    if (!password) {
      throw new Error("No se encontró la contraseña maestra para cifrar los domicilios.");
    }

    const payload = CryptoJS.AES.encrypt(
      JSON.stringify(entries),
      password
    ).toString();

    if (!payload) {
      throw new Error("No se han podido cifrar los domicilios. No se ha guardado nada en claro.");
    }

    const stored: EncryptedStorage = {
      version: STORAGE_VERSION,
      encrypted: true,
      payload,
    };

    return JSON.stringify(stored);
  }

  const stored: PlainStorage = {
    version: STORAGE_VERSION,
    encrypted: false,
    entries,
  };

  return JSON.stringify(stored);
}

export async function loadHomeLocations(): Promise<HomeLocation[]> {
  const raw = await AsyncStorage.getItem(HOME_LOCATION_STORAGE_KEY);

  if (raw === null) {
    return [];
  }

  const stored = parseStoredValue(raw);
  const encryptionEnabled = await isEncryptionEnabled();

  if (stored.encrypted !== encryptionEnabled) {
    throw new Error(
      "El cifrado de domicilios no coincide con la configuración LOPD."
    );
  }

  if (!stored.encrypted) {
    return stored.entries;
  }

  const password = await getMasterPassword();

  if (!password) {
    throw new Error("No se encontró la contraseña maestra para leer los domicilios.");
  }

  return decryptEntries(stored.payload, password);
}

export async function toggleHomeLocation(
  licensePlate: string,
  parkingOkEntryId: string
): Promise<boolean> {
  const normalizedPlate = normalizePlate(licensePlate);

  if (!normalizedPlate || !parkingOkEntryId.trim()) {
    throw new Error("La matrícula y el registro Parking OK son obligatorios.");
  }

  const entries = await loadHomeLocations();
  const alreadySelected = entries.some(
    (entry) =>
      entry.licensePlate === normalizedPlate &&
      entry.parkingOkEntryId === parkingOkEntryId
  );

  const updatedEntries = alreadySelected
    ? entries.filter(
        (entry) =>
          !(
            entry.licensePlate === normalizedPlate &&
            entry.parkingOkEntryId === parkingOkEntryId
          )
      )
    : [
        ...entries.filter(
          (entry) => entry.licensePlate !== normalizedPlate
        ),
        {
          licensePlate: normalizedPlate,
          parkingOkEntryId,
        },
      ];

  const encryptionEnabled = await isEncryptionEnabled();
  const password = encryptionEnabled
    ? await getMasterPassword()
    : null;

  const serialized = await encodeEntries(
    updatedEntries,
    encryptionEnabled,
    password ?? undefined
  );

  await AsyncStorage.setItem(HOME_LOCATION_STORAGE_KEY, serialized);

  return !alreadySelected;
}

export async function saveHomeLocations(
  entries: HomeLocation[]
): Promise<void> {
  const normalizedEntries = validateEntries(entries);
  const seenPlates = new Set<string>();

  for (const entry of normalizedEntries) {
    if (!entry.licensePlate || !entry.parkingOkEntryId.trim()) {
      throw new Error("Cada domicilio debe tener matrícula e identificador de Parking OK.");
    }

    if (seenPlates.has(entry.licensePlate)) {
      throw new Error(`Hay más de un domicilio para la matrícula ${entry.licensePlate}.`);
    }

    seenPlates.add(entry.licensePlate);
  }

  const encryptionEnabled = await isEncryptionEnabled();
  const password = encryptionEnabled ? await getMasterPassword() : null;

  const serialized = await encodeEntries(
    normalizedEntries,
    encryptionEnabled,
    password ?? undefined
  );

  await AsyncStorage.setItem(HOME_LOCATION_STORAGE_KEY, serialized);
}

export async function migrateHomeLocationEncryption(
  encrypted: boolean,
  masterPassword: string
): Promise<void> {
  const raw = await AsyncStorage.getItem(HOME_LOCATION_STORAGE_KEY);

  if (raw === null) {
    return;
  }

  const stored = parseStoredValue(raw);

  const entries = stored.encrypted
    ? decryptEntries(stored.payload, masterPassword)
    : stored.entries;

  const serialized = await encodeEntries(
    entries,
    encrypted,
    masterPassword
  );

  await AsyncStorage.setItem(HOME_LOCATION_STORAGE_KEY, serialized);
}

/**
 * Par clave/valor listo para un AsyncStorage.multiSet junto a otras
 * claves (p. ej. vaciar Parking OK y sus domicilios en la misma
 * transacción). Aplica el cifrado LOPD vigente igual que
 * saveHomeLocations.
 */
export async function homeLocationsStoragePair(
  entries: HomeLocation[]
): Promise<[string, string]> {
  const normalizedEntries = validateEntries(entries);
  const encryptionEnabled = await isEncryptionEnabled();
  const password = encryptionEnabled ? await getMasterPassword() : null;

  const serialized = await encodeEntries(
    normalizedEntries,
    encryptionEnabled,
    password ?? undefined
  );

  return [HOME_LOCATION_STORAGE_KEY, serialized];
}

/**
 * Prepara el par clave/valor de domicilios con las referencias
 * parkingOkEntryId remapeadas según idMap (migración a ids opacos),
 * para incluirlo en el mismo multiSet transaccional que reescribe
 * Parking OK. Conserva el formato almacenado (cifrado o plano) tal
 * cual estaba: no cambia el estado LOPD. Devuelve null si no hay
 * domicilios o ninguna referencia cambia. Si el payload está cifrado
 * y no se puede descifrar, lanza: la migración entera debe abortar
 * antes que dejar referencias rotas.
 */
export async function homeLocationsRemappedStoragePair(
  idMap: Map<string, string>
): Promise<[string, string] | null> {
  if (idMap.size === 0) {
    return null;
  }

  const raw = await AsyncStorage.getItem(HOME_LOCATION_STORAGE_KEY);

  if (raw === null) {
    return null;
  }

  const stored = parseStoredValue(raw);

  let entries: HomeLocation[];
  if (stored.encrypted) {
    const password = await getMasterPassword();

    if (!password) {
      throw new Error(
        "No se encontró la contraseña maestra para actualizar los domicilios."
      );
    }

    entries = decryptEntries(stored.payload, password);
    const remapped = remapHomeEntries(entries, idMap);

    if (!remapped) {
      return null;
    }

    const serialized = await encodeEntries(remapped, true, password);
    return [HOME_LOCATION_STORAGE_KEY, serialized];
  }

  const remapped = remapHomeEntries(stored.entries, idMap);

  if (!remapped) {
    return null;
  }

  const serialized = await encodeEntries(remapped, false);
  return [HOME_LOCATION_STORAGE_KEY, serialized];
}

function remapHomeEntries(
  entries: HomeLocation[],
  idMap: Map<string, string>
): HomeLocation[] | null {
  let changed = false;

  const remapped = entries.map((entry) => {
    const newId = idMap.get(entry.parkingOkEntryId);

    if (!newId) {
      return entry;
    }

    changed = true;
    return { ...entry, parkingOkEntryId: newId };
  });

  return changed ? remapped : null;
}
