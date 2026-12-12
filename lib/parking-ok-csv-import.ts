import * as DocumentPicker from "expo-document-picker";

import { validateParkingOkCsv } from "@/lib/csv-import-validator";
import {
  importParkingOkWithHomes,
  loadParkingOkEntries,
} from "@/lib/parking-ok-storage";
import { loadHomeLocations } from "@/lib/home-location-storage";
import { planParkingOkImport } from "@/lib/parking-ok-import";
import { hasCsvExtension } from "./csv-serializers";
import {
  isCsvLimitOrTimeoutError,
  readCsvTextWithLimit,
} from "./csv-size-limit";

let parkingOkImportInProgress = false;

/**
 * Resultado tipado de importar un CSV de Parking OK:
 * - "success": procesado (aunque todo fueran duplicados).
 * - "busy": ya había una importación en curso; no se ha hecho nada
 *   y NO debe salir diálogo de reintento (antes el boolean false
 *   de "ocupado" se confundía con un fallo y aparecía el diálogo
 *   "No se pudo importar el CSV" tras importar la copia buena).
 * - "invalid": el archivo no es un CSV válido (extensión o
 *   validación); reintentar solo tiene sentido si el fichero sigue
 *   existiendo, para poder descartarlo.
 * - "io-error": fallo de lectura/escritura; igual que invalid.
 * - "cancelled": selector de documentos cancelado (sin archivo).
 */
export type ParkingOkCsvImportResult =
  | "success"
  | "busy"
  | "invalid"
  | "io-error"
  | "cancelled";

/**
 * Importa un CSV de Parking OK.
 *
 * Validación: validador CSV único (lib/csv-import-validator.ts),
 * mismos mensajes que antes. Escritura: registros y domicilios en
 * una única transacción (importParkingOkWithHomes), con informe de
 * añadidos/duplicados/omitidos en la alerta de siempre.
 */
export async function importParkingOkCSV(
  sharedFile: { uri: string; name: string } | undefined,
  addAlert: (message: string, type: "error" | "warning" | "success") => void,
  isImporting: () => boolean,
  onImportingChange: (value: boolean) => void,
): Promise<ParkingOkCsvImportResult> {
    if (parkingOkImportInProgress || isImporting()) {
      return "busy";
    }

    parkingOkImportInProgress = true;
    onImportingChange(true);

    try {
      let fileUri: string;
      let fileName: string;
      let fileSize: number | undefined;

      if (sharedFile) {
        fileUri = sharedFile.uri;
        fileName = sharedFile.name || "archivo.csv";
      } else {
        const result = await DocumentPicker.getDocumentAsync({
          type: "*/*",
        });

        if (
          result.canceled ||
          !result.assets ||
          result.assets.length === 0
        ) {
          return "cancelled";
        }

        const file = result.assets[0];
        fileUri = file.uri;
        fileName = file.name || "";
        fileSize = file.size;
      }

      if (!hasCsvExtension(fileName)) {
        addAlert(
          `El archivo debe tener extensión .csv. Archivo seleccionado: ${fileName}`,
          "error"
        );
        return "invalid";
      }

      const csvText = await readCsvTextWithLimit(fileUri, fileSize);

      const validation = validateParkingOkCsv(csvText);
      if (!validation.ok) {
        addAlert(validation.message, "error");
        return "invalid";
      }
      const candidates = validation.value;

      const currentHomeLocations = await loadHomeLocations();
      const currentEntries = await loadParkingOkEntries();
      const plan = planParkingOkImport(
        candidates,
        currentEntries,
        currentHomeLocations
      );

      // Domicilios nuevos del plan (los que no existían al empezar):
      // la fusión final se rehace dentro de la transacción.
      const initialHomePlates = new Set(
        currentHomeLocations.map((home) =>
          home.licensePlate.trim().toUpperCase().replace(/\s+/g, "")
        )
      );
      const homesToCreate = plan.homeLocations.filter(
        (home) =>
          !initialHomePlates.has(
            home.licensePlate.trim().toUpperCase().replace(/\s+/g, "")
          )
      );

      const { added, homesCreated } = await importParkingOkWithHomes(
        plan.entriesToAdd,
        homesToCreate
      );

      const skippedHomeCount = plan.skippedExistingHomeCount;

      const hasOmissions =
        plan.duplicateCount > 0 || skippedHomeCount > 0;

      const importAlertType =
        added === 0 && hasOmissions
          ? "error"
          : added > 0 && hasOmissions
            ? "warning"
            : "success";

      addAlert(
        `Parking OK: ${added} añadidos, ${homesCreated} domicilios, ${plan.duplicateCount} duplicados y ${skippedHomeCount} domicilios omitidos.`,
        importAlertType
      );
      return "success";
    } catch (error) {
      console.error("Error al importar Parking OK:", error);
      addAlert(
        isCsvLimitOrTimeoutError(error)
          ? error.message
          : "Error al importar Parking OK",
        "error"
      );
      return "io-error";
    } finally {
      parkingOkImportInProgress = false;
      onImportingChange(false);
    }
  }
