import { SPANISH_PLATE_REGEX } from "./license-plate";
import CryptoJS from "crypto-js";

/**
 * Verifica si una cadena es una matrícula española válida en texto plano
 * o si tiene el formato Base64 habitual del cifrado AES de CryptoJS.
 */
export function isPlateEncrypted(plateText: string): boolean {
  if (!plateText || plateText.length === 0) return false;

  if (SPANISH_PLATE_REGEX.test(plateText.toUpperCase())) {
    return false;
  }

  return /^[A-Za-z0-9+/=]+$/.test(plateText) && plateText.length > 20;
}

/**
 * Cifra una matrícula usando AES y devuelve Base64 compatible con
 * CryptoJS.
 *
 * Fail-closed: sin contraseña, con matrícula vacía o ante cualquier
 * fallo de cifrado lanza un error en vez de devolver el texto plano.
 * Devolver la matrícula en claro hacía que guardar/exportar con LOPD
 * activo pudiera persistir o compartir matrículas sin cifrar
 * anunciando éxito. Los llamadores ya tratan el error (diálogo o
 * alerta existente) y no escriben nada.
 */
export function encryptPlate(plateText: string, password: string): string {
  if (!plateText) {
    throw new Error("No se puede cifrar una matrícula vacía.");
  }

  if (!password) {
    throw new Error(
      "El cifrado LOPD está activo, pero no se encontró la contraseña maestra. No se ha guardado ni exportado nada en claro."
    );
  }

  if (isPlateEncrypted(plateText)) return plateText;

  let encrypted: string;
  try {
    encrypted = CryptoJS.AES.encrypt(plateText.toUpperCase(), password).toString();
  } catch (error) {
    console.error("Error cifrando matrícula:", error);
    throw new Error(
      "No se ha podido cifrar una matrícula. No se ha guardado ni exportado nada en claro."
    );
  }

  if (!isPlateEncrypted(encrypted)) {
    throw new Error(
      "No se ha podido verificar el cifrado de una matrícula. No se ha guardado ni exportado nada en claro."
    );
  }

  return encrypted;
}

/** Descifra una matrícula y valida que el resultado mantenga el formato español. */
export function decryptPlate(
  encryptedText: string,
  password: string,
): string | null {
  if (!encryptedText || !password) return null;

  try {
    const decrypted = CryptoJS.AES.decrypt(encryptedText, password).toString(
      CryptoJS.enc.Utf8,
    );

    if (
      decrypted &&
      SPANISH_PLATE_REGEX.test(decrypted.toUpperCase())
    ) {
      return decrypted.toUpperCase();
    }

    return null;
  } catch (error) {
    console.error("Error descifrando matrícula:", error);
    return null;
  }
}
