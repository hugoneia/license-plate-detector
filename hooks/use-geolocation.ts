import { useEffect, useCallback } from "react";
import * as Location from "expo-location";
import { Platform } from "react-native";
import type { GeoLocation } from "@/types/license-plate";

const GPS_ACQUISITION_TIMEOUT_MS = 5000;

type LocationResult = Exclude<GeoLocation, "NO GPS">;

function toGeoLocation(location: Location.LocationObject): LocationResult {
  return {
    latitude: location.coords.latitude,
    longitude: location.coords.longitude,
    ...(typeof location.coords.accuracy === "number"
      ? { accuracy: location.coords.accuracy }
      : {}),
    timestamp: typeof location.timestamp === "number" ? location.timestamp : Date.now(),
  };
}

// Última posición conocida del tracking, compartida por todas las
// pantallas que usan el hook (Cámara e Historial). Antes cada
// pantalla creaba su propia suscripción watchPositionAsync y,
// peor, guardaba cada fix en un useState: como el objeto era nuevo
// en cada fix, la pantalla anfitriona se re-renderizaba entera con
// cada actualización GPS (cada ~1 s en movimiento), estuviera o no
// enfocada, aunque ninguna pantalla usa ese estado (solo
// getCurrentLocation). Ahora hay una única suscripción compartida
// y la posición vive solo en esta variable de módulo: ningún fix
// provoca renders. La precisión y la frecuencia del tracking no
// cambian (Balanced, 1 s / 5 m), así que el fallback de
// getCurrentLocation sigue igual de fresco.
let latestSharedLocation: LocationResult | null = null;
let sharedSubscription: Location.LocationSubscription | null = null;
let sharedTrackingStarting = false;

function ensureSharedTracking(): void {
  if (Platform.OS === "web" || sharedSubscription || sharedTrackingStarting) {
    return;
  }
  sharedTrackingStarting = true;

  void (async () => {
    try {
      const { status } = await Location.getForegroundPermissionsAsync();
      if (status !== "granted") {
        return;
      }

      const enabled = await Location.hasServicesEnabledAsync();
      if (!enabled) {
        return;
      }

      sharedSubscription = await Location.watchPositionAsync(
        {
          accuracy: Location.Accuracy.Balanced,
          timeInterval: 1000,
          distanceInterval: 5,
        },
        (nextLocation) => {
          latestSharedLocation = toGeoLocation(nextLocation);
        }
      );
    } catch (err) {
      console.error("Error en tracking de GPS:", err);
    } finally {
      // Si no se pudo crear la suscripción (permiso denegado, GPS
      // apagado, error), el próximo montaje del hook lo reintenta,
      // como hacía cada pantalla con su propia suscripción.
      sharedTrackingStarting = false;
    }
  })();
}

export function useGeolocation() {
  useEffect(() => {
    ensureSharedTracking();
  }, []);

  const getCurrentLocation = useCallback(async (): Promise<GeoLocation | "NO GPS"> => {
    if (Platform.OS === "web") {
      return "NO GPS";
    }

    try {
      const { status } = await Location.getForegroundPermissionsAsync();
      if (status !== "granted") {
        return "NO GPS";
      }

      const enabled = await Location.hasServicesEnabledAsync();
      if (!enabled) {
        return "NO GPS";
      }

      // La adquisición puntual usa High, pero nunca puede bloquear el alta
      // indefinidamente: el fallback se decide al alcanzar este deadline.
      const currentPositionPromise = Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.High,
      });
      const timeoutPromise = new Promise<null>((resolve) => {
        setTimeout(() => resolve(null), GPS_ACQUISITION_TIMEOUT_MS);
      });

      currentPositionPromise
        .then((currentPosition) => {
          latestSharedLocation = toGeoLocation(currentPosition);
        })
        .catch(() => {
          // El resultado tardío o fallido no debe alterar el flujo de registro.
        });

      const currentPosition = await Promise.race([
        currentPositionPromise,
        timeoutPromise,
      ]);

      if (currentPosition) {
        const freshLocation = toGeoLocation(currentPosition);
        latestSharedLocation = freshLocation;
        return freshLocation;
      }

      // Al expirar el límite, se usa la posición más reciente que haya llegado
      // del tracking (o la ultima adquisición puntual completada).
      return latestSharedLocation ?? "NO GPS";
    } catch (err) {
      console.error("Error al obtener ubicación:", err);
      return latestSharedLocation ?? "NO GPS";
    }
  }, []);

  // location/isLoading/error se conservan en la API por
  // compatibilidad, pero ya no son estado reactivo: ninguna
  // pantalla los consumía y mantenerlos costaba un re-render de la
  // pantalla anfitriona por cada fix GPS.
  return {
    location: null as GeoLocation | "NO GPS" | null,
    isLoading: false,
    error: null as string | null,
    getCurrentLocation,
  };
}
