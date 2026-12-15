import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Animated,
  FlatList,
  PanResponder,
  Text,
  View,
  type AccessibilityActionEvent,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import {
  scrollbarIndexForProgress,
  scrollbarOffsetForThumbY,
  scrollbarProgressForIndex,
  scrollbarThumbHeight,
  scrollbarThumbYForOffset,
  snapScrollbarIndexToBlocks,
} from "@/lib/scrollbar-math";

// Barra de scroll arrastrable para listados largos (HISTORIAL, miles
// de registros): indica por donde va la lista y, al pinchar y
// deslizar, desplaza el listado a la vez, como en los contactos.
//
// Arrastrar salta por bloques de dias/semanas, no de 1 en 1: el
// destino se ajusta al inicio del bloque mas cercano y la lista
// solo salta cuando cambia el bloque (como mucho cada
// DRAG_JUMP_THROTTLE_MS), con burbuja de fecha mientras se
// arrastra. Antes cada movimiento del dedo obligaba a cargar y
// renderizar las filas intermedias, y llegar abajo arrastrando
// era mas lento que deslizar con el dedo en el listado. Al
// soltar, salto final exacto al bloque elegido (o al final).
//
// Rendimiento: el scroll normal solo actualiza un Animated.Value y
// refs, sin setState por evento, asi que no re-renderiza la pantalla
// en cada fotograma. Solo hay estado al medir (layout/contenido), al
// empezar/soltar el arrastre y cuando cambia el bloque destino.
//
// Uso: envolver el FlatList en un View flex-1 relative, pasarle
// ref/onScroll/onLayout/onContentSizeChange/scrollEventThrottle de
// este hook, reservar un carril a la derecha con
// contentContainerStyle paddingRight y pintar `scrollbar` encima.

type ScrollMetrics = {
  viewportHeight: number;
  contentHeight: number;
};

export type DraggableScrollbarOptions = {
  trackColor: string;
  /** Filas del listado, para saltar por bloques al arrastrar. */
  itemCount?: number;
  /** Inicios de bloque (dias/semanas); vacio = sin ajuste. */
  blockStartIndices?: number[];
  /** Texto de la burbuja para la fila destino, p. ej. la fecha. */
  getDragLabel?: (index: number) => string | null;
};

const THUMB_COLOR = "#007AFF";
const TOUCH_WIDTH = 28;
// Minimo entre saltos de bloque durante el arrastre: el dedo puede
// cruzar toda la pista en menos de un segundo y la lista solo
// carga unos pocos bloques destino, no todo el recorrido.
const DRAG_JUMP_THROTTLE_MS = 90;

