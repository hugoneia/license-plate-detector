import { useState, useCallback, useEffect, useMemo, useRef } from "react";
import {
  loadCameraZoomPreference,
  saveCameraZoomPreference,
} from "@/lib/preferences-storage";
import { InteractionManager } from "react-native";
import { useFocusEffect, useIsFocused } from "expo-router";
import {
  useLocalSearchParams,
  useNavigationContainerRef,
  useRouter,
} from "expo-router";
import {
  isNavigationReady,
  runWhenNavigationReady,
} from "@/lib/navigation-guard";
import { Camera, useCameraPermissions, CameraView } from "expo-camera";
import {
  Text,
  View,
  TouchableOpacity,
  ActivityIndicator,
  Platform,
  AppState,
  Animated,
} from "react-native";
import * as Haptics from "expo-haptics";
import * as Location from "expo-location";
import { MaterialIcons } from "@expo/vector-icons";
import { ScreenContainer } from "@/components/screen-container";
import { QuickEntryModal } from "@/components/quick-entry-modal";
import { useAlertActions } from "@/hooks/use-alerts";
import { useGeolocation } from "@/hooks/use-geolocation";
import { usePlates } from "@/lib/plate-context";
import { createOpaqueId } from "@/lib/opaque-id";
import { usePlateAnonymization } from "@/lib/plate-anonymization-context";
import { useLock } from "@/lib/lock-context";
import type { LicensePlateEntry, GeoLocation } from "@/types/license-plate";
import type { ParkingTypeId } from "@/constants/parking-types";
import Constants from "expo-constants";
import * as FileSystem from "expo-file-system/legacy";
import TextRecognition from "@react-native-ml-kit/text-recognition";
import { extractSpanishPlateFromOcr } from "@/lib/license-plate-ocr";

const APP_VERSION = Constants.expoConfig?.version || "1.0.0";


const ZOOM_PRESETS = [
  { label: "x1", value: 0 },
  { label: "x1.5", value: 0.2 },
  { label: "x2", value: 0.33 },
  { label: "x4", value: 0.66 },
] as const;

type ZoomPresetValue = (typeof ZOOM_PRESETS)[number]["value"];


