import "react-native-get-random-values";
import "@/global.css";
import { Stack, usePathname, useRootNavigationState } from "expo-router";
import { ShareIntentProvider, useShareIntentContext } from "expo-share-intent";
import { StatusBar } from "expo-status-bar";
import { useEffect, useState, useRef } from "react";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import "react-native-reanimated";
import { Platform, AppState, Modal, View } from "react-native";
import "@/lib/_core/nativewind-pressable";
import { ThemeProvider } from "@/lib/theme-provider";
import { LockScreen } from "@/components/lock-screen";
import { PlateDataProvider, usePlates } from "@/lib/plate-context";
import { preloadParkingOkEntries } from "@/lib/parking-ok-storage";
import { runOpaqueIdMigration } from "@/lib/opaque-id-migration";
import { registerLopdRecovery } from "@/lib/lopd-migration";
import {
  blockSqliteMigrationForThisBoot,
  consumeQuarantineNotice,
  ensureStorageReady,
} from "@/lib/sqlite-db";
import { PlateAnonymizationProvider } from "@/lib/plate-anonymization-context";
import { LockProvider, useLock } from "@/lib/lock-context";
import { AlertsProvider, useAlerts } from "@/hooks/use-alerts";
import { AppDialogProvider, useAppDialog } from "@/hooks/use-app-dialog";
import { AlertsOverlay, AlertsModalLayer } from "@/components/alerts-overlay";
import { AppDialogOverlay } from "@/components/app-dialog-overlay";
import {
  clearPendingParkingOkShare,
  enqueueParkingOkShare,
  loadPendingParkingOkShare,
  type PendingParkingOkShare,
} from "@/lib/parking-ok-share-queue";
import {
  SafeAreaFrameContext,
  SafeAreaInsetsContext,
  SafeAreaProvider,
  initialWindowMetrics,
} from "react-native-safe-area-context";
import type { EdgeInsets } from "react-native-safe-area-context";


const DEFAULT_WEB_INSETS: EdgeInsets = { top: 0, right: 0, bottom: 0, left: 0 };

let rootLayoutInstanceCounter = 0;


export const unstable_settings = {
  anchor: "(tabs)",
};

export type StartupWarnings = {
  opaqueIdMigrationFailed: boolean;
  sqliteMigrationFailed: boolean;
  fatalError: string | null;
  quarantinedCount: number;
};

