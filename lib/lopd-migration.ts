import {
  decryptPlate,
  deleteMasterPassword,
  encryptPlate,
  isPlateEncrypted,
  saveMasterPassword,
  setEncryptionEnabled,
} from "@/lib/crypto";
import {
  decryptHomeEntries,
  encodeHomeState,
} from "@/lib/home-location-codec";
import type { RawParkingOkEntry } from "@/lib/sqlite-core";
import {
  clearLopdJournal,
  registerLopdFlagSetter,
  runLopdTransform,
  type RawCollections,
} from "@/lib/sqlite-db";
import type { LicensePlateEntry } from "@/types/license-plate";

/**
 * Activar/desactivar el cifrado LOPD sobre las tres colecciones
 * (matrículas, Parking OK y domicilios) con journal reanudable
 * (ver runLopdTransform en lib/sqlite-db.ts):
 *
 * 1. Journal "prepared".
 * 2. Transformación completa en una única transacción (SQLite) o
 *    multiSet atómico (fallback AsyncStorage); journal "applied".
 * 3. Indicador LOPD en SecureStore y cierre del journal.
 *
 * Si el proceso muere entre 2 y 3, al arrancar se fija el indicador
 * al objetivo del journal. Antes el flujo de Ajustes transformaba
 * blob a blob con snapshot/restauración manual: una muerte del
 * proceso a mitad dejaba una mezcla cifrado/plano sin recuperar.
 */

/** Registra el setter del indicador para la recuperación al arrancar. */
export function registerLopdRecovery(): void {
  registerLopdFlagSetter(setEncryptionEnabled);
}

function encryptPlateForMigration(plate: string, password: string): string {
  if (isPlateEncrypted(plate)) {
    const decrypted = decryptPlate(plate, password);

    if (!decrypted) {
      throw new Error(
        "Hay una matrícula cifrada que no se puede validar con la contraseña maestra."
      );
    }

    return plate;
  }

  const encrypted = encryptPlate(plate, password);

  if (
    !isPlateEncrypted(encrypted) ||
    decryptPlate(encrypted, password) !== plate.toUpperCase()
  ) {
    throw new Error(
      "No se ha podido verificar el cifrado de una matrícula. No se completó la migración."
    );
  }

  return encrypted;
}

function decryptPlateForMigration(plate: string, password: string): string {
  if (!isPlateEncrypted(plate)) {
    return plate;
  }

  const decrypted = decryptPlate(plate, password);

  if (!decrypted) {
    throw new Error(
      "No se ha podido descifrar una matrícula. No se completó la migración."
    );
  }

  return decrypted;
}

function normalizePlate(plate: string): string {
  return plate.trim().toUpperCase().replace(/\s+/g, "");
}

function transformPlates(
  entries: LicensePlateEntry[],
  encrypted: boolean,
  password: string
): LicensePlateEntry[] {
  return entries.map((entry) => {
    if (!entry || typeof entry.licensePlate !== "string") {
      throw new Error("Hay un registro de matrícula con un formato inválido.");
    }

    return {
      ...entry,
      licensePlate: encrypted
        ? encryptPlateForMigration(entry.licensePlate, password)
        : decryptPlateForMigration(entry.licensePlate, password),
    };
  });
}

function transformParkingOk(
  entries: RawParkingOkEntry[],
  encrypted: boolean,
  password: string
): RawParkingOkEntry[] {
  return entries.map((entry) => {
    if (encrypted) {
      const plainPlate = isPlateEncrypted(entry.licensePlate)
        ? decryptPlate(entry.licensePlate, password)
        : entry.licensePlate;

      if (!plainPlate) {
        throw new Error(
          `No se pudo validar o descifrar la matrícula de Parking OK del registro ${entry.id}.`
        );
      }

      const normalizedPlate = normalizePlate(plainPlate);
      const encryptedPlate = encryptPlate(normalizedPlate, password);

      if (!isPlateEncrypted(encryptedPlate)) {
        throw new Error(
          `No se pudo cifrar la matrícula de Parking OK del registro ${entry.id}.`
        );
      }

      return { ...entry, licensePlate: encryptedPlate };
    }

    const decrypted = isPlateEncrypted(entry.licensePlate)
      ? decryptPlate(entry.licensePlate, password)
      : entry.licensePlate;

    if (!decrypted) {
      throw new Error(
        `No se pudo descifrar la matrícula de Parking OK del registro ${entry.id}.`
      );
    }

    return { ...entry, licensePlate: normalizePlate(decrypted) };
  });
}

