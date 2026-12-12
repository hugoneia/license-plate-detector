import { describe, expect, it, vi } from "vitest";

// El módulo importa expo-router y react-native; para probar las funciones
// puras de decisión basta con sustituir esos módulos por stubs: el hook
// en sí (timers, contador, InteractionManager) se verifica en el APK.
vi.mock("expo-router", () => ({
  useNavigationContainerRef: () => ({ current: null, isReady: () => false }),
  usePathname: () => "/history",
  useRouter: () => ({ push: () => {} }),
}));

vi.mock("react-native", () => ({
  InteractionManager: { runAfterInteractions: () => {} },
}));

import {
  decideNextAction,
  getExpectedRoute,
  isFocusedOnExpectedRoute,
} from "@/hooks/use-push-when-ready";

const MAP = { routeName: "plate-map", pathname: "/plate-map" };
const ON_HISTORY = { currentRouteName: "history", pathname: "/history" };
const ON_MAP = { currentRouteName: "plate-map", pathname: "/plate-map" };

describe("getExpectedRoute", () => {
  it("deriva nombre y pathname de un href string", () => {
    expect(getExpectedRoute("/plate-map")).toEqual(MAP);
  });

  it("deriva nombre y pathname de un href objeto con params", () => {
    expect(
      getExpectedRoute({ pathname: "/plate-map", params: { plate: "1" } }),
    ).toEqual(MAP);
  });

  it("quita grupos y query del pathname esperado", () => {
    expect(getExpectedRoute("/(tabs)/settings")).toEqual({
      routeName: "settings",
      pathname: "/settings",
    });
    expect(getExpectedRoute("/plate-map?plate=1")).toEqual(MAP);
  });

  it("devuelve null si no hay segmento de ruta", () => {
    expect(getExpectedRoute("/")).toBeNull();
  });
});

describe("isFocusedOnExpectedRoute", () => {
  it("ve la ruta enfocada por nombre en vivo o por pathname suscrito", () => {
    expect(isFocusedOnExpectedRoute(ON_MAP, MAP)).toBe(true);
    expect(
      isFocusedOnExpectedRoute(
        { currentRouteName: null, pathname: "/plate-map" },
        MAP,
      ),
    ).toBe(true);
    expect(
      isFocusedOnExpectedRoute(
        { currentRouteName: "plate-map", pathname: "/history" },
        MAP,
      ),
    ).toBe(true);
  });

  it("no da por abierta la ruta si la enfocada es otra (aunque plate-map siga en el stack o en una foto obsoleta)", () => {
    expect(isFocusedOnExpectedRoute(ON_HISTORY, MAP)).toBe(false);
    expect(
      isFocusedOnExpectedRoute(
        { currentRouteName: null, pathname: null },
        MAP,
      ),
    ).toBe(false);
  });
});

describe("decideNextAction", () => {
  const base = {
    expected: MAP,
    startPathname: "/history",
    containerReady: true,
    pushes: 0,
    ticks: 1,
  };

  it("empuja si el contenedor está listo y la ruta no está enfocada", () => {
    expect(decideNextAction({ ...base, reading: ON_HISTORY })).toBe("push");
  });

  it("espera sin empujar si el contenedor no está listo (la cola descartaría el push)", () => {
    expect(
      decideNextAction({
        ...base,
        reading: ON_HISTORY,
        containerReady: false,
      }),
    ).toBe("wait");
  });

  it("si el contenedor nunca está listo, empuja igualmente tras 3 ticks de espera", () => {
    expect(
      decideNextAction({ ...base, reading: ON_HISTORY, containerReady: false, ticks: 3 }),
    ).toBe("wait");
    expect(
      decideNextAction({ ...base, reading: ON_HISTORY, containerReady: false, ticks: 4 }),
    ).toBe("push");
  });

  it("para en cuanto la ruta está enfocada: sin doble push", () => {
    expect(
      decideNextAction({ ...base, reading: ON_MAP, pushes: 1 }),
    ).toBe("done");
  });

  it("antes de empujar, 'ya en el mapa' viniendo de otra ruta es lectura obsoleta: empuja", () => {
    // Tras importar en caliente el pathname puede seguir diciendo
    // /plate-map de una visita anterior aunque el botón de mapa sea
    // visible en HISTORIAL: darlo por hecho dejaba el botón muerto.
    expect(decideNextAction({ ...base, reading: ON_MAP, pushes: 0 })).toBe(
      "push",
    );
    // Si el tap ya partía del mapa, sí es done sin empujar.
    expect(
      decideNextAction({
        ...base,
        reading: ON_MAP,
        startPathname: "/plate-map",
        pushes: 0,
      }),
    ).toBe("done");
  });

  it("reintenta si el push fue descartado y sigue en la ruta de partida", () => {
    expect(
      decideNextAction({ ...base, reading: ON_HISTORY, pushes: 1, ticks: 2 }),
    ).toBe("push");
    expect(
      decideNextAction({ ...base, reading: ON_HISTORY, pushes: 3, ticks: 4 }),
    ).toBe("push");
  });

  it("abandona tras agotar los pushes o los ticks", () => {
    expect(
      decideNextAction({ ...base, reading: ON_HISTORY, pushes: 4, ticks: 5 }),
    ).toBe("give-up");
    expect(
      decideNextAction({
        ...base,
        reading: ON_HISTORY,
        containerReady: false,
        ticks: 10,
      }),
    ).toBe("give-up");
  });

  it("abandona si el usuario navegó a otra ruta distinta", () => {
    expect(
      decideNextAction({
        ...base,
        reading: { currentRouteName: "stats", pathname: "/stats" },
        pushes: 1,
        ticks: 2,
      }),
    ).toBe("abort");
  });
});
