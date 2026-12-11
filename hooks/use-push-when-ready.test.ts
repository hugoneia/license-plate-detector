import { describe, expect, it, vi } from "vitest";

// El módulo importa expo-router y react-native; para probar las funciones
// puras de decisión basta con sustituir esos módulos por stubs: el hook
// en sí (timers, contador, InteractionManager) se verifica en el APK.
vi.mock("expo-router", () => ({
  useNavigationContainerRef: () => ({ current: null }),
  useRouter: () => ({ push: () => {} }),
  useRootNavigationState: () => undefined,
}));

vi.mock("react-native", () => ({
  InteractionManager: { runAfterInteractions: () => {} },
}));

import {
  hasExpectedRoute,
  isNavigationReady,
} from "@/hooks/use-push-when-ready";

const LIVE_WITH_MAP = {
  key: "root-1",
  routes: [
    {
      name: "__root",
      state: {
        key: "stack-1",
        routes: [{ name: "(tabs)" }, { name: "plate-map" }],
      },
    },
  ],
};

const SUBSCRIBED_WITHOUT_MAP = {
  key: "root-1",
  routes: [
    {
      name: "__root",
      state: {
        key: "stack-1",
        routes: [{ name: "(tabs)" }],
      },
    },
  ],
};

const SUBSCRIBED_WITH_MAP = {
  key: "root-1",
  routes: [
    {
      name: "__root",
      state: {
        key: "stack-1",
        routes: [{ name: "(tabs)" }, { name: "plate-map" }],
      },
    },
  ],
};

describe("isNavigationReady", () => {
  it("está listo si la lectura en vivo tiene clave", () => {
    expect(isNavigationReady({ key: "root-1" }, undefined)).toBe(true);
  });

  it("está listo si solo la lectura suscrita tiene clave (contenedor aún no montado tras un intent)", () => {
    expect(isNavigationReady(undefined, { key: "root-1" })).toBe(true);
    expect(isNavigationReady({ routes: [] }, { key: "root-1" })).toBe(true);
  });

  it("no está listo si ninguna lectura tiene clave", () => {
    expect(isNavigationReady(undefined, undefined)).toBe(false);
    expect(isNavigationReady({ routes: [] }, { routes: [] })).toBe(false);
  });
});

describe("hasExpectedRoute", () => {
  it("ve la ruta anidada en la lectura en vivo aunque la suscrita no la tenga", () => {
    expect(
      hasExpectedRoute(LIVE_WITH_MAP, SUBSCRIBED_WITHOUT_MAP, "plate-map"),
    ).toBe(true);
  });

  it("ve la ruta en la lectura suscrita aunque la en vivo no la tenga o no exista", () => {
    expect(
      hasExpectedRoute(
        SUBSCRIBED_WITHOUT_MAP,
        SUBSCRIBED_WITH_MAP,
        "plate-map",
      ),
    ).toBe(true);
    expect(hasExpectedRoute(undefined, SUBSCRIBED_WITH_MAP, "plate-map")).toBe(
      true,
    );
  });

  it("solo concluye que falta la ruta cuando las dos lecturas coinciden", () => {
    expect(
      hasExpectedRoute(
        SUBSCRIBED_WITHOUT_MAP,
        SUBSCRIBED_WITHOUT_MAP,
        "plate-map",
      ),
    ).toBe(false);
    expect(hasExpectedRoute(undefined, undefined, "plate-map")).toBe(false);
  });

  it("no confunde la ruta con otra de nombre distinto", () => {
    expect(
      hasExpectedRoute(LIVE_WITH_MAP, SUBSCRIBED_WITH_MAP, "settings"),
    ).toBe(false);
  });
});
