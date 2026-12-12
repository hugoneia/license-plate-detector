import AsyncStorage from "@react-native-async-storage/async-storage";

import { homeLocationsRemappedStoragePair } from "@/lib/home-location-storage";
import { planOpaqueIdMigration } from "@/lib/opaque-id";

/**
 * Migración única de ids con matrícula en claro a ids opacos.
 *
 * Reescribe en una sola transacción multiSet (atómica en Android:
 * AsyncStorageModule.multiSet usa beginTransaction) las claves que
 * cambien —license_plates, parking_ok_records y las referencias
 * parkingOkEntryId de home_location_records— junto con la marca de
 * migración hecha. Si algo falla antes de escribir (JSON corrupto,
 * domicilios cifrados sin contraseña), no se toca nada y se reintenta
 * en el siguiente arranque; la marca solo se guarda con los datos.
 *
 * Es idempotente: los ids ya opacos se conservan, así que repetirla
 * (p. ej. si la marca se perdiera) no cambia ningún id ni rompe
 * referencias. No descifra ni modifica licensePlate: solo el campo
 * id, por lo que funciona igual con LOPD activo o apagado.
 */

const PLATES_STORAGE_KEY = "license_plates";
const PARKING_OK_STORAGE_KEY = "parking_ok_records";
const MIGRATION_DONE_KEY = "opaque_ids_migrated_v1";

export type OpaqueIdMigrationResult = {
  alreadyDone: boolean;
  platesChanged: number;
  parkingOkChanged: number;
  homesRemapped: boolean;
};

type StoredEntry = {
  id: string;
  licensePlate: string;
  [key: string]: unknown;
};

function parseStoredEntries(
  raw: string | null,
  label: string
): StoredEntry[] | null {
  if (raw === null) {
    return null;
  }

  const parsed: unknown = JSON.parse(raw);

  if (!Array.isArray(parsed)) {
    throw new Error(
      `Los datos almacenados de ${label} no tienen un formato válido; migración de ids abortada sin tocar nada.`
    );
  }

  for (const entry of parsed) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      typeof (entry as StoredEntry).id !== "string" ||
      typeof (entry as StoredEntry).licensePlate !== "string"
    ) {
      throw new Error(
        `Hay un registro de ${label} con formato inválido; migración de ids abortada sin tocar nada.`
      );
    }
  }

  return parsed as StoredEntry[];
}

export async function runOpaqueIdMigration(): Promise<OpaqueIdMigrationResult> {
  const done = await AsyncStorage.getItem(MIGRATION_DONE_KEY);

  if (done === "1") {
    return {
      alreadyDone: true,
      platesChanged: 0,
      parkingOkChanged: 0,
      homesRemapped: false,
    };
  }

  const [[, platesRaw], [, parkingRaw]] = await AsyncStorage.multiGet([
    PLATES_STORAGE_KEY,
    PARKING_OK_STORAGE_KEY,
  ]);

  const plates = parseStoredEntries(platesRaw, "matrículas");
  const parkingOk = parseStoredEntries(parkingRaw, "Parking OK");

  const platesPlan = plates ? planOpaqueIdMigration(plates) : null;
  const parkingPlan = parkingOk ? planOpaqueIdMigration(parkingOk) : null;

  // Las referencias de domicilios apuntan a ids de Parking OK: se
  // remapean con el mapa de esa colección. Si los domicilios están
  // cifrados y no se pueden leer, esto lanza y no se escribe nada.
  const homesPair = parkingPlan
    ? await homeLocationsRemappedStoragePair(parkingPlan.idMap)
    : null;

  const pairs: [string, string][] = [];

  if (platesPlan && platesPlan.changedCount > 0) {
    pairs.push([PLATES_STORAGE_KEY, JSON.stringify(platesPlan.entries)]);
  }

  if (parkingPlan && parkingPlan.changedCount > 0) {
    pairs.push([
      PARKING_OK_STORAGE_KEY,
      JSON.stringify(parkingPlan.entries),
    ]);
  }

  if (homesPair) {
    pairs.push(homesPair);
  }

  pairs.push([MIGRATION_DONE_KEY, "1"]);

  await AsyncStorage.multiSet(pairs);

  return {
    alreadyDone: false,
    platesChanged: platesPlan?.changedCount ?? 0,
    parkingOkChanged: parkingPlan?.changedCount ?? 0,
    homesRemapped: homesPair !== null,
  };
}