/**
 * Transformación pura de las tres colecciones. Lanza antes de
 * escribir nada si algún registro no se puede cifrar/descifrar.
 */
export function transformCollectionsForLopd(
  current: RawCollections,
  encrypted: boolean,
  password: string
): RawCollections {
  if (encrypted && !password) {
    throw new Error("No se puede cifrar sin la contraseña maestra.");
  }

  const homeEntries = current.homes.encrypted
    ? decryptHomeEntries(current.homes.payload, password)
    : current.homes.entries;

  return {
    plates: transformPlates(current.plates, encrypted, password),
    parkingOk: transformParkingOk(current.parkingOk, encrypted, password),
    homes: encodeHomeState(homeEntries, encrypted, password),
  };
}

/**
 * Activa LOPD: guarda la contraseña, transforma todo con journal y
 * fija el indicador. Si la transformación falla no se ha escrito
 * nada y se retira la contraseña guardada, como hacía el flujo
 * anterior con su restauración.
 */
export async function enableLopdEncryption(password: string): Promise<void> {
  registerLopdRecovery();
  await saveMasterPassword(password);

  try {
    await runLopdTransform(true, (current) =>
      transformCollectionsForLopd(current, true, password)
    );
  } catch (migrationError) {
    const reason =
      migrationError instanceof Error
        ? migrationError.message
        : String(migrationError);
    try {
      await deleteMasterPassword();
    } catch (deleteError) {
      console.error(
        "No se pudo eliminar la contraseña tras fallar la activación:",
        deleteError
      );
      throw new Error(
        `Falló la activación (${reason}). No se pudo eliminar la contraseña guardada. Conserva la contraseña maestra y no borres los datos de la aplicación.`
      );
    }
    throw new Error(
      `No se pudo activar el cifrado: ${reason}. Se restauraron los datos originales.`
    );
  }

  // Datos ya transformados: si fijar el indicador falla, el journal
  // queda en "applied" y se cierra al próximo arranque. No se
  // anuncia éxito hasta fijarlo.
  try {
    await setEncryptionEnabled(true);
  } catch (flagError) {
    const reason =
      flagError instanceof Error ? flagError.message : String(flagError);
    throw new Error(
      `Los datos se cifraron pero no se pudo confirmar la activación (${reason}). Conserva la contraseña maestra y reinicia la aplicación para completarla.`
    );
  }

  try {
    await clearLopdJournal();
  } catch (error) {
    // El indicador ya está fijado; el journal se cerrará solo al
    // próximo arranque fijando el mismo valor.
    console.error("No se pudo cerrar el journal LOPD:", error);
  }
}

/**
 * Desactiva LOPD: transforma todo con journal y fija el indicador.
 * La contraseña maestra la elimina el llamador tras el éxito, como
 * hasta ahora (con su propio aviso si falla).
 */
export async function disableLopdEncryption(password: string): Promise<void> {
  registerLopdRecovery();

  try {
    await runLopdTransform(false, (current) =>
      transformCollectionsForLopd(current, false, password)
    );
  } catch (migrationError) {
    const reason =
      migrationError instanceof Error
        ? migrationError.message
        : String(migrationError);
    throw new Error(
      `No se pudo desactivar el cifrado: ${reason}. Se restauraron los datos y se mantuvo activado el cifrado.`
    );
  }

  try {
    await setEncryptionEnabled(false);
  } catch (flagError) {
    const reason =
      flagError instanceof Error ? flagError.message : String(flagError);
    throw new Error(
      `Los datos se descifraron pero no se pudo confirmar la desactivación (${reason}). Conserva la contraseña maestra y reinicia la aplicación para completarla.`
    );
  }

  try {
    await clearLopdJournal();
  } catch (error) {
    console.error("No se pudo cerrar el journal LOPD:", error);
  }
}
