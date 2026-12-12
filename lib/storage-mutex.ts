/**
 * Mutex global de escrituras de almacenamiento (Fase 2).
 *
 * Todas las escrituras de las tres colecciones (matrículas,
 * Parking OK y domicilios) pasan por esta única cola serializada,
 * vivan en SQLite o, si la migración aún no se ha podido hacer, en
 * AsyncStorage. Antes cada módulo tenía su propia cola (o ninguna,
 * como domicilios) y una cascada Parking OK -> domicilios podía
 * entrelazarse con otra escritura y dejar referencias huérfanas.
 *
 * Las lecturas no se encolan: SQLite da una foto consistente y la
 * caché de Parking OK ya se mantiene al día tras cada escritura.
 * Las funciones internas de lectura que forman parte de una
 * operación de escritura deben llamarse dentro de la cola sin
 * volver a encolar (deadlock); por eso la capa de datos distingue
 * lecturas públicas de lecturas internas.
 */
let writeQueue: Promise<unknown> = Promise.resolve();

export function enqueueStorageWrite<T>(fn: () => Promise<T>): Promise<T> {
  const result = writeQueue.then(fn, fn);
  writeQueue = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}
