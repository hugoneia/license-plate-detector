import AsyncStorage from "@react-native-async-storage/async-storage";

/**
 * Preferencias de UI en un único punto de acceso. Mismas claves,
 * mismos valores ("true"/"false", JSON ISO, zoom como texto) y
 * misma interpretación que antes hacía cada pantalla. Son
 * preferencias, no datos: en una futura migración a SQLite
 * probablemente sigan en AsyncStorage.
 */

const SPECIAL_OPTIONS_KEY = "special_options_visible";
const HISTORY_DATE_FILTER_KEY = "history_date_filter";
const CAMERA_ZOOM_KEY = "camera_zoom_preference";
const MAP_CLUSTERING_KEY = "map_clustering_enabled";
const MAP_DARK_MODE_KEY = "map_dark_mode_enabled";

export async function loadSpecialOptionsVisible(): Promise<boolean> {
  return (await AsyncStorage.getItem(SPECIAL_OPTIONS_KEY)) === "true";
}

export async function saveSpecialOptionsVisible(
  visible: boolean
): Promise<void> {
  await AsyncStorage.setItem(SPECIAL_OPTIONS_KEY, visible ? "true" : "false");
}

export async function loadHistoryDateFilterRaw(): Promise<string | null> {
  return AsyncStorage.getItem(HISTORY_DATE_FILTER_KEY);
}

export async function saveHistoryDateFilter(
  startDate: Date,
  endDate: Date
): Promise<void> {
  await AsyncStorage.setItem(
    HISTORY_DATE_FILTER_KEY,
    JSON.stringify({
      startDate: startDate.toISOString(),
      endDate: endDate.toISOString(),
    })
  );
}

export async function clearHistoryDateFilter(): Promise<void> {
  await AsyncStorage.removeItem(HISTORY_DATE_FILTER_KEY);
}

export async function loadCameraZoomPreference(): Promise<string | null> {
  return AsyncStorage.getItem(CAMERA_ZOOM_KEY);
}

export async function saveCameraZoomPreference(zoom: number): Promise<void> {
  await AsyncStorage.setItem(CAMERA_ZOOM_KEY, zoom.toString());
}

export async function loadMapPreferences(): Promise<{
  clustering: boolean | null;
  darkMode: boolean | null;
}> {
  const [clusteringValue, darkModeValue] = await Promise.all([
    AsyncStorage.getItem(MAP_CLUSTERING_KEY),
    AsyncStorage.getItem(MAP_DARK_MODE_KEY),
  ]);
  return {
    clustering: clusteringValue === null ? null : clusteringValue !== "false",
    darkMode: darkModeValue === null ? null : darkModeValue === "true",
  };
}

export async function saveMapClusteringEnabled(
  enabled: boolean
): Promise<void> {
  await AsyncStorage.setItem(MAP_CLUSTERING_KEY, String(enabled));
}

export async function saveMapDarkMode(enabled: boolean): Promise<void> {
  await AsyncStorage.setItem(MAP_DARK_MODE_KEY, String(enabled));
}
