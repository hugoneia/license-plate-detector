import { describe, expect, it } from "vitest";
import {
  scrollbarOffsetForThumbY,
  scrollbarThumbHeight,
  scrollbarThumbYForOffset,
} from "./scrollbar-math";

describe("scrollbarThumbHeight", () => {
  it("es proporcional a lo visible", () => {
    // Viewport 800, contenido 8000: se ve el 10%, pulgar 80.
    expect(scrollbarThumbHeight(800, 8000)).toBe(80);
  });

  it("con miles de registros no baja del minimo agarrable", () => {
    // 8.751 filas de ~76px: el proporcional seria ~1px.
    expect(scrollbarThumbHeight(800, 8751 * 76)).toBe(56);
  });

  it("si todo cabe, ocupa toda la pista", () => {
    expect(scrollbarThumbHeight(800, 500)).toBe(800);
    expect(scrollbarThumbHeight(800, 800)).toBe(800);
  });
});

describe("posicion del pulgar y offset", () => {
  const viewport = 800;
  const content = 8000;
  const thumb = scrollbarThumbHeight(viewport, content); // 80

  it("principio y final exactos", () => {
    expect(scrollbarThumbYForOffset(0, viewport, content, thumb)).toBe(0);
    expect(
      scrollbarThumbYForOffset(content - viewport, viewport, content, thumb)
    ).toBe(viewport - thumb);
    expect(scrollbarOffsetForThumbY(0, viewport, content, thumb)).toBe(0);
    expect(
      scrollbarOffsetForThumbY(viewport - thumb, viewport, content, thumb)
    ).toBe(content - viewport);
  });

  it("ida y vuelta sin perder la posicion", () => {
    for (const offset of [1, 1234, 3600, 7199]) {
      const y = scrollbarThumbYForOffset(offset, viewport, content, thumb);
      expect(scrollbarOffsetForThumbY(y, viewport, content, thumb)).toBeCloseTo(
        offset,
        6
      );
    }
  });

  it("recorta offsets fuera de rango (filtro que acorta la lista)", () => {
    expect(scrollbarThumbYForOffset(-50, viewport, content, thumb)).toBe(0);
    expect(scrollbarThumbYForOffset(999999, viewport, content, thumb)).toBe(
      viewport - thumb
    );
    expect(scrollbarOffsetForThumbY(-10, viewport, content, thumb)).toBe(0);
    expect(scrollbarOffsetForThumbY(999999, viewport, content, thumb)).toBe(
      content - viewport
    );
  });

  it("sin recorrido no se mueve", () => {
    expect(scrollbarThumbYForOffset(100, 800, 500, 800)).toBe(0);
    expect(scrollbarOffsetForThumbY(100, 800, 500, 800)).toBe(0);
  });
});
