import "react-native-get-random-values";
import "@/global.css";
import { Stack, usePathname, useRootNavigationState } from "expo-router";
import {
  ShareIntentModule,
  ShareIntentProvider,
  useShareIntentContext,
} from "expo-share-intent";
import { StatusBar } from "expo-status-bar";
import * as SplashScreen from "expo-splash-screen";
import { useEffect, useState, useRef } from "react";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import "react-native-reanimated";
import {
  ActivityIndicator,
  Platform,
  AppState,
  BackHandler,
  Modal,
  Text,
  View,
  useColorScheme,
} from "react-native";
import "@/lib/_core/nativewind-pressable";
import { ThemeProvider } from "@/lib/theme-provider";
import { SchemeColors } from "@/constants/theme";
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
import {
  PlateAnonymizationProvider,
  usePlateAnonymization,
} from "@/lib/plate-anonymization-context";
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
  SafeAreaProvider,
  initialWindowMetrics,
} from "react-native-safe-area-context";


let rootLayoutInstanceCounter = 0;

// Retener el splash hasta saber si el arranque es rápido (lectura de
// marcas) o lento (migraciones de la primera vez tras actualizar).
// Sin esto, el splash se ocultaba solo al montar la raíz y, como
// durante las migraciones no se pintaba nada, quedaba la pantalla
// negra del fondo de ventana varios segundos.
if (Platform.OS !== "web") {
  SplashScreen.preventAutoHideAsync().catch(() => {});
}


export const unstable_settings = {
  anchor: "(tabs)",
};

export type StartupWarnings = {
  opaqueIdMigrationFailed: boolean;
  sqliteMigrationFailed: boolean;
  fatalError: string | null;
  quarantinedCount: number;
};

