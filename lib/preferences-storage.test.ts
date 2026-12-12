import { beforeEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>();
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async (key: string) => store.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      store.delete(key);
    }),
  },
}));

import {
  clearHistoryDateFilter,
  loadCameraZoomPreference,
  loadHistoryDateFilterRaw,
  loadMapPreferences,
  loadSpecialOptionsVisible,
  saveCameraZoomPreference,
  saveHistoryDateFilter,
  saveMapClusteringEnabled,
  saveMapDarkMode,
  saveSpecialOptionsVisible,
} from "./preferences-storage";
import {
  loadExclusionZonesConfig,
  saveExclusionZonesConfig,
} from "./exclusion-zone-storage";

describe("preferences-storage (claves y valores exactos)", () => {
  beforeEach(() => store.clear());

  it("special_options_visible: solo 'true' es true", async () => {
    expect(await loadSpecialOptionsVisible()).toBe(false);
    await saveSpecialOptionsVisible(true);
    expect(store.get("special_options_visible")).toBe("true");
    expect(await loadSpecialOptionsVisible()).toBe(true);
    await saveSpecialOptionsVisible(false);
    expect(store.get("special_options_visible")).toBe("false");
  });

  it("history_date_filter: JSON ISO y borrado", async () => {
    const start = new Date("2026-01-01T00:00:00.000Z");
    const end = new Date("2026-01-31T00:00:00.000Z");
    await saveHistoryDateFilter(start, end);
    expect(await loadHistoryDateFilterRaw()).toBe(
      JSON.stringify({
        startDate: start.toISOString(),
        endDate: end.toISOString(),
      })
    );
    await clearHistoryDateFilter();
    expect(await loadHistoryDateFilterRaw()).toBeNull();
  });

  it("zoom como texto y mapa con null si no hay valor", async () => {
    await saveCameraZoomPreference(0.5);
    expect(store.get("camera_zoom_preference")).toBe("0.5");
    expect(await loadCameraZoomPreference()).toBe("0.5");
    expect(await loadMapPreferences()).toEqual({
      clustering: null,
      darkMode: null,
    });
    await saveMapClusteringEnabled(false);
    await saveMapDarkMode(true);
    expect(store.get("map_clustering_enabled")).toBe("false");
    expect(await loadMapPreferences()).toEqual({
      clustering: false,
      darkMode: true,
    });
  });

  it("zonas de exclusión: misma clave y JSON", async () => {
    expect(await loadExclusionZonesConfig()).toBeNull();
    const config = { masterEnabled: true, zones: [] };
    await saveExclusionZonesConfig(config);
    expect(store.get("exclusion_zones")).toBe(JSON.stringify(config));
    expect(await loadExclusionZonesConfig()).toEqual(config);
  });
});
