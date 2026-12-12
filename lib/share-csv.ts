import * as FileSystem from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";

/**
 * Escribe el CSV en caché y lo comparte, en el mismo orden que
 * antes repetía cada pantalla (escribir, comprobar disponibilidad,
 * compartir). Los mensajes quedan en cada llamante.
 */
export async function shareCsvFile(
  fileName: string,
  content: string,
  dialogTitle: string
): Promise<"shared" | "unavailable"> {
  const tempPath = `${FileSystem.cacheDirectory}${fileName}`;
  await FileSystem.writeAsStringAsync(tempPath, content);
  const isAvailable = await Sharing.isAvailableAsync();
  if (!isAvailable) {
    return "unavailable";
  }
  await Sharing.shareAsync(tempPath, {
    mimeType: "text/csv",
    dialogTitle,
  });
  return "shared";
}
