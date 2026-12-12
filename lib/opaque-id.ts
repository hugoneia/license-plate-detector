import { normalizePlateCompact } from "./license-plate";

/**
 * IDs opacos de registro: no contienen la matrícula.
 *
 * Antes varios flujos creaban ids como `${matricula}-${timestamp}`,
 * así que con LOPD activo la matrícula quedaba en claro dentro del
 * id aunque el campo licensePlate estuviera cifrado (y en las
 * referencias parkingOkEntryId de los domicilios). Todos los registros
 * nuevos usan createOpaqueId() y los existentes se migran una vez al
 * arrancar (lib/opaque-id-migration.ts).
 */

let opaqueIdCounter = 0;

/**
 * Id opaco único: marca temporal en base36 + contador del proceso +
 * aleatorio. No deriva de la matrícula ni de ningún dato del registro.
 */
export function createOpaqueId(
  now: number = Date.now(),
  random: () => number = Math.random
): string {
  opaqueIdCounter = (opaqueIdCounter + 1) % 0xffffff;

  const randomPart = () =>
    Math.floor(random() * 0xffffffff)
      .toString(36)
      .padStart(7, "0");

  return `r${now.toString(36)}-${opaqueIdCounter.toString(36)}-${randomPart()}${randomPart()}`;
}

const PLATE_ID_PREFIX_REGEX = /^\d{4}[BCDFGHJKLMNPRSTVWXYZ]{3}(-|$)/i;

/**
 * ¿El id expone la matrícula (en claro o como ciphertext) y debe
 * migrarse a un id opaco?
 *
 * - Prefijo con formato de matrícula: `1234BCD-1699...` (también
 *   detecta el caso LOPD, donde licensePlate está cifrado pero el id
 *   conservaba la matrícula en claro).
 * - El id contiene la matrícula en claro en cualquier posición.
 * - El id empieza por el propio valor almacenado de licensePlate
 *   seguido de `-`: importación CSV con la matrícula ya cifrada,
 *   cuyo id era `${ciphertext}-${timestamp}`.
 * - Caracteres Base64 (`+`, `/`, `=`) propios de un ciphertext.
 */
export function idNeedsOpaqueMigration(
  id: string,
  licensePlate?: string
): boolean {
  if (!id) {
    return true;
  }

  if (PLATE_ID_PREFIX_REGEX.test(id)) {
    return true;
  }

  if (/[+/=]/.test(id)) {
    return true;
  }

  if (licensePlate) {
    if (id.startsWith(`${licensePlate}-`)) {
      return true;
    }

    const plate = normalizePlateCompact(licensePlate);
    if (plate.length >= 7 && id.toUpperCase().includes(plate)) {
      return true;
    }
  }

  return false;
}

export type IdMigrationPlan<T extends { id: string; licensePlate: string }> = {
  entries: T[];
  /** id antiguo -> id nuevo (primera aparición si había duplicados). */
  idMap: Map<string, string>;
  changedCount: number;
};

/**
 * Planifica la migración de ids de una colección sin tocar ningún
 * otro campo. Los ids ya opacos se conservan tal cual (idempotente:
 * aplicar el plan dos veces no cambia nada la segunda). Si hubiera
 * ids antiguos duplicados, cada registro recibe un id nuevo distinto
 * y el mapa apunta a la primera aparición, que es a la que se
 * resolvían las referencias externas.
 */
export function planOpaqueIdMigration<
  T extends { id: string; licensePlate: string },
>(
  entries: T[],
  makeId: () => string = () => createOpaqueId()
): IdMigrationPlan<T> {
  const usedIds = new Set(entries.map((entry) => entry.id));
  const idMap = new Map<string, string>();
  let changedCount = 0;

  const migrated = entries.map((entry) => {
    if (!idNeedsOpaqueMigration(entry.id, entry.licensePlate)) {
      return entry;
    }

    let newId = makeId();
    while (usedIds.has(newId)) {
      newId = makeId();
    }
    usedIds.add(newId);

    if (!idMap.has(entry.id)) {
      idMap.set(entry.id, newId);
    }
    changedCount += 1;

    return { ...entry, id: newId };
  });

  return { entries: migrated, idMap, changedCount };
}
