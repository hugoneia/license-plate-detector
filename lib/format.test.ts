import { describe, it, expect } from "vitest";
import { parseCoordinateInput, formatLocalDateTimeInput } from "./format";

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
