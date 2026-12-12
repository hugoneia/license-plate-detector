/**
 * Formato estricto de matrícula española ordinaria:
 * 4 números + 3 consonantes.
 *
 * No permite las vocales A, E, I, O, U ni la letra Ñ.
 */
export const SPANISH_PLATE_REGEX =
  /^\d{4}[BCDFGHJKLMNPRSTVWXYZ]{3}$/;

/**
 * Normaliza una matrícula sin aplicar correcciones OCR.
 *
 * Solo elimina espacios exteriores y convierte a mayúsculas.
 * La validación sigue siendo estricta.
 */
export function normalizeSpanishPlate(plate: string): string {
  return plate.trim().toUpperCase();
}

/**
 * Comprueba si una matrícula cumple exactamente
 * el formato español de 4 números + 3 consonantes.
 */
export function isValidSpanishPlate(plate: string): boolean {
  return SPANISH_PLATE_REGEX.test(normalizeSpanishPlate(plate));
}

/**
 * Normaliza quitando TODO el whitespace interno (variante compacta
 * usada para comparar matrículas). Distinta de normalizeSpanishPlate,
 * que conserva espacios internos para la validación estricta.
 */
export function normalizePlateCompact(plate: string): string {
  return plate.trim().toUpperCase().replace(/\s+/g, "");
}

/**
 * Autocompleta con ceros a la izquierda la cifra de una matrícula
 * europea (XXXXYYY) mientras se escribe: "7M" -> "0007M".
 * Solo actúa cuando la cifra no empieza por "0" y ya aparece la
 * primera consonante; no toca comandos ("/...") ni ningún otro texto.
 */
export function autocompletePlateWithLeadingZeros(value: string): string {
  const match = /^([1-9]\d{0,2})([BCDFGHJKLMNPRSTVWXYZ]{1,3})$/.exec(value);
  if (!match) {
    return value;
  }
  return `${match[1].padStart(4, "0")}${match[2]}`;
}
