import * as Clipboard from "expo-clipboard";

/**
 * La matrícula copiada no se queda en el portapapeles para siempre:
 * a los cinco minutos se limpia, pero solo si el portapapeles sigue
 * conteniendo exactamente esa matrícula (si el usuario copió otra
 * cosa después, no se toca). expo-clipboard no ofrece expiración ni
 * marca de contenido sensible en Android, así que se hace a mano.
 * Cinco minutos dan tiempo de sobra a pegarla donde haga falta.
 */
export const CLIPBOARD_CLEAR_AFTER_MS = 5 * 60 * 1000;

let clearTimer: ReturnType<typeof setTimeout> | null = null;

export function scheduleClipboardClear(
  copiedText: string,
  delayMs: number = CLIPBOARD_CLEAR_AFTER_MS
): void {
  if (clearTimer) clearTimeout(clearTimer);
  clearTimer = setTimeout(() => {
    clearTimer = null;
    void (async () => {
      try {
        const current = await Clipboard.getStringAsync();
        if (current === copiedText) {
          await Clipboard.setStringAsync("");
        }
      } catch {
        // Si no se puede leer/limpiar, no pasa nada visible.
      }
    })();
  }, delayMs);
}
