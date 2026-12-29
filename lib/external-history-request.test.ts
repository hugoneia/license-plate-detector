import { beforeEach, describe, expect, it } from "vitest";

import {
  cancelExternalHistoryReturn,
  clearExternalHistoryFilter,
  consumeExternalHistoryReturn,
  consumePendingExternalHistoryRequest,
  getActiveExternalHistoryPlate,
  isExternalHistoryReturnArmed,
  noteExternalHistoryPathname,
  offerExternalHistoryUrl,
  parseExternalHistoryUrl,
  resetExternalHistoryRequestForTests,
  setExternalHistoryBackBlocked,
} from "./external-history-request";

beforeEach(() => {
  resetExternalHistoryRequestForTests();
});

describe("parseExternalHistoryUrl", () => {
  it("acepta el deep-link de OCR y normaliza la matrícula", () => {
    expect(
      parseExternalHistoryUrl(
        "licenseplatedetector://history?plate=1234%20bcd&request=req-1"
      )
    ).toEqual({ id: "req-1", plate: "1234BCD" });
    expect(
      parseExternalHistoryUrl(
        "licenseplatedetector:///(tabs)/history?plate=1234BCD&request=req-2"
      )
    ).toEqual({ id: "req-2", plate: "1234BCD" });
  });

  it("rechaza esquema, ruta o matrícula no válidos", () => {
    expect(
      parseExternalHistoryUrl("https://history?plate=1234BCD")
    ).toBeNull();
    expect(
      parseExternalHistoryUrl(
        "licenseplatedetector://stats?plate=1234BCD"
      )
    ).toBeNull();
    expect(
      parseExternalHistoryUrl(
        "licenseplatedetector://history?plate=1234ABC"
      )
    ).toBeNull();
    expect(parseExternalHistoryUrl(null)).toBeNull();
    expect(parseExternalHistoryUrl("no es una url")).toBeNull();
  });
});

describe("petición externa de HISTORIAL", () => {
  it("se consume una vez por request y la misma matrícula puede repetirse", () => {
    expect(
      offerExternalHistoryUrl(
        "licenseplatedetector://history?plate=1234BCD&request=req-1"
      )
    ).toBe(true);
    // La misma entrega duplicada (URL inicial + evento) no se duplica.
    expect(
      offerExternalHistoryUrl(
        "licenseplatedetector://history?plate=1234BCD&request=req-1"
      )
    ).toBe(false);
    expect(consumePendingExternalHistoryRequest()).toEqual({
      id: "req-1",
      plate: "1234BCD",
    });
    expect(consumePendingExternalHistoryRequest()).toBeNull();
    expect(getActiveExternalHistoryPlate()).toBe("1234BCD");

    // Pulsar la misma matrícula otra vez trae un request nuevo.
    expect(
      offerExternalHistoryUrl(
        "licenseplatedetector://history?plate=1234BCD&request=req-1"
      )
    ).toBe(false);
    expect(
      offerExternalHistoryUrl(
        "licenseplatedetector://history?plate=1234BCD&request=req-2"
      )
    ).toBe(true);
    expect(consumePendingExternalHistoryRequest()?.id).toBe("req-2");
  });

  it("arma el retorno al llegar a HISTORIAL y atrás lo consume una vez", () => {
    offerExternalHistoryUrl(
      "licenseplatedetector://history?plate=1234BCD&request=req-1"
    );
    consumePendingExternalHistoryRequest();
    expect(isExternalHistoryReturnArmed()).toBe(false);

    noteExternalHistoryPathname("/index");
    expect(isExternalHistoryReturnArmed()).toBe(false);
    noteExternalHistoryPathname("/history");
    expect(isExternalHistoryReturnArmed()).toBe(true);

    expect(consumeExternalHistoryReturn()).toBe(true);
    expect(consumeExternalHistoryReturn()).toBe(false);
    // El filtro queda para Recientes; el retorno ya no se repite.
    expect(getActiveExternalHistoryPlate()).toBe("1234BCD");
  });

  it("detalle o modal bloquea el retorno hasta cerrarse", () => {
    offerExternalHistoryUrl(
      "licenseplatedetector://history?plate=1234BCD&request=req-1"
    );
    consumePendingExternalHistoryRequest();
    noteExternalHistoryPathname("/history");

    setExternalHistoryBackBlocked(true);
    expect(consumeExternalHistoryReturn()).toBe(false);
    setExternalHistoryBackBlocked(false);
    expect(consumeExternalHistoryReturn()).toBe(true);
  });

  it("cambiar de pestaña cancela retorno y marcador de filtro", () => {
    offerExternalHistoryUrl(
      "licenseplatedetector://history?plate=1234BCD&request=req-1"
    );
    consumePendingExternalHistoryRequest();
    noteExternalHistoryPathname("/history");
    noteExternalHistoryPathname("/stats");

    expect(isExternalHistoryReturnArmed()).toBe(false);
    expect(getActiveExternalHistoryPlate()).toBeNull();
    expect(consumeExternalHistoryReturn()).toBe(false);
  });

  it("otra acción cancela el retorno pero conserva el filtro", () => {
    offerExternalHistoryUrl(
      "licenseplatedetector://history?plate=1234BCD&request=req-1"
    );
    consumePendingExternalHistoryRequest();
    noteExternalHistoryPathname("/history");
    cancelExternalHistoryReturn();

    expect(consumeExternalHistoryReturn()).toBe(false);
    expect(getActiveExternalHistoryPlate()).toBe("1234BCD");
  });

  it("editar el buscador limpia filtro externo y retorno", () => {
    offerExternalHistoryUrl(
      "licenseplatedetector://history?plate=1234BCD&request=req-1"
    );
    consumePendingExternalHistoryRequest();
    noteExternalHistoryPathname("/history");
    clearExternalHistoryFilter();

    expect(getActiveExternalHistoryPlate()).toBeNull();
    expect(consumeExternalHistoryReturn()).toBe(false);
  });
});
