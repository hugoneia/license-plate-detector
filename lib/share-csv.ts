import * as FileSystem from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";

/**
 * Escribe el CSV en caché y lo comparte, en el mismo orden que
 * antes repetía cada pantalla (escribir, comprobar disponibilidad,
 * compartir). Los mensajes quedan en cada llamante.
 *
 * El fichero temporal se borra tras compartir: no al instante,
 * porque la app receptora puede seguir leyéndolo un rato después de
 * que el selector se cierre (borrarlo en el acto rompe envíos a
 * apps lentas), sino a los dos minutos; y cada exportación barre
 * además las exportaciones anteriores de más de diez minutos que
 * hubieran quedado si la app se cerró antes del borrado. Antes las
 * exportaciones (con todas las matrículas) se quedaban en caché
 * indefinidamente. Solo se tocan los prefijos de exportación
 * conocidos: la cola de CSV compartidos (parking-ok-shared-*) no se
 * barre nunca desde aquí.
 */
const EXPORT_PREFIXES = [
  "zonas_exclusion_",
  "matrículas_",
  "parking-ok_",
  "domicilios_",
];
const DELETE_AFTER_SHARE_MS = 2 * 60 * 1000;
const STALE_EXPORT_MS = 10 * 60 * 1000;

async function deleteQuietly(path: string): Promise<void> {
  try {
    await FileSystem.deleteAsync(path, { idempotent: true });
  } catch {
    // La caché la puede limpiar Android en cualquier momento.
  }
}

async function sweepStaleExports(cacheDirectory: string): Promise<void> {
  try {
    const names = await FileSystem.readDirectoryAsync(cacheDirectory);
    const now = Date.now();
    for (const name of names) {
      if (!EXPORT_PREFIXES.some((prefix) => name.startsWith(prefix))) {
        continue;
      }
      const path = `${cacheDirectory}${name}`;
      const info = await FileSystem.getInfoAsync(path);
      if (
        info.exists &&
        typeof info.modificationTime === "number" &&
        now - info.modificationTime * 1000 > STALE_EXPORT_MS
      ) {
        await deleteQuietly(path);
      }
    }
  } catch {
    // Barrer es best-effort: nunca debe bloquear la exportación.
  }
}

export async function shareCsvFile(
  fileName: string,
  content: string,
  dialogTitle: string
): Promise<"shared" | "unavailable"> {
  const cacheDirectory = FileSystem.cacheDirectory;
  if (!cacheDirectory) {
    throw new Error("No está disponible el almacenamiento temporal de la aplicación.");
  }
  await sweepStaleExports(cacheDirectory);

  const tempPath = `${cacheDirectory}${fileName}`;
  await FileSystem.writeAsStringAsync(tempPath, content);
  try {
    const isAvailable = await Sharing.isAvailableAsync();
    if (!isAvailable) {
      return "unavailable";
    }
    await Sharing.shareAsync(tempPath, {
      mimeType: "text/csv",
      dialogTitle,
    });
    return "shared";
  } finally {
    setTimeout(() => {
      void deleteQuietly(tempPath);
    }, DELETE_AFTER_SHARE_MS);
  }
}