function RootNavigatorContent({ startupWarnings }: { startupWarnings: StartupWarnings }) {
  const pathname = usePathname();
  const rootNavigationState = useRootNavigationState();

  useEffect(() => {
    if (!__DEV__) return;
    console.log("[LPD][NAV-DIAG] Estado Root Navigation", {
      pathname,
      key: rootNavigationState?.key ?? null,
      index: rootNavigationState?.index ?? null,
      routes: rootNavigationState?.routes?.map((route) => route.name) ?? null,
    });
  }, [pathname, rootNavigationState]);
  const initialInsets = initialWindowMetrics?.insets ?? DEFAULT_WEB_INSETS;

  const { isLoading: platesLoading } = usePlates();
  const [appIsActive, setAppIsActive] = useState(
    AppState.currentState == null || AppState.currentState === "active"
  );

  useEffect(() => {
    if (__DEV__) console.log("[LPD][CSV-DIAG] Ruta activa", pathname);
  }, [pathname]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (__DEV__) {
        console.log("[LPD][CSV-DIAG] AppState", {
          from: AppState.currentState,
          to: state,
        });
      }
      setAppIsActive(state === "active");
    });

    return () => subscription.remove();
  }, []);

  const [insets, setInsets] = useState<EdgeInsets>(initialInsets);
  const { isLocked, setIsLocked, lockEnabled, lockStatusReady } = useLock();
  const { alerts, removeAlert, addAlert } = useAlerts();
  const { dialog, closeDialog, showDialog } = useAppDialog();
  const { isReady, hasShareIntent, shareIntent, resetShareIntent } = useShareIntentContext();
  const [pendingParkingShare, setPendingParkingShare] =
    useState<PendingParkingOkShare | null>(null);
  const migrationWarningShownRef = useRef(false);

  // Avisos de arranque (migraciones y cuarentena), una sola vez.
  // La cola de diálogos los muestra en orden si hay varios.
  useEffect(() => {
    if (migrationWarningShownRef.current) {
      return;
    }
    const {
      opaqueIdMigrationFailed,
      sqliteMigrationFailed,
      fatalError,
      quarantinedCount,
    } = startupWarnings;
    if (
      !opaqueIdMigrationFailed &&
      !sqliteMigrationFailed &&
      !fatalError &&
      quarantinedCount === 0
    ) {
      return;
    }
    migrationWarningShownRef.current = true;

    if (opaqueIdMigrationFailed) {
      showDialog({
        title: "Aviso de seguridad",
        message:
          "No se pudo completar la migración de identificadores internos. Tus datos están intactos y se reintentará al volver a abrir la aplicación.",
        buttons: [{ text: "Aceptar" }],
      });
    }
    if (sqliteMigrationFailed) {
      showDialog({
        title: "Aviso",
        message:
          "No se pudo completar la migración a la nueva base de datos. Tus datos están intactos en el almacenamiento anterior y se reintentará al volver a abrir la aplicación.",
        buttons: [{ text: "Aceptar" }],
      });
    }
    if (fatalError) {
      showDialog({
        title: "Aviso",
        message: fatalError,
        buttons: [{ text: "Aceptar" }],
      });
    }
    if (quarantinedCount > 0) {
      showDialog({
        title: "Aviso",
        message:
          quarantinedCount === 1
            ? "Se apartó 1 registro dañado que no se pudo leer. El resto de tus datos está intacto."
            : `Se apartaron ${quarantinedCount} registros dañados que no se pudieron leer. El resto de tus datos está intacto.`,
        buttons: [{ text: "Aceptar" }],
      });
    }
  }, [startupWarnings, showDialog]);
  const queuedShareRef = useRef<string | null>(null);
  const shownShareRef = useRef<string | null>(null);

  // El Intent se materializa en almacenamiento temporal inmediatamente. Este
  // efecto no espera a navegación, desbloqueo ni carga de matrículas.
  useEffect(() => {
    if (!isReady || !hasShareIntent) return;

    const candidateFiles = shareIntent.files ?? [];
    const sharedFile = candidateFiles.find((file) =>
      file.fileName?.toLowerCase().endsWith(".csv") ||
      file.mimeType?.toLowerCase().includes("csv")
    ) ?? (candidateFiles.length === 1 ? candidateFiles[0] : undefined);

    if (!sharedFile?.path) {
      console.error("[LPD][CSV-QUEUE] Intent sin archivo utilizable");
      resetShareIntent();
      return;
    }

    const key = `${sharedFile.path}:${sharedFile.fileName ?? ""}`;
    if (queuedShareRef.current === key) return;
    queuedShareRef.current = key;

    void (async () => {
      try {
        const { pending, queueLength } = await enqueueParkingOkShare({
          uri: sharedFile.path,
          name: sharedFile.fileName,
        });
        // Si ya había un CSV en curso, el nuevo espera en cola: no se
        // pisa el diálogo ni se pierde el anterior.
        setPendingParkingShare((current) => current ?? pending);
        if (queueLength > 1) {
          addAlert(
            "CSV recibido y guardado en cola: se procesará tras el anterior",
            "info"
          );
        }
        resetShareIntent();
        if (__DEV__) console.log("[LPD][CSV-QUEUE] CSV copiado a almacenamiento temporal");
      } catch (error) {
        queuedShareRef.current = null;
        resetShareIntent();
        console.error("[LPD][CSV-QUEUE] No se pudo guardar el CSV temporal", error);
        addAlert(
          error instanceof Error &&
            error.message.startsWith("El archivo CSV es demasiado grande")
            ? error.message
            : "No se pudo preparar el CSV compartido",
          "error"
        );
      }
    })();
  }, [isReady, hasShareIntent, shareIntent.files, resetShareIntent, addAlert]);

  // Recuperar una cola creada antes de un cierre, remount o bloqueo.
  useEffect(() => {
    void loadPendingParkingOkShare()
      .then((pending) =>
        setPendingParkingShare((current) => current ?? pending)
      )
      .catch((error) => {
        console.error("[LPD][CSV-QUEUE] No se pudo recuperar la cola", error);
      });
  }, []);

  useEffect(() => {
    if (
      !pendingParkingShare ||
      shownShareRef.current === pendingParkingShare.uri ||
      !lockStatusReady ||
      isLocked ||
      platesLoading ||
      !appIsActive
    ) {
      return;
    }

    shownShareRef.current = pendingParkingShare.uri;

    // Tras importar con éxito o descartar, se pasa al siguiente CSV
    // de la cola (si lo hay) y el efecto muestra su diálogo.
    const advanceQueue = async () => {
      shownShareRef.current = null;
      const next = await loadPendingParkingOkShare();
      setPendingParkingShare(next);
    };

    const discardPending = async (pending: PendingParkingOkShare) => {
      await clearPendingParkingOkShare(pending.uri);
      await advanceQueue();
    };

    const attemptImport = async (
      pending: PendingParkingOkShare
    ): Promise<void> => {
      let imported = false;

      try {
        const { importParkingOkCSV } = await import("@/lib/parking-ok-csv-import");
        const parkingOkChangeStorage = await import("@/lib/parking-ok-storage");
        const versionBefore = parkingOkChangeStorage.getParkingOkChangeVersion();

        imported = await importParkingOkCSV(
          { uri: pending.uri, name: pending.name },
          addAlert,
          () => false,
          () => {},
        );

        await parkingOkChangeStorage.refreshParkingOkChangesAndWait(versionBefore);
      } catch (error) {
        console.error("[LPD][CSV-QUEUE] Error importando el CSV encolado", error);
        imported = false;
      }

      if (imported) {
        await discardPending(pending);
        return;
      }

      // La importación falló: el CSV se conserva en cola (no se
      // limpia en un finally) y se ofrece reintentar o descartar.
      showDialog({
        title: "No se pudo importar el CSV",
        message:
          "El archivo compartido se ha conservado en cola. ¿Quieres reintentar la importación o descartarlo?",
        buttons: [
          {
            text: "Descartar",
            style: "destructive",
            onPress: () => discardPending(pending),
          },
          {
            text: "Reintentar",
            style: "default",
            onPress: () => attemptImport(pending),
          },
        ],
      });
    };

    showDialog({
      title: "CSV recibido",
      message: "Se ha recibido un archivo CSV de Parking OK. ¿Quieres importarlo?",
      buttons: [
        {
          text: "Cancelar",
          style: "cancel",
          onPress: () => discardPending(pendingParkingShare),
        },
        {
          text: "Importar",
          style: "default",
          onPress: () => attemptImport(pendingParkingShare),
        },
      ],
    });
  }, [pendingParkingShare, lockStatusReady, isLocked, platesLoading, appIsActive, showDialog, addAlert]);


  useEffect(() => {
    if (Platform.OS === 'web' || !lockEnabled) return;

    const subscription = AppState.addEventListener('change', handleAppStateChange);

    function handleAppStateChange(state: string) {
      if ((state === 'background' || state === 'inactive') && lockEnabled) {
        setIsLocked(true);
      }
    }

    return () => {
      subscription.remove();
    };
  }, [lockEnabled, setIsLocked]);

  // No pintar el contenido hasta saber si hay bloqueo PIN: antes
  // las pestañas se montaban (y se veían un instante) mientras
  // SecureStore respondía, también con el bloqueo activado.
  if (!lockStatusReady) {
    return (
      <ThemeProvider>
        <View className="flex-1 bg-background" />
      </ThemeProvider>
    );
  }

  return (
    <ThemeProvider>
          <SafeAreaInsetsContext.Provider value={insets}>
              <GestureHandlerRootView style={{ flex: 1 }}>
                <Stack screenOptions={{ headerShown: false }} />
                <AlertsOverlay alerts={alerts} onRemoveAlert={removeAlert} />
                <AppDialogOverlay dialog={dialog} onClose={closeDialog} />
                <StatusBar style="auto" />

                {/* Modal de Bloqueo Global a Pantalla Completa */}
                <Modal
                  visible={isLocked}
                  transparent={false}
                  animationType="fade"
                  onRequestClose={() => {}}
                >
                  <View className="flex-1 bg-background">
                    <LockScreen
                      onUnlock={() => setIsLocked(false)}
                    />
                  </View>
                  <AlertsModalLayer />
                </Modal>
              </GestureHandlerRootView>
            </SafeAreaInsetsContext.Provider>
    </ThemeProvider>
  );
}

