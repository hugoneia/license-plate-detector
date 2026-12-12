import "react-native-get-random-values";
import CryptoJS from "crypto-js";
import * as SecureStore from "expo-secure-store";
import { pinLockoutMsForFailedAttempts } from "./pin-lockout";

export {
  decryptPlate,
  encryptPlate,
  isPlateEncrypted,
} from "./crypto-core";

const SECURE_KEYS = {
  MASTER_PASSWORD: "lpd_master_password",
  PIN_FAILED_ATTEMPTS: "lpd_pin_failed_attempts",
  PIN_LOCKED_UNTIL: "lpd_pin_locked_until",
  PIN_CODE: "lpd_pin_code",
  LOCK_ENABLED: "lpd_lock_enabled",
  ENCRYPTION_ENABLED: "lpd_encryption_enabled",
};

export async function saveMasterPassword(password: string): Promise<void> {
  try {
    await SecureStore.setItemAsync(SECURE_KEYS.MASTER_PASSWORD, password);
  } catch (error) {
    console.error("Error guardando contraseña maestra:", error);
    throw error;
  }
}

export async function getMasterPassword(): Promise<string | null> {
  try {
    const password = await SecureStore.getItemAsync(SECURE_KEYS.MASTER_PASSWORD);
    return password || null;
  } catch (error) {
    console.error("Error recuperando contraseña maestra:", error);
    return null;
  }
}

export async function deleteMasterPassword(): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(SECURE_KEYS.MASTER_PASSWORD);
  } catch (error) {
    console.error("Error eliminando contraseña maestra:", error);
    throw error;
  }
}

export async function savePinCode(pin: string): Promise<void> {
  try {
    const encryptedPin = CryptoJS.AES.encrypt(pin, "lpd_pin_salt").toString();
    await SecureStore.setItemAsync(SECURE_KEYS.PIN_CODE, encryptedPin);
    // PIN nuevo: el contador de intentos del anterior no se hereda.
    await writePinLockout({ failedAttempts: 0, lockedUntil: 0 });
  } catch (error) {
    console.error("Error guardando PIN:", error);
    throw error;
  }
}

// Copia en memoria del bloqueo por intentos: si SecureStore falla
// al persistirlo, la espera sigue aplicando en esta sesión.
let pinLockoutMemory = { failedAttempts: 0, lockedUntil: 0 };

async function readPinLockout(): Promise<{ failedAttempts: number; lockedUntil: number }> {
  try {
    const [attempts, lockedUntil] = await Promise.all([
      SecureStore.getItemAsync(SECURE_KEYS.PIN_FAILED_ATTEMPTS),
      SecureStore.getItemAsync(SECURE_KEYS.PIN_LOCKED_UNTIL),
    ]);
    const stored = {
      failedAttempts: Number(attempts) || 0,
      lockedUntil: Number(lockedUntil) || 0,
    };
    // Vale el mayor de memoria y disco: ninguno puede rebajar al otro.
    return {
      failedAttempts: Math.max(stored.failedAttempts, pinLockoutMemory.failedAttempts),
      lockedUntil: Math.max(stored.lockedUntil, pinLockoutMemory.lockedUntil),
    };
  } catch {
    return pinLockoutMemory;
  }
}

async function writePinLockout(state: { failedAttempts: number; lockedUntil: number }) {
  pinLockoutMemory = state;
  try {
    await Promise.all([
      SecureStore.setItemAsync(
        SECURE_KEYS.PIN_FAILED_ATTEMPTS,
        String(state.failedAttempts),
      ),
      SecureStore.setItemAsync(
        SECURE_KEYS.PIN_LOCKED_UNTIL,
        String(state.lockedUntil),
      ),
    ]);
  } catch (error) {
    console.error("Error guardando bloqueo por intentos de PIN:", error);
  }
}

/** Milisegundos que faltan para poder reintentar el PIN (0 = ya). */
export async function getPinLockoutRemainingMs(): Promise<number> {
  const { lockedUntil } = await readPinLockout();
  return Math.max(0, lockedUntil - Date.now());
}

export async function verifyPinCode(pin: string): Promise<boolean> {
  try {
    const lockout = await readPinLockout();
    if (lockout.lockedUntil > Date.now()) {
      // En espera: ni se comprueba el PIN, aunque sea el correcto.
      return false;
    }

    const encryptedPin = await SecureStore.getItemAsync(SECURE_KEYS.PIN_CODE);
    if (!encryptedPin) return false;

    const decrypted = CryptoJS.AES.decrypt(
      encryptedPin,
      "lpd_pin_salt",
    ).toString(CryptoJS.enc.Utf8);

    if (decrypted === pin) {
      if (lockout.failedAttempts > 0 || lockout.lockedUntil > 0) {
        await writePinLockout({ failedAttempts: 0, lockedUntil: 0 });
      }
      return true;
    }

    const failedAttempts = lockout.failedAttempts + 1;
    const waitMs = pinLockoutMsForFailedAttempts(failedAttempts);
    await writePinLockout({
      failedAttempts,
      lockedUntil: waitMs > 0 ? Date.now() + waitMs : 0,
    });
    return false;
  } catch (error) {
    console.error("Error verificando PIN:", error);
    return false;
  }
}

export async function deletePinCode(): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(SECURE_KEYS.PIN_CODE);
    await writePinLockout({ failedAttempts: 0, lockedUntil: 0 });
  } catch (error) {
    console.error("Error eliminando PIN:", error);
  }
}

export async function setLockEnabled(enabled: boolean): Promise<void> {
  try {
    await SecureStore.setItemAsync(
      SECURE_KEYS.LOCK_ENABLED,
      enabled ? "true" : "false",
    );
  } catch (error) {
    console.error("Error guardando estado de bloqueo:", error);
    throw error;
  }
}

/**
 * Lee si el bloqueo está activo lanzando si SecureStore falla: el
 * arranque lo usa para no abrir la app sin saber si hay bloqueo
 * (fail-closed). isLockEnabled es la versión tolerante para Ajustes.
 */
export async function readLockEnabled(): Promise<boolean> {
  const value = await SecureStore.getItemAsync(SECURE_KEYS.LOCK_ENABLED);
  return value === "true";
}

export async function isLockEnabled(): Promise<boolean> {
  try {
    return await readLockEnabled();
  } catch (error) {
    console.error("Error obteniendo estado del bloqueo:", error);
    return false;
  }
}

export async function setEncryptionEnabled(enabled: boolean): Promise<void> {
  try {
    await SecureStore.setItemAsync(
      SECURE_KEYS.ENCRYPTION_ENABLED,
      enabled ? "true" : "false",
    );
  } catch (error) {
    console.error("Error guardando estado de cifrado:", error);
    throw error;
  }
}

export async function isEncryptionEnabled(): Promise<boolean> {
  try {
    const value = await SecureStore.getItemAsync(SECURE_KEYS.ENCRYPTION_ENABLED);
    return value === "true";
  } catch (error) {
    console.error("Error obteniendo estado de cifrado:", error);
    return false;
  }
}
