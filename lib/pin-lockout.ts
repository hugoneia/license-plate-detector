/**
 * Espera creciente tras PIN incorrectos: los dos primeros fallos no
 * penalizan (error de tecleo), a partir del tercero la espera crece
 * hasta 15 minutos. Función pura para poder testearla; el contador
 * y el instante de desbloqueo se persisten en SecureStore
 * (lib/crypto.ts), así reiniciar la app no reinicia la espera.
 */
export function pinLockoutMsForFailedAttempts(failedAttempts: number): number {
  if (failedAttempts < 3) return 0;
  const scheduleSeconds = [30, 60, 120, 300, 600, 900];
  const index = Math.min(failedAttempts - 3, scheduleSeconds.length - 1);
  return scheduleSeconds[index] * 1000;
}