export default function RootLayout() {
  const instanceIdRef = useRef<number | null>(null);

  if (instanceIdRef.current === null) {
    rootLayoutInstanceCounter += 1;
    instanceIdRef.current = rootLayoutInstanceCounter;
  }

  const instanceId = instanceIdRef.current;

  // Migraciones de arranque antes de montar los proveedores que
  // leen matrículas/Parking OK/domicilios, en este orden:
  // 1. Ids opacos (AsyncStorage): ninguna pantalla ve ids antiguos
  //    ni referencias HomeOK a medio remapear.
  // 2. SQLite (Fase 2): migración transaccional verificada desde
  //    AsyncStorage, que queda intacto como respaldo de esta fase.
  //    Si la de ids opacos falló, la de SQLite se pospone al
  //    próximo arranque para no migrar ids con matrícula en claro.
  // En arranques posteriores son lecturas de marcas. Si algo falla,
  // la app arranca igual con los datos intactos, avisa con diálogo
  // y reintenta en el próximo arranque.
  const [startupState, setStartupState] = useState<
    "pending" | "done"
  >("pending");
  const [startupWarnings, setStartupWarnings] = useState<StartupWarnings>({
    opaqueIdMigrationFailed: false,
    sqliteMigrationFailed: false,
    fatalError: null,
    quarantinedCount: 0,
  });

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      const warnings: StartupWarnings = {
        opaqueIdMigrationFailed: false,
        sqliteMigrationFailed: false,
        fatalError: null,
        quarantinedCount: 0,
      };

      try {
        const result = await runOpaqueIdMigration();
        if (!result.alreadyDone) {
          if (__DEV__) console.log("[LPD][OPAQUE-ID] Migración de ids completada", result);
        }
      } catch (error) {
        console.error("[LPD][OPAQUE-ID] Migración de ids fallida:", error);
        warnings.opaqueIdMigrationFailed = true;
        blockSqliteMigrationForThisBoot();
      }

      registerLopdRecovery();
      try {
        const storage = await ensureStorageReady();
        if (storage.migratedNow) {
          if (__DEV__) console.log("[LPD][SQLITE] Migración a SQLite completada", storage);
        }
        if (storage.migrationError && !warnings.opaqueIdMigrationFailed) {
          console.error(
            "[LPD][SQLITE] Migración a SQLite fallida:",
            storage.migrationError
          );
          warnings.sqliteMigrationFailed = true;
        }
        warnings.fatalError = storage.fatalError;
        warnings.quarantinedCount = await consumeQuarantineNotice();
      } catch (error) {
        // Base de datos ya migrada pero ilegible: no se vuelve al
        // almacenamiento antiguo (perdería registros). La app
        // arranca, avisa y las lecturas fallan de forma visible.
        console.error("[LPD][SQLITE] Error grave de almacenamiento:", error);
        warnings.fatalError =
          error instanceof Error
            ? error.message
            : "No se pudo abrir la base de datos de registros.";
      }

      if (!cancelled) {
        setStartupWarnings(warnings);
        setStartupState("done");
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  // Precargar Parking OK en paralelo con las matrículas, sin
  // bloquear splash ni CÁMARA: así HISTORIAL ya tiene los datos
  // (y los identificadores verdes) en la primera pintura, en vez
  // de leerlos al ganar el foco. Si falla, HISTORIAL reintenta al
  // entrar como hasta ahora.
  useEffect(() => {
    if (startupState === "pending") {
      return;
    }

    void preloadParkingOkEntries().catch((error) => {
      console.error(
        "[LPD][PARKING-QUEUE] No se pudo precargar Parking OK:",
        error
      );
    });
  }, [startupState]);

  useEffect(() => {
    if (__DEV__) {
      console.log("[LPD][NAV-DIAG] RootLayout montado", { instanceId });
    }

    return () => {
      if (__DEV__) {
        console.log("[LPD][NAV-DIAG] RootLayout desmontado", { instanceId });
      }
    };
  }, [instanceId]);

  if (startupState === "pending") {
    return null;
  }

  return (
    <ShareIntentProvider options={{ resetOnBackground: false }}>
    <SafeAreaProvider initialMetrics={initialWindowMetrics}>
      <LockProvider>
        <PlateDataProvider>
          <PlateAnonymizationProvider>
            <AlertsProvider>
              <AppDialogProvider>
                <RootNavigatorContent startupWarnings={startupWarnings} />
              </AppDialogProvider>
            </AlertsProvider>
          </PlateAnonymizationProvider>
        </PlateDataProvider>
      </LockProvider>
    </SafeAreaProvider>
    </ShareIntentProvider>
  );
}
