/**
 * Formato estricto de matrícula española ordinaria:
 * 4 números + 3 consonantes.
 *
 * No permite las vocales A, E, I, O, U ni la letra Ñ.
 */
export const SPANISH_PLATE_REGEX =
  /^\d{4}[BCDFGHJKLMNPRSTVWXYZ]{3}$/;

/**
 * Normaliza una matrícula sin aplicar correcciones OCR.
 *
 * Solo elimina espacios exteriores y convierte a mayúsculas.
 * La validación sigue siendo estricta.
 */
export function normalizeSpanishPlate(plate: string): string {
  return plate.trim().toUpperCase();
}

/**
 * Comprueba si una matrícula cumple exactamente
 * el formato español de 4 números + 3 consonantes.
 */
export function isValidSpanishPlate(plate: string): boolean {
  return SPANISH_PLATE_REGEX.test(normalizeSpanishPlate(plate));
}

/**
 * Normaliza quitando TODO el whitespace interno (variante compacta
 * usada para comparar matrículas). Distinta de normalizeSpanishPlate,
 * que conserva espacios internos para la validación estricta.
 */
export function normalizePlateCompact(plate: string): string {
  return plate.trim().toUpperCase().replace(/\s+/g, "");
}

const PLATE_CONSONANT_REGEX = /[BCDFGHJKLMNPRSTVWXYZ]/;
const PLATE_STARTS_WITH_CONSONANT_REGEX =
  /^[BCDFGHJKLMNPRSTVWXYZ]/;

/**
 * Autocompletado con ceros a la izquierda de la cifra de una
 * matrícula europea (XXXXYYY) mientras se escribe:
 * "66M" -> "0066M", "7MNL" -> "0007MNL".
 *
 * Es con estado, una instancia por campo de texto, porque importa
 * cómo empezó la escritura:
 * - Si se empieza por números y luego aparece una consonante, se
 *   completa la cifra a 4 dígitos con ceros delante.
 * - Si se empieza por consonantes sin números delante ("MMM"), no
 *   se completa en ningún momento posterior de esa escritura,
 *   aunque luego se inserte un número delante de las consonantes:
 *   el usuario está buscando por las letras y debe poder poner el
 *   número que quiera sin que aparezcan "000" que se lo impidan.
 * La supresión se reinicia al vaciar el campo o al borrar todas
 * las consonantes, que es cuando empieza una escritura nueva.
 *
 * No toca comandos ("/...") ni ningún otro texto. El valor debe
 * venir ya en mayúsculas, como hacen los llamantes.
 */
export function createPlateLeadingZerosAutocomplete(
  initialValue = ""
): {
  apply: (value: string) => string;
  reset: (value?: string) => void;
} {
  let consonantsFirst =
    PLATE_STARTS_WITH_CONSONANT_REGEX.test(initialValue);

  return {
    apply(value: string): string {
      if (!PLATE_CONSONANT_REGEX.test(value)) {
        // Sin consonantes no hay nada que completar y la próxima
        // escritura empieza de cero: "MMM" -> "" -> "66M" sí
        // completa, igual que borrar las letras y teclear cifras.
        consonantsFirst = false;
        return value;
      }
      if (PLATE_STARTS_WITH_CONSONANT_REGEX.test(value)) {
        consonantsFirst = true;
      }
      if (consonantsFirst) {
        return value;
      }
      const match =
        /^([1-9]\d{0,2})([BCDFGHJKLMNPRSTVWXYZ]{1,3})$/.exec(value);
      if (!match) {
        return value;
      }
      return `${match[1].padStart(4, "0")}${match[2]}`;
    },
    reset(value = ""): void {
      consonantsFirst =
        PLATE_STARTS_WITH_CONSONANT_REGEX.test(value);
    },
  };
}
