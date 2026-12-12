import * as FileSystem from "expo-file-system/legacy";

/**
 * Límite de tamaño al importar CSV. Un CSV de 50.000 registros ocupa
 * unos 3 MB, así que 25 MB es generoso de sobra; sin límite, elegir
 * por error un fichero enorme (un vídeo renombrado, un backup) hacía
 * que readAsStringAsync lo cargara entero en memoria y la app se
 * quedara colgada o se cerrara. Se comprueba el tamaño antes de leer
 * (selector/getInfo) y la longitud del texto después, por si el
 * tamaño no venía informado. La lectura además tiene timeout: si el
 * proveedor de documentos se queda colgado, la importación falla con
 * un mensaje en vez de dejar el indicador girando para siempre.
 */
export const MAX_CSV_FILE_BYTES = 25 * 1024 * 1024;
export const CSV_READ_TIMEOUT_MS = 30_000;

export function csvTooLargeMessage(sizeBytes?: number | null): string {
  const maxMb = Math.round(MAX_CSV_FILE_BYTES / (1024 * 1024));
  if (typeof sizeBytes === "number" && sizeBytes > 0) {
    const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(1).replace(".", ",");
    return `El archivo CSV es demasiado grande (${sizeMb} MB). El máximo permitido es ${maxMb} MB.`;
  }
  return `El archivo CSV es demasiado grande. El máximo permitido es ${maxMb} MB.`;
}

export function assertCsvSizeWithinLimit(
  sizeBytes: number | undefined | null
): void {
  if (typeof sizeBytes === "number" && sizeBytes > MAX_CSV_FILE_BYTES) {
    throw new Error(csvTooLargeMessage(sizeBytes));
  }
}

/** true si el error ya lleva un mensaje claro para el usuario. */
export function isCsvLimitOrTimeoutError(error: unknown): error is Error {
  return (
    error instanceof Error &&
    (error.message.startsWith("El archivo CSV es demasiado grande") ||
      error.message.startsWith("La lectura del archivo CSV tardó demasiado"))
  );
}

export async function readCsvTextWithLimit(
  uri: string,
  knownSizeBytes?: number | null
): Promise<string> {
  assertCsvSizeWithinLimit(knownSizeBytes);

  try {
    const info = await FileSystem.getInfoAsync(uri);
    if (info.exists && typeof info.size === "number") {
      assertCsvSizeWithinLimit(info.size);
    }
  } catch (error) {
    if (isCsvLimitOrTimeoutError(error)) throw error;
    // Si getInfo no sabe el tamaño (content:// de algunos
    // proveedores), se sigue: queda la comprobación tras leer.
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          "La lectura del archivo CSV tardó demasiado y se ha cancelado. Inténtalo de nuevo."
        )
      );
    }, CSV_READ_TIMEOUT_MS);
  });

  try {
    const text = await Promise.race([
      FileSystem.readAsStringAsync(uri),
      timeout,
    ]);
    // Longitud en caracteres como aproximación a bytes: un CSV de
    // matrículas es ASCII salvo cabeceras, así que no se rechaza
    // nada legítimo por esta vía.
    assertCsvSizeWithinLimit(text.length);
    return text;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
