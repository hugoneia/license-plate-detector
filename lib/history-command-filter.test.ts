import { describe, expect, it } from "vitest";
import {
  filterParkingOkEntriesByHistoryCommand,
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
