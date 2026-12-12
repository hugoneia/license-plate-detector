import { useCallback, useRef } from "react";
import { InteractionManager } from "react-native";
import {
  useNavigationContainerRef,
  usePathname,
  useRouter,
} from "expo-router";

// Tiempo máximo que se espera a que InteractionManager libere sus
// interacciones antes de navegar igualmente. Un Animated.loop infinito
// (p. ej. el pulso del indicador GPS de Cámara) puede retener el handle
// de InteractionManager para siempre mientras el GPS está apagado, y sin
// este timeout el push quedaría atascado en silencio.
const INTERACTION_TIMEOUT_MS = 300;
// Cada cuánto se comprueba si el push ha aterrizado (ruta enfocada).
const VERIFY_INTERVAL_MS = 400;
// Pushes máximos por tap. router.push en expo-router 57 solo encola la
// acción (routingQueue): el dispatch ocurre en un efecto del
// NavigationContainer y, si en ese instante el contenedor aún no está
// montado (ref.current === null, p. ej. remontándose tras un intent en
// caliente), la acción se descarta en silencio. Por eso un solo push +
// un reintento no basta: hay que re-empujar hasta ver la ruta enfocada.
const MAX_PUSHES = 4;
// Ticks de verificación máximos por tap (~5 s): cubre también la espera
// a que el contenedor esté listo antes del primer push.
const MAX_TICKS = 10;

export type PushHref = Parameters<ReturnType<typeof useRouter>["push"]>[0];

export type ExpectedRoute = {
  // Nombre de ruta tal como aparece en el estado (último segmento).
  routeName: string;
  // Pathname enfocado esperado, sin grupos "(...)" ni query.
  pathname: string;
};

/**
 * Ruta esperada a partir del href: "/plate-map" -> plate-map / /plate-map;
 * "/(tabs)/settings" -> settings / /settings (los grupos no forman parte
 * del pathname que devuelve usePathname).
 */