// 🛠️ FUNCIONES AUXILIARES FUERA DEL COMPONENTE (Evita contaminar los Hooks de React)
function calculateDistance(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000; // Radio de la Tierra en metros
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function getAlertMessage(licensePlate: string, totalCount: number) {
  if (totalCount === 1) {
    return {
      message: `${licensePlate} registrada correctamente`,
      type: "success" as const,
    };
  } else {
    return {
      message: `${licensePlate} ya ha sido registrada (x${totalCount})`,
      type: "warning" as const,
    };
  }
}

export default function CameraScreen() {
  // 1️⃣ TODOS LOS HOOKS DE NAVEGACIÓN Y CONFIGURACIÓN (ZONA SEGURA SUPERIOR)
  const router = useRouter();
  const navigationContainerRef = useNavigationContainerRef();
  const isFocused = useIsFocused();
  const params = useLocalSearchParams<{ registerPlate?: string }>();
  const [permission, requestPermission] = useCameraPermissions();
  const { plates, addPlate } = usePlates();
  const { isLocked } = useLock();

  // 2️⃣ TODOS LOS HOOKS DE ESTADO (useState)
  const [isProcessing, setIsProcessing] = useState(false);
  const [isDetecting, setIsDetecting] = useState(false);
  const [quickEntryVisible, setQuickEntryVisible] = useState(false);
  const [quickEntryLoading, setQuickEntryLoading] = useState(false);
  const [capturedLocation, setCapturedLocation] = useState<GeoLocation | null>(null);
  const [prefilledPlate, setPrefilledPlate] = useState<string>("");
  // Sin estado gpsEnabled: nunca se leía en la UI y cada fix del
  // watch de máxima precisión hacía setGpsEnabled(true),
  // re-renderizando Cámara entera cada ~1 s incluso sin foco.
  const [gpsDeviceStatus, setGpsDeviceStatus] = useState(false);
  const [gpsStatusChecked, setGpsStatusChecked] = useState(false);
  const [zoom, setZoom] = useState<ZoomPresetValue>(
    ZOOM_PRESETS[0].value,
  );
  const [zoomIndex, setZoomIndex] = useState(0);
  const [zoomPreferenceReady, setZoomPreferenceReady] = useState(false);
  const [isTorchOn, setIsTorchOn] = useState(false);
  const [appState, setAppState] = useState(AppState.currentState);
  const [cameraEnabled, setCameraEnabled] = useState(false);
  const [cameraUiReady, setCameraUiReady] = useState(false);

  // 3️⃣ TODOS LOS HOOKS DE REFERENCIA (useRef)
  const cameraRef = useRef<CameraView>(null);
  const isQuickEntryProcessing = useRef(false);
  const locationSubscription = useRef<Location.LocationSubscription | null>(null);
  const latestLocationRef = useRef<{ latitude: number; longitude: number } | null>(null);
  const gpsPulse = useRef(new Animated.Value(1)).current;
  const gpsInitialNoticeShown = useRef(false);
  // Espejos para no llamar a setState con el mismo valor: el
  // intervalo de estado GPS (2 s) y el watch de máxima precisión
  // (1 s) corren también con la pestaña sin enfocar, y cada
  // setState re-renderizaba Cámara entera aunque nada cambiara.
  const gpsDeviceStatusRef = useRef(false);
  const gpsStatusCheckedRef = useRef(false);
  const gpsInitialNoticeAlertId = useRef<string | null>(null);

  // El indicador pulsa mediante escala, no mediante opacidad:
  // el texto sigue siendo legible incluso con el GPS desactivado.
  useEffect(() => {
    // El pulso solo corre con Cámara enfocada y GPS apagado: con la
    // pestaña en segundo plano, el Animated.loop infinito retenía el
    // handle de InteractionManager y dejaba atascados los push de
    // Historial y Estadísticas tras importar por intent.
    if (gpsDeviceStatus || !isFocused) {
      gpsPulse.setValue(1);
      return;
    }

    const pulse = Animated.loop(
      Animated.sequence([
        Animated.timing(gpsPulse, {
          toValue: 1.18,
          duration: 350,
          useNativeDriver: true,
        }),
        Animated.timing(gpsPulse, {
          toValue: 1,
          duration: 350,
          useNativeDriver: true,
        }),
      ]),
    );

    pulse.start();
    return () => pulse.stop();
  }, [gpsDeviceStatus, isFocused, gpsPulse]);

  // 4️⃣ HOOKS DE SERVICIOS PERSONALIZADOS (Custom Hooks)
  const { addAlert, removeAlert } = useAlertActions();
  const { getCurrentLocation } = useGeolocation();
  const { anonymizePlate } = usePlateAnonymization();

  // Mostrar el aviso una sola vez por montaje de la pantalla.
  // Dura 3 segundos y se elimina inmediatamente al salir de Cámara.
  useEffect(() => {
    if (!isFocused) {
      if (gpsInitialNoticeAlertId.current) {
        removeAlert(gpsInitialNoticeAlertId.current);
        gpsInitialNoticeAlertId.current = null;
      }
      return;
    }

    if (
      Platform.OS === "web" ||
      !gpsStatusChecked ||
      gpsDeviceStatus ||
      gpsInitialNoticeShown.current
    ) {
      return;
    }

    gpsInitialNoticeShown.current = true;
    gpsInitialNoticeAlertId.current = addAlert(
      "GPS desactivado. Activa la ubicación del dispositivo para registrar las coordenadas.",
      "error",
      3000
    );
  }, [
    isFocused,
    gpsStatusChecked,
    gpsDeviceStatus,
    addAlert,
    removeAlert,
  ]);

  const handleZoomPreset = useCallback(() => {
    if (!zoomPreferenceReady) return;

    const nextIndex = (zoomIndex + 1) % ZOOM_PRESETS.length;
    const nextZoom = ZOOM_PRESETS[nextIndex];

    setZoomIndex(nextIndex);
    setZoom(nextZoom.value);
  }, [zoomIndex, zoomPreferenceReady]);

  // 5️⃣ EFECTOS DE INICIALIZACIÓN Y MENÚS (useEffect)

  // Persistencia del zoom:
  // - Primera instalación: x1.
  // - Instalaciones existentes: recuperar el valor anterior y ajustarlo
  //   al preset más cercano.
  // - No guardar hasta terminar de cargar la preferencia existente.
  useEffect(() => {
    let cancelled = false;

    const loadZoomPreference = async () => {
      try {
        const storedZoom = await loadCameraZoomPreference();

        if (cancelled) return;

        let nearestIndex = 0;

        if (storedZoom !== null) {
          const parsedZoom = Number.parseFloat(storedZoom);

          if (Number.isFinite(parsedZoom)) {
            let nearestDistance = Math.abs(
              parsedZoom - ZOOM_PRESETS[0].value,
            );

            for (let index = 1; index < ZOOM_PRESETS.length; index += 1) {
              const distance = Math.abs(
                parsedZoom - ZOOM_PRESETS[index].value,
              );

              if (distance < nearestDistance) {
                nearestDistance = distance;
                nearestIndex = index;
              }
            }
          }
        }

        setZoomIndex(nearestIndex);
        setZoom(ZOOM_PRESETS[nearestIndex].value);
        setZoomPreferenceReady(true);
      } catch (error) {
        console.error("Error loading zoom preference:", error);

        if (!cancelled) {
          setZoomIndex(0);
          setZoom(ZOOM_PRESETS[0].value);
          setZoomPreferenceReady(true);
        }
      }
    };

    void loadZoomPreference();

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!zoomPreferenceReady) return;

    void saveCameraZoomPreference(zoom).catch((error) => {
      console.error("Error saving zoom preference:", error);
    });
  }, [zoom, zoomPreferenceReady]);

  useEffect(() => {
    if (params?.registerPlate && isFocused) {
      setPrefilledPlate(params.registerPlate);
      setQuickEntryVisible(true);
      // setParams llama a assertIsReady() de forma síncrona: con el
      // navegador raíz aún no listo (remontaje en caliente) lanzaría
      // "Attempted to navigate before mounting the Root Layout" desde
      // este efecto y cerraría la app. Se encola hasta que esté listo;
      // si se pierde el foco antes, se cancela y al volver a enfocar
      // este efecto lo reintenta (el parámetro sigue presente).
      return runWhenNavigationReady({
        isReady: () => isNavigationReady(navigationContainerRef),
        label: "camara-setParams-registerPlate",
        action: () => router.setParams({ registerPlate: undefined }),
      });
    }
  }, [params?.registerPlate, isFocused, router, navigationContainerRef]);

  useEffect(() => {
    if (Platform.OS === "web") return;
    async function checkGPSStatus() {
      try {
        const status = await Location.getProviderStatusAsync();
        if (gpsDeviceStatusRef.current !== status.locationServicesEnabled) {
          gpsDeviceStatusRef.current = status.locationServicesEnabled;
          setGpsDeviceStatus(status.locationServicesEnabled);
        }
        if (!gpsStatusCheckedRef.current) {
          gpsStatusCheckedRef.current = true;
          setGpsStatusChecked(true);
        }
      } catch (error) {
        console.error("Error verificando estado GPS:", error);
        if (gpsDeviceStatusRef.current) {
          gpsDeviceStatusRef.current = false;
          setGpsDeviceStatus(false);
        }
        if (!gpsStatusCheckedRef.current) {
          gpsStatusCheckedRef.current = true;
          setGpsStatusChecked(true);
        }
      }
    }
    checkGPSStatus();
    const interval = setInterval(checkGPSStatus, 2000);
    return () => clearInterval(interval);
  }, []);

  // Listener de AppState para detectar cuando la app se minimiza/restaura
  useEffect(() => {
    if (Platform.OS === "web") return;

    const subscription = AppState.addEventListener("change", handleAppStateChange);

    function handleAppStateChange(state: "active" | "background" | "inactive" | "unknown" | "extension") {
      setAppState(state);
    }

    return () => {
      subscription.remove();
    };
  }, []);

  // Solicitar permisos una sola vez al montar la pantalla.
  // La cámara se solicita primero para evitar diálogos Android simultáneos.
  useEffect(() => {
    if (Platform.OS === "web") return;

    let isMounted = true;

    async function requestInitialPermissions() {
      try {
        const cameraResult = await requestPermission();

        if (!isMounted) return;

        if (cameraResult.status !== "granted") {
          alert("Se necesita permiso de cámara para usar esta aplicación");
          return;
        }

        const locationPermission =
          await Location.getForegroundPermissionsAsync();

        if (!isMounted) return;

        if (locationPermission.status === "granted") {
          return;
        }

        // No volver a solicitarlo si el usuario ya denegó el permiso.
        if (locationPermission.status !== "undetermined") {
          return;
        }

        const locationResult =
          await Location.requestForegroundPermissionsAsync();

        if (!isMounted) return;

        // Si no se concede, el indicador GPS de la UI ya refleja
        // el estado del dispositivo; no hay estado que actualizar.
        void locationResult;
      } catch (error) {
        console.error("Error solicitando permisos iniciales:", error);
      }
    }

    let pendingPermissionTimer: ReturnType<typeof setTimeout> | null = null;

    const task = InteractionManager.runAfterInteractions(() => {
      pendingPermissionTimer = setTimeout(() => {
        pendingPermissionTimer = null;
        void requestInitialPermissions();
      }, 700);
    });

    return () => {
      isMounted = false;
      task.cancel();
      if (pendingPermissionTimer !== null) {
        clearTimeout(pendingPermissionTimer);
      }
    };
  }, [requestPermission]);

  // Mantener una única suscripción GPS durante la vida de esta pantalla.
  // No reiniciar el seguimiento al cambiar de pestaña: Android podría volver
  // a mostrar el diálogo de precisión de ubicación al crear otra suscripción.
  useEffect(() => {
    if (Platform.OS === "web") return;

    let isMounted = true;
    let subscription: Location.LocationSubscription | null = null;

    async function startGPS() {
      try {
        const permission =
          await Location.getForegroundPermissionsAsync();

        if (!isMounted) return;

        if (permission.status !== "granted") {
          return;
        }

        const servicesEnabled = await Location.hasServicesEnabledAsync();

        if (!isMounted) return;

        if (!servicesEnabled) {
          return;
        }

        const newSubscription = await Location.watchPositionAsync(
          {
            accuracy: Location.Accuracy.Highest,
            timeInterval: 1000,
            distanceInterval: 1,
          },
          (location) => {
            if (!isMounted) return;

            latestLocationRef.current = {
              latitude: location.coords.latitude,
              longitude: location.coords.longitude,
            };
          }
        );

        if (!isMounted) {
          newSubscription.remove();
          return;
        }

        subscription = newSubscription;
        locationSubscription.current = newSubscription;
      } catch (error) {
        console.error("Error inicializando GPS:", error);
      }
    }

    void startGPS();

    return () => {
      isMounted = false;

      const activeSubscription = subscription;
      subscription = null;

      if (locationSubscription.current === activeSubscription) {
        locationSubscription.current = null;
      }

      activeSubscription?.remove();
    };
  }, []);

  useFocusEffect(
    useCallback(() => {
      setCameraEnabled(false);
      setCameraUiReady(false);

      const task = InteractionManager.runAfterInteractions(() => {
        setCameraUiReady(true);
      });

      return () => {
        task.cancel();
        setCameraEnabled(false);
        setCameraUiReady(false);
        setIsTorchOn(false);
      };
    }, [])
  );

  // Memoizado: antes era un array nuevo de 8.751 strings en cada
  // render de Camara, y QuickEntryModal lo tiene en deps de un
  // efecto que reenfoca el input, asi que ese efecto se redisparaba
  // con cualquier render mientras el modal estaba abierto.
  const existingPlateNames = useMemo(
    () => plates.map((p) => p.licensePlate),
    [plates]
  );

  // 6️⃣ CALLBACKS DE ACCIONES (useCallback)
  const handleQuickEntryPress = useCallback(async () => {
    if (isQuickEntryProcessing.current) return;
    try {
      isQuickEntryProcessing.current = true;
      setQuickEntryVisible(true);
      
      getCurrentLocation()
        .then((location) => {
          setCapturedLocation(location && location !== "NO GPS" ? location : null);
        })
        .catch((error) => {
          console.error("Error al capturar ubicacion:", error);
          addAlert("Error al obtener ubicacion GPS", "error");
        });
    } finally {
      isQuickEntryProcessing.current = false;
    }
  }, [getCurrentLocation, addAlert]);

  const handleQuickEntrySubmit = useCallback(
  async (
    licensePlate: string,
    parkingLocation: ParkingTypeId
  ) => {
      try {
        setQuickEntryLoading(true);

        // Si no hay ubicación capturada (registro manual), obtener GPS actual
        let finalLocation: GeoLocation | "NO GPS" | null = capturedLocation;
        if (!finalLocation) {
          try {
            const currentLocation = await getCurrentLocation();
            finalLocation = currentLocation || "NO GPS";
          } catch (error) {
            console.warn("No se pudo obtener GPS para registro manual:", error);
            finalLocation = "NO GPS";
          }
        }

        const newEntry: LicensePlateEntry = {
          id: createOpaqueId(),
          licensePlate: licensePlate,
          timestamp: Date.now(),
          location: finalLocation,
          confidence: "high",
          parkingLocation: parkingLocation,
        };

        await addPlate(newEntry);
        const updatedPlates = [newEntry, ...plates];
        const totalCount = updatedPlates.filter((e) => e.licensePlate === licensePlate).length;
        const { message, type } = getAlertMessage(anonymizePlate(licensePlate), totalCount);
        addAlert(message, type, 2000);

        setQuickEntryVisible(false);
        setCapturedLocation(null);
        setPrefilledPlate("");
      } catch (error) {
        console.error("Error al guardar entrada rápida:", error);
        addAlert("Error al registrar", "error");
      } finally {
        setQuickEntryLoading(false);
      }
    },
    [capturedLocation, addAlert, getCurrentLocation, addPlate, plates, anonymizePlate]
  );

  // Disparo ultra rápido: Lee el caché GPS instantáneamente (0ms) y ejecuta el OCR Local
  const takePicture = useCallback(async () => {
    if (!cameraRef.current || isProcessing) return;

    let photoUri: string | undefined;
    try {
      setIsProcessing(true);
      const startTime = Date.now();

      const photo = await cameraRef.current.takePictureAsync({
        quality: 1,
        shutterSound: false,
      });
      photoUri = photo.uri;
      
      if (__DEV__) console.log(`Foto capturada localmente con zoom: ${(1 + (zoom / 0.6) * 3).toFixed(1)}x`);

      // 1. Obtener ubicación de la variable de memoria instantánea (0ms)
      let location: any = "NO GPS";
      if (latestLocationRef.current) {
        location = latestLocationRef.current;
        if (__DEV__) console.log("GPS obtenido instantáneamente desde caché de precisión.");
      } else {
        const lastKnown = await Location.getLastKnownPositionAsync({});
        if (lastKnown) {
          location = {
            latitude: lastKnown.coords.latitude,
            longitude: lastKnown.coords.longitude,
          };
          if (__DEV__) console.log("GPS obtenido desde la última ubicación conocida.");
        }
      }

      // 2. Procesar OCR en Local inmediatamente
      setIsDetecting(true);
      const ocrResult = await TextRecognition.recognize(photo.uri);
      setIsDetecting(false);

      const plateCandidate = extractSpanishPlateFromOcr(ocrResult);

      if (!plateCandidate) {
        addAlert("No se detectó matrícula válida", "error", 2000);
        setIsProcessing(false);
        return;
      }

      const detectedPlate = plateCandidate.plate;

      // Sin la matrícula en el log: es el dato que la app protege.
      if (__DEV__) {
        console.log(
          `Matrícula detectada | fuente: ${plateCandidate.source} | ` +
          `correcciones OCR: ${plateCandidate.corrections} | exacta: ${plateCandidate.exact}`
        );
      }

      // 3. Guardar usando PlateDataContext
      const newEntry: LicensePlateEntry = {
        id: createOpaqueId(),
        licensePlate: detectedPlate,
        timestamp: Date.now(),
        location: location,
        confidence: "high",
      };

      await addPlate(newEntry);

      if (__DEV__) console.log(`Tiempo total de procesamiento LOCAL: ${Date.now() - startTime}ms`);

      const updatedPlates = [newEntry, ...plates];
      const totalCount = updatedPlates.filter((e) => e.licensePlate === detectedPlate).length;
      const { message, type } = getAlertMessage(anonymizePlate(detectedPlate), totalCount);
      addAlert(message, type, 2000);

      if (totalCount === 1) {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      } else {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      }

    } catch (error) {
      console.error("Error en el flujo de captura:", error);
      addAlert("Error al detectar matrícula", "error", 2000);
    } finally {
      setIsProcessing(false);
      setIsDetecting(false);
      // La foto es temporal (solo para el OCR, no se guarda como
      // evidencia): borrarla siempre para que no se acumule en caché.
      // Fire-and-forget, no bloquea la siguiente detección.
      if (photoUri) {
        FileSystem.deleteAsync(photoUri, { idempotent: true }).catch(
          () => {}
        );
      }
    }
  }, [isProcessing, zoom, addAlert, plates, addPlate, anonymizePlate]);

  // 7️⃣ RETORNOS TEMPRANOS DE CONDICIÓN (SIEMPRE ABAJO DE TODOS LOS HOOKS)
  if (!permission) {
    return (
      <ScreenContainer className="items-center justify-center">
        <ActivityIndicator size="large" />
      </ScreenContainer>
    );
  }

  if (!permission.granted) {
    return (
      <ScreenContainer className="items-center justify-center gap-4">
        <Text className="text-foreground text-center">Se necesita permiso de cámara</Text>
        <TouchableOpacity onPress={requestPermission} className="bg-primary px-6 py-3 rounded-full">
          <Text className="text-white font-semibold">Solicitar permiso</Text>
        </TouchableOpacity>
      </ScreenContainer>
    );
  }

  // 8️⃣ COMPONENTE DE INTERFAZ DE USUARIO PRINCIPAL
  return (
    <ScreenContainer className="p-0" edges={["top", "left", "right"]}>

      <View className="flex-1 bg-black relative">
        {cameraEnabled &&
          isFocused &&
          !quickEntryVisible &&
          appState === "active" &&
          !isLocked && (
            <CameraView
              ref={cameraRef}
              style={{ flex: 1 }}
              facing="back"
              zoom={zoom}
              enableTorch={isTorchOn}
            />
          )}

        {(!isFocused || quickEntryVisible || appState !== "active" || isLocked) && (
          <View className="flex-1 bg-black" />
        )}

        {cameraUiReady && (
          <View className="absolute inset-0 items-center justify-center pointer-events-none">
            <View
              style={{
                width: "80%",
                aspectRatio: 3.5,
                borderRadius: 12,
                borderWidth: 3,
                borderColor: "#0066CC",
              }}
            />
            <Text className="text-white text-sm font-semibold mt-4">
              {isProcessing ? "Procesando..." : "Alinea matrícula en el cuadro"}
            </Text>
          </View>
        )}

        {!cameraEnabled &&
          isFocused &&
          !quickEntryVisible &&
          appState === "active" &&
          !isLocked && (
            <TouchableOpacity
              className="absolute inset-0 items-center justify-center"
              style={{ backgroundColor: "rgba(0,0,0,0.92)" }}
              activeOpacity={1}
              onPress={() => setCameraEnabled(true)}
              accessibilityRole="button"
              accessibilityLabel="Activar cámara"
            >
              <View className="items-center justify-center px-8">
                <MaterialIcons
                  name="touch-app"
                  size={48}
                  color="#FFFFFF"
                />
                <Text className="text-white text-base font-semibold text-center mt-3">
                  Pulsa la pantalla para activar la cámara
                </Text>
              </View>
            </TouchableOpacity>
          )}

        <View className="absolute top-4 left-4">
          <Text className="text-xs text-white/50">v{APP_VERSION}</Text>
        </View>

        <Animated.View
          className="absolute top-4 right-4 flex-row items-center gap-2"
          style={{
            opacity: 1,
            transform: [{ scale: !gpsDeviceStatus ? gpsPulse : 1 }],
          }}
        >
          <Text
            className="text-2xl"
            style={{
              color: gpsDeviceStatus ? "#22C55E" : "#EF4444",
              fontWeight: "bold",
            }}
          >
            ⦿
          </Text>
          <Text
            className="text-sm"
            style={{ color: "#FFFFFF", fontWeight: "600" }}
          >
            {gpsDeviceStatus ? "GPS activo" : "GPS inactivo"}
          </Text>
        </Animated.View>

        {isProcessing && (
          <View className="absolute inset-0 bg-black/50 items-center justify-center">
            <ActivityIndicator size="large" color="#ffffff" />
          </View>
        )}
      </View>

      <View className="px-6 py-8 bg-transparent gap-4">
        <View
          style={{
            width: "100%",
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-evenly",
          }}
        >
          <View
            style={{
              width: 80,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <TouchableOpacity
              onPress={() => setIsTorchOn((current) => !current)}
              accessibilityRole="button"
              accessibilityLabel={isTorchOn ? "Apagar linterna" : "Encender linterna"}
              style={{
                borderWidth: 1,
                borderColor: "#FFFFFF",
                width: 56,
                height: 56,
                borderRadius: 28,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: isTorchOn
                  ? "rgba(255, 215, 0, 0.25)"
                  : "rgba(0, 0, 0, 0.55)",
              }}
            >
              <MaterialIcons
                name={isTorchOn ? "flash-on" : "flash-off"}
                size={26}
                color={isTorchOn ? "#FFD700" : "#FFFFFF"}
              />
            </TouchableOpacity>
          </View>

          <View style={{ width: 80, alignItems: "center", justifyContent: "center" }}>
            <TouchableOpacity
              onPress={takePicture}
              disabled={isProcessing}
              accessibilityRole="button"
              accessibilityLabel="Capturar matrícula"
              style={{
                opacity: isProcessing ? 0.5 : 1,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <View
                className="border-4 border-white rounded-full"
                style={{
                  width: 80,
                  height: 80,
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <View
                  className="border-3 border-white rounded-full bg-white"
                  style={{
                    width: 70,
                    height: 70,
                    justifyContent: "center",
                    alignItems: "center",
                  }}
                >
                  <MaterialIcons name="camera-alt" size={32} color="black" />
                </View>
              </View>
            </TouchableOpacity>
          </View>

          <View
            style={{
              width: 80,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <TouchableOpacity
              onPress={handleZoomPreset}
              disabled={!zoomPreferenceReady}
              accessibilityRole="button"
              accessibilityLabel={`Zoom ${ZOOM_PRESETS[zoomIndex].label}`}
              style={{
                borderWidth: 1,
                borderColor: "#FFFFFF",
                width: 56,
                height: 56,
                borderRadius: 28,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: "rgba(0, 0, 0, 0.55)",
              }}
            >
              <Text
                style={{
                  color: "#FFFFFF",
                  fontSize: 15,
                  fontWeight: "700",
                }}
              >
                {ZOOM_PRESETS[zoomIndex].label}
              </Text>
            </TouchableOpacity>
          </View>
        </View>

        <TouchableOpacity
          onPress={handleQuickEntryPress}
          disabled={isDetecting || quickEntryLoading}
          style={{
            opacity: isDetecting || quickEntryLoading ? 0.6 : 1,
            borderColor: "#0066CC",
            backgroundColor: "rgba(0, 102, 204, 0.15)",
            paddingHorizontal: 16,
            paddingVertical: 8,
            borderRadius: 8,
            borderWidth: 2,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 8,
          }}
        >
          <MaterialIcons name="keyboard" size={18} color="#0066CC" />
          <Text style={{ fontSize: 14, fontWeight: "600", color: "#0066CC" }}>Entrada rápida</Text>
        </TouchableOpacity>
      </View>

      <QuickEntryModal
        visible={quickEntryVisible}
        onClose={() => {
          setQuickEntryVisible(false);
          setCapturedLocation(null);
          setPrefilledPlate("");
        }}
        onSubmit={handleQuickEntrySubmit}
        isLoading={quickEntryLoading}
        initialPlate={prefilledPlate}
        existingPlates={existingPlateNames}
      />
    </ScreenContainer>
  );
}
