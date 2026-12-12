import AsyncStorage from "@react-native-async-storage/async-storage";

import type { ExclusionZonesConfig } from "@/types/exclusion-zone";

/**
 * Capa de datos de zonas de exclusión: única lectura/escritura de
 * la clave, misma clave y mismo JSON que antes leían las pantallas.
 * Si algún día se migra a SQLite, solo cambia este módulo.
 */
const EXCLUSION_ZONES_KEY = "exclusion_zones";

export async function loadExclusionZonesConfig(): Promise<ExclusionZonesConfig | null> {
  const data = await AsyncStorage.getItem(EXCLUSION_ZONES_KEY);
  return data ? (JSON.parse(data) as ExclusionZonesConfig) : null;
}

export async function saveExclusionZonesConfig(
  config: ExclusionZonesConfig
): Promise<void> {
  await AsyncStorage.setItem(EXCLUSION_ZONES_KEY, JSON.stringify(config));
}
