import { useCallback, useRef, useState, type ReactNode } from "react";
import {
  Animated,
  FlatList,
  PanResponder,
  View,
  type AccessibilityActionEvent,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import {
  scrollbarOffsetForThumbY,
  scrollbarThumbHeight,
  scrollbarThumbYForOffset,
} from "@/lib/scrollbar-math";

// Barra de scroll arrastrable para listados largos (HISTORIAL, miles
// de registros): indica por donde va la lista y, al pinchar y
// deslizar, desplaza el listado a la vez, como en los contactos.
//
// Rendimiento: el scroll normal solo actualiza un Animated.Value y
// refs, sin setState por evento, asi que no re-renderiza la pantalla
// en cada fotograma. Solo hay estado al medir (layout/contenido) y
// al empezar/soltar el arrastre, para ensanchar el pulgar.
//
// Uso: envolver el FlatList en un View flex-1 relative, pasarle
// ref/onScroll/onLayout/onContentSizeChange/scrollEventThrottle de
// este hook, reservar un carril a la derecha con
// contentContainerStyle paddingRight y pintar `scrollbar` encima.

type ScrollMetrics = {
  viewportHeight: number;
  contentHeight: number;
};

const THUMB_COLOR = "#007AFF";
const TOUCH_WIDTH = 28;

export function useDraggableScrollbar<T>(options: {
  trackColor: string;
}): {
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

  const metricsRef = useRef(metrics);
  const offsetRef = useRef(0);
  const thumbY = useRef(new Animated.Value(0)).current;
  const dragStartTouchYRef = useRef(0);

  const thumbHeight = scrollbarThumbHeight(
    metrics.viewportHeight,
    metrics.contentHeight
  );
  const visible =
    metrics.viewportHeight > 0 &&
    metrics.contentHeight > metrics.viewportHeight + 1;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;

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
      syncThumb(offsetRef.current, next);
    },
    [syncThumb]
  );

  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const offset = event.nativeEvent.contentOffset.y;
      offsetRef.current = offset;
      syncThumb(offset, metricsRef.current);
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

  const scrollToTouchY = useCallback(
    (touchY: number) => {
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
      const offset = scrollbarOffsetForThumbY(
        nextThumbY,
        current.viewportHeight,
        current.contentHeight,
        height
      );
      offsetRef.current = offset;
      thumbY.setValue(nextThumbY);
      listRef.current?.scrollToOffset({ offset, animated: false });
    },
    [thumbY]
  );

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => visibleRef.current,
      onMoveShouldSetPanResponder: () => visibleRef.current,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (event) => {
        dragStartTouchYRef.current = event.nativeEvent.locationY;
        setDragging(true);
        scrollToTouchYRef.current(event.nativeEvent.locationY);
      },
      onPanResponderMove: (_event, gestureState) => {
        scrollToTouchYRef.current(
          dragStartTouchYRef.current + gestureState.dy
        );
      },
      onPanResponderRelease: () => setDragging(false),
      onPanResponderTerminate: () => setDragging(false),
    })
  ).current;
  const scrollToTouchYRef = useRef(scrollToTouchY);
  scrollToTouchYRef.current = scrollToTouchY;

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
  ) : null;

  return {
    listRef,
    onScroll,
    onLayout,
    onContentSizeChange,
    scrollbar,
  };
}
