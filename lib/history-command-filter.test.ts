import { describe, expect, it } from "vitest";
import {
  filterParkingOkEntriesByHistoryCommand,
  getHistoryCommand,
  homeParkingOkPlates,
  parkingOkIndicator,
  type HistoryHomeLink,
} from "./history-command-filter";

const entries = [
  { id: "a", licensePlate: "1234BCD" },
  { id: "b", licensePlate: "5678XYZ" },
  { id: "c", licensePlate: "9012JKL" },
];
const homes: HistoryHomeLink[] = [
  { parkingOkEntryId: "b", licensePlate: "5678 XYZ" },
];

describe("filterParkingOkEntriesByHistoryCommand", () => {
  it("/OK! excluye domicilios y conserva el orden", () => {
    expect(
      filterParkingOkEntriesByHistoryCommand(entries, "OK", homes).map(
        (e) => e.id
      )
    ).toEqual(["a", "c"]);
  });
  it("/HOME! solo domicilios (normaliza espacios/minúsculas)", () => {
    expect(
      filterParkingOkEntriesByHistoryCommand(
        entries,
        "HOME",
        [{ parkingOkEntryId: "b", licensePlate: "5678xyz" }]
      ).map((e) => e.id)
    ).toEqual(["b"]);
  });
  it("mismo id con distinta matrícula no es domicilio", () => {
    expect(
      filterParkingOkEntriesByHistoryCommand(entries, "HOME", [
        { parkingOkEntryId: "b", licensePlate: "0000BCD" },
      ])
    ).toEqual([]);
  });
  it("misma matrícula con distinto id tampoco", () => {
    expect(
      filterParkingOkEntriesByHistoryCommand(entries, "HOME", [
        { parkingOkEntryId: "z", licensePlate: "5678XYZ" },
      ])
    ).toEqual([]);
  });
  it("duplicados y listas vacías", () => {
    expect(
      filterParkingOkEntriesByHistoryCommand(entries, "HOME", [
        ...homes,
        ...homes,
      ]).map((e) => e.id)
    ).toEqual(["b"]);
    expect(filterParkingOkEntriesByHistoryCommand([], "OK", homes)).toEqual(
      []
    );
    expect(filterParkingOkEntriesByHistoryCommand(entries, "OK", [])).toEqual(
      entries
    );
  });
  it("comando no OK/HOME devuelve []", () => {
    expect(
      filterParkingOkEntriesByHistoryCommand(entries, "PM", homes)
    ).toEqual([]);
    expect(
      filterParkingOkEntriesByHistoryCommand(entries, null, homes)
    ).toEqual([]);
  });
});

describe("indicador Parking OK / domicilio en HISTORIAL", () => {
  it("Parking OK sin domicilio: ⦾; con domicilio: ⦿; sin Parking OK: nada", () => {
    expect(parkingOkIndicator(true, false)).toBe("⦾");
    expect(parkingOkIndicator(true, true)).toBe("⦿");
    expect(parkingOkIndicator(false, false)).toBeNull();
    expect(parkingOkIndicator(false, true)).toBeNull();
  });
  it("matrículas con domicilio por identidad id+matrícula", () => {
    expect(homeParkingOkPlates(entries, homes)).toEqual(
      new Set(["5678XYZ"])
    );
    // Vínculo huérfano o con matrícula distinta: no es domicilio.
    expect(
      homeParkingOkPlates(entries, [
        { parkingOkEntryId: "z", licensePlate: "5678XYZ" },
        { parkingOkEntryId: "b", licensePlate: "0000BCD" },
      ])
    ).toEqual(new Set());
    expect(homeParkingOkPlates(entries, [])).toEqual(new Set());
    expect(homeParkingOkPlates([], homes)).toEqual(new Set());
  });
});

describe("/ESP! patrones especiales", () => {
  it("se reconoce como comando de HISTORIAL", () => {
    expect(getHistoryCommand("/ESP!")).toBe("ESP");
    expect(getHistoryCommand("/esp!")).toBe("ESP");
    expect(getHistoryCommand("/ESP")).toBeNull();
  });
});
