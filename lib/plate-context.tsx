import React, { createContext, useContext, useState, useEffect, type ReactNode } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { LicensePlateEntry } from "@/types/license-plate";
import { isEncryptionEnabled, getMasterPassword, encryptPlate, decryptPlate, isPlateEncrypted } from "@/lib/crypto";
import {
  getPlatesDiagnosticsRaw,
  loadRawPlates,
  mutateRawPlates,
} from "@/lib/sqlite-db";

export interface StorageDiagnostics {
  memoryCount: number;
  storageCount: number;
  storageSizeBytes: number;
  status: 'OK' | 'ERROR';
  message: string;
}

interface PlateContextType {
  plates: LicensePlateEntry[];
  isLoading: boolean;
  addPlate: (entry: LicensePlateEntry) => Promise<void>;
  updatePlate: (id: string, updatedFields: Partial<LicensePlateEntry>) => Promise<void>;
  deletePlate: (id: string) => Promise<void>;
  deleteMultiplePlates: (ids: string[]) => Promise<void>;
  deleteAllPlates: () => Promise<void>;
  refreshPlates: () => Promise<void>;
  getDecryptedPlate: (plateOrEncrypted: string) => string;
  getStorageDiagnostics: () => Promise<StorageDiagnostics>;
  persistImportedPlates: (
    entries: LicensePlateEntry[],
    replace?: boolean
  ) => Promise<PlateImportReport>;
}

/** Informe de importación: añadidos, duplicados omitidos y rechazados. */
export interface PlateImportReport {
  added: number;
  duplicates: number;
  rejected: number;
}

const PlateContext = createContext<PlateContextType | undefined>(undefined);

// Política de backup (Fase 1): no hay backup oculto. Antes cada
// escritura copiaba el blob completo a "license_plates_backup" en
// AsyncStorage: duplicaba el consumo contra el techo de la base de
// datos, nunca se leía en ningún flujo de recuperación y quedaba en
// claro tras borrar todos los registros o activar LOPD (la migración
// de cifrado no lo tocaba). La escritura principal es un único
// setItem sobre SQLite: si falla, el valor anterior permanece, así
// que la copia no aportaba seguridad real. Solo queda limpiar la
// clave heredada de instalaciones anteriores.
const LEGACY_BACKUP_KEY = "license_plates_backup";

/** Elimina el backup oculto heredado, si existe. Idempotente. */
export async function clearLegacyPlatesBackup(): Promise<void> {
  await AsyncStorage.removeItem(LEGACY_BACKUP_KEY);
}

// Las escrituras se serializan con el mutex global de la capa de
// datos (lib/storage-mutex.ts), compartido con Parking OK y
// domicilios: ya no hay una cola local por módulo.

