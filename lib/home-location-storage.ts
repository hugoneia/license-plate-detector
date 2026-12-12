import AsyncStorage from "@react-native-async-storage/async-storage";

import { getMasterPassword, isEncryptionEnabled } from "@/lib/crypto";
import {
  decryptHomeEntries,
  encodeHomeState,
  parseStoredHomeValue,
  serializeHomeState,
  validateHomeEntries,
  type HomeLocation,
} from "@/lib/home-location-codec";
import { normalizePlateCompact as normalizePlate } from "@/lib/license-plate";
import type { RawHomeState } from "@/lib/sqlite-core";
import {
  loadRawHomeState,
  mutateRawHomes,
} from "@/lib/sqlite-db";

export type { HomeLocation };

/**
 * Domicilios (HOME) sobre la capa de datos de la Fase 2: SQLite
 * tras la migración (una fila por domicilio, o una única fila con
 * el payload cifrado histórico si LOPD está activo) y AsyncStorage
 * si la migración aún no se ha podido hacer. Las firmas y los
 * mensajes de error son los de siempre; las pantallas no cambian.
 *
 * Todas las escrituras pasan por el mutex global y leen el estado
 * autoritativo dentro de la cola: marcar/desmarcar ya no puede
 * perder una escritura concurrente.
 */

const HOME_LOCATION_STORAGE_KEY = "home_location_records";

/** Decodifica el estado almacenado a domicilios lógicos. */
async function decodeHomeState(state: RawHomeState): Promise<HomeLocation[]> {
  if (!state.encrypted && state.entries.length === 0) {
    return [];
  }

  const encryptionEnabled = await isEncryptionEnabled();

  if (state.encrypted !== encryptionEnabled) {
    throw new Error(
      "El cifrado de domicilios no coincide con la configuración LOPD."
    );
  }

  if (!state.encrypted) {
    return state.entries;
  }

  const password = await getMasterPassword();

  if (!password) {
    throw new Error("No se encontró la contraseña maestra para leer los domicilios.");
  }

  return decryptHomeEntries(state.payload, password);
}

/** Codifica domicilios lógicos según el LOPD vigente. */
async function encodeCurrentHomeState(
  entries: HomeLocation[]
): Promise<RawHomeState> {
  const encryptionEnabled = await isEncryptionEnabled();
  const password = encryptionEnabled ? await getMasterPassword() : null;
  return encodeHomeState(entries, encryptionEnabled, password ?? undefined);
}

export async function loadHomeLocations(): Promise<HomeLocation[]> {
  const state = await loadRawHomeState();
  return decodeHomeState(state);
}

export async function toggleHomeLocation(
  licensePlate: string,
  parkingOkEntryId: string
): Promise<boolean> {
  const normalizedPlate = normalizePlate(licensePlate);

  if (!normalizedPlate || !parkingOkEntryId.trim()) {
    throw new Error("La matrícula y el registro Parking OK son obligatorios.");
  }

  return mutateRawHomes(async (currentState) => {
    const entries = await decodeHomeState(currentState);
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

    return {
      next: await encodeCurrentHomeState(updatedEntries),
      result: !alreadySelected,
    };
  });
}

export async function saveHomeLocations(
  entries: HomeLocation[]
): Promise<void> {
  const normalizedEntries = validateHomeEntries(entries);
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

  await mutateRawHomes(async () => ({
    next: await encodeCurrentHomeState(normalizedEntries),
    result: undefined,
  }));
}

/**
 * Cambia el estado de cifrado solo de los domicilios. El flujo de
 * Ajustes usa la migración LOPD completa con journal
 * (lib/lopd-migration.ts); esta función se conserva por
 * compatibilidad de API.
 */
export async function migrateHomeLocationEncryption(
  encrypted: boolean,
  masterPassword: string
): Promise<void> {
  await mutateRawHomes(async (currentState) => {
    const entries = currentState.encrypted
      ? decryptHomeEntries(currentState.payload, masterPassword)
      : currentState.entries;

    return {
      next: encodeHomeState(entries, encrypted, masterPassword),
      result: undefined,
    };
  });
}

/**
 * Prepara el par clave/valor de domicilios con las referencias
 * parkingOkEntryId remapeadas según idMap (migración a ids opacos),
 * para incluirlo en el mismo multiSet transaccional que reescribe
 * Parking OK. Opera sobre AsyncStorage a propósito: la migración
 * de ids opacos corre antes que la migración a SQLite y, si esta
 * ya se hizo, aquella ya estaba hecha. Conserva el formato
 * almacenado (cifrado o plano) tal cual estaba: no cambia el
 * estado LOPD. Devuelve null si no hay domicilios o ninguna
 * referencia cambia. Si el payload está cifrado y no se puede
 * descifrar, lanza: la migración entera debe abortar antes que
 * dejar referencias rotas.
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

  const stored = parseStoredHomeValue(raw);

  if (stored.encrypted) {
    const password = await getMasterPassword();

    if (!password) {
      throw new Error(
        "No se encontró la contraseña maestra para actualizar los domicilios."
      );
    }

    const entries = decryptHomeEntries(stored.payload, password);
    const remapped = remapHomeEntries(entries, idMap);

    if (!remapped) {
      return null;
    }

    return [
      HOME_LOCATION_STORAGE_KEY,
      serializeHomeState(encodeHomeState(remapped, true, password)),
    ];
  }

  const remapped = remapHomeEntries(stored.entries, idMap);

  if (!remapped) {
    return null;
  }

  return [
    HOME_LOCATION_STORAGE_KEY,
    serializeHomeState({ encrypted: false, entries: remapped }),
  ];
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
