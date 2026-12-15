// Matematicas puras de la barra de scroll arrastrable de HISTORIAL.
// Separadas del componente para poder probarlas sin montar la pantalla:
// posicion y tamano del pulgar a partir de viewport, contenido y offset.

export const SCROLLBAR_MIN_THUMB_HEIGHT = 56;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Alto del pulgar: proporcion visible del contenido, con un minimo
 * para poder agarrarlo aunque haya miles de registros. Si todo cabe
 * en pantalla devuelve el alto completo (la barra se oculta antes).
 */
export function scrollbarThumbHeight(
  viewportHeight: number,
  contentHeight: number,
  minThumbHeight: number = SCROLLBAR_MIN_THUMB_HEIGHT
): number {
  if (viewportHeight <= 0 || contentHeight <= viewportHeight) {
    return Math.max(0, viewportHeight);
  }
  const proportional =
    (viewportHeight * viewportHeight) / contentHeight;
  return clamp(proportional, Math.min(minThumbHeight, viewportHeight), viewportHeight);
}

/** Posicion Y del pulgar dentro de la pista para un offset de scroll. */
export function scrollbarThumbYForOffset(
  offset: number,
  viewportHeight: number,
  contentHeight: number,
  thumbHeight: number
): number {
  const maxOffset = contentHeight - viewportHeight;
  const maxThumbY = viewportHeight - thumbHeight;
  if (maxOffset <= 0 || maxThumbY <= 0) return 0;
  return (clamp(offset, 0, maxOffset) / maxOffset) * maxThumbY;
}

/** Offset de scroll para una posicion Y del pulgar dentro de la pista. */
export function scrollbarOffsetForThumbY(
  thumbY: number,
  viewportHeight: number,
  contentHeight: number,
  thumbHeight: number
): number {
  const maxOffset = contentHeight - viewportHeight;
  const maxThumbY = viewportHeight - thumbHeight;
  if (maxOffset <= 0 || maxThumbY <= 0) return 0;
  return (clamp(thumbY, 0, maxThumbY) / maxThumbY) * maxOffset;
}

/**
 * Bloques de dias/semanas para arrastrar la barra sin renderizar
 * cada fila intermedia: el arrastre salta al inicio del bloque
 * (semana si el listado abarca mucho, dia si abarca poco) mas
 * cercano a donde apunta el dedo, con burbuja de fecha, como en
 * los contactos. Arrastrar de arriba a abajo ya no obliga a la
 * lista a cargar todo el recorrido, solo el bloque destino.
 */
export type ScrollbarBlockGranularity = "day" | "week";

export type ScrollbarBlocks = {
  granularity: ScrollbarBlockGranularity;
  /** Indices de la primera fila de cada bloque, en orden. */
  startIndices: number[];
};

// Por encima de este abanico de fechas, bloques de semana; por
// debajo, de dia (listados filtrados cortos en el tiempo).
export const SCROLLBAR_DAY_BLOCK_MAX_SPAN_MS = 62 * 24 * 60 * 60 * 1000;

function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function localWeekKey(date: Date): string {
  // Lunes de la semana local de la fecha.
  const monday = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate()
  );
  const day = monday.getDay(); // 0 domingo .. 6 sabado
  monday.setDate(monday.getDate() - ((day + 6) % 7));
  return localDayKey(monday);
}

/**
 * Inicios de bloque para filas ordenadas por fecha descendente
 * (como HISTORIAL). Timestamps invalidos se ignoran como bloque
 * propio: quedan dentro del bloque anterior.
 */
export function buildScrollbarBlocks(
  timestamps: number[]
): ScrollbarBlocks {
  const valid = timestamps.filter(
    (timestamp) => Number.isFinite(timestamp) && timestamp > 0
  );
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const timestamp of valid) {
    if (timestamp < min) min = timestamp;
    if (timestamp > max) max = timestamp;
  }
  const span = valid.length > 0 ? max - min : 0;
  const granularity: ScrollbarBlockGranularity =
    span > SCROLLBAR_DAY_BLOCK_MAX_SPAN_MS ? "week" : "day";
  const keyFor = granularity === "week" ? localWeekKey : localDayKey;

  const startIndices: number[] = [];
  let previousKey: string | null = null;
  timestamps.forEach((timestamp, index) => {
    if (!Number.isFinite(timestamp) || timestamp <= 0) {
      if (startIndices.length === 0) startIndices.push(index);
      return;
    }
    const key = keyFor(new Date(timestamp));
    if (key !== previousKey) {
      startIndices.push(index);
      previousKey = key;
    }
  });
  return { granularity, startIndices };
}

/** Indice de fila para una proporcion 0..1 del recorrido. */
export function scrollbarIndexForProgress(
  progress: number,
  itemCount: number
): number {
  if (itemCount <= 0) return 0;
  return Math.round(clamp(progress, 0, 1) * (itemCount - 1));
}

/** Proporcion 0..1 del recorrido para un indice de fila. */
export function scrollbarProgressForIndex(
  index: number,
  itemCount: number
): number {
  if (itemCount <= 1) return 0;
  return clamp(index, 0, itemCount - 1) / (itemCount - 1);
}

/**
 * Inicio de bloque mas cercano al indice destino. Sin bloques,
 * el propio indice. El final exacto de la lista lo trata el
 * llamante (proporcion 1), para poder llegar a la ultima fila
 * aunque el ultimo bloque empiece antes.
 */
export function snapScrollbarIndexToBlocks(
  index: number,
  startIndices: number[]
): number {
  if (startIndices.length === 0) return index;
  let low = 0;
  let high = startIndices.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    if (startIndices[mid] <= index) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  const before = startIndices[low];
  const after = startIndices[low + 1];
  if (after === undefined) return before;
  return index - before <= after - index ? before : after;
}
