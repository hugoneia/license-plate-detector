import { describe, expect, it } from "vitest";
import {
  buildScrollbarBlocks,
  scrollbarIndexForProgress,
  scrollbarOffsetForThumbY,
  scrollbarProgressForIndex,
  scrollbarThumbHeight,
  scrollbarThumbYForOffset,
  snapScrollbarIndexToBlocks,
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

describe("bloques de dias/semanas para arrastrar", () => {
  const day = 24 * 60 * 60 * 1000;
  // Lunes 2025-12-08 12:00 local.
  const monday = new Date(2025, 11, 8, 12).getTime();

  it("listado que abarca mucho: bloques de semana", () => {
    // Descendente: esta semana, la anterior y hace 10 semanas.
    const timestamps = [
      monday + 2 * day,
      monday + 1 * day,
      monday - 1 * day,
      monday - 3 * day,
      monday - 70 * day,
    ];
    const blocks = buildScrollbarBlocks(timestamps);
    expect(blocks.granularity).toBe("week");
    expect(blocks.startIndices).toEqual([0, 2, 4]);
  });

  it("listado corto en el tiempo: bloques de dia", () => {
    const timestamps = [
      monday + 2 * day,
      monday + 2 * day + 3600000,
      monday + 1 * day,
      monday,
    ];
    const blocks = buildScrollbarBlocks(timestamps);
    expect(blocks.granularity).toBe("day");
    expect(blocks.startIndices).toEqual([0, 2, 3]);
  });

  it("sin filas o con fechas invalidas no rompe", () => {
    expect(buildScrollbarBlocks([]).startIndices).toEqual([]);
    expect(buildScrollbarBlocks([0, Number.NaN]).startIndices).toEqual([
      0,
    ]);
  });

  it("salta al inicio de bloque mas cercano, no de 1 en 1", () => {
    const starts = [0, 100, 250, 900];
    expect(snapScrollbarIndexToBlocks(0, starts)).toBe(0);
    expect(snapScrollbarIndexToBlocks(40, starts)).toBe(0);
    expect(snapScrollbarIndexToBlocks(60, starts)).toBe(100);
    expect(snapScrollbarIndexToBlocks(400, starts)).toBe(250);
    expect(snapScrollbarIndexToBlocks(800, starts)).toBe(900);
    expect(snapScrollbarIndexToBlocks(5000, starts)).toBe(900);
    expect(snapScrollbarIndexToBlocks(123, [])).toBe(123);
  });

  it("proporcion e indice ida y vuelta", () => {
    expect(scrollbarIndexForProgress(0, 8751)).toBe(0);
    expect(scrollbarIndexForProgress(1, 8751)).toBe(8750);
    expect(scrollbarIndexForProgress(0.5, 101)).toBe(50);
    expect(scrollbarProgressForIndex(50, 101)).toBe(0.5);
    expect(scrollbarProgressForIndex(0, 1)).toBe(0);
  });
});
