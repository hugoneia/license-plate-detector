import { describe, it, expect } from "vitest";
import {
  parseCoordinateInput,
  formatLocalDateTimeInput,
  isUnchangedEditedTimestamp,
  isUnchangedEditedCoordinates,
} from "./format";

describe("parseCoordinateInput", () => {
  it("acepta el formato de Google Maps y comas decimales españolas", () => {
    expect(parseCoordinateInput("40.340719,-3.666870")).toEqual({
      latitude: 40.340719,
      longitude: -3.66687,
    });
    expect(parseCoordinateInput("40,340719,-3,666870")).toEqual({
      latitude: 40.340719,
      longitude: -3.66687,
    });
    expect(parseCoordinateInput("40.340719,-3,666870")).toEqual({
      latitude: 40.340719,
      longitude: -3.66687,
    });
    expect(parseCoordinateInput("40,340719,-3.666870")).toEqual({
      latitude: 40.340719,
      longitude: -3.66687,
    });
    expect(parseCoordinateInput(" 40.4 , -3.5 ")).toEqual({
      latitude: 40.4,
      longitude: -3.5,
    });
  });

  it("acepta latitud y longitud 0", () => {
    expect(parseCoordinateInput("0,0")).toEqual({ latitude: 0, longitude: 0 });
    expect(parseCoordinateInput("0,-3.5")).toEqual({
      latitude: 0,
      longitude: -3.5,
    });
  });

  it("rechaza números con texto pegado y formatos incompletos", () => {
    expect(parseCoordinateInput("40abc,-3.5")).toBeNull();
    expect(parseCoordinateInput("40.4,-3.5x")).toBeNull();
    expect(parseCoordinateInput("40.4")).toBeNull();
    expect(parseCoordinateInput("40.4,-3.5,1")).toBeNull();
    expect(parseCoordinateInput("")).toBeNull();
    expect(parseCoordinateInput("40.4,")).toBeNull();
  });

  it("rechaza coordenadas fuera de rango", () => {
    expect(parseCoordinateInput("90.1,0")).toBeNull();
    expect(parseCoordinateInput("-90.1,0")).toBeNull();
    expect(parseCoordinateInput("0,180.1")).toBeNull();
    expect(parseCoordinateInput("90,180")).toEqual({
      latitude: 90,
      longitude: 180,
    });
  });
});

describe("formatLocalDateTimeInput", () => {
  it("usa fecha y hora locales coherentes", () => {
    const date = new Date(2026, 11, 12, 0, 30, 5);
    expect(formatLocalDateTimeInput(date)).toBe("2026-12-12 00:30:05");
    const endOfDay = new Date(2026, 0, 2, 23, 59, 59);
    expect(formatLocalDateTimeInput(endOfDay)).toBe("2026-01-02 23:59:59");
  });
});

describe("isUnchangedEditedTimestamp", () => {
  it("guardar sin tocar nada no es un cambio, aunque haya milisegundos", () => {
    const current = new Date(2026, 11, 14, 19, 30, 5, 900).getTime();
    // Lo que produce el editor al guardar el texto precargado.
    const savedUntouched = new Date(2026, 11, 14, 19, 30, 5, 0).getTime();
    expect(isUnchangedEditedTimestamp(current, savedUntouched)).toBe(true);
    expect(isUnchangedEditedTimestamp(current, current)).toBe(true);
  });

  it("cambiar el segundo, la hora o el día sí es un cambio", () => {
    const current = new Date(2026, 11, 14, 19, 30, 5, 900).getTime();
    expect(
      isUnchangedEditedTimestamp(
        current,
        new Date(2026, 11, 14, 19, 30, 6, 0).getTime()
      )
    ).toBe(false);
    expect(
      isUnchangedEditedTimestamp(
        current,
        new Date(2026, 11, 14, 20, 30, 5, 0).getTime()
      )
    ).toBe(false);
    expect(
      isUnchangedEditedTimestamp(
        current,
        new Date(2026, 11, 15, 19, 30, 5, 0).getTime()
      )
    ).toBe(false);
  });
});

describe("isUnchangedEditedCoordinates", () => {
  const current = { latitude: 40.340719123, longitude: -3.666870456 };

  it("guardar el texto precargado a 6 decimales no es un cambio", () => {
    const parsed = parseCoordinateInput("40.340719,-3.666870");
    expect(parsed).not.toBeNull();
    expect(
      isUnchangedEditedCoordinates(
        current,
        parsed!.latitude,
        parsed!.longitude
      )
    ).toBe(true);
    // Con comas decimales españolas o ceros de más, lo mismo.
    const spanish = parseCoordinateInput("40,3407190,-3,6668700");
    expect(
      isUnchangedEditedCoordinates(
        current,
        spanish!.latitude,
        spanish!.longitude
      )
    ).toBe(true);
  });

  it("pegar el valor exacto guardado no es un cambio", () => {
    expect(
      isUnchangedEditedCoordinates(current, 40.340719123, -3.666870456)
    ).toBe(true);
  });

  it("unas coordenadas distintas sí son un cambio", () => {
    expect(
      isUnchangedEditedCoordinates(current, 40.34072, -3.66687)
    ).toBe(false);
    expect(
      isUnchangedEditedCoordinates(current, 40.340719, -3.666871)
    ).toBe(false);
    // Difieren solo más allá del sexto decimal y no son el valor
    // guardado ni el texto precargado: se guardan como cambio.
    expect(
      isUnchangedEditedCoordinates(current, 40.340719999, -3.666870456)
    ).toBe(false);
  });

  it("sin GPS a coordenadas y coordenadas a sin GPS son cambio", () => {
    expect(isUnchangedEditedCoordinates(null, 40.340719, -3.66687)).toBe(
      false
    );
    expect(
      isUnchangedEditedCoordinates(current, null, null)
    ).toBe(false);
    expect(isUnchangedEditedCoordinates(null, null, null)).toBe(true);
    expect(isUnchangedEditedCoordinates(undefined, null, null)).toBe(true);
  });

  it("latitud y longitud 0 sin cambios", () => {
    expect(
      isUnchangedEditedCoordinates(
        { latitude: 0, longitude: 0 },
        0,
        0
      )
    ).toBe(true);
  });
});
