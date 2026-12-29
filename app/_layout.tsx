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
  Linking,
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
  claimParkingOkShareImport,
  loadPendingParkingOkShare,
  offerParkingOkShare,
  resolveParkingOkShare,
  setParkingOkShareState,
  shareInstanceTag,
  shareLogId,
  type PendingParkingOkShare,
} from "@/lib/parking-ok-share-queue";
import {
  canConsumeExternalHistoryReturn,
  consumeExternalHistoryReturn,
  isExternalHistoryBackBlocked,
  noteExternalHistoryPathname,
  offerExternalHistoryUrl,
  subscribeExternalHistoryRequest,
} from "@/lib/external-history-request";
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
  // CSV compartido: un solo hueco persistido
  // (lib/parking-ok-share-queue). El diálogo se renderiza desde
  // pendingParkingShare, no con showDialog imperativo: no hay
  // claves de emisiones, ni "ya mostrado", ni anti-resurrección en
  // memoria, ni avance de cola. Esas capas preservaban cada
  // duplicado que el intent re-emitía en caliente (diálogo dos
  // veces + tercer diálogo de reintento al importar la copia).
  // shareStateVersionRef solo evita que la recuperación al montar
  // aplique un resultado viejo si el intent ya movió el estado.
  const shareStateVersionRef = useRef(0);
  const applyPendingShare = (
    pending: PendingParkingOkShare | null
  ) => {
    shareStateVersionRef.current += 1;
    setPendingParkingShare(pending);
  };
  // Retorno en un atras tras importar por share: con singleTask,
  // LPD vive en su propia tarea y atras recorria la pila JS
  // interna (detalle, pestanas, mapa) sin llegar a OCR. Al
  // resolverse el CSV del hueco se arma el retorno: el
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
  const externalReturnBlockedRef = useRef(false);
  externalReturnBlockedRef.current =
    !startupReady || !lockStatusReady || isLocked;

  // Deep-link desde OCR a HISTORIAL filtrado. La petición queda en
  // lib/external-history-request hasta que HISTORIAL la aplica, así
  // funciona en frío y en caliente sin depender de que la pantalla
  // esté montada. Router ya navega a /history por +native-intent;
  // aquí solo se registra la petición y se arma el retorno. Sin
  // matrícula en logs.
  useEffect(() => {
    let cancelled = false;
    void Linking.getInitialURL()
      .then((url) => {
        if (!cancelled) {
          offerExternalHistoryUrl(url);
        }
      })
      .catch(() => {});
    const subscription = Linking.addEventListener("url", ({ url }) => {
      offerExternalHistoryUrl(url);
    });
    return () => {
      cancelled = true;
      subscription.remove();
    };
  }, []);

  useEffect(() => {
    noteExternalHistoryPathname(pathname);
    return subscribeExternalHistoryRequest(() => {
      noteExternalHistoryPathname(pathnameRef.current);
    });
  }, [pathname]);

  useEffect(() => {
    const subscription = BackHandler.addEventListener(
      "hardwareBackPress",
      () => {
        if (
          dialogRef.current ||
          pendingShareRef.current ||
          externalReturnBlockedRef.current ||
          isExternalHistoryBackBlocked()
        ) {
          // Atras lo consume el dialogo, el CSV pendiente o el PIN;
          // los retornos siguen armados para cuando se resuelvan.
          return false;
        }

        const moveTaskToBack = (
          ShareIntentModule as unknown as {
            moveTaskToBack?: () => boolean;
          } | null
        )?.moveTaskToBack;
        if (typeof moveTaskToBack !== "function") return false;

        const moveTask = (origin: string): boolean => {
          try {
            console.log(
              `[LPD][NAV-DIAG] Atras ${origin}: moveTaskToBack`
            );
            const moved = moveTaskToBack() === true;
            if (!moved) {
              console.warn(
                "[LPD][NAV-DIAG] moveTaskToBack devolvió false; el retorno sigue armado"
              );
            }
            return moved;
          } catch (error) {
            console.error("[LPD][NAV-DIAG] moveTaskToBack fallo", error);
            return false;
          }
        };

        // Llegada desde OCR sin detalle ni modal abierto (HISTORIAL
        // marca ese bloqueo): atrás vuelve a OCR y LPD queda en
        // Recientes con el filtro.
        if (canConsumeExternalHistoryReturn()) {
          if (!moveTask("desde OCR")) return false;
          consumeExternalHistoryReturn();
          return true;
        }

        const armed = shareReturnArmedRef.current;
        if (!armed) return false;
        if (
          pathnameRef.current !== armed.pathname ||
          Date.now() - armed.at > 120_000
        ) {
          shareReturnArmedRef.current = null;
          return false;
        }
        // Desarmar solo si de verdad se movió la tarea: antes se
        // desarmaba antes de llamar y, si moveTaskToBack
        // devolvía false, el retorno se perdía para siempre.
        if (!moveTask("tras importar")) return false;
        shareReturnArmedRef.current = null;
        return true;
      }
    );
    return () => subscription.remove();
  }, []);

  // El Intent se materializa en el hueco único inmediatamente.
  // Este efecto no espera a navegación, desbloqueo ni carga de
  // matrículas, y no deduplica nada en memoria: offer() decide por
  // huella de contenido (mismo CSV = mismo id, con el nombre que
  // sea o sin nombre, venga de la URI que venga).
  useEffect(() => {
    // Log de puerta visible en release: si el intent llega pero el
    // diálogo no aparece, el bugreport dice si fue isReady, si no
    // había fichero o si offer() decidió otra cosa. Sin nombres ni
    // URI en el log.
    if (hasShareIntent) {
      console.log(
        `[LPD][SHARE] inst=${shareInstanceTag} src=intent-gate decision=${
          isReady ? "process" : "blocked-not-ready"
        } isReady=${isReady} files=${shareIntent.files?.length ?? 0}`
      );
    }
    if (!isReady || !hasShareIntent) return;

    const candidateFiles = shareIntent.files ?? [];
    const sharedFile = candidateFiles.find((file) =>
      file.fileName?.toLowerCase().endsWith(".csv") ||
      file.mimeType?.toLowerCase().includes("csv")
    ) ?? (candidateFiles.length === 1 ? candidateFiles[0] : undefined);

    if (!sharedFile?.path) {
      console.error("[LPD][SHARE] Intent sin archivo utilizable");
      resetShareIntent();
      // Nunca silencio: si no se ofrece diálogo, se dice por qué.
      addAlert("No se recibió un CSV válido para importar.", "warning");
      return;
    }

    // Limpiar el intent de la librería YA, antes de cualquier
    // await: en esa ventana un refresh de AppState podía re-emitir
    // el mismo CSV. Aunque re-emita, offer() lo colapsa por id.
    resetShareIntent();

    void (async () => {
      try {
        const result = await offerParkingOkShare({
          uri: sharedFile.path,
          name: sharedFile.fileName,
        });
        if (result.decision === "dedup-pending") {
          // El mismo CSV ya está en el hueco (diálogo abierto o
          // importándose): no hay segundo diálogo, pero tampoco
          // silencio, que parecería que no funciona.
          addAlert(
            result.pending.state === "importing"
              ? "Este CSV ya se está importando."
              : "Este CSV ya está pendiente de importar.",
            "warning"
          );
        }
        if (result.decision === "busy-drop") {
          // Otro CSV en el hueco: el nuevo no se encola (un solo
          // hueco, como la versión base).
          addAlert(
            "Ya hay una importación de Parking OK en curso. Comparte el CSV de nuevo cuando termine.",
            "warning"
          );
        }
        applyPendingShare(result.pending);
      } catch (error) {
        console.error("[LPD][SHARE] No se pudo preparar el CSV compartido", error);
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

  // Recuperación SOLO al montar: un CSV que quedó en el hueco
  // antes de un cierre/remount vuelve a mostrar su diálogo una
  // vez. Sin recuperación al volver a primer plano (esa capa
  // re-mostraba pendientes ya resueltos).
  useEffect(() => {
    const versionAtMount = shareStateVersionRef.current;
    void loadPendingParkingOkShare({ recoverImporting: true })
      .then((pending) => {
        if (pending && shareStateVersionRef.current === versionAtMount) {
          applyPendingShare(pending);
        }
      })
      .catch((error) => {
        console.error("[LPD][SHARE] No se pudo recuperar el CSV compartido", error);
      });
    // Solo al montar.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Armar el retorno en un atrás (moveTaskToBack) al resolverse el
  // CSV, con la ruta actual al resolver.
  const armShareReturn = () => {
    shareReturnArmedRef.current = {
      pathname: pathnameRef.current,
      at: Date.now(),
    };
  };

  const resolveShare = async (pending: PendingParkingOkShare) => {
    await resolveParkingOkShare(pending.id);
    applyPendingShare(null);
    armShareReturn();
  };

  const attemptShareImport = async (pending: PendingParkingOkShare) => {
    // Reclamar el hueco: si ya estaba resuelto, ya se está
    // importando o el fichero ya no existe, claim devuelve null y
    // se cierra en silencio. Nada de diálogo de reintento por una
    // copia duplicada (ese era el tercer diálogo).
    const claimed = await claimParkingOkShareImport(pending.id);
    if (!claimed) {
      const current = await loadPendingParkingOkShare();
      applyPendingShare(current);
      if (!current) armShareReturn();
      // Sin importación y sin diálogo nuevo: decirlo con un toast
      // en vez de cerrar en silencio.
      addAlert(
        current
          ? "Este CSV ya se está importando."
          : "Este CSV ya no está pendiente de importar.",
        "warning"
      );
      return;
    }
    applyPendingShare(claimed);

    let result: string;
    try {
      const { importParkingOkCSV } = await import("@/lib/parking-ok-csv-import");
      const parkingOkChangeStorage = await import("@/lib/parking-ok-storage");
      const versionBefore = parkingOkChangeStorage.getParkingOkChangeVersion();

      result = await importParkingOkCSV(
        { uri: claimed.uri, name: claimed.name },
        addAlert,
        () => false,
        () => {},
      );

      await parkingOkChangeStorage.refreshParkingOkChangesAndWait(versionBefore);
    } catch (error) {
      console.error("[LPD][SHARE] Error importando el CSV compartido", error);
      result = "io-error";
    }

    if (result === "success") {
      console.log(
        `[LPD][SHARE] id=${shareLogId(claimed.id)} inst=${shareInstanceTag} src=import decision=import-ok`
      );
      await resolveShare(claimed);
      return;
    }

    if (result === "busy" || result === "cancelled") {
      // Ocupado no es un fallo: sin diálogo de reintento. El CSV
      // vuelve a "pending" y su diálogo se muestra de nuevo para
      // decidir cuando la otra importación termine.
      console.log(
        `[LPD][SHARE] id=${shareLogId(claimed.id)} inst=${shareInstanceTag} src=import decision=import-busy`
      );
      addAlert(
        "Ya hay una importación de Parking OK en curso. Inténtalo de nuevo cuando termine.",
        "warning"
      );
      applyPendingShare(
        await setParkingOkShareState(claimed.id, "pending")
      );
      return;
    }

    // invalid / io-error: reintento solo si el fichero sigue
    // existiendo. Si ya no existe, cierre en silencio.
    const current = await loadPendingParkingOkShare();
    if (!current) {
      applyPendingShare(null);
      armShareReturn();
      return;
    }
    applyPendingShare(
      (await setParkingOkShareState(claimed.id, "error")) ?? current
    );
  };

  // Diálogo del CSV compartido renderizado desde el estado: un
  // solo diálogo posible, el del hueco. La cola FIFO (showDialog)
  // queda para el resto de diálogos y espera debajo sin perderse.
  const shareDialog =
    pendingParkingShare &&
    pendingParkingShare.state !== "importing" &&
    startupReady &&
    lockStatusReady &&
    !isLocked &&
    !platesLoading &&
    appIsActive
      ? pendingParkingShare.state === "error"
        ? {
            id: `csv:${pendingParkingShare.id}:error`,
            title: "No se pudo importar el CSV",
            cancelable: false,
            message:
              "El archivo compartido se ha conservado. ¿Quieres reintentar la importación o descartarlo?",
            buttons: [
              {
                text: "Descartar",
                style: "destructive" as const,
                onPress: () => resolveShare(pendingParkingShare),
              },
              {
                text: "Reintentar",
                style: "default" as const,
                onPress: () => attemptShareImport(pendingParkingShare),
              },
            ],
          }
        : {
            id: `csv:${pendingParkingShare.id}:pending`,
            title: "CSV recibido",
            cancelable: false,
            message:
              "Se ha recibido un archivo CSV de Parking OK. ¿Quieres importarlo?",
            buttons: [
              {
                text: "Cancelar",
                style: "cancel" as const,
                onPress: () => resolveShare(pendingParkingShare),
              },
              {
                text: "Importar",
                style: "default" as const,
                onPress: () => attemptShareImport(pendingParkingShare),
              },
            ],
          }
      : null;

  const shareDialogShownRef = useRef<string | null>(null);
  useEffect(() => {
    if (!shareDialog || shareDialogShownRef.current === shareDialog.id) {
      return;
    }
    shareDialogShownRef.current = shareDialog.id;
    console.log(
      `[LPD][SHARE] id=${shareLogId(pendingParkingShare?.id)} inst=${shareInstanceTag} src=dialog decision=show`
    );
  }, [shareDialog, pendingParkingShare]);

  // Log de puertas del diálogo visible en release, solo cuando
  // cambia la firma (pendiente + bloqueos): si hay CSV en el hueco
  // y el diálogo no se pinta, el bugreport dice qué puerta lo
  // retiene (arranque, bloqueo PIN, carga de matrículas, app no
  // activa o importación en curso) en vez de parecer que el intent
  // se perdió.
  const shareDialogGateSignatureRef = useRef<string | null>(null);
  useEffect(() => {
    if (!pendingParkingShare) {
      shareDialogGateSignatureRef.current = null;
      return;
    }
    const blockers = [
      pendingParkingShare.state === "importing" ? "importing" : null,
      !startupReady ? "startup" : null,
      !lockStatusReady ? "lock-status" : null,
      isLocked ? "locked" : null,
      platesLoading ? "plates-loading" : null,
      !appIsActive ? "app-inactive" : null,
    ].filter((blocker): blocker is string => blocker !== null);
    const signature = [
      pendingParkingShare.id,
      pendingParkingShare.state,
      blockers.join(",") || "show",
    ].join("|");
    if (shareDialogGateSignatureRef.current === signature) return;
    shareDialogGateSignatureRef.current = signature;
    console.log(
      `[LPD][SHARE] id=${shareLogId(pendingParkingShare.id)} inst=${shareInstanceTag} src=dialog-gate decision=${
        shareDialog ? "show" : "blocked"
      } state=${pendingParkingShare.state} startupReady=${startupReady} lockStatusReady=${lockStatusReady} isLocked=${isLocked} platesLoading=${platesLoading} appIsActive=${appIsActive} blockers=${
        blockers.join(",") || "none"
      }`
    );
  }, [
    pendingParkingShare,
    shareDialog,
    startupReady,
    lockStatusReady,
    isLocked,
    platesLoading,
    appIsActive,
  ]);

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
                <AppDialogOverlay
                  dialog={shareDialog ?? dialog}
                  onClose={shareDialog ? () => {} : closeDialog}
                />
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
