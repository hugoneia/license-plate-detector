import { useCallback, useRef } from "react";
import { InteractionManager } from "react-native";
import {
  useNavigationContainerRef,
  useRouter,
  useRootNavigationState,
} from "expo-router";

// Tiempo máximo que se espera a que InteractionManager libere sus
// interacciones antes de navegar igualmente. Un Animated.loop infinito
// (p. ej. el pulso del indicador GPS de Cámara) puede retener el handle
// de InteractionManager para siempre mientras el GPS está apagado, y sin
// este timeout el push quedaría atascado en silencio.
const INTERACTION_TIMEOUT_MS = 300;
// Intentos con requestAnimationFrame esperando a que el navegador raíz
// tenga clave (tras reconstruir la navegación por un intent, por ejemplo).
const MAX_ATTEMPTS = 120;
// Tiempo tras el push para comprobar que la ruta realmente cambió.
const VERIFY_DELAY_MS = 400;

type NavigationStateLike = {
  key?: string;
  routes?: Array<{ name?: string; state?: NavigationStateLike }>;
};

function getExpectedRouteName(
  href: Parameters<ReturnType<typeof useRouter>["push"]>[0],
): string | null {
  const rawPath = typeof href === "string" ? href : (href.pathname ?? "");
  const path = rawPath.split("?")[0];
  const segments = path
    .split("/")
    .filter((segment) => segment && !segment.startsWith("("));
  return segments.length > 0 ? segments[segments.length - 1] : null;
}

function stateHasRoute(
  state: NavigationStateLike | undefined,
  routeName: string,
): boolean {
  if (!state?.routes) return false;
  return state.routes.some(
    (route) =>
      route.name === routeName || stateHasRoute(route.state, routeName),
  );
}

/**
 * push que no se pierde aunque la navegación se haya reconstruido por un
 * intent o InteractionManager esté retenido por una animación infinita:
 * - Compite runAfterInteractions con un timeout de 300 ms.
 * - Un tap nuevo sustituye al intento anterior en curso en vez de
 *   descartarse en silencio (patrón de contador).
 * - Verifica tras el push que la ruta cambió y reintenta una vez si no.
 *
 * La verificación lee el estado EN VIVO del contenedor de navegación
 * (navigationContainerRef.current.getState()), no el estado suscrito
 * (useRootNavigationState): ese estado solo se actualiza cuando la
 * pantalla que llama re-renderiza, y en cuanto el primer push tiene
 * éxito esa pantalla queda tapada por la nueva ruta y deja de
 * re-renderizar, así que el ref conservaría el estado previo al push.
 * La verificación concluiría (mal) que la ruta no cambió y reintentaría,
 * empujando una segunda copia de la misma ruta — había que volver dos
 * veces para cerrar el mapa. Con la lectura en vivo, un solo tap solo
 * empuja una vez.
 */
export function usePushWhenReady() {
  const router = useRouter();
  const rootNavigationState = useRootNavigationState();
  const navigationContainerRef = useNavigationContainerRef();

  const rootNavigationStateRef = useRef(rootNavigationState);
  rootNavigationStateRef.current = rootNavigationState;
  const containerRef = useRef(navigationContainerRef);
  containerRef.current = navigationContainerRef;
  const navigationAttemptRef = useRef(0);

  return useCallback(
    (href: Parameters<typeof router.push>[0]) => {
      const attempt = ++navigationAttemptRef.current;
      let attempts = 0;
      let retried = false;

      const isCurrentAttempt = () =>
        attempt === navigationAttemptRef.current;

      // Estado raíz actual leído en vivo del contenedor, sin depender de
      // que la pantalla que llama haya re-renderizado. Si el contenedor
      // aún no está montado, se usa el estado suscrito como respaldo.
      const getCurrentRootState = (): NavigationStateLike | undefined => {
        try {
          const liveState = containerRef.current?.current?.getState() as
            | NavigationStateLike
            | undefined;
          if (liveState) return liveState;
        } catch {
          // Contenedor no listo: se usa el estado suscrito de abajo.
        }
        return rootNavigationStateRef.current as
          | NavigationStateLike
          | undefined;
      };

      const verifyAndRetry = () => {
        if (!isCurrentAttempt()) return;

        const expectedRoute = getExpectedRouteName(href);
        if (!expectedRoute) return;

        const state = getCurrentRootState();
        if (stateHasRoute(state, expectedRoute)) return;

        if (retried) {
          console.error(
            "[LPD][NAV] La ruta no cambió tras reintentar el push:",
            href,
          );
          return;
        }

        retried = true;
        console.warn(
          "[LPD][NAV] La ruta no cambió tras el push; se reintenta una vez:",
          href,
        );
        try {
          router.push(href);
          setTimeout(() => {
            if (!isCurrentAttempt()) return;
            const afterRetry = getCurrentRootState();
            if (!stateHasRoute(afterRetry, expectedRoute)) {
              console.error(
                "[LPD][NAV] La ruta no cambió tras reintentar el push:",
                href,
              );
            }
          }, VERIFY_DELAY_MS);
        } catch (error) {
          console.error("[LPD][NAV] Error al reintentar el push:", error);
        }
      };

      const attemptNavigation = () => {
        if (!isCurrentAttempt()) return;

        attempts += 1;

        if (!getCurrentRootState()?.key) {
          if (attempts < MAX_ATTEMPTS) {
            requestAnimationFrame(attemptNavigation);
          } else {
            console.error(
              "[LPD][NAV] Tiempo agotado esperando al navegador raíz.",
            );
          }
          return;
        }

        try {
          router.push(href);
          setTimeout(verifyAndRetry, VERIFY_DELAY_MS);
        } catch (error) {
          if (attempts < MAX_ATTEMPTS) {
            requestAnimationFrame(attemptNavigation);
            return;
          }

          console.error(
            "[LPD][NAV] No se pudo abrir la ruta después de varios intentos",
            error,
          );
        }
      };

      // No depender solo de runAfterInteractions: una animación infinita
      // puede retener su handle para siempre. El timeout gana la carrera
      // y el push se intenta igualmente.
      let started = false;
      const start = () => {
        if (started) return;
        started = true;
        requestAnimationFrame(attemptNavigation);
      };
      InteractionManager.runAfterInteractions(start);
      setTimeout(start, INTERACTION_TIMEOUT_MS);
    },
    [router],
  );
}
