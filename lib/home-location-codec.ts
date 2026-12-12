import CryptoJS from "crypto-js";

import { normalizePlateCompact as normalizePlate } from "@/lib/license-plate";
import type { RawHomeEntry, RawHomeState } from "@/lib/sqlite-core";

/**
 * Codec del formato almacenado de domicilios, extraído de
 * home-location-storage para compartirlo entre el fallback
 * AsyncStorage, la migración a SQLite y la migración LOPD sin
 * imports circulares.
 *
 * Formato histórico (AsyncStorage "home_location_records"):
 *   { version: 1, encrypted: false, entries: [...] }
 *   { version: 1, encrypted: true, payload: "<AES del JSON>" }
 * Con LOPD el conjunto entero va en un único payload; ese payload
 * se migra a SQLite tal cual, sin descifrar.
 */

export type HomeLocation = RawHomeEntry;

const STORAGE_VERSION = 1;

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

export function validateHomeEntries(value: unknown): HomeLocation[] {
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

/** Parsea el valor crudo de AsyncStorage a estado almacenado. */
export function parseStoredHomeValue(raw: string): RawHomeState {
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

    return { encrypted: true, payload: value.payload };
  }

  if (value.encrypted === false && "entries" in value) {
    return { encrypted: false, entries: validateHomeEntries(value.entries) };
  }

  throw new Error("El almacenamiento de domicilios no tiene un formato válido.");
}

/** Serializa el estado almacenado al formato histórico de AsyncStorage. */
export function serializeHomeState(state: RawHomeState): string {
  if (state.encrypted) {
    const stored: EncryptedStorage = {
      version: STORAGE_VERSION,
      encrypted: true,
      payload: state.payload,
    };
    return JSON.stringify(stored);
  }

  const stored: PlainStorage = {
    version: STORAGE_VERSION,
    encrypted: false,
    entries: state.entries,
  };
  return JSON.stringify(stored);
}

export function decryptHomeEntries(
  payload: string,
  password: string
): HomeLocation[] {
  const decrypted = CryptoJS.AES.decrypt(payload, password).toString(
    CryptoJS.enc.Utf8
  );

  if (!decrypted) {
    throw new Error("No se pudieron descifrar los domicilios.");
  }

  return validateHomeEntries(JSON.parse(decrypted));
}

export function encryptHomeEntries(
  entries: HomeLocation[],
  password: string
): string {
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

  return payload;
}

/**
 * Codifica entradas lógicas al estado almacenado según LOPD.
 * Fail-closed: cifrar sin contraseña lanza y no se guarda nada.
 */
export function encodeHomeState(
  entries: HomeLocation[],
  encrypted: boolean,
  password?: string
): RawHomeState {
  if (encrypted) {
    return {
      encrypted: true,
      payload: encryptHomeEntries(entries, password ?? ""),
    };
  }
  return { encrypted: false, entries };
}