function RootNavigatorContent({
  startupWarnings,
  startupReady,
  showStartupLoading,
}: {
  startupWarnings: StartupWarnings;
  // false mientras corren las migraciones de arranque. El Stack se
  // monta igualmente desde el primer render (ver RootLayout) y este
  // flag solo tapa la interfaz y retrasa el diálogo de CSV.
  startupReady: boolean;
  // true si el arranque tarda >600 ms: el overlay enseña entonces
  // "Cargando datos…" con spinner (ver RootLayout).
  showStartupLoading: boolean;
}) {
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
  const { isLoading: platesLoading } = usePlates();
  const [appIsActive, setAppIsActive] = useState(
    AppState.currentState == null || AppState.currentState === "active"
  );

  useEffect(() => {
    if (__DEV__) console.log("[LPD][CSV-DIAG] Ruta activa", pathname);
  }, [pathname]);

  // Log discriminante para logcat release: confirma que el navegador
  // raíz llegó a tener clave y con qué ruta. Si el crash de
  // navegación al montar volviera, la ausencia de esta línea tras
  // "RootLayout montado" señalaría que Router intentó navegar antes.
  const rootReadyLoggedRef = useRef(false);
  useEffect(() => {
    if (rootReadyLoggedRef.current || !rootNavigationState?.key) return;
    rootReadyLoggedRef.current = true;
    console.log("[LPD][NAV-DIAG] Navegador raíz listo", {
      pathname,
      routes: rootNavigationState.routes?.map((route) => route.name) ?? null,
    });
  }, [pathname, rootNavigationState]);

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
  // Claves de intents ya encolados, con caducidad: en caliente el
  // mismo ACTION_SEND puede emitirse varias veces (OnNewIntent +
  // refresh al pasar a active + reenvío a la tarea original) y cada
  // emisión re-ejecuta el efecto de abajo. Una sola clave guardada
  // para siempre además bloqueaba compartir legítimamente el mismo
  // archivo otra vez en la misma sesión. La deduplicación de fondo
  // es por contenido en la cola (parking-ok-share-queue); esto solo
  // evita trabajo repetido en la ventana de re-emisión.
  const queuedShareKeysRef = useRef<Map<string, number>>(new Map());
  const shownShareRef = useRef<string | null>(null);
  // URIs de CSV ya resueltos en esta sesión (importados o
  // descartados): anti-resurrección. La recuperación al volver a
  // primer plano o una re-emisión tardía podían volver a poner como
  // pendiente un CSV ya resuelto (carrera con el avance de cola) y
  // reaparecía su diálogo. La tumba persistente por contenido está
  // en parking-ok-share-queue; esto cubre la carrera en memoria.
  const resolvedShareUrisRef = useRef<Set<string>>(new Set());
  const setPendingIfNotResolved = (
    pending: PendingParkingOkShare | null
  ) => {
    if (pending && resolvedShareUrisRef.current.has(pending.uri)) {
      console.log(
        "[LPD][CSV-QUEUE] Pendiente ya resuelto ignorado (anti-resurrección):",
        pending.uri
      );
      return;
    }
    setPendingParkingShare((current) => current ?? pending);
  };
  // Retorno en un atras tras importar por share: con singleTask,
  // LPD vive en su propia tarea y atras recorria la pila JS
  // interna (detalle, pestanas, mapa) sin llegar a OCR. Al
  // resolverse el ultimo CSV de la cola se arma el retorno: el
  // primer atras en la misma ruta mueve la tarea al fondo y
  // revela la app anterior, conservando el estado de LPD. Si el
  // usuario navega a otra ruta o pasan 2 minutos, se desarma y
  // atras vuelve a ser el normal.
  const shareReturnArmedRef = useRef<{
    pathname: string | null;
    at: number;
  } | null>(null);
  const dialogRef = useRef(dialog);
  dialogRef.current = dialog;
  const pendingShareRef = useRef(pendingParkingShare);
  pendingShareRef.current = pendingParkingShare;
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;

  useEffect(() => {
    const subscription = BackHandler.addEventListener(
      "hardwareBackPress",
      () => {
        const armed = shareReturnArmedRef.current;
        if (!armed) return false;
        if (dialogRef.current || pendingShareRef.current) {
          // Atras lo consume el dialogo; el retorno sigue armado
          // para cuando se resuelva.
          return false;
        }
        if (
          pathnameRef.current !== armed.pathname ||
          Date.now() - armed.at > 120_000
        ) {
          shareReturnArmedRef.current = null;
          return false;
        }
        const moveTaskToBack = (
          ShareIntentModule as unknown as {
            moveTaskToBack?: () => boolean;
          } | null
        )?.moveTaskToBack;
        if (typeof moveTaskToBack !== "function") return false;
        try {
          console.log("[LPD][NAV-DIAG] Atras tras importar: moveTaskToBack");
          const moved = moveTaskToBack() === true;
          // Desarmar solo si de verdad se movió la tarea: antes se
          // desarmaba antes de llamar y, si moveTaskToBack
          // devolvía false, el retorno se perdía para siempre.
          if (moved) {
            shareReturnArmedRef.current = null;
          } else {
            console.warn(
              "[LPD][NAV-DIAG] moveTaskToBack devolvió false; el retorno sigue armado"
            );
          }
          return moved;
        } catch (error) {
          console.error("[LPD][NAV-DIAG] moveTaskToBack fallo", error);
          return false;
        }
      }
    );
    return () => subscription.remove();
  }, []);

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
    const now = Date.now();
    for (const [seenKey, seenAt] of queuedShareKeysRef.current) {
      if (now - seenAt > 30_000) queuedShareKeysRef.current.delete(seenKey);
    }
    // Limpiar el intent de la librería YA, antes de cualquier await:
    // antes se hacía tras encolar y en esa ventana un refresh de
    // AppState podía re-emitir el mismo CSV y encolarlo duplicado.
    resetShareIntent();
    if (queuedShareKeysRef.current.has(key)) {
      console.log("[LPD][CSV-QUEUE] Emisión repetida del intent ignorada");
      return;
    }
    queuedShareKeysRef.current.set(key, now);
    console.log("[LPD][CSV-QUEUE] Intent recibido, encolando CSV");

    void (async () => {
      try {
        const { pending, queueLength, deduplicated, alreadyResolved } =
          await enqueueParkingOkShare({
            uri: sharedFile.path,
            name: sharedFile.fileName,
          });
        if (alreadyResolved || !pending) {
          // Re-emisión tardía de un CSV ya importado/descartado:
          // ni diálogo ni pendiente.
          console.log(
            "[LPD][CSV-QUEUE] CSV ya resuelto; no se muestra diálogo"
          );
          return;
        }
        // Si ya había un CSV en curso, el nuevo espera en cola: no se
        // pisa el diálogo ni se pierde el anterior.
        setPendingIfNotResolved(pending);
        if (queueLength > 1 && !deduplicated) {
          addAlert(
            "CSV recibido y guardado en cola: se procesará tras el anterior",
            "info"
          );
        }
        if (__DEV__) console.log("[LPD][CSV-QUEUE] CSV copiado a almacenamiento temporal");
      } catch (error) {
        queuedShareKeysRef.current.delete(key);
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

  // Recuperar una cola creada antes de un cierre, remount o bloqueo,
  // y también al volver a primer plano: una entrada que quedara sin
  // diálogo (carrera al avanzar la cola, diálogo perdido) no debe
  // esperar a reiniciar la app para reaparecer.
  useEffect(() => {
    if (!appIsActive) return;
    void loadPendingParkingOkShare()
      .then((pending) => setPendingIfNotResolved(pending))
      .catch((error) => {
        console.error("[LPD][CSV-QUEUE] No se pudo recuperar la cola", error);
      });
  }, [appIsActive]);

  useEffect(() => {
    if (
      !pendingParkingShare ||
      shownShareRef.current === pendingParkingShare.uri ||
      !startupReady ||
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
    // shownShareRef se limpia DESPUÉS de cargar el siguiente: antes
    // se limpiaba antes del await y, si un dep del efecto cambiaba
    // en esa ventana (platesLoading al refrescar tras importar,
    // appIsActive), el efecto re-mostraba el diálogo del CSV ya
    // importado. Y el setPending es funcional para no pisar un CSV
    // nuevo encolado mientras se avanzaba.
    const advanceQueue = async (fromUri: string) => {
      const loaded = await loadPendingParkingOkShare();
      // Anti-resurrección: si la carga devuelve un CSV ya resuelto
      // en esta sesión (carrera con la recuperación en primer
      // plano), no se vuelve a mostrar.
      const next =
        loaded && resolvedShareUrisRef.current.has(loaded.uri)
          ? null
          : loaded;
      shownShareRef.current = null;
      setPendingParkingShare((current) =>
        current && current.uri !== fromUri ? current : next
      );
      if (!next) {
        // Armar con la ruta actual AL RESOLVER (ref en vivo), no
        // con el pathname capturado al mostrar el diálogo, que en
        // frío podía ser inestable y desarmaba el retorno al
        // primer atrás.
        shareReturnArmedRef.current = {
          pathname: pathnameRef.current,
          at: Date.now(),
        };
      }
    };

    const discardPending = async (pending: PendingParkingOkShare) => {
      // Marcar resuelto antes de limpiar la cola: cualquier
      // recuperación concurrente ya lo ve como resuelto.
      resolvedShareUrisRef.current.add(pending.uri);
      await clearPendingParkingOkShare(pending.uri);
      await advanceQueue(pending.uri);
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
        id: `csv-reintentar:${pending.uri}`,
        title: "No se pudo importar el CSV",
        cancelable: false,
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
      id: `csv-recibido:${pendingParkingShare.uri}`,
      title: "CSV recibido",
      cancelable: false,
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
  }, [pendingParkingShare, startupReady, lockStatusReady, isLocked, platesLoading, appIsActive, showDialog, addAlert]);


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

  const { isReady: anonymizationReady } = usePlateAnonymization();
  const colorScheme = useColorScheme() === "dark" ? "dark" : "light";

  // No pintar el contenido hasta saber si hay bloqueo PIN, hasta que
  // terminen las migraciones y hasta saber si las matrículas van
  // anonimizadas: antes se devolvía una vista sin Stack (y el layout
  // raíz devolvía la pantalla de carga sin Stack durante las
  // migraciones), así que el navegador no existía en el primer
  // render y cualquier navegación que llegara en esa ventana (intent
  // en frío/caliente, recreación de la actividad al volver atrás
  // desde OCR) lanzaba "Attempted to navigate before mounting the
  // Root Layout" y cerraba la app. Ahora el Stack se monta siempre y
  // un overlay opaco tapa la interfaz (pestañas incluidas) hasta que
  // todo está listo; el overlay también bloquea los toques mientras
  // tanto y, si el arranque tarda, enseña la pantalla de carga.
  const showStartupOverlay =
    !startupReady || !lockStatusReady || !anonymizationReady;

  useEffect(() => {
    console.log("[LPD][NAV-DIAG] Overlay de arranque", {
      visible: showStartupOverlay,
      startupReady,
      lockStatusReady,
      anonymizationReady,
    });
  }, [showStartupOverlay, startupReady, lockStatusReady, anonymizationReady]);

  return (
    <ThemeProvider>
              <GestureHandlerRootView style={{ flex: 1 }}>
                <Stack screenOptions={{ headerShown: false }} />
                <AlertsOverlay alerts={alerts} onRemoveAlert={removeAlert} />
                <AppDialogOverlay dialog={dialog} onClose={closeDialog} />
                <StatusBar style="auto" />
                {showStartupOverlay ? (
                  <View
                    className="items-center justify-center bg-background px-8"
                    style={{
                      position: "absolute",
                      top: 0,
                      right: 0,
                      bottom: 0,
                      left: 0,
                      elevation: 0,
                    }}
                  >
                    {!startupReady && showStartupLoading ? (
                      <>
                        <ActivityIndicator
                          size="large"
                          color={SchemeColors[colorScheme].primary}
                        />
                        <Text
                          accessibilityLiveRegion="polite"
                          className="mt-5 text-center text-lg font-semibold text-foreground"
                        >
                          Cargando datos…
                        </Text>
                        <Text className="mt-2 text-center text-sm text-muted">
                          Preparando tus registros. La primera vez tras
                          actualizar puede tardar unos segundos.
                        </Text>
                      </>
                    ) : null}
                  </View>
                ) : null}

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
  // Solo si el arranque tarda (migración de 8.751 registros la
  // primera vez) se enseña "Cargando datos…"; en arranques normales
  // las marcas se leen antes del umbral y se pasa del splash a la
  // interfaz sin pantalla intermedia ni retraso añadido.
  const [showStartupLoading, setShowStartupLoading] = useState(false);

  useEffect(() => {
    if (startupState !== "pending") {
      return;
    }
    const timer = setTimeout(() => setShowStartupLoading(true), 600);
    return () => clearTimeout(timer);
  }, [startupState]);

  // Ocultar el splash cuando ya hay algo pintado debajo: la pantalla
  // de carga si el arranque es lento, o la interfaz si ya terminó.
  // Doble rAF para que esa primera pintura llegue a pantalla antes
  // de retirar el splash (nunca un hueco negro entre ambos).
  useEffect(() => {
    if (Platform.OS === "web") {
      return;
    }
    if (startupState !== "done" && !showStartupLoading) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        SplashScreen.hideAsync().catch(() => {});
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [startupState, showStartupLoading]);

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

  // Sin __DEV__: en logcat release, dos "RootLayout montado" sin
  // desmontaje intermedio delatarían dos actividades apiladas
  // ("dos copias"), y un montado sin "Navegador raíz listo"
  // posterior señalaría navegación antes de montar el Stack.
  useEffect(() => {
    console.log("[LPD][NAV-DIAG] RootLayout montado", { instanceId });

    return () => {
      console.log("[LPD][NAV-DIAG] RootLayout desmontado", { instanceId });
    };
  }, [instanceId]);

  // NO devolver una vista sin Stack mientras startupState sea
  // "pending": expo-router exige que el Root Layout renderice un
  // navegador (Stack/Slot) en el primer render. Devolver solo la
  // pantalla de carga dejaba la app sin navegador durante las
  // migraciones y cualquier navegación en esa ventana (intent
  // compartido en frío, deep-link, recreación de la actividad al
  // volver atrás) cerraba la app con "Attempted to navigate before
  // mounting the Root Layout". Las migraciones siguen corriendo en
  // el efecto de arriba y el splash sigue retenido hasta que hay
  // algo pintado debajo (overlay de carga si tarda >600 ms, o la
  // interfaz si ya terminó); lo que cambia es que los proveedores y
  // el Stack se montan ya, la carga de matrículas se difiere con
  // enabled y RootNavigatorContent tapa la interfaz con el overlay
  // opaco (con "Cargando datos…" si showStartupLoading) hasta que
  // startupState sea "done". La migración es asíncrona (inserciones
  // await una a una), así que el spinner gira sin bloquearla.

  return (
    <ShareIntentProvider options={{ resetOnBackground: false }}>
    <SafeAreaProvider initialMetrics={initialWindowMetrics}>
      <LockProvider>
        <PlateDataProvider enabled={startupState === "done"}>
          <PlateAnonymizationProvider>
            <AlertsProvider>
              <AppDialogProvider>
                <RootNavigatorContent
                  startupWarnings={startupWarnings}
                  startupReady={startupState === "done"}
                  showStartupLoading={showStartupLoading}
                />
              </AppDialogProvider>
            </AlertsProvider>
          </PlateAnonymizationProvider>
        </PlateDataProvider>
      </LockProvider>
    </SafeAreaProvider>
    </ShareIntentProvider>
  );
}
