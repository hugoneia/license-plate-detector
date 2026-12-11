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

export type PushHref = Parameters<ReturnType<typeof useRouter>["push"]>[0];

function getExpectedRouteName(href: PushHref): string | null {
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
 * El navegador raíz está listo si CUALQUIERA de las dos lecturas de estado
 * tiene clave. La lectura en vivo (contenedor) es la más fresca, pero tras
 * un intent en caliente puede no estar disponible en el instante del tap
 * (el contenedor aún no está montado y su getState() devuelve undefined);
 * la suscrita (useRootNavigationState) existe en cuanto la pantalla está
 * montada. Exigir solo la lectura en vivo dejaba el push atascado en el
 * bucle de espera hasta agotar los 120 intentos sin empujar nunca.
 */
export function isNavigationReady(
  liveState: NavigationStateLike | undefined,
  subscribedState: NavigationStateLike | undefined,
): boolean {
  return Boolean(liveState?.key || subscribedState?.key);
}

/**
 * La ruta está presente si CUALQUIERA de las dos lecturas la contiene.
 * Ninguna lectura es fiable al 100 % en el instante posterior a un intent
 * en caliente: la en vivo puede estar desactualizada o no existir si el
 * contenedor se está remontando, y la suscrita solo se actualiza cuando la
 * pantalla que llama re-renderiza (al quedar tapada por la nueva ruta puede
 * conservar el estado previo al push). Solo se reintenta cuando las DOS
 * coinciden en que la ruta no está: así un solo tap no empuja dos veces
 * (la regresión anterior a be9997d1) ni se pierde el push (la regresión
 * de be9997d1, que fiaba la verificación solo a la lectura en vivo).
 */
export function hasExpectedRoute(
  liveState: NavigationStateLike | undefined,
  subscribedState: NavigationStateLike | undefined,
  routeName: string,
): boolean {
  return (
    stateHasRoute(liveState, routeName) ||
    stateHasRoute(subscribedState, routeName)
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
 * La espera de la clave raíz y la verificación leen el estado de DOS
 * formas y ninguna decide sola (ver isNavigationReady y hasExpectedRoute):
 * en vivo desde el contenedor (navigationContainerRef.current.getState(),
 * la más fresca cuando el contenedor está montado) y suscrita
 * (useRootNavigationState, que existe en cuanto la pantalla está montada).
 * La lectura en vivo no se llama si el contenedor no está montado: el
 * getState() delegado de React Navigation registra NOT_INITIALIZED_ERROR
 * y devuelve undefined en ese caso.
 *
 * Además el reintento ya no es un router.push directo: espera otro
 * VERIFY_DELAY_MS y vuelve a comprobar justo antes de empujar, porque el
 * primer push viaja por la cola de expo-router y solo se despacha tras un
 * render; si solo iba lento, la ruta ya habrá aparecido y el reintento no
 * duplica el mapa.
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
    (href: PushHref) => {
      const attempt = ++navigationAttemptRef.current;
      let attempts = 0;
      let retried = false;

      const isCurrentAttempt = () => attempt === navigationAttemptRef.current;

      // Estado raíz actual por las dos vías (en vivo + suscrita). La
      // lectura en vivo solo se intenta si el contenedor está montado.
      const readStates = (): {
        liveState: NavigationStateLike | undefined;
        subscribedState: NavigationStateLike | undefined;
      } => {
        let liveState: NavigationStateLike | undefined;
        const container = containerRef.current?.current;
        if (container) {
          try {
            liveState = container.getState() as NavigationStateLike | undefined;
          } catch {
            // Contenedor no listo: se usa solo el estado suscrito.
          }
        }
        return {
          liveState,
          subscribedState: rootNavigationStateRef.current as
            | NavigationStateLike
            | undefined,
        };
      };

      const routeIsPresent = (routeName: string): boolean => {
        const { liveState, subscribedState } = readStates();
        return hasExpectedRoute(liveState, subscribedState, routeName);
      };

      const verifyAndRetry = () => {
        if (!isCurrentAttempt()) return;

        const expectedRoute = getExpectedRouteName(href);
        if (!expectedRoute) return;

        if (routeIsPresent(expectedRoute)) return;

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
        // Esperar antes de reintentar y volver a comprobar justo antes de
        // empujar: el primer push puede seguir en la cola de expo-router.
        setTimeout(() => {
          if (!isCurrentAttempt()) return;
          if (routeIsPresent(expectedRoute)) return;

          const { liveState, subscribedState } = readStates();
          if (!isNavigationReady(liveState, subscribedState)) {
            console.error(
              "[LPD][NAV] El navegador raíz no está listo para reintentar el push:",
              href,
            );
            return;
          }

          try {
            router.push(href);
            setTimeout(() => {
              if (!isCurrentAttempt()) return;
              if (!routeIsPresent(expectedRoute)) {
                console.error(
                  "[LPD][NAV] La ruta no cambió tras reintentar el push:",
                  href,
                );
              }
            }, VERIFY_DELAY_MS);
          } catch (error) {
            console.error("[LPD][NAV] Error al reintentar el push:", error);
          }
        }, VERIFY_DELAY_MS);
      };

      const attemptNavigation = () => {
        if (!isCurrentAttempt()) return;

        attempts += 1;

        const { liveState, subscribedState } = readStates();
        if (!isNavigationReady(liveState, subscribedState)) {
          if (attempts < MAX_ATTEMPTS) {
            requestAnimationFrame(attemptNavigation);
          } else {
            console.error(
              "[LPD][NAV] Tiempo agotado esperando al navegador raíz.",
              {
                liveKey: liveState?.key ?? null,
                subscribedKey: subscribedState?.key ?? null,
              },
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
