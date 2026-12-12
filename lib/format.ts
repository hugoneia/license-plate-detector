/**
 * Formateadores compartidos. Cada helper reproduce exactamente la
 * salida que antes se construía inline en cada pantalla (mismo
 * locale, mismos decimales y mismo separador según el llamante).
 */

export function formatDateEs(date: Date): string {
  return date.toLocaleDateString("es-ES");
}

export function formatTimeEs(date: Date): string {
  return date.toLocaleTimeString("es-ES");
}

export function formatCoords(
  latitude: number | undefined,
  longitude: number | undefined,
  decimals: number,
  separator = ", "
): string {
  return `${latitude?.toFixed(decimals)}${separator}${longitude?.toFixed(decimals)}`;
}

/**
 * Convierte comas decimales españolas (40,40) a puntos (40.40)
 * manteniendo la coma que separa latitud y longitud.
 */
export function normalizeDecimalCommas(input: string): string {
  return input.replace(/(\d),(\d)/g, "$1.$2");
}
