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

const PLATE_DIGITS_THEN_CONSONANTS_REGEX =
  /^([1-9]\d{0,2})([BCDFGHJKLMNPRSTVWXYZ]{1,3})$/;

/**
 * Autocompletado con ceros a la izquierda de la cifra de una
 * matrícula europea (XXXXYYY), SOLO en la escritura inicial:
 * "66M" -> "0066M", "7MNL" -> "0007MNL".
 *
 * Es con estado, una instancia por campo de texto, porque importa
 * el valor anterior: solo completa en la transición en la que,
 * habiendo escrito solo dígitos (1 a 3, sin cero delante), llega
 * la primera consonante al final, o cuando ese texto llega de
 * golpe en un campo vacío (pegar). Todo lo demás es editar un
 * texto ya escrito y nunca autocompleta:
 * - Borrar un dígito de "8735XXX" dejándolo en "875XXX" no añade
 *   un 0 delante, ni al insertar después el dígito correcto
 *   ("8765XXX"), ni al corregir en medio: el valor anterior ya
 *   tenía consonantes.
 * - Si se empieza por consonantes sin números delante ("MMM"), no
 *   se completa en ningún momento posterior de esa escritura,
 *   aunque luego se inserte un número delante de las consonantes:
 *   el usuario está buscando por las letras y debe poder poner el
 *   número que quiera sin que aparezcan "000" que se lo impidan.
 * Al vaciar el campo la próxima escritura empieza de cero:
 * "MMM" -> "" -> "66M" sí completa. Borrar todas las consonantes
 * dejando solo dígitos también vuelve a la escritura inicial,
 * como hasta ahora.
 *
 * No toca comandos ("/...") ni ningún otro texto. El valor debe
 * venir ya en mayúsculas, como hacen los llamantes. Si el campo
 * se siembra con un valor ya escrito (búsqueda restaurada o
 * matrícula inicial de Entrada Rápida), editarlo no autocompleta;
 * sembrado solo con dígitos, la primera consonante sí completa.
 */
export function createPlateLeadingZerosAutocomplete(
  initialValue = ""
): {
  apply: (value: string) => string;
  reset: (value?: string) => void;
} {
  let previousValue = initialValue;

  return {
    apply(value: string): string {
      const match =
        PLATE_DIGITS_THEN_CONSONANTS_REGEX.exec(value);
      // Escritura inicial: el campo estaba vacío o contenía
      // exactamente los dígitos a los que ahora se añade la
      // consonante. Si el valor anterior ya tenía consonantes
      // (matrícula escrita, consonantes primero, comando), es
      // una edición y se devuelve tal cual.
      const isInitialWriting =
        match !== null &&
        (previousValue === "" || previousValue === match[1]);
      const result = isInitialWriting
        ? `${match[1].padStart(4, "0")}${match[2]}`
        : value;
      previousValue = result;
      return result;
    },
    reset(value = ""): void {
      previousValue = value;
    },
  };
}
