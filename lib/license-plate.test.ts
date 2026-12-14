import { describe, expect, it } from "vitest";
import {
  createPlateLeadingZerosAutocomplete,
  isValidSpanishPlate,
  normalizeSpanishPlate,
} from "./license-plate";

describe("license-plate", () => {
  describe("normalizeSpanishPlate", () => {
    it("convierte a mayúsculas y elimina espacios exteriores", () => {
      expect(normalizeSpanishPlate("  1234bcd  ")).toBe("1234BCD");
    });
  });

  describe("isValidSpanishPlate", () => {
    it("acepta una matrícula válida", () => {
      expect(isValidSpanishPlate("1234BCD")).toBe(true);
      expect(isValidSpanishPlate("1234XYZ")).toBe(true);
    });

    it("acepta minúsculas porque se normalizan", () => {
      expect(isValidSpanishPlate("1234bcd")).toBe(true);
    });

    it("rechaza vocales", () => {
      expect(isValidSpanishPlate("1234ABC")).toBe(false);
      expect(isValidSpanishPlate("1234AEF")).toBe(false);
      expect(isValidSpanishPlate("1234IOU")).toBe(false);
    });

    it("rechaza Q", () => {
      expect(isValidSpanishPlate("1234QBC")).toBe(false);
    });

    it("rechaza formatos con número de dígitos incorrecto", () => {
      expect(isValidSpanishPlate("123BCD")).toBe(false);
      expect(isValidSpanishPlate("12345BCD")).toBe(false);
    });

    it("rechaza formatos con letras incorrectas", () => {
      expect(isValidSpanishPlate("1234AB1")).toBe(false);
      expect(isValidSpanishPlate("1234BCD1")).toBe(false);
    });

    it("rechaza espacios internos", () => {
      expect(isValidSpanishPlate("1234 BCD")).toBe(false);
      expect(isValidSpanishPlate("1234BC D")).toBe(false);
    });

    it("rechaza cadenas vacías", () => {
      expect(isValidSpanishPlate("")).toBe(false);
    });
  });

  describe("createPlateLeadingZerosAutocomplete", () => {
    it("empezando por números completa con ceros al llegar la consonante", () => {
      const autocomplete = createPlateLeadingZerosAutocomplete();
      expect(autocomplete.apply("6")).toBe("6");
      expect(autocomplete.apply("66")).toBe("66");
      expect(autocomplete.apply("66M")).toBe("0066M");
      expect(autocomplete.apply("0066MM")).toBe("0066MM");
      expect(autocomplete.apply("0066MMM")).toBe("0066MMM");
    });

    it("un solo dígito y consonantes completa a 0007MNL", () => {
      const autocomplete = createPlateLeadingZerosAutocomplete();
      expect(autocomplete.apply("7")).toBe("7");
      expect(autocomplete.apply("7M")).toBe("0007M");
      expect(autocomplete.apply("0007MN")).toBe("0007MN");
      expect(autocomplete.apply("0007MNL")).toBe("0007MNL");
    });

    it("empezando por consonantes no completa nunca en esa escritura", () => {
      const autocomplete = createPlateLeadingZerosAutocomplete();
      expect(autocomplete.apply("M")).toBe("M");
      expect(autocomplete.apply("MM")).toBe("MM");
      expect(autocomplete.apply("MMM")).toBe("MMM");
      // Insertar un número delante de las consonantes ya
      // escritas no debe disparar el autocompletado.
      expect(autocomplete.apply("6MMM")).toBe("6MMM");
      // Ni seguir poniendo números delante o detrás de él.
      expect(autocomplete.apply("76MMM")).toBe("76MMM");
      expect(autocomplete.apply("676MMM")).toBe("676MMM");
      expect(autocomplete.apply("6676MMM")).toBe("6676MMM");
    });

    it("insertar el número completo delante de las consonantes tampoco completa", () => {
      const autocomplete = createPlateLeadingZerosAutocomplete();
      expect(autocomplete.apply("MMM")).toBe("MMM");
      expect(autocomplete.apply("67MMM")).toBe("67MMM");
    });

    it("borrar todo y reescribir empezando por números vuelve a completar", () => {
      const autocomplete = createPlateLeadingZerosAutocomplete();
      expect(autocomplete.apply("MMM")).toBe("MMM");
      expect(autocomplete.apply("6MMM")).toBe("6MMM");
      expect(autocomplete.apply("")).toBe("");
      expect(autocomplete.apply("6")).toBe("6");
      expect(autocomplete.apply("66")).toBe("66");
      expect(autocomplete.apply("66M")).toBe("0066M");
    });

    it("borrar las consonantes y teclear cifras también reinicia", () => {
      const autocomplete = createPlateLeadingZerosAutocomplete();
      expect(autocomplete.apply("MMM")).toBe("MMM");
      expect(autocomplete.apply("6MMM")).toBe("6MMM");
      expect(autocomplete.apply("6")).toBe("6");
      expect(autocomplete.apply("66")).toBe("66");
      expect(autocomplete.apply("66M")).toBe("0066M");
    });

    it("reset con consonantes siembra la supresión y sin valor la quita", () => {
      const autocomplete = createPlateLeadingZerosAutocomplete("MMM");
      expect(autocomplete.apply("6MMM")).toBe("6MMM");
      autocomplete.reset();
      expect(autocomplete.apply("66M")).toBe("0066M");
      autocomplete.reset("MMM");
      expect(autocomplete.apply("6MMM")).toBe("6MMM");
    });

    it("no toca comandos ni cifras que ya empiezan por cero", () => {
      const autocomplete = createPlateLeadingZerosAutocomplete();
      expect(autocomplete.apply("/OK!")).toBe("/OK!");
      expect(autocomplete.apply("0067MMM")).toBe("0067MMM");
      expect(autocomplete.apply("1234BCD")).toBe("1234BCD");
    });
  });
});