export function PlateDataProvider({
  children,
  enabled = true,
}: {
  children: ReactNode;
  // El layout raíz monta los proveedores (y el Stack) desde el primer
  // render, pero la carga de matrículas debe esperar a que terminen
  // las migraciones de arranque (ids opacos antes que SQLite y
  // registro de recuperación LOPD antes que ensureStorageReady).
  // Mientras enabled sea false no se lee almacenamiento y isLoading
  // permanece true, que es lo que ya espera el diálogo de CSV.
  enabled?: boolean;
}) {
  const [plates, setPlates] = useState<LicensePlateEntry[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [cachedMasterPass, setCachedMasterPass] = useState<string | null>(null);

  // Función interna para leer y descifrar entradas desde la capa de
  // datos (SQLite tras la migración; AsyncStorage si aún no se ha
  // podido migrar). CRÍTICO P0.1: si ocurre un error de lectura o
  // almacenamiento, NUNCA debe interpretarse como "0 registros"
  // ([]). Debe lanzar un error para abortar la operación y no
  // sobrescribir el disco con un array vacío.
  const decryptEntries = (
    rawEntries: LicensePlateEntry[],
    encryptionActive: boolean,
    password: string | null
  ): LicensePlateEntry[] =>
    rawEntries.map((entry) => {
      let plate = entry.licensePlate;
      if (encryptionActive && password && isPlateEncrypted(plate)) {
        const decrypted = decryptPlate(plate, password);
        if (decrypted) {
          plate = decrypted;
        }
      }
      // Sin cambios, misma referencia: permite a diffEntries
      // reconocer la fila intacta sin serializarla (ver
      // lib/sqlite-core.ts) y evita 8.751 objetos nuevos por
      // lectura/escritura.
      return plate === entry.licensePlate
        ? entry
        : { ...entry, licensePlate: plate };
    });

  const loadPlainEntriesFromStorage = async (): Promise<{
    plainEntries: LicensePlateEntry[];
    rawEntries: LicensePlateEntry[];
  }> => {
    try {
      const rawEntries = await loadRawPlates();
      const encryptionActive = await isEncryptionEnabled();
      const password = await getMasterPassword();
      setCachedMasterPass(password);
      return {
        plainEntries: decryptEntries(rawEntries, encryptionActive, password),
        rawEntries,
      };
    } catch (error: any) {
      console.error("Error crítico leyendo almacenamiento:", error);
      throw new Error(`Error de lectura de almacenamiento: ${error?.message || 'Corrupción de datos'}`);
    }
  };

  const refreshPlates = async () => {
    if (!enabled) {
      console.log(
        "[LPD][NAV-DIAG] refreshPlates diferido: migraciones de arranque aún en curso"
      );
      return;
    }
    try {
      setIsLoading(true);
      const { plainEntries } = await loadPlainEntriesFromStorage();
      setPlates(plainEntries);
    } catch (error) {
      console.error("Error refrescando matrículas:", error);
      // No vaciamos setPlates([]) para preservar el estado en memoria ante un fallo transitorio de lectura
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    if (!enabled) return;
    refreshPlates();
    // Limpieza única del backup oculto heredado (ver política arriba).
    // Si falla, se reintenta en el siguiente arranque y también al
    // borrar todos los registros o cambiar el estado LOPD.
    void clearLegacyPlatesBackup().catch((error) => {
      console.error("No se pudo eliminar el backup heredado:", error);
    });
    // refreshPlates se recrea en cada render; solo debe dispararse
    // cuando enabled pasa a true.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);

  const getDecryptedPlate = (plateOrEncrypted: string): string => {
    if (!isPlateEncrypted(plateOrEncrypted)) return plateOrEncrypted;
    if (cachedMasterPass) {
      const decrypted = decryptPlate(plateOrEncrypted, cachedMasterPass);
      if (decrypted) return decrypted;
    }
    return plateOrEncrypted;
  };

  // Capa de persistencia centralizada, atómica, con lectura
  // autoritativa DENTRO del mutex global (P0.1). La capa de datos
  // aplica solo el diff de filas en una transacción SQLite (o el
  // blob histórico si la migración aún no se ha podido hacer).
  const executeGuardedOperation = async (
    operation: (currentPlainEntries: LicensePlateEntry[]) => LicensePlateEntry[],
    isBulkOrReplace = false
  ): Promise<LicensePlateEntry[]> => {
    const newPlainEntries = await mutateRawPlates(async (currentRawEntries) => {
      const encryptionActive = await isEncryptionEnabled();
      const masterPass = encryptionActive ? await getMasterPassword() : null;
      setCachedMasterPass(masterPass);

      // 1. Estado plano autoritativo dentro de la cola serializada
      // (elimina la ventana de carrera).
      const currentPlainEntries = decryptEntries(
        currentRawEntries,
        encryptionActive,
        masterPass
      );
      const previousCount = currentPlainEntries.length;

      // 2. Aplicar la modificación solicitada sobre el estado más reciente
      const nextPlainEntries = operation(currentPlainEntries);

      // 3. Validar que sea un array válido con estructura básica
      if (!Array.isArray(nextPlainEntries)) {
        throw new Error("Error de integridad: Los datos resultantes no son un array válido.");
      }
      for (const entry of nextPlainEntries) {
        if (!entry || typeof entry.id !== 'string' || typeof entry.licensePlate !== 'string' || typeof entry.timestamp !== 'number') {
          throw new Error("Error de integridad: Registro con estructura inválida detectado.");
        }
      }

      // 4. Protección anti-catastrófica: si había muchos registros
      // (>= 20) y la operación no es bulk/replace, un descenso
      // superior a 5 registros indica un posible error de colisión
      // o borrado anómalo.
      if (previousCount >= 20 && !isBulkOrReplace) {
        const drop = previousCount - nextPlainEntries.length;
        if (drop > 5) {
          throw new Error(`Protección de integridad bloqueada: Intento de reducir registros de ${previousCount} a ${nextPlainEntries.length} sin operación de borrado masivo confirmada.`);
        }
      }

      // 5. Sin backup previo a la escritura: ver la política de
      // backup junto a LEGACY_BACKUP_KEY.

      // 6. Cifrar si LOPD está activo. Fail-closed: con LOPD activo
      // y sin contraseña maestra no se escribe nada (antes se
      // guardaba en claro). El error sube al llamador, que ya lo
      // muestra.
      if (encryptionActive && !masterPass) {
        throw new Error(
          "El cifrado LOPD está activo, pero no se encontró la contraseña maestra. No se ha guardado nada en claro."
        );
      }

      const currentPlainById = new Map(currentPlainEntries.map((entry) => [entry.id, entry]));
      const currentRawById = new Map(currentRawEntries.map((entry) => [entry.id, entry]));
      const toStore = nextPlainEntries.map((entry) => {
        let plate = entry.licensePlate;
        const previousPlain = currentPlainById.get(entry.id);
        const previousRaw = currentRawById.get(entry.id);
        const plateUnchanged = previousPlain?.licensePlate === entry.licensePlate;

        if (encryptionActive && masterPass && plateUnchanged && previousRaw && isPlateEncrypted(previousRaw.licensePlate)) {
          // Reutilizar el ciphertext existente cuando solo cambian
          // GPS, fecha u otros campos: la fila no se reescribe si
          // nada más cambió.
          plate = previousRaw.licensePlate;
        } else if (encryptionActive && masterPass && !isPlateEncrypted(plate)) {
          plate = encryptPlate(plate, masterPass);
        }

        // Misma referencia si la matrícula a almacenar es la que
        // ya trae el registro (caso normal sin LOPD, o fila
        // intacta con ciphertext reutilizado y registro en plano
        // distinto: ahí plate !== entry.licensePlate y se crea
        // objeto nuevo, como antes).
        return plate === entry.licensePlate
          ? entry
          : { ...entry, licensePlate: plate };
      });

      // Verificación final fail-closed: con LOPD activo ningún
      // registro puede persistirse con la matrícula en claro.
      if (
        encryptionActive &&
        toStore.some((entry) => !isPlateEncrypted(entry.licensePlate))
      ) {
        throw new Error(
          "Se detectó una matrícula sin cifrar con LOPD activo. No se ha guardado nada."
        );
      }

      return { next: toStore, result: nextPlainEntries };
    });

    // Actualizar estado de React con las entradas en plano para la
    // UI, solo tras confirmar la escritura.
    setPlates(newPlainEntries);
    return newPlainEntries;
  };

  const addPlate = async (entry: LicensePlateEntry) => {
    // Actualización optimista: la UI refleja el alta sin esperar a serializar todo el array.
    setPlates((current) => [entry, ...current]);
    try {
      await executeGuardedOperation((current) => [entry, ...current], false);
    } catch (error) {
      await refreshPlates();
      throw error;
    }
  };

  const updatePlate = async (id: string, updatedFields: Partial<LicensePlateEntry>) => {
    await executeGuardedOperation(
      (current) => current.map((item) => (item.id === id ? { ...item, ...updatedFields } : item)),
      false
    );
  };

  const deletePlate = async (id: string) => {
    // Actualización optimista con rollback mediante la fuente autoritativa si falla la escritura.
    setPlates((current) => current.filter((item) => item.id !== id));
    try {
      await executeGuardedOperation(
        (current) => current.filter((item) => item.id !== id),
        false
      );
    } catch (error) {
      await refreshPlates();
      throw error;
    }
  };

  const deleteMultiplePlates = async (ids: string[]) => {
    if (ids.length === 0) return;
    const idSet = new Set(ids);
    setPlates((current) => current.filter((item) => !idSet.has(item.id)));
    try {
      await executeGuardedOperation(
        (current) => current.filter((item) => !idSet.has(item.id)),
        true
      );
    } catch (error) {
      await refreshPlates();
      throw error;
    }
  };

  const deleteAllPlates = async () => {
    // Operación destructiva explícita: evita la barrera anti-reducción
    // y limpia también el backup oculto heredado, para que no queden
    // registros en claro tras "borrar todos". Los domicilios no se
    // tocan: referencian registros Parking OK, no detecciones, y
    // tienen su propio borrado (clearParkingOkEntries).
    await executeGuardedOperation(() => [], true);
    try {
      await clearLegacyPlatesBackup();
    } catch (error) {
      throw new Error(
        "Los registros se eliminaron, pero no se pudo limpiar el backup heredado. Reinicia la aplicación para reintentarlo."
      );
    }
  };

  const persistImportedPlates = async (
    entries: LicensePlateEntry[],
    replace = false
  ): Promise<PlateImportReport> => {
    // La importación entera va en una transacción (diff de filas);
    // el informe cuenta añadidos y duplicados omitidos. Los
    // rechazados los detecta antes el validador CSV, que aborta el
    // archivo completo como hasta ahora.
    let report: PlateImportReport = {
      added: entries.length,
      duplicates: 0,
      rejected: 0,
    };
    if (replace) {
      await executeGuardedOperation(() => entries, true);
    } else {
      await executeGuardedOperation((current) => {
        // Dedupe por matrícula+timestamp, no por id: los ids ya son
        // opacos y aleatorios, así que reimportar el mismo CSV
        // duplicaría todo si se dedupara por id (antes el id era
        // `${matricula}-${timestamp}` y hacía esa función). La clave
        // solo vive en memoria, no se persiste. Los registros
        // actuales pisan a los importados con la misma clave, como
        // hacía el mapa por id anterior.
        const dedupeKey = (item: LicensePlateEntry) => {
          let plate = item.licensePlate;
          if (isPlateEncrypted(plate) && cachedMasterPass) {
            plate = decryptPlate(plate, cachedMasterPass) ?? plate;
          }
          return `${plate.trim().toUpperCase().replace(/\s+/g, "")}|${item.timestamp}`;
        };
        const currentKeys = new Set(current.map(dedupeKey));
        const importedKeys = new Set(entries.map(dedupeKey));
        const added = [...importedKeys].filter(
          (key) => !currentKeys.has(key)
        ).length;
        report = {
          added,
          duplicates: entries.length - added,
          rejected: 0,
        };
        const map = new Map<string, LicensePlateEntry>();
        entries.forEach((item) => map.set(dedupeKey(item), item));
        current.forEach((item) => map.set(dedupeKey(item), item));
        return Array.from(map.values()).sort((a, b) => b.timestamp - a.timestamp);
      }, true);
    }
    return report;
  };

  const getStorageDiagnostics = async (): Promise<StorageDiagnostics> => {
    try {
      const { count: storageCount, sizeBytes: storageSizeBytes } =
        await getPlatesDiagnosticsRaw();
      const memoryCount = plates.length;
      const isConsistent = memoryCount === storageCount;

      return {
        memoryCount,
        storageCount,
        storageSizeBytes,
        status: isConsistent ? 'OK' : 'ERROR',
        message: isConsistent
          ? 'El almacenamiento y la memoria están sincronizados correctamente.'
          : 'Inconsistencia detectada entre los registros en memoria y los almacenados en disco.'
      };
    } catch (error: any) {
      return {
        memoryCount: plates.length,
        storageCount: -1,
        storageSizeBytes: 0,
        status: 'ERROR',
        message: `Error al comprobar almacenamiento: ${error?.message || 'Desconocido'}`
      };
    }
  };

  return (
    <PlateContext.Provider value={{
      plates,
      isLoading,
      addPlate,
      updatePlate,
      deletePlate,
      deleteMultiplePlates,
      deleteAllPlates,
      refreshPlates,
      getDecryptedPlate,
      getStorageDiagnostics,
      persistImportedPlates
    }}>
      {children}
    </PlateContext.Provider>
  );
}

export function usePlates() {
  const context = useContext(PlateContext);
  if (!context) {
    throw new Error("usePlates must be used within a PlateDataProvider");
  }
  return context;
}
