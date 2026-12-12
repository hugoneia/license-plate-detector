import * as FileSystem from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";
import { AppState } from "react-native";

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
// Al compartir a la propia app (o cancelar tras elegirla), la
// promesa de Sharing.shareAsync puede no resolverse nunca en
// Android: el intent vuelve a la misma actividad y no hay
// resultado que entregar. Sin red de seguridad, el finally de
// los llamantes no se ejecuta y AJUSTES queda en "Exportando..."
// bloqueado. Por eso no se espera solo a esa promesa: si la app
// salió a segundo plano (selector de destino) y volvió a primer
// plano, se le da una breve gracia para resolverse y, si sigue
// colgada, la exportación se da por terminada (el resultado es
// desconocido, y los llamantes ya no anuncian éxito al compartir).
// El límite absoluto cubre el caso de que ni siquiera haya
// transición de AppState; con el selector abierto no se puede
// tocar la pantalla de detrás, así que desbloquear no permite
// lanzar otra exportación encima.
const SHARE_RETURN_GRACE_MS = 1000;
const SHARE_ABSOLUTE_TIMEOUT_MS = 45 * 1000;

type AppStateSubscribe = (
  listener: (state: string) => void
) => { remove: () => void };

export function waitForShareToSettle(
  sharePromise: Promise<void>,
  subscribeAppState: AppStateSubscribe,
  options?: {
    returnGraceMs?: number;
    absoluteTimeoutMs?: number;
    signal?: AbortSignal;
  }
): Promise<void> {
  const returnGraceMs = options?.returnGraceMs ?? SHARE_RETURN_GRACE_MS;
  const absoluteTimeoutMs =
    options?.absoluteTimeoutMs ?? SHARE_ABSOLUTE_TIMEOUT_MS;

  return new Promise<void>((resolve, reject) => {
    let finished = false;
    let leftForeground = false;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;

    const onAbort = () => finish();
    if (options?.signal) {
      if (options.signal.aborted) {
        // Cancelado antes de empezar a esperar: no hay nada que
        // desbloquear, se resuelve en el acto (el llamante mira
        // signal.aborted para saber que fue cancelación).
        sharePromise.catch(() => {});
        resolve();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    const subscription = subscribeAppState((state) => {
      if (finished) {
        return;
      }
      if (state !== "active") {
        leftForeground = true;
        if (graceTimer) {
          clearTimeout(graceTimer);
          graceTimer = null;
        }
        return;
      }
      if (leftForeground && !graceTimer) {
        graceTimer = setTimeout(finish, returnGraceMs);
      }
    });

    const absoluteTimer = setTimeout(finish, absoluteTimeoutMs);

    function cleanup() {
      options?.signal?.removeEventListener("abort", onAbort);
      subscription.remove();
      clearTimeout(absoluteTimer);
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
    }

    function finish() {
      if (finished) {
        return;
      }
      finished = true;
      cleanup();
      resolve();
    }

    sharePromise.then(
      () => finish(),
      (error) => {
        if (finished) {
          // Rechazo tardío tras la red de seguridad: ya se
          // desbloqueó la pantalla, no debe quedar sin manejar.
          return;
        }
        finished = true;
        cleanup();
        reject(error);
      }
    );
  });
}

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
  dialogTitle: string,
  options?: { signal?: AbortSignal }
): Promise<"shared" | "unavailable" | "cancelled"> {
  const signal = options?.signal;
  if (signal?.aborted) {
    return "cancelled";
  }
  const cacheDirectory = FileSystem.cacheDirectory;
  if (!cacheDirectory) {
    throw new Error("No está disponible el almacenamiento temporal de la aplicación.");
  }
  await sweepStaleExports(cacheDirectory);
  if (signal?.aborted) {
    return "cancelled";
  }

  const tempPath = `${cacheDirectory}${fileName}`;
  await FileSystem.writeAsStringAsync(tempPath, content);
  try {
    if (signal?.aborted) {
      return "cancelled";
    }
    const isAvailable = await Sharing.isAvailableAsync();
    if (!isAvailable) {
      return "unavailable";
    }
    if (signal?.aborted) {
      // Cancelado mientras se preparaba: no se abre el selector.
      return "cancelled";
    }
    await waitForShareToSettle(
      Sharing.shareAsync(tempPath, {
        mimeType: "text/csv",
        dialogTitle,
      }),
      (listener) => AppState.addEventListener("change", listener),
      { signal }
    );
    // Si el usuario pulsó Cancelar en el overlay mientras se
    // esperaba (p. ej. tras volver del selector), la espera se
    // resuelve por la cancelación y no se anuncia éxito. El
    // selector del sistema, si sigue abierto, se cancela con su
    // propio botón; compartir a la propia app sigue desbloqueando
    // por la red de seguridad de vuelta a primer plano.
    return signal?.aborted ? "cancelled" : "shared";
  } finally {
    setTimeout(() => {
      void deleteQuietly(tempPath);
    }, DELETE_AFTER_SHARE_MS);
  }
}
