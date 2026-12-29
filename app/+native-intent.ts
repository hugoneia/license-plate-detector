import { getShareExtensionKey } from "expo-share-intent";

/**
 * Procesa únicamente URLs propias de la extensión de compartir y deep-links
 * conocidos de la app.
 *
 * En Android, expo-share-intent recibe el ACTION_SEND directamente mediante
 * OnNewIntent. La URI raíz de la aplicación no identifica un CSV: también es
 * la URL normal que Expo Router obtiene al abrir o reactivar la actividad.
 * Tratarla como un intent compartido provoca que Router reconstruya el estado
 * de navegación y vuelva a la pestaña Cámara.
 *
 * El arranque en frío ya cae en `(tabs)` por el anchor de `unstable_settings`
 * en app/_layout.tsx, así que la URI raíz genérica se ignora siempre, también
 * con `initial === true`: devolver su `path` hacía que Router navegase a `/`
 * y resolviese el anchor, reconstruyendo el estado de navegación y volviendo
 * a Cámara en la primera pulsación de pestaña tras importar.
 *
 * Por el mismo motivo, cualquier URL que no sea ni de la extensión de
 * compartir ni un deep-link conocido se ignora en vez de devolverse tal cual:
 * no hay ninguna otra URL que deba navegar.
 */

// Rutas reales de la app (los grupos entre paréntesis no forman parte de la
// URL en Expo Router). Se aceptan con y sin el segmento `(tabs)` porque ambas
// formas resuelven a la misma pantalla.
const KNOWN_DEEP_LINK_PATHS = new Set([
  "(tabs)",
  "(tabs)/index",
  "(tabs)/history",
  "(tabs)/stats",
  "(tabs)/settings",
  "index",
  "history",
  "stats",
  "settings",
]);

function toKnownDeepLinkPath(path: string): string | null {
  const withoutScheme = path.replace(/^licenseplatedetector:\/+/i, "");
  const queryIndex = withoutScheme.search(/[?#]/);
  const routePart =
    queryIndex >= 0 ? withoutScheme.slice(0, queryIndex) : withoutScheme;
  const suffix = queryIndex >= 0 ? withoutScheme.slice(queryIndex) : "";
  const normalized = routePart.replace(/^\/+|\/+$/g, "").toLowerCase();
  if (!KNOWN_DEEP_LINK_PATHS.has(normalized)) return null;
  return `/${normalized}${suffix}`;
}

export async function redirectSystemPath({
  path,
  initial,
}: {
  path: string;
  initial: boolean;
}) {
  // Sin la URL completa: puede llevar datos del intent compartido.
  // Log sin __DEV__ a propósito: debe verse en logcat de la APK
  // release para discriminar qué URL procesó Router si vuelve el
  // crash de navegación al montar.
  console.log("[LPD][NAV-DIAG] redirectSystemPath entrada", {
    initial,
  });
  try {
    const traceResult = (reason: string, result: string | null) => {
      // Sin query en el log: un deep-link a HISTORIAL puede llevar
      // una matrícula como parámetro y no debe quedar en logcat.
      console.log("[LPD][NAV-DIAG] redirectSystemPath resultado", {
        reason,
        result: result?.split(/[?#]/)[0] ?? null,
        initial,
      });
      return result;
    };
    const isGenericRootUri = /^licenseplatedetector:\/\/?\/?$/i.test(path);
    const isShareExtensionUri = path.includes(
      `dataUrl=${getShareExtensionKey()}`
    );
    const knownDeepLinkPath = isGenericRootUri
      ? null
      : toKnownDeepLinkPath(path);

    if (__DEV__) {
      console.log("[LPD][NAV-DIAG] Clasificación de URL", {
        isGenericRootUri,
        isShareExtensionUri,
        knownDeepLinkPath:
          knownDeepLinkPath?.split(/[?#]/)[0] ?? null,
        initial,
      });
    }

    if (isShareExtensionUri) {
      if (__DEV__) {
        console.log("[LPD][CSV-DIAG] URL de extensión compartida", {
          initial,
        });
      }

      // La extensión iOS está deshabilitada actualmente, pero conservamos
      // este caso para no romper el flujo si se habilita en el futuro.
      // Nunca se devuelve una ruta: en frío el anchor (tabs) ya cae en
      // la pestaña inicial, y devolver "/(tabs)" obligaba a Router a
      // navegar justo cuando la actividad se está recreando (p. ej. al
      // volver atrás desde la otra app), que es el crash "Attempted to
      // navigate before mounting the Root Layout". El CSV lo consume
      // ShareIntentProvider, no esta ruta.
      return traceResult("share-extension", null);
    }

    if (isGenericRootUri) {
      // No reenviar la URI raíz nunca: ni en caliente ni en frío. El CSV
      // Android se consume exclusivamente desde ShareIntentProvider en el
      // Root Layout, y el arranque en frío ya cae en (tabs) por el anchor;
      // reenviar esta URI haría que Router navegase al anchor y volviese
      // a la pestaña Cámara.
      return traceResult("generic-root-uri", null);
    }

    if (knownDeepLinkPath !== null) {
      return traceResult("deep-link", knownDeepLinkPath);
    }

    // URL desconocida: no pertenece al flujo CSV ni a ninguna ruta de la
    // app. Ignorarla en vez de devolverla tal cual, para que Router no
    // reconstruya el estado de navegación ni resuelva el anchor (tabs).
    return traceResult("unknown-url", null);
  } catch (error) {
    console.error("[LPD][CSV-DIAG] Error procesando native-intent", error);
    console.error("[LPD][NAV-DIAG] redirectSystemPath fallback", {
      initial,
    });
    return null;
  }
}
