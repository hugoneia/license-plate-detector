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

/**
 * Parsea "lat,lng" del editor GPS de forma estricta: cada parte debe
 * ser un número completo (se rechaza "40abc", que parseFloat aceptaba
 * como 40) y estar en rango. Las comas decimales españolas se
 * normalizan antes, como siempre. Latitud o longitud 0 son válidas.
 */
export function parseCoordinateInput(
  input: string
): { latitude: number; longitude: number } | null {
  // No se puede normalizar a ciegas con normalizeDecimalCommas:
  // "0,0" y "90,180" (enteros, sin decimales) se convertirían en un
  // solo número. Se decide por número de trozos separados por coma:
  // 2 = ya es "lat,lng"; 4 = ambas con coma decimal española;
  // 3 = solo la latitud lleva coma decimal (el comportamiento que
  // ya tenía la normalización anterior).
  const tokens = input.trim().split(",").map((part) => part.trim());
  let latitudeText: string;
  let longitudeText: string;
  if (tokens.length === 2) {
    [latitudeText, longitudeText] = tokens;
  } else if (tokens.length === 3) {
    // Una sola coma decimal: si la latitud ya lleva punto o el
    // segundo trozo lleva signo, la coma decimal es la de la
    // longitud ("40.340719,-3,666870"); si no, la de la latitud
    // ("40,340719,-3.666870").
    if (tokens[0].includes(".") || /^[+-]/.test(tokens[1])) {
      latitudeText = tokens[0];
      longitudeText = `${tokens[1]}.${tokens[2]}`;
    } else {
      latitudeText = `${tokens[0]}.${tokens[1]}`;
      longitudeText = tokens[2];
    }
  } else if (tokens.length === 4) {
    latitudeText = `${tokens[0]}.${tokens[1]}`;
    longitudeText = `${tokens[2]}.${tokens[3]}`;
  } else {
    return null;
  }

  const numberPattern = /^[+-]?(\d+(\.\d*)?|\.\d+)$/;
  if (!numberPattern.test(latitudeText) || !numberPattern.test(longitudeText)) {
    return null;
  }

  const latitude = Number(latitudeText);
  const longitude = Number(longitudeText);
  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    latitude < -90 ||
    latitude > 90 ||
    longitude < -180 ||
    longitude > 180
  ) {
    return null;
  }

  return { latitude, longitude };
}

/**
 * "YYYY-MM-DD HH:mm:ss" en hora local, el formato del editor de
 * fecha. Antes la fecha salía de toISOString() (UTC) y la hora de
 * toTimeString() (local): cerca de medianoche el editor mostraba el
 * día anterior o el siguiente con la hora local, y guardar sin tocar
 * nada desplazaba el registro un día.
 */
export function formatLocalDateTimeInput(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}
