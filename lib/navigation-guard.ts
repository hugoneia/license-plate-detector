/**
 * Guarda global de navegación programática.
 *
 * En expo-router 57, navegar antes de que el navegador raíz esté
 * listo no es un no-op: lanza "Attempted to navigate before
 * mounting the Root Layout component" y cierra la app.
 * - router.push/navigate/replace solo encolan la acción; la cola se
 *   vacía en un efecto pasivo del NavigationContainer
 *   (useImperativeApiEmitter -> routingQueue.run) y ahí
 *   getNavigateAction llama a store.assertIsReady(), que lanza si
 *   navigationRef.isReady() es false en ese instante, aunque el
 *   contenedor ya esté montado (ref.current !== null). Solo se
 *   descarta en silencio si ref.current es null.
 * - router.back() y router.setParams() llaman a assertIsReady() de
 *   forma síncrona en el propio llamante.
 *
 * isReady() del navigationContainerRef raíz es exactamente la señal
 * que comprueba assertIsReady (listeners.focus[0] != null en
 * BaseNavigationContainer: el navegador hijo ha registrado su
 * listener de foco). Es una lectura en vivo, a diferencia de
 * useRootNavigationState, que en router 57 ya no está suscrito y
 * puede ser una foto obsoleta.
 *
 * Regla: ninguna navegación propia se ejecuta con isReady() ===
 * false. Se encola y se ejecuta en cuanto el navegador está listo;
 * si nunca llega a estarlo dentro del presupuesto, se abandona con
 * log discriminante en vez de cerrar la app. El usuario puede
 * reintentar el tap.
 */

export type NavigationReadyCheck = () => boolean;

export function isNavigationReady(
  container: { isReady?: unknown } | null | undefined,
): boolean {
  try {
    return Boolean(
      container &&
        typeof container.isReady === "function" &&
        (container.isReady as () => unknown).call(container),
    );
  } catch {
    return false;
  }
}

export type RunWhenNavigationReadyOptions = {
  /** Lectura en vivo de navigationContainerRef.isReady(). */
  isReady: NavigationReadyCheck;
  /** Navegación a ejecutar una sola vez, ya con el navegador listo. */
  action: () => void;
  /** Origen de la navegación, para el log discriminante. */
  label: string;
  intervalMs?: number;
  /** Intentos máximos de espera (1 = solo el intento inmediato). */
  maxAttempts?: number;
};

const DEFAULT_INTERVAL_MS = 400;
// ~6 s de espera: cubre un remontaje en caliente tras un intent;
// si el contenedor queda desincronizado para siempre, se abandona
// sin navegar (antes ese camino cerraba la app) y el tap se puede
// repetir.
const DEFAULT_MAX_ATTEMPTS = 16;

/**
 * Ejecuta `action` en cuanto el navegador raíz está listo.
 * Devuelve una función para cancelar la espera (p. ej. al
 * desmontar o perder el foco); si ya se ejecutó, no hace nada.
 * La acción se ejecuta como máximo una vez.
 */
export function runWhenNavigationReady(
  options: RunWhenNavigationReadyOptions,
): () => void {
  const {
    isReady,
    action,
    label,
    intervalMs = DEFAULT_INTERVAL_MS,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
  } = options;

  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let attempts = 0;

  const attempt = () => {
    if (cancelled) return;
    attempts += 1;

    let ready = false;
    try {
      ready = Boolean(isReady());
    } catch {
      ready = false;
    }

    if (ready) {
      try {
        action();
        if (attempts > 1) {
          console.log(
            `[LPD][NAV-GUARD] Navegación ejecutada al estar listo el navegador: ${label}`,
            { attempts },
          );
        }
        return;
      } catch (error) {
        // assertIsReady puede seguir lanzando si el navegador se
        // desmonta entre la comprobación y la acción (back/
        // setParams son síncronos): se trata como "aún no listo" y
        // se reintenta dentro del presupuesto, nunca se propaga.
        console.warn(
          `[LPD][NAV-GUARD] Navegación rechazada pese a isReady; se reintenta: ${label}`,
          { attempts, error },
        );
      }
    }

    if (attempts >= maxAttempts) {
      console.error(
        `[LPD][NAV-GUARD] Navegador raíz nunca listo; navegación abandonada sin cerrar la app: ${label}`,
        { attempts },
      );
      return;
    }

    if (attempts === 1) {
      console.warn(
        `[LPD][NAV-GUARD] Navegador raíz no listo; navegación encolada: ${label}`,
      );
    }
    timer = setTimeout(attempt, intervalMs);
  };

  attempt();

  return () => {
    cancelled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}
