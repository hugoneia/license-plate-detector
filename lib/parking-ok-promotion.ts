import { normalizePlateCompact } from "./license-plate";
import type { ParkingOkEntry } from "./parking-ok-storage";
import type {
  LicensePlateEntry,
  ParkingLocation,
} from "@/types/license-plate";

/**
 * Establecer "Parking OK" a mano (opciones especiales) desde
 * HISTORIAL tiene dos vías: el editor de tipo (lápiz junto a
 * "Ubicación de estacionamiento") y "Editar Matrícula" (tocar la
 * matrícula en el detalle, que también ofrece el tipo debajo de
 * "Otros"). Las dos deben hacer lo mismo: mover el registro al
 * almacén Parking OK (SQLite parking_ok) y borrar la detección
 * normal.
 *
 * Antes solo lo hacía el editor de tipo. "Editar Matrícula" se
 * limitaba a poner parkingLocation="parking_ok" en la detección
 * normal: salía al filtrar /OK! porque esa vista fusiona ambas
 * fuentes (combineParkingOkHistoryEntries), pero no estaba en el
 * almacén, así que no se exportaba como Parking OK, no marcaba el
 * indicador verde y editar GPS/fecha/matrícula, duplicar o borrar
 * desde /OK! fallaba al no encontrarlo en el almacén.
 */

export type ManualParkingOkPromotion = "promote" | "blocked" | null;

/**
 * Decide qué hacer cuando el tipo elegido en un editor manual es
 * Parking OK:
 * - "promote": moverlo al almacén Parking OK.
 * - "blocked": opciones especiales desactivadas; no se ofrece
 *   Parking OK nuevo.
 * - null: el tipo elegido no es Parking OK, guardado normal.
 *
 * Si la detección ya era de tipo parking_ok (registro antiguo de
 * la vía que no movía al almacén, o importado con código OK),
 * conservar ese tipo al editarla la promueve al almacén aunque las
 * opciones especiales estén desactivadas: no se está ofreciendo
 * nada nuevo y así no se bloquea editar su matrícula.
 */
export function manualParkingOkPromotion(
  selectedParkingLocation: ParkingLocation,
  specialOptionsEnabled: boolean,
  originalParkingLocation: ParkingLocation | undefined
): ManualParkingOkPromotion {
  if (selectedParkingLocation !== "parking_ok") {
    return null;
  }

  if (specialOptionsEnabled || originalParkingLocation === "parking_ok") {
    return "promote";
  }

  return "blocked";
}

/**
 * Construye la entrada del almacén Parking OK a partir de la
 * detección normal que se mueve: misma fecha y mismo GPS (el que
 * el usuario hubiera editado antes de establecer Parking OK). La
 * matrícula puede venir editada en la misma operación ("Editar
 * Matrícula"); en el editor de tipo es la de la detección.
 */
export function buildParkingOkEntryFromDetection(
  detection: Pick<LicensePlateEntry, "licensePlate" | "timestamp" | "location">,
  id: string,
  licensePlate: string = detection.licensePlate
): ParkingOkEntry {
  return {
    id,
    licensePlate,
    timestamp: detection.timestamp,
    ...(detection.location ? { location: detection.location } : {}),
  };
}

/**
 * Comprueba que la entrada quedó en el almacén Parking OK antes de
 * borrar la detección normal. addParkingOkEntries deduplica por
 * matrícula+fecha: si ya existía esa misma entrada, no entra una
 * copia con el id nuevo y el guardado sigue siendo válido.
 */
export function parkingOkEntryWasSaved(
  storedEntries: ParkingOkEntry[],
  candidate: Pick<ParkingOkEntry, "licensePlate" | "timestamp">
): boolean {
  const normalizedPlate = normalizePlateCompact(candidate.licensePlate);

  return storedEntries.some(
    (entry) =>
      normalizePlateCompact(entry.licensePlate) === normalizedPlate &&
      entry.timestamp === candidate.timestamp
  );
}