export function getExpectedRoute(href: PushHref): ExpectedRoute | null {
  const rawPath = typeof href === "string" ? href : (href.pathname ?? "");
  const path = rawPath.split(/[?#]/)[0];
  const segments = path
    .split("/")
    .filter((segment) => segment && !segment.startsWith("("));
  if (segments.length === 0) return null;
  return {
    routeName: segments[segments.length - 1],
    pathname: `/${segments.join("/")}`,
  };
}

export type FocusedRouteReading = {
  // Nombre de la ruta enfocada según el contenedor en vivo
  // (getCurrentRoute), o null si el contenedor no está montado.
  currentRouteName: string | null;
  // Pathname enfocado según usePathname (suscrito al store del router).
  pathname: string | null;
};

/**
 * ¿La ruta enfocada es ya la esperada? Solo cuenta la ruta ENFOCADA, no
 * que el nombre aparezca en algún punto del stack.
 *
 * Esto sustituye a la verificación anterior (buscar el nombre en todo el
 * árbol de estado, combinando la lectura en vivo con la de
 * useRootNavigationState), que en expo-router 57 da falsos positivos:
 * useRootNavigationState ya no está suscrito (es un getState() durante el
 * render, sin re-render al cambiar la navegación), así que su lectura es
 * una foto obsoleta del último render de la pantalla que llama; si esa
 * foto aún contenía "plate-map" de una visita anterior, la verificación
 * concluía que el mapa ya estaba abierto y nunca reintentaba el push que
 * la cola del router había descartado tras el intent en caliente.
 *
 * usePathname sí está suscrito en router 57 (useSyncExternalStore sobre
 * el routeInfo del store, actualizado en cada onStateChange), y
 * getCurrentRoute() lee el contenedor en vivo: cualquiera de las dos
 * lecturas diciendo que la enfocada es la esperada basta para parar.
 */
export function isFocusedOnExpectedRoute(
  reading: FocusedRouteReading,
  expected: ExpectedRoute,
): boolean {
  return (
    reading.currentRouteName === expected.routeName ||
    reading.pathname === expected.pathname
  );
}

export type NextAction = "done" | "abort" | "wait" | "push" | "give-up";

/**
 * Decisión de cada tick de verificación, como función pura:
 * - done: la ruta esperada ya está enfocada; no empujar más (sin doble).
 * - abort: el pathname cambió a otra ruta distinta de la de partida y de
 *   la esperada (el usuario navegó a otra parte o volvió atrás): no
 *   pelear contra él re-empujando.
 * - wait: el contenedor aún no está listo; empujar ahora metería la
 *   acción en la cola para ser descartada si el efecto del contenedor
 *   corre con ref.current === null.
 * - push: listo y la ruta no está enfocada: (re)empujar.
 * - give-up: agotados pushes o ticks.
 */
export function decideNextAction(input: {
  reading: FocusedRouteReading;
  expected: ExpectedRoute;
  startPathname: string | null;
  containerReady: boolean;
  pushes: number;
  ticks: number;
}): NextAction {
  const { reading, expected, startPathname, containerReady, pushes, ticks } =
    input;
  // "Ya enfocado" solo cuenta tras haber empujado, o si el tap ya
  // partía de la ruta esperada. Antes de empujar, viniendo de otra
  // ruta, una lectura que dice "plate-map enfocado" es obsoleta
  // (tras un intent en caliente el pathname suscrito puede seguir
  // diciendo la ruta anterior a importar): el botón de mapa era
  // visible y pulsable, luego el usuario NO estaba en el mapa, y
  // darlo por hecho dejaba los botones de mapa muertos sin empujar
  // nunca. En ese caso se empuja igualmente.
  if (
    isFocusedOnExpectedRoute(reading, expected) &&
    (pushes > 0 || startPathname === expected.pathname)
  ) {
    return "done";
  }
  if (isFocusedOnExpectedRoute(reading, expected) && pushes === 0) {
    // Lectura obsoleta (ver arriba): empujar, sin pasar por el
    // abort de "pathname cambió", que la confundiría con un cambio
    // de ruta del usuario.
    if (ticks >= MAX_TICKS) return "give-up";
    return containerReady || ticks > 3 ? "push" : "wait";
  }
  if (
    reading.pathname !== null &&
    startPathname !== null &&
    reading.pathname !== startPathname
  ) {
    return "abort";
  }
  if (pushes >= MAX_PUSHES || ticks >= MAX_TICKS) return "give-up";
  // Esperar al contenedor como máximo 3 ticks: si el contenedor
  // global quedó desincronizado tras el intent (isReady false para
  // siempre), esperar los 10 ticks dejaba el botón muerto sin
  // empujar ni una vez. Pasado ese margen se empuja igualmente por
  // la cola del router y se verifica como siempre.
  if (!containerReady && ticks <= 3) return "wait";
  return "push";
}

/**
 * push que no se pierde aunque la navegación se haya reconstruido por un
 * intent en caliente o InteractionManager esté retenido por una
 * animación infinita:
 * - Compite runAfterInteractions con un timeout de 300 ms.
 * - No empuja hasta que el contenedor está listo de verdad
 *   (navigationContainerRef.isReady(), lectura en vivo), en vez de fiarse
 *   de la clave de un estado raíz que en router 57 puede ser una foto
 *   obsoleta.
 * - Tras cada push verifica la ruta ENFOCADA (getCurrentRoute en vivo +
 *   usePathname suscrito) y re-empuja hasta MAX_PUSHES veces si el push
 *   fue descartado por la cola del router, comprobando justo antes de
 *   cada reintento para no duplicar la ruta (un solo atrás para cerrar).
 * - Un tap repetido al mismo destino mientras el anterior sigue en curso
 *   se ignora; un tap a otro destino sustituye al anterior.
 *
 * Logs [LPD][NAV] en cada paso para discriminar en logcat: listo/no
 * listo, ruta enfocada vista, push n.º, reintento, éxito o abandono.
 */
export function usePushWhenReady() {
  const router = useRouter();
  const pathname = usePathname();
  const navigationContainerRef = useNavigationContainerRef();

  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;
  const containerRef = useRef(navigationContainerRef);
  containerRef.current = navigationContainerRef;
  const navigationAttemptRef = useRef(0);
  const pendingHrefKeyRef = useRef<string | null>(null);

  return useCallback(
    (href: PushHref) => {
      const expected = getExpectedRoute(href);
      const hrefKey =
        typeof href === "string" ? href : JSON.stringify(href);

      if (pendingHrefKeyRef.current === hrefKey) {
        console.log(
          "[LPD][NAV] Tap repetido al mismo destino en curso; se ignora:",
          hrefKey,
        );
        return;
      }

      const attempt = ++navigationAttemptRef.current;
      pendingHrefKeyRef.current = hrefKey;
      // Mutable: si la primera lectura difiere del pathname capturado
      // en el tap (foto obsoleta tras el intent), se re-baselinea en
      // vez de abortar el push sin haber empujado.
      let startPathname = pathnameRef.current ?? null;
      let pushes = 0;
      let ticks = 0;

      const isCurrentAttempt = () => attempt === navigationAttemptRef.current;
      const finish = () => {
        if (isCurrentAttempt()) pendingHrefKeyRef.current = null;
      };

      const readFocused = (): FocusedRouteReading => {
        let currentRouteName: string | null = null;
        const container = containerRef.current;
        if (container?.current) {
          try {
            // En un clon limpio (Codemagic), sin las rutas tipadas
            // generadas localmente, getCurrentRoute() de expo-router 57
            // se estrecha a never y acceder a .name no compila
            // (TS2339). Se lee como unknown y se valida en runtime:
            // mismo comportamiento, sin depender del tipo generado.
            const currentRoute: unknown =
              container.current.getCurrentRoute();
            if (
              currentRoute !== null &&
              typeof currentRoute === "object" &&
              "name" in currentRoute
            ) {
              const name = (currentRoute as { name: unknown }).name;
              currentRouteName = typeof name === "string" ? name : null;
            }
          } catch {
            // Contenedor no listo: se usa solo el pathname suscrito.
          }
        }
        return { currentRouteName, pathname: pathnameRef.current ?? null };
      };

      const containerReady = (): boolean => {
        try {
          return Boolean(containerRef.current?.isReady());
        } catch {
          return false;
        }
      };

      console.log("[LPD][NAV] pushWhenReady tap", {
        href: hrefKey,
        startPathname,
        containerReady: containerReady(),
        focused: readFocused(),
      });

      if (!expected) {
        // Href sin ruta derivable (p. ej. "/"): push directo sin verificar.
        try {
          router.push(href);
        } catch (error) {
          console.error("[LPD][NAV] Error en push directo:", error);
        }
        finish();
        return;
      }

      const tick = () => {
        if (!isCurrentAttempt()) return;
        ticks += 1;

        const reading = readFocused();
        const ready = containerReady();
        const action = decideNextAction({
          reading,
          expected,
          startPathname,
          containerReady: ready,
          pushes,
          ticks,
        });

        console.log("[LPD][NAV] verificación", {
          tick: ticks,
          pushes,
          containerReady: ready,
          focusedRoute: reading.currentRouteName,
          pathname: reading.pathname,
          expected: expected.pathname,
          action,
        });

        switch (action) {
          case "done":
            console.log(
              "[LPD][NAV] Ruta enfocada alcanzada:",
              expected.pathname,
              { pushes },
            );
            finish();
            return;
          case "abort":
            if (pushes === 0 && reading.pathname !== null) {
              // Aún no se ha empujado: el pathname de partida era una
              // foto obsoleta (intent en caliente), no un cambio del
              // usuario. Se re-baselinea y se sigue en el próximo tick.
              console.warn(
                "[LPD][NAV] Pathname de partida obsoleto; se re-baselinea a",
                reading.pathname,
              );
              startPathname = reading.pathname;
              setTimeout(tick, VERIFY_INTERVAL_MS);
              return;
            }
            console.warn(
              "[LPD][NAV] Pathname cambió a otra ruta; se abandona el push a",
              expected.pathname,
              { pathname: reading.pathname },
            );
            finish();
            return;
          case "give-up":
            console.error(
              "[LPD][NAV] La ruta no se enfocó tras reintentar; se abandona:",
              expected.pathname,
              { pushes, ticks, containerReady: ready, focused: reading },
            );
            finish();
            return;
          case "wait":
            console.log(
              "[LPD][NAV] Contenedor no listo; se espera antes de empujar a",
              expected.pathname,
            );
            setTimeout(tick, VERIFY_INTERVAL_MS);
            return;
          case "push": {
            pushes += 1;
            console.log(
              pushes === 1
                ? "[LPD][NAV] Empujando ruta:"
                : "[LPD][NAV] La ruta no se enfocó; reintento de push:",
              expected.pathname,
              { push: pushes },
            );
            try {
              router.push(href);
            } catch (error) {
              console.error("[LPD][NAV] Error al empujar la ruta:", error);
            }
            setTimeout(tick, VERIFY_INTERVAL_MS);
            return;
          }
        }
      };

      // No depender solo de runAfterInteractions: una animación infinita
      // puede retener su handle para siempre. El timeout gana la carrera
      // y la verificación/push empieza igualmente.
      let started = false;
      const start = () => {
        if (started) return;
        started = true;
        requestAnimationFrame(tick);
      };
      InteractionManager.runAfterInteractions(start);
      setTimeout(start, INTERACTION_TIMEOUT_MS);
      // Watchdog total: a los 6 s el destino se libera siempre si
      // el intento sigue siendo el actual, hayan corrido ticks o
      // no. Antes solo liberaba si ningún tick había corrido: si
      // los ticks se cortaban a mitad (rAF/timers retenidos tras
      // el intent), pendingHref quedaba marcado para siempre y
      // todo tap posterior al mismo destino se ignoraba como
      // repetido (botones de mapa muertos). Un intento normal
      // termina en ~4 s (10 ticks x 400 ms), así que 6 s no lo
      // corta; y si un tap nuevo lo sustituye, este watchdog no
      // toca el intento nuevo.
      setTimeout(() => {
        if (isCurrentAttempt()) {
          console.warn(
            "[LPD][NAV] Watchdog: se libera el destino a los 6 s",
            hrefKey,
            { ticks, pushes },
          );
          finish();
        }
      }, 6000);
    },
    [router],
  );
}