export function useDraggableScrollbar<T>(
  options: DraggableScrollbarOptions
): {
  listRef: React.RefObject<FlatList<T> | null>;
  onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  onLayout: (event: LayoutChangeEvent) => void;
  onContentSizeChange: (width: number, height: number) => void;
  scrollbar: ReactNode;
} {
  const listRef = useRef<FlatList<T> | null>(null);
  const [metrics, setMetrics] = useState<ScrollMetrics>({
    viewportHeight: 0,
    contentHeight: 0,
  });
  const [dragging, setDragging] = useState(false);
  const [dragLabel, setDragLabel] = useState<string | null>(null);

  const optionsRef = useRef(options);
  optionsRef.current = options;
  const metricsRef = useRef(metrics);
  const offsetRef = useRef(0);
  const thumbY = useRef(new Animated.Value(0)).current;
  const dragStartTouchYRef = useRef(0);
  const lastTouchYRef = useRef(0);
  const draggingRef = useRef(false);
  const lastDragIndexRef = useRef<number | null>(null);
  const lastJumpAtRef = useRef(0);
  const pendingJumpRef = useRef<number | null>(null);
  const jumpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );

  const thumbHeight = scrollbarThumbHeight(
    metrics.viewportHeight,
    metrics.contentHeight
  );
  const visible =
    metrics.viewportHeight > 0 &&
    metrics.contentHeight > metrics.viewportHeight + 1;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;

  useEffect(
    () => () => {
      if (jumpTimerRef.current) clearTimeout(jumpTimerRef.current);
    },
    []
  );

  const syncThumb = useCallback(
    (offset: number, nextMetrics: ScrollMetrics) => {
      const height = scrollbarThumbHeight(
        nextMetrics.viewportHeight,
        nextMetrics.contentHeight
      );
      thumbY.setValue(
        scrollbarThumbYForOffset(
          offset,
          nextMetrics.viewportHeight,
          nextMetrics.contentHeight,
          height
        )
      );
    },
    [thumbY]
  );

  const updateMetrics = useCallback(
    (partial: Partial<ScrollMetrics>) => {
      const next = { ...metricsRef.current, ...partial };
      if (
        next.viewportHeight === metricsRef.current.viewportHeight &&
        next.contentHeight === metricsRef.current.contentHeight
      ) {
        return;
      }
      metricsRef.current = next;
      setMetrics(next);
      // Al filtrar, el contenido cambia de golpe: recolocar el
      // pulgar para el offset actual (recortado si ya no cabe).
      if (!draggingRef.current) {
        syncThumb(offsetRef.current, next);
      }
    },
    [syncThumb]
  );

  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const offset = event.nativeEvent.contentOffset.y;
      offsetRef.current = offset;
      // Durante el arrastre el pulgar sigue al dedo, no al bloque
      // destino: el salto por bloques dejaria el pulgar atras.
      if (!draggingRef.current) {
        syncThumb(offset, metricsRef.current);
      }
    },
    [syncThumb]
  );

  const onLayout = useCallback(
    (event: LayoutChangeEvent) => {
      updateMetrics({
        viewportHeight: event.nativeEvent.layout.height,
      });
    },
    [updateMetrics]
  );

  const onContentSizeChange = useCallback(
    (_width: number, height: number) => {
      updateMetrics({ contentHeight: height });
    },
    [updateMetrics]
  );

  const jumpToOffset = useCallback((offset: number) => {
    if (jumpTimerRef.current) {
      clearTimeout(jumpTimerRef.current);
      jumpTimerRef.current = null;
    }
    pendingJumpRef.current = null;
    lastJumpAtRef.current = Date.now();
    offsetRef.current = offset;
    listRef.current?.scrollToOffset({ offset, animated: false });
  }, []);

  const scrollToTouchY = useCallback(
    (touchY: number, final: boolean) => {
      const current = metricsRef.current;
      const height = scrollbarThumbHeight(
        current.viewportHeight,
        current.contentHeight
      );
      const maxThumbY = current.viewportHeight - height;
      if (maxThumbY <= 0) return;
      // El pulgar se centra donde pincha el dedo, para que tocar
      // arriba/abajo de la pista salte a esa zona del listado.
      const nextThumbY = Math.min(
        maxThumbY,
        Math.max(0, touchY - height / 2)
      );
      thumbY.setValue(nextThumbY);

      const maxOffset = Math.max(
        0,
        current.contentHeight - current.viewportHeight
      );
      const progress = nextThumbY / maxThumbY;
      const { itemCount, blockStartIndices, getDragLabel } =
        optionsRef.current;

      let offset: number;
      if (itemCount && itemCount > 1) {
        // Destino ajustado al inicio del bloque de dia/semana mas
        // cercano; al final de la pista, final exacto de la lista.
        const rawIndex = scrollbarIndexForProgress(
          progress,
          itemCount
        );
        const targetIndex =
          progress >= 0.999
            ? itemCount - 1
            : snapScrollbarIndexToBlocks(
                rawIndex,
                blockStartIndices ?? []
              );
        offset =
          progress >= 0.999
            ? maxOffset
            : maxOffset *
              scrollbarProgressForIndex(targetIndex, itemCount);

        const label = getDragLabel?.(targetIndex) ?? null;
        setDragLabel((previous) =>
          previous === label ? previous : label
        );

        if (!final && targetIndex === lastDragIndexRef.current) {
          return;
        }
        lastDragIndexRef.current = targetIndex;
      } else {
        offset = scrollbarOffsetForThumbY(
          nextThumbY,
          current.viewportHeight,
          current.contentHeight,
          height
        );
      }

      if (final) {
        jumpToOffset(offset);
        // El pulgar se asienta en el bloque elegido, no donde
        // solto el dedo si el bloque empezaba un poco antes.
        syncThumb(offset, current);
        return;
      }

      const sinceLastJump = Date.now() - lastJumpAtRef.current;
      if (sinceLastJump >= DRAG_JUMP_THROTTLE_MS) {
        jumpToOffset(offset);
      } else {
        // Solo se carga el ultimo bloque destino, no los
        // intermedios que el dedo ya ha pasado.
        pendingJumpRef.current = offset;
        if (!jumpTimerRef.current) {
          jumpTimerRef.current = setTimeout(() => {
            jumpTimerRef.current = null;
            if (pendingJumpRef.current !== null) {
              jumpToOffset(pendingJumpRef.current);
            }
          }, DRAG_JUMP_THROTTLE_MS - sinceLastJump);
        }
      }
    },
    [jumpToOffset, syncThumb, thumbY]
  );

  const endDrag = useCallback(() => {
    // Salto final exacto antes de soltar el pulgar, para que la
    // lista quede en el bloque elegido con las filas visibles.
    draggingRef.current = false;
    scrollToTouchYRef.current(lastTouchYRef.current, true);
    lastDragIndexRef.current = null;
    setDragging(false);
    setDragLabel(null);
  }, []);

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => visibleRef.current,
      onMoveShouldSetPanResponder: () => visibleRef.current,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (event) => {
        dragStartTouchYRef.current = event.nativeEvent.locationY;
        lastTouchYRef.current = event.nativeEvent.locationY;
        draggingRef.current = true;
        lastDragIndexRef.current = null;
        lastJumpAtRef.current = 0;
        setDragging(true);
        scrollToTouchYRef.current(event.nativeEvent.locationY, false);
      },
      onPanResponderMove: (_event, gestureState) => {
        lastTouchYRef.current =
          dragStartTouchYRef.current + gestureState.dy;
        scrollToTouchYRef.current(lastTouchYRef.current, false);
      },
      onPanResponderRelease: () => endDragRef.current(),
      onPanResponderTerminate: () => endDragRef.current(),
    })
  ).current;
  const scrollToTouchYRef = useRef(scrollToTouchY);
  scrollToTouchYRef.current = scrollToTouchY;
  const endDragRef = useRef(endDrag);
  endDragRef.current = endDrag;

  const onAccessibilityAction = useCallback(
    (event: AccessibilityActionEvent) => {
      const current = metricsRef.current;
      const page = current.viewportHeight * 0.9;
      const delta =
        event.nativeEvent.actionName === "increment"
          ? page
          : event.nativeEvent.actionName === "decrement"
            ? -page
            : 0;
      if (delta === 0) return;
      const maxOffset = Math.max(
        0,
        current.contentHeight - current.viewportHeight
      );
      const offset = Math.min(
        maxOffset,
        Math.max(0, offsetRef.current + delta)
      );
      listRef.current?.scrollToOffset({ offset, animated: true });
    },
    []
  );

  const scrollbar: ReactNode = visible ? (
    <>
      <View
        {...panResponder.panHandlers}
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel="Barra de desplazamiento del historial"
        accessibilityHint="Desliza para moverte rapidamente por el listado"
        accessibilityActions={[
          { name: "increment", label: "Avanzar una pantalla" },
          { name: "decrement", label: "Retroceder una pantalla" },
        ]}
        onAccessibilityAction={onAccessibilityAction}
        style={{
          position: "absolute",
          top: 0,
          bottom: 0,
          right: 0,
          width: TOUCH_WIDTH,
          zIndex: 30,
        }}
      >
        {/* Pista fina de fondo */}
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            top: 0,
            bottom: 0,
            right: 5,
            width: 2,
            borderRadius: 1,
            backgroundColor: options.trackColor,
            opacity: 0.6,
          }}
        />
        {/* Pulgar: fino en reposo, mas ancho al arrastrar */}
        <Animated.View
          pointerEvents="none"
          style={{
            position: "absolute",
            top: 0,
            right: dragging ? 2 : 4,
            width: dragging ? 8 : 4,
            height: thumbHeight,
            borderRadius: 4,
            backgroundColor: THUMB_COLOR,
            opacity: dragging ? 0.95 : 0.55,
            transform: [{ translateY: thumbY }],
          }}
        />
      </View>
      {/* Burbuja con la fecha del bloque destino mientras se
          arrastra, como en los contactos: orienta sin tener que
          cargar cada fila intermedia. */}
      {dragging && dragLabel ? (
        <Animated.View
          pointerEvents="none"
          style={{
            position: "absolute",
            top: 0,
            right: TOUCH_WIDTH + 8,
            zIndex: 31,
            borderRadius: 8,
            paddingHorizontal: 10,
            paddingVertical: 6,
            backgroundColor: THUMB_COLOR,
            transform: [
              {
                translateY: Animated.add(
                  thumbY,
                  Math.max(0, thumbHeight / 2 - 18)
                ),
              },
            ],
          }}
        >
          <Text
            style={{
              color: "#FFFFFF",
              fontSize: 13,
              fontWeight: "700",
            }}
          >
            {dragLabel}
          </Text>
        </Animated.View>
      ) : null}
    </>
  ) : null;

  return {
    listRef,
    onScroll,
    onLayout,
    onContentSizeChange,
    scrollbar,
  };
}
