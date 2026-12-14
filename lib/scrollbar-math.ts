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
