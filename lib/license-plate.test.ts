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

    it("borrar un dígito de una matrícula completa no añade un 0 delante", () => {
      const autocomplete = createPlateLeadingZerosAutocomplete();
      // Escritura inicial completa, tecla a tecla.
      for (const value of [
        "8",
        "87",
        "873",
        "8735",
        "8735X",
        "8735XX",
        "8735XXX",
      ]) {
        expect(autocomplete.apply(value)).toBe(value);
      }
      // Corregir 8735XXX por 8765XXX: borrar el 3 no debe
      // autocompletar con 0 delante...
      expect(autocomplete.apply("875XXX")).toBe("875XXX");
      // ...ni al insertar después el 6 en su sitio.
      expect(autocomplete.apply("8765XXX")).toBe("8765XXX");
    });

    it("editar una matrícula ya escrita nunca autocompleta", () => {
      // Sembrada con la matrícula ya escrita (búsqueda
      // restaurada / matrícula inicial de Entrada Rápida).
      const autocomplete =
        createPlateLeadingZerosAutocomplete("8735XXX");
      // Borrar el primer dígito tampoco pone un 0 delante.
      expect(autocomplete.apply("735XXX")).toBe("735XXX");
      expect(autocomplete.apply("8735XXX")).toBe("8735XXX");
      // Corregir en medio: borrar e insertar entre dígitos.
      expect(autocomplete.apply("873XXX")).toBe("873XXX");
      expect(autocomplete.apply("8736XXX")).toBe("8736XXX");
      // Borrar una consonante y volver a ponerla, igual.
      expect(autocomplete.apply("8736XX")).toBe("8736XX");
      expect(autocomplete.apply("8736XXX")).toBe("8736XXX");
    });

    it("borrar todo tras una matrícula completa y reescribir vuelve a completar", () => {
      const autocomplete =
        createPlateLeadingZerosAutocomplete("8735XXX");
      expect(autocomplete.apply("875XXX")).toBe("875XXX");
      expect(autocomplete.apply("")).toBe("");
      expect(autocomplete.apply("6")).toBe("6");
      expect(autocomplete.apply("66")).toBe("66");
      expect(autocomplete.apply("66M")).toBe("0066M");
      // Y esa matrícula ya completada tampoco se re-autocompleta
      // al borrarle un dígito.
      expect(autocomplete.apply("006MM")).toBe("006MM");
      expect(autocomplete.apply("06MM")).toBe("06MM");
    });

    it("sembrado solo con dígitos, la primera consonante sí completa", () => {
      const autocomplete = createPlateLeadingZerosAutocomplete("66");
      expect(autocomplete.apply("66M")).toBe("0066M");
    });

    it("no toca comandos ni cifras que ya empiezan por cero", () => {
      const autocomplete = createPlateLeadingZerosAutocomplete();
      expect(autocomplete.apply("/OK!")).toBe("/OK!");
      expect(autocomplete.apply("0067MMM")).toBe("0067MMM");
      expect(autocomplete.apply("1234BCD")).toBe("1234BCD");
    });
  });
});
