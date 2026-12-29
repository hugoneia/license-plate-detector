import { AlertsModalLayer } from "@/components/alerts-overlay";
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import * as Location from "expo-location";
import { useFocusEffect } from "expo-router";
import { Linking } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MaterialIcons, Ionicons } from "@expo/vector-icons";
import DateTimePicker from "@react-native-community/datetimepicker";
import {
  View,
  Text,
  TouchableOpacity,
  FlatList,
  TextInput,
  Platform,
  Modal,
  Keyboard,
  Animated,
  InteractionManager,
  Pressable,
  KeyboardAvoidingView,
  ToastAndroid,
} from "react-native";

import { ScreenContainer } from "@/components/screen-container";
import { GPSEditorModal } from "@/components/gps-editor-modal";
import { QuickEntryModal } from "@/components/quick-entry-modal";
import type {
  LicensePlateEntry,
  GroupedLicensePlate,
  GeoLocation,
  ParkingLocation,
} from "@/types/license-plate";
import {
  PARKING_TYPE_LIST,
  getParkingType,
} from "@/constants/parking-types";
import { groupLicensePlates } from "@/lib/grouping";
import {
  formatCoords,
  formatLocalDateTimeInput,
  isUnchangedEditedCoordinates,
  isUnchangedEditedTimestamp,
} from "@/lib/format";
import { serializePlateCsv } from "@/lib/csv-serializers";
import {
  encryptPlate,
  getMasterPassword,
  isEncryptionEnabled,
} from "@/lib/crypto";
import {
  clearHistoryDateFilter,
  loadHistoryDateFilterRaw,
  loadSpecialOptionsVisible,
  saveHistoryDateFilter,
} from "@/lib/preferences-storage";
import { shareCsvFile } from "@/lib/share-csv";
import { ExportProgressOverlay } from "@/components/export-progress-overlay";
import { useDraggableScrollbar } from "@/components/draggable-scrollbar";
import { buildScrollbarBlocks } from "@/lib/scrollbar-math";
import { scheduleClipboardClear } from "@/lib/clipboard-expiry";
import {
  createPlateLeadingZerosAutocomplete,
  normalizePlateCompact,
} from "@/lib/license-plate";
import {
  combineParkingOkHistoryEntries,
  filterEntriesByHistoryCommand,
  filterParkingOkEntriesByHistoryCommand,
  getHistoryCommand,
  getHistorySearchQuery,
  homeParkingOkPlates,
  normalizeHistoryPlate,
  parkingOkIndicator,
  setHistorySearchQuery,
} from "@/lib/history-command-filter";
// /ESP! patrones especiales: módulo aislado, borrar este import
// y los bloques marcados "/ESP!" para eliminar el comando.
import { rankSpecialPlates } from "@/lib/special-patterns";
import {
  cancelExternalHistoryReturn,
  clearExternalHistoryFilter,
  consumePendingExternalHistoryRequest,
  getActiveExternalHistoryPlate,
  hasPendingExternalHistoryRequest,
  setExternalHistoryBackBlocked,
  subscribeExternalHistoryRequest,
} from "@/lib/external-history-request";
import { useAlertActions } from "@/hooks/use-alerts";
import { useAppDialogActions } from "@/hooks/use-app-dialog";
import { useColors } from "@/hooks/use-colors";
import { useBackHandler } from "@/hooks/use-back-handler";
import { usePlates } from "@/lib/plate-context";
import { createOpaqueId } from "@/lib/opaque-id";
import { usePlateAnonymization } from "@/lib/plate-anonymization-context";
import { useGeolocation } from "@/hooks/use-geolocation";
import { usePushWhenReady } from "@/hooks/use-push-when-ready";
import {
  addParkingOkEntries,
  getCachedParkingOkChangeVersion,
  getCachedParkingOkEntries,
  loadParkingOkEntries,
  loadParkingOkChangeVersion,
  reloadParkingOkEntries,
  saveParkingOkEntries,
  removeParkingOkEntriesForPlates,
  subscribeParkingOkChanges,
  type ParkingOkEntry,
} from "@/lib/parking-ok-storage";
import {
  buildParkingOkEntryFromDetection,
  manualParkingOkPromotion,
  parkingOkEntryWasSaved,
} from "@/lib/parking-ok-promotion";
import {
  loadHomeLocations,
  saveHomeLocations,
  type HomeLocation,
} from "@/lib/home-location-storage";


const ENTRY_HIGHLIGHT_IN_DURATION = 180;
const ENTRY_HIGHLIGHT_OUT_DURATION = 1400;
const DELETION_FADE_DURATION = 900;

// El layout de tabs puede desmontar Historial al cambiar de pestaña. Mantener
// la última lectura válida evita que una lectura transitoria fallida deje la
// pantalla vacía hasta reiniciar la aplicación.
let parkingOkPlatesCache = new Set<string>();

function parkingOkPlateSet(entries: ParkingOkEntry[]): Set<string> {
  return new Set(
    entries.map((entry) =>
      normalizePlateCompact(entry.licensePlate)
    )
  );
}


export default function HistoryScreen() {
  const {
    plates,
    isLoading: contextLoading,
    addPlate,
    updatePlate,
    deletePlate,
    deleteMultiplePlates,
  } = usePlates();

  const { getCurrentLocation } = useGeolocation();
  const pushWhenReady = usePushWhenReady();

  const { addAlert } = useAlertActions();
  const { showDialog } = useAppDialogActions();
  const colors = useColors();
  const { anonymizePlate } = usePlateAnonymization();
  const insets = useSafeAreaInsets();
  const [searchQuery, setSearchQuery] = useState(
    () => getHistorySearchQuery()
  );
  // Autocompletado con ceros con estado: si la búsqueda empezó
  // por consonantes ("MMM"), no completa aunque luego se inserte
  // un número delante. Se siembra con la búsqueda restaurada.
  const [searchAutocomplete] = useState(() =>
    createPlateLeadingZerosAutocomplete(getHistorySearchQuery())
  );
  const isCommandMode = searchQuery.startsWith("/");
  const historyCommand = getHistoryCommand(searchQuery);
  const isParkingOkCommand =
    historyCommand === "OK" || historyCommand === "HOME";
  const isLoading = contextLoading;

  // Parking OK se precarga al arrancar la app (app/_layout.tsx):
  // si la caché ya está poblada, la primera pintura ya lleva las
  // entradas y los identificadores verdes, sin esperar a leer el
  // almacenamiento al ganar el foco.
  const [parkingOkPlates, setParkingOkPlates] = useState<Set<string>>(
    () => {
      const cachedEntries = getCachedParkingOkEntries();
      return cachedEntries
        ? parkingOkPlateSet(cachedEntries)
        : new Set(parkingOkPlatesCache);
    }
  );
  const [parkingOkEntries, setParkingOkEntries] = useState<ParkingOkEntry[]>(
    () => getCachedParkingOkEntries() ?? []
  );
  const [homeLocations, setHomeLocations] = useState<HomeLocation[]>([]);
  // Matrículas con domicilio (HOME) por identidad id+matrícula,
  // mismo criterio que /HOME!: decide si el indicador verde del
  // listado es ⦿ (con domicilio) o ⦾ (solo Parking OK).
  const homeParkingOkPlateSet = useMemo(
    () => homeParkingOkPlates(parkingOkEntries, homeLocations),
    [parkingOkEntries, homeLocations]
  );
  const [specialOptionsEnabled, setSpecialOptionsEnabled] = useState(false);
  const parkingOkLoadVersionRef = useRef(0);
  // Marca durable del último cambio de Parking OK que este Historial
  // ya ha cargado. null hasta la primera lectura. Se compara con la
  // marca guardada en AsyncStorage para detectar cambios ocurridos
  // mientras no había listener registrado.
  const parkingOkLoadedVersionRef = useRef<number | null>(
    getCachedParkingOkChangeVersion()
  );

  const [selectedPlate, setSelectedPlate] =
    useState<GroupedLicensePlate | null>(null);

  const [selectedForDeletion, setSelectedForDeletion] =
    useState<Set<string>>(new Set());

  const [highlightedEntryId, setHighlightedEntryId] =
    useState<string | null>(null);

  const [highlightOnReturnEntryId, setHighlightOnReturnEntryId] =
    useState<string | null>(null);

  const entryHighlightAnim =
    useRef(new Animated.Value(0)).current;

  const searchInputRef = useRef<TextInput>(null);
  const returnHighlightPendingRef =
    useRef<string | null>(null);

  const focusInteractionRef =
    useRef<ReturnType<typeof InteractionManager.runAfterInteractions> | null>(null);
  const [deletingForDeletion, setDeletingForDeletion] =
    useState<Set<string>>(new Set());

  const deletionFadeAnim =
    useRef(new Animated.Value(1)).current;

  const grouped = useMemo(() => {
    const sorted = [...plates].sort((a, b) => b.timestamp - a.timestamp);
    return groupLicensePlates(sorted, true);
  }, [plates]);

  // Escala global de reincidencia: se calcula una vez por cambio de
  // datos, no en cada fila visible de la lista.
  const maxDetections = useMemo(
    () => grouped.reduce((max, plate) => Math.max(max, plate.count), 1),
    [grouped]
  );

  useEffect(() => {
    if (selectedPlate || !highlightOnReturnEntryId) {
      return;
    }

    const entryId = highlightOnReturnEntryId;

    if (returnHighlightPendingRef.current !== entryId) {
      return;
    }

    returnHighlightPendingRef.current = null;

    const existsInGrouped = grouped.some((group) =>
      group.entries.some(
        (entry) => entry.id === entryId
      )
    );

    if (!existsInGrouped) {
      setHighlightOnReturnEntryId(null);
      return;
    }

    setHighlightOnReturnEntryId(null);

    requestAnimationFrame(() => {
      startEntryHighlight(entryId);
    });
  }, [grouped, selectedPlate, highlightOnReturnEntryId]);

  // Sincronizar selectedPlate con los cambios en la lista global usando un ID estable
  useEffect(() => {
    if (selectedPlate && !isCommandMode) {
      const selectedEntryId = selectedPlate.entries[0]?.id;

      const updatedSelected = selectedEntryId
        ? grouped.find((g) =>
            g.entries.some((entry) => entry.id === selectedEntryId)
          )
        : null;

      if (updatedSelected) {
        setSelectedPlate(updatedSelected);
      } else {
        setSelectedPlate(null);
      }
    }
  }, [grouped, isCommandMode]);

  const [isSelectionMode, setIsSelectionMode] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const exportAbortRef = useRef<AbortController | null>(null);

  const updateSearchQuery = useCallback((value: string) => {
    const normalized = searchAutocomplete.apply(value.toUpperCase());

    // Editar o borrar el buscador convierte el filtro externo
    // (llegado desde OCR) en búsqueda normal y cancela el retorno
    // especial a OCR. Aplicar la petición externa no pasa por aquí.
    if (normalized !== getActiveExternalHistoryPlate()) {
      clearExternalHistoryFilter();
    }

    if (normalized.trim() === "/HELP!") {
      searchAutocomplete.reset();
      setSearchQuery("");
      setHistorySearchQuery("");
      setIsSelectionMode(false);
      setSelectedForDeletion(new Set());

      showDialog({
        type: "info",
        title: "Comandos disponibles",
        message: [
          "/AC! — Acera",
          "/DF! — Doble fila",
          "/PM! — Plaza PMR",
          "/OT! — Otros",
          "/SD! — Sin definir / No GPS",
          "/OK! — Parking OK",
          "/HOME! — Domicilio / Garaje",
          "/ESP! — Patrones especiales (zonas, tipos, 60 m)",
          "/HELP! — Mostrar esta ayuda",
        ].join("\n"),
        buttons: [{ text: "ACEPTAR" }],
      });

      return;
    }

    setSearchQuery(normalized);
    setHistorySearchQuery(normalized);

    if (normalized.startsWith("/")) {
      setIsSelectionMode(false);
      setSelectedForDeletion(new Set());
    }
  }, [showDialog, searchAutocomplete]);

  const [editingPlateId, setEditingPlateId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const [editingParkingLocation, setEditingParkingLocation] =
    useState<ParkingLocation>(null);

  const [parkingEditorVisible, setParkingEditorVisible] =
    useState(false);
  const [parkingEditingId, setParkingEditingId] =
    useState<string | null>(null);

  const [tempParkingLocations, setTempParkingLocations] = useState<
    Map<string, ParkingLocation>
  >(new Map());

  const [gpsEditorVisible, setGpsEditorVisible] = useState(false);
  const [gpsEditingId, setGpsEditingId] = useState<string | null>(null);
  const [gpsEditingLocation, setGpsEditingLocation] =
    useState<GeoLocation | null>(null);

  const [dateEditorVisible, setDateEditorVisible] = useState(false);
  const [dateEditingId, setDateEditingId] = useState<string | null>(null);
  // Timestamp que tenía el registro al abrir el editor: guardar el
  // mismo valor no es un cambio y no debe salir el toast verde.
  const [dateEditingOriginalTimestamp, setDateEditingOriginalTimestamp] =
    useState<number | null>(null);
  const [dateEditingValue, setDateEditingValue] = useState("");
  const [dateEditingPlaceholder, setDateEditingPlaceholder] = useState("");
  const [dateEditingError, setDateEditingError] = useState(false);

  const [isQuickEntryVisible, setIsQuickEntryVisible] = useState(false);
  const [quickEntryPlate, setQuickEntryPlate] = useState("");
  const [quickEntryLoading, setQuickEntryLoading] = useState(false);

  const quickEntryProcessingRef = useRef(false);

  const [capturedLocation, setCapturedLocation] =
    useState<GeoLocation | null>(null);

  const [filterStartDate, setFilterStartDate] = useState<Date | null>(null);
  const [filterEndDate, setFilterEndDate] = useState<Date | null>(null);
  const [isFilterModalVisible, setIsFilterModalVisible] = useState(false);
  const [showStartDatePicker, setShowStartDatePicker] = useState(false);
  const [showEndDatePicker, setShowEndDatePicker] = useState(false);

  const editingTextInputRef = useRef<TextInput>(null);
  const offsetAnim = useRef(new Animated.Value(0)).current;
  const dateInputRef = useRef<TextInput>(null);
  const suppressNextPlatePressRef = useRef(false);

  // Tipos que pueden seleccionarse manualmente.
  // El catálogo es la única fuente de verdad.
  const selectableParkingTypes = PARKING_TYPE_LIST.filter(
    (type) => type.selectable
  );

  const parkingEditorTypes = PARKING_TYPE_LIST.filter(
    (type) =>
      type.selectable ||
      (type.id === "parking_ok" && specialOptionsEnabled)
  );

  // Determinar si hay filtro activo
  const isFilterActive =
    filterStartDate !== null || filterEndDate !== null;

  // Pipeline de la vista principal memoizado en dos etapas: la
  // primera (fecha -> comando -> agrupado) no depende del texto del
  // buscador, así teclear solo filtra los grupos ya calculados.
  // Mismo orden de operaciones y mismos resultados que antes.
  const { commandGrouped, specialPlateReasons } = useMemo(() => {
    const startDate = filterStartDate ? new Date(filterStartDate) : null;
    const endDate = filterEndDate ? new Date(filterEndDate) : null;
    if (startDate) startDate.setHours(0, 0, 0, 0);
    if (endDate) endDate.setHours(23, 59, 59, 999);
    const startMs = startDate ? startDate.getTime() : null;
    const endMs = endDate ? endDate.getTime() : null;
    const matchesDateFilter = (timestamp: number) =>
      (startMs === null || timestamp >= startMs) &&
      (endMs === null || timestamp <= endMs);
    const filteredEntries =
      startMs === null && endMs === null
        ? plates
        : plates.filter((entry) => matchesDateFilter(entry.timestamp));
    // /ESP! patrones especiales (fácil de eliminar: este bloque,
    // el import de rankSpecialPlates, el motivo en la fila y
    // lib/special-patterns.ts). Ordena las matrículas por
    // puntuación combinada con el motivo visible. Solo se
    // calcula con el comando completo: este memo no depende del
    // texto del buscador, solo del comando reconocido, así que
    // teclear no lo recalcula. Respeta el filtro de fechas como
    // el resto de comandos.
    if (historyCommand === "ESP") {
      const ranked = rankSpecialPlates(
        groupLicensePlates(
          [...filteredEntries].sort(
            (a, b) => b.timestamp - a.timestamp
          ),
          true
        )
      );
      return {
        commandGrouped: ranked.map((plate) => plate.group),
        specialPlateReasons: new Map(
          ranked.map((plate) => [
            plate.group.licensePlate,
            plate.reason,
          ])
        ),
      };
    }
    const commandEntries: LicensePlateEntry[] = isParkingOkCommand
      ? filterParkingOkEntriesByHistoryCommand(
          combineParkingOkHistoryEntries(
            filteredEntries,
            parkingOkEntries.filter((entry) =>
              matchesDateFilter(entry.timestamp)
            )
          ),
          historyCommand,
          homeLocations
        )
      : filterEntriesByHistoryCommand(filteredEntries, historyCommand);
    return {
      commandGrouped: groupLicensePlates(
        [...commandEntries].sort((a, b) => b.timestamp - a.timestamp),
        true
      ),
      specialPlateReasons: new Map<string, string>(),
    };
  }, [
    plates,
    parkingOkEntries,
    homeLocations,
    filterStartDate,
    filterEndDate,
    historyCommand,
    isParkingOkCommand,
  ]);

  const filteredGrouped = useMemo(() => {
    const upperQuery = searchQuery.toUpperCase();
    return commandGrouped.filter(
      (item) =>
        isCommandMode ||
        item.licensePlate.toUpperCase().includes(upperQuery)
    );
  }, [commandGrouped, searchQuery, isCommandMode]);

  // Barra de scroll arrastrable del listado principal: indica la
  // posicion y al deslizarla salta por bloques de dias/semanas
  // con burbuja de fecha, sin cargar cada fila intermedia (con
  // el dedo en el listado se iba mas rapido que con la barra).
  // El scroll normal no re-renderiza la pantalla
  // (Animated.Value + refs). En /ESP! el orden es por
  // puntuacion, no por fecha: sin bloques y la burbuja muestra
  // la posicion en la lista.
  const scrollbarBlocks = useMemo(
    () =>
      historyCommand === "ESP"
        ? { granularity: "week" as const, startIndices: [] }
        : buildScrollbarBlocks(
            filteredGrouped.map((item) => item.lastSeen)
          ),
    [filteredGrouped, historyCommand]
  );
  const getScrollbarDragLabel = useCallback(
    (index: number) => {
      const item = filteredGrouped[index];
      if (!item) return null;
      if (historyCommand === "ESP") {
        return `${index + 1} / ${filteredGrouped.length}`;
      }
      const date = new Date(item.lastSeen);
      if (scrollbarBlocks.granularity === "week") {
        const monday = new Date(
          date.getFullYear(),
          date.getMonth(),
          date.getDate()
        );
        monday.setDate(
          monday.getDate() - ((monday.getDay() + 6) % 7)
        );
        return monday.toLocaleDateString("es-ES", {
          day: "numeric",
          month: "short",
          year: "numeric",
        });
      }
      return date.toLocaleDateString("es-ES", {
        day: "numeric",
        month: "short",
        year: "numeric",
      });
    },
    [filteredGrouped, historyCommand, scrollbarBlocks.granularity]
  );
  const historyScrollbar =
    useDraggableScrollbar<GroupedLicensePlate>({
      trackColor: colors.border,
      itemCount: filteredGrouped.length,
      blockStartIndices: scrollbarBlocks.startIndices,
      getDragLabel: getScrollbarDragLabel,
    });

  // Manejar botón de atrás: cerrar detalle antes de cambiar de pestaña
  const handleBackPress = useCallback(() => {
    if (selectedPlate) {
      handleDetailBack();
      return true;
    }

    return false;
  }, [selectedPlate]);

  useBackHandler(handleBackPress);

  // Evitar que una lectura antigua termine sobrescribiendo
  // el estado más reciente de Parking OK.
  const refreshParkingOkState = useCallback(async () => {
    const requestVersion = ++parkingOkLoadVersionRef.current;

    if (__DEV__) console.log("[LPD][PARKING-QUEUE] Inicio de lectura", {
      requestVersion,
    });

    try {
      // Solo se releen las entradas si la marca durable de cambio
      // no coincide con la de la caché precargada. Así el triple
      // disparo (foco, suscripción y comando /OK!) no lee lo mismo
      // tres veces: tras una escritura la caché ya está al día, y
      // sin cambios se aplica la caché directamente.
      const [specialOptions, storedChangeVersion] = await Promise.all([
        loadSpecialOptionsVisible(),
        loadParkingOkChangeVersion(),
      ]);

      const cachedEntries = getCachedParkingOkEntries();
      const entries =
        cachedEntries &&
        getCachedParkingOkChangeVersion() === storedChangeVersion
          ? cachedEntries
          : await reloadParkingOkEntries();

      if (requestVersion !== parkingOkLoadVersionRef.current) {
        if (__DEV__) console.log("[LPD][PARKING-QUEUE] Lectura antigua descartada", {
          requestVersion,
          currentVersion: parkingOkLoadVersionRef.current,
        });
        return;
      }

      // La lectura aplicada corresponde a esta marca de cambio.
      parkingOkLoadedVersionRef.current = storedChangeVersion;

      // Entradas e identificadores verdes primero: no esperan a
      // HomeLocations, que solo hace falta para /HOME! y domicilios.
      const normalizedPlates = parkingOkPlateSet(entries);

      parkingOkPlatesCache = normalizedPlates;
      setParkingOkEntries(entries);
      setParkingOkPlates(new Set(normalizedPlates));
      setSpecialOptionsEnabled(specialOptions);

      if (__DEV__) console.log("[LPD][PARKING-QUEUE] Lectura aplicada", {
        requestVersion,
        entries: entries.length,
        uniquePlates: normalizedPlates.size,
        specialOptionsEnabled: specialOptions,
      });

      try {
        const loadedHomeLocations = await loadHomeLocations();

        if (requestVersion === parkingOkLoadVersionRef.current) {
          setHomeLocations(loadedHomeLocations);
        }
      } catch (homeError) {
        console.error(
          "[LPD][HISTORY] No se pudieron cargar las relaciones HomeOK:",
          homeError
        );
      }
    } catch (error) {
      if (requestVersion === parkingOkLoadVersionRef.current) {
        console.error(
          "[LPD][PARKING-QUEUE] Error al actualizar Historial:",
          {
            requestVersion,
            error,
          }
        );
      }

      // Conservar el último estado válido si falla una lectura.
    }
  }, []);

  // Mantener búsqueda limpia al volver a History,
  // pero conservar el filtro de fechas persistido.
  useFocusEffect(
    useCallback(() => {
      focusInteractionRef.current?.cancel();

      const blurSearchAfterNavigation =
        InteractionManager.runAfterInteractions(() => {
          searchInputRef.current?.blur();
          Keyboard.dismiss();
        });

      focusInteractionRef.current =
        blurSearchAfterNavigation;

      // Solo persisten los comandos reconocidos y el filtro externo
      // llegado desde OCR. Las búsquedas normales se limpian como
      // antes al recuperar el foco. Si hay una petición externa aún
      // sin aplicar, tampoco se limpia: la aplica el efecto de abajo.
      const activeExternalPlate = getActiveExternalHistoryPlate();
      if (
        !getHistoryCommand() &&
        !hasPendingExternalHistoryRequest() &&
        getHistorySearchQuery() !== activeExternalPlate
      ) {
        updateSearchQuery("");
      }

      const loadHistoryDateFilter = async () => {
        try {
          const stored = await loadHistoryDateFilterRaw();

          // Una petición externa desde OCR manda sobre el filtro de
          // fechas: si llegó mientras se leía el guardado, no se
          // restaura encima del HISTORIAL filtrado por matrícula.
          if (
            hasPendingExternalHistoryRequest() ||
            getActiveExternalHistoryPlate() !== null
          ) {
            setFilterStartDate(null);
            setFilterEndDate(null);
            return;
          }

          if (!stored) {
            setFilterStartDate(null);
            setFilterEndDate(null);
            return;
          }

          const parsed = JSON.parse(stored);

          setFilterStartDate(
            parsed.startDate
              ? new Date(parsed.startDate)
              : null
          );

          setFilterEndDate(
            parsed.endDate
              ? new Date(parsed.endDate)
              : null
          );
        } catch (error) {
          console.error(
            "Error al cargar el filtro de fechas:",
            error
          );
        }
      };

      loadHistoryDateFilter();

      // La notificación en memoria de Parking OK se pierde si Historial
      // no estaba montado cuando se importó (sin listener registrado
      // no hay replay). La marca durable en AsyncStorage permite
      // detectar ese cambio al recuperar el foco y recargar solo
      // cuando hay algo nuevo; la primera vez se carga siempre.
      const syncParkingOkIfChanged = async () => {
        const storedVersion = await loadParkingOkChangeVersion();
        const loadedVersion = parkingOkLoadedVersionRef.current;

        if (loadedVersion === null || storedVersion !== loadedVersion) {
          await refreshParkingOkState();
          return;
        }

        // Las relaciones HomeOK no tienen marca de cambio propia, así
        // que se recargan en cada foco para no perder ediciones hechas
        // en Ajustes mientras Historial no estaba visible. El flag de
        // opciones especiales tampoco toca la marca de Parking OK:
        // sin releerlo aquí, activarlas en Ajustes (10 toques en la
        // versión) no hacía aparecer "Parking OK" debajo de "Otros"
        // en el editor de tipo si Historial ya se había visitado,
        // hasta reiniciar/importar/teclear /OK!.
        try {
          const [specialOptions, loadedHomeLocations] = await Promise.all([
            loadSpecialOptionsVisible(),
            loadHomeLocations(),
          ]);
          setSpecialOptionsEnabled(specialOptions);
          setHomeLocations(loadedHomeLocations);
        } catch (homeError) {
          console.error(
            "[LPD][HISTORY] No se pudieron cargar las relaciones HomeOK:",
            homeError
          );
        }
      };

      void syncParkingOkIfChanged();

      return () => {
        blurSearchAfterNavigation.cancel();

        if (
          focusInteractionRef.current ===
          blurSearchAfterNavigation
        ) {
          focusInteractionRef.current = null;
        }
      };
    }, [refreshParkingOkState])
  );

  // Petición externa desde OCR (pulsar una matrícula en Registro):
  // HISTORIAL queda filtrado por esa matrícula, en frío, en caliente,
  // desde otra pestaña o ya en HISTORIAL. Se cierra detalle, selección,
  // editores y comando anterior; el diálogo CSV y el PIN viven en la
  // raíz y conservan su prioridad visual sobre este filtro. Si la
  // matrícula no existe, la lista vacía ofrece registrarla como al
  // buscarla a mano.
  useEffect(() => {
    const applyPendingExternalRequest = () => {
      const request = consumePendingExternalHistoryRequest();
      if (!request) return;

      setSelectedPlate(null);
      setIsSelectionMode(false);
      setSelectedForDeletion(new Set());
      setEditingPlateId(null);
      setParkingEditorVisible(false);
      setParkingEditingId(null);
      setGpsEditorVisible(false);
      setGpsEditingId(null);
      setDateEditorVisible(false);
      setDateEditingId(null);
      setIsQuickEntryVisible(false);
      setIsFilterModalVisible(false);
      setShowStartDatePicker(false);
      setShowEndDatePicker(false);
      setFilterStartDate(null);
      setFilterEndDate(null);
      void clearHistoryDateFilter().catch((error) => {
        console.error(
          "Error al limpiar el filtro de fechas:",
          error
        );
      });

      searchAutocomplete.reset(request.plate);
      setSearchQuery(request.plate);
      setHistorySearchQuery(request.plate);
      searchInputRef.current?.blur();
      Keyboard.dismiss();
    };

    applyPendingExternalRequest();
    return subscribeExternalHistoryRequest(
      applyPendingExternalRequest
    );
  }, [searchAutocomplete]);

  // Atrás tras llegar desde OCR: con detalle o modal abierto, atrás
  // lo consume primero esa capa; solo sin capas el retorno mueve la
  // tarea al fondo y revela OCR. Abrir el detalle no cancela el
  // retorno; abrir un editor, filtro, selección o entrada rápida sí
  // es otra acción y lo cancela.
  const externalBackBlocked =
    selectedPlate !== null ||
    editingPlateId !== null ||
    parkingEditorVisible ||
    gpsEditorVisible ||
    dateEditorVisible ||
    isQuickEntryVisible ||
    isFilterModalVisible ||
    showStartDatePicker ||
    showEndDatePicker ||
    isSelectionMode ||
    isExporting;
  useEffect(() => {
    setExternalHistoryBackBlocked(externalBackBlocked);
    return () => setExternalHistoryBackBlocked(false);
  }, [externalBackBlocked]);

  const externalActionActive =
    editingPlateId !== null ||
    parkingEditorVisible ||
    gpsEditorVisible ||
    dateEditorVisible ||
    isQuickEntryVisible ||
    isFilterModalVisible ||
    showStartDatePicker ||
    showEndDatePicker ||
    isSelectionMode ||
    isExporting;
  useEffect(() => {
    if (externalActionActive) {
      cancelExternalHistoryReturn();
    }
  }, [externalActionActive]);

  // Actualizar el indicador verde cuando cambia Parking OK,
  // incluso si HISTORIAL ya estaba montado y conservaba el foco.
  useEffect(() => {
    const unsubscribe = subscribeParkingOkChanges(async () => {
      if (__DEV__) {
        console.log(
          "[LPD][PARKING-QUEUE] Historial recibió solicitud de actualización"
        );
      }

      await refreshParkingOkState();
    });

    return unsubscribe;
  }, [refreshParkingOkState]);

  // Teclear /OK! o /HOME! solo filtraba el estado en memoria: si
  // Parking OK cambió mientras Historial no estaba montado, el aviso
  // en memoria se perdió y el filtro mostraba datos desactualizados
  // (o vacíos). Recargar desde AsyncStorage al cambiar el comando
  // para que el filtro trabaje siempre con lo guardado, incluso si
  // el usuario ya estaba en Historial y el foco no cambió.
  useEffect(() => {
    if (!historyCommand) {
      return;
    }

    void refreshParkingOkState();
  }, [historyCommand, refreshParkingOkState]);

  function getRecidivismColor(
    detectionsCount: number,
    maxDetections: number
  ): string {
    if (maxDetections <= 1) return "#00C851";

    const percentage = (detectionsCount / maxDetections) * 100;

    if (percentage > 66) return "#FF4444";
    if (percentage >= 33) return "#FFBB33";

    return "#00C851";
  }

  async function openMap(
    location: GeoLocation | "NO GPS" | undefined,
    plate?: string
  ) {
    // Latitud/longitud 0 son coordenadas válidas.
    const isValidLocation = (
      candidate: GeoLocation | "NO GPS" | undefined
    ): candidate is GeoLocation =>
      !!candidate &&
      candidate !== "NO GPS" &&
      Number.isFinite(candidate.latitude) &&
      Number.isFinite(candidate.longitude) &&
      candidate.latitude >= -90 &&
      candidate.latitude <= 90 &&
      candidate.longitude >= -180 &&
      candidate.longitude <= 180;

    let target: GeoLocation | null = null;
    let label = plate || "Vehículo";

    if (isValidLocation(location)) {
      target = location;
    } else {
      // "NO GPS": abrir Maps igualmente para seleccionar y copiar
      // las coordenadas que luego se pegan con el editor (lápiz).
      // Como punto de partida se centra en la detección con GPS
      // más reciente, etiquetada como tal y no con esta matrícula:
      // no es su posición y no se guarda nada automáticamente.
      let latestTimestamp = -Infinity;

      for (const entry of plates) {
        if (
          entry.timestamp > latestTimestamp &&
          isValidLocation(entry.location)
        ) {
          latestTimestamp = entry.timestamp;
          target = entry.location;
        }
      }

      label = "Última ubicación registrada";
    }

    const scheme =
      Platform.OS === "ios"
        ? "maps:0,0?q="
        : "geo:0,0?q=";

    // Sin ninguna ubicación conocida en el historial, abrir Maps
    // sin coordenadas concretas en vez de bloquear con un aviso.
    const url = target
      ? Platform.select({
          ios: `${scheme}${label}@${target.latitude},${target.longitude}&z=21`,
          android: `${scheme}${target.latitude},${target.longitude}(${label})?z=21`,
        })
      : scheme;

    if (url) {
      Linking.openURL(url).catch(() => {
        addAlert(
          "No se pudo abrir la aplicación de mapas",
          "error"
        );
      });
    }
  }

  async function editLocationOnMap(
    entryId: string,
    currentLocation: GeoLocation | "NO GPS" | undefined
  ) {
    const location =
      currentLocation && currentLocation !== "NO GPS"
        ? (currentLocation as GeoLocation)
        : null;

    setGpsEditingId(entryId);
    setGpsEditingLocation(location);
    setGpsEditorVisible(true);
  }

  async function handleGpsSave(
    latitude: number | null,
    longitude: number | null
  ): Promise<boolean> {
    if (!gpsEditingId) return false;

    // Mismo valor que ya tenía: no se reescribe (se conserva la
    // precisión completa guardada, sin el redondeo a 6 decimales
    // del editor) y se avisa sin el toast verde de éxito.
    if (
      isUnchangedEditedCoordinates(gpsEditingLocation, latitude, longitude)
    ) {
      addAlert("No se ha cambiado el valor", "info");
      return true;
    }

    try {
      const location =
        latitude === null || longitude === null
          ? ("NO GPS" as const)
          : { latitude, longitude };

      if (isParkingOkCommand) {
        await updateParkingOkEntry(gpsEditingId, { location });
      } else {
        await updatePlate(gpsEditingId, { location });
      }

      markEditedEntry(gpsEditingId);

      addAlert(
        "Ubicación actualizada correctamente",
        "success"
      );
      return true;
    } catch (error) {
      console.error("Error:", error);

      addAlert(
        "No se pudo actualizar la ubicación",
        "error"
      );
      return false;
    }
  }

  function openDateEditor(
    entryId: string,
    currentTimestamp: number
  ) {
    // Fecha y hora en local (formatLocalDateTimeInput): mezclar la
    // fecha UTC con la hora local desplazaba el día cerca de
    // medianoche.
    setDateEditingId(entryId);
    setDateEditingOriginalTimestamp(currentTimestamp);
    setDateEditingValue(formatLocalDateTimeInput(new Date(currentTimestamp)));
    setDateEditingPlaceholder(formatLocalDateTimeInput(new Date()));
    setDateEditorVisible(true);
  }

  async function handleDateSave() {
    if (!dateEditingId || !dateEditingValue) {
      return;
    }

    const value = dateEditingValue.trim();

    const match = value.match(
      /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/
    );

    if (!match) {
      setDateEditingError(true);
      addAlert(
        "Formato de fecha inválido. Use: YYYY-MM-DD HH:mm:ss",
        "error"
      );
      return;
    }

    const [
      ,
      yearText,
      monthText,
      dayText,
      hourText,
      minuteText,
      secondText,
    ] = match;

    const year = Number(yearText);
    const month = Number(monthText);
    const day = Number(dayText);
    const hour = Number(hourText);
    const minute = Number(minuteText);
    const second = Number(secondText);

    if (hour > 23 || minute > 59 || second > 59) {
      setDateEditingError(true);
      addAlert("Hora inválida. Use HH:mm:ss", "error");
      return;
    }

    const dateObj = new Date(
      year,
      month - 1,
      day,
      hour,
      minute,
      second,
      0
    );

    if (
      dateObj.getFullYear() !== year ||
      dateObj.getMonth() !== month - 1 ||
      dateObj.getDate() !== day ||
      dateObj.getHours() !== hour ||
      dateObj.getMinutes() !== minute ||
      dateObj.getSeconds() !== second
    ) {
      setDateEditingError(true);
      addAlert("La fecha introducida no es válida", "error");
      return;
    }

    const newTimestamp = dateObj.getTime();

    // Misma fecha y hora que ya tenía (a la precisión de segundos
    // del editor): no se reescribe, así el instante exacto con sus
    // milisegundos se conserva, y se avisa sin el toast verde.
    if (
      dateEditingOriginalTimestamp !== null &&
      isUnchangedEditedTimestamp(dateEditingOriginalTimestamp, newTimestamp)
    ) {
      setDateEditingError(false);
      addAlert("No se ha cambiado el valor", "info");
      setDateEditorVisible(false);
      return;
    }

    try {
      if (isParkingOkCommand) {
        await updateParkingOkEntry(dateEditingId, {
          timestamp: newTimestamp,
        });
      } else {
        await updatePlate(dateEditingId, {
          timestamp: newTimestamp,
        });
      }

      markEditedEntry(dateEditingId);
      setDateEditingError(false);

      addAlert(
        "Fecha y hora actualizadas",
        "success"
      );

      setDateEditorVisible(false);
    } catch (error) {
      console.error(
        "Error al actualizar fecha:",
        error
      );

      addAlert(
        "Error al actualizar fecha y hora",
        "error"
      );
    }
  }

  function startEntryHighlight(entryId: string) {
    entryHighlightAnim.stopAnimation();
    setHighlightedEntryId(entryId);
    entryHighlightAnim.setValue(0);

    Animated.sequence([
      Animated.timing(entryHighlightAnim, {
        toValue: 1,
        duration: ENTRY_HIGHLIGHT_IN_DURATION,
        useNativeDriver: true,
      }),
      Animated.timing(entryHighlightAnim, {
        toValue: 0,
        duration: ENTRY_HIGHLIGHT_OUT_DURATION,
        useNativeDriver: true,
      }),
    ]).start(({ finished }) => {
      if (finished) {
        setHighlightedEntryId(null);
      }
    });
  }

  function markEditedEntry(entryId: string) {
    returnHighlightPendingRef.current = entryId;
    setHighlightOnReturnEntryId(entryId);
    startEntryHighlight(entryId);
  }

  async function updateParkingOkEntry(
    entryId: string,
    changes: Partial<Pick<ParkingOkEntry, "timestamp" | "location" | "licensePlate">>
  ): Promise<ParkingOkEntry> {
    const currentEntries = await loadParkingOkEntries();
    const entryIndex = currentEntries.findIndex(
      (entry) => entry.id === entryId
    );

    if (entryIndex < 0) {
      throw new Error("No se encontró el registro Parking OK.");
    }

    const updatedEntry = {
      ...currentEntries[entryIndex],
      ...changes,
    };

    const updatedEntries = [...currentEntries];
    updatedEntries[entryIndex] = updatedEntry;

    await saveParkingOkEntries(updatedEntries);

    setParkingOkEntries(updatedEntries);

    const normalizedPlates = new Set(
      updatedEntries.map((entry) =>
        normalizePlateCompact(entry.licensePlate)
      )
    );

    parkingOkPlatesCache = normalizedPlates;
    setParkingOkPlates(new Set(normalizedPlates));

    setSelectedPlate((current) => {
      if (!current) return current;

      return {
        ...current,
        licensePlate: updatedEntry.licensePlate,
        entries: current.entries.map((entry) =>
          entry.id === entryId
            ? {
                ...entry,
                ...updatedEntry,
                parkingLocation: "parking_ok",
              }
            : entry
        ),
      };
    });

    return updatedEntry;
  }

  function handleDetailBack() {
    // Conservar solo los comandos reconocidos.
    // Las búsquedas normales mantienen su limpieza habitual.
    if (!getHistoryCommand()) {
      updateSearchQuery("");
    }
    searchInputRef.current?.blur();
    Keyboard.dismiss();
    setSelectedPlate(null);
  }

  function handleLongPress(licensePlate: string) {
    if (Platform.OS !== "web") {
      Haptics.impactAsync(
        Haptics.ImpactFeedbackStyle.Medium
      );
    }

    setIsSelectionMode(true);

    const newSelected = new Set(
      selectedForDeletion
    );

    if (newSelected.has(licensePlate)) {
      newSelected.delete(licensePlate);
    } else {
      newSelected.add(licensePlate);
    }

    setSelectedForDeletion(newSelected);
  }

  async function copySelectedPlate() {
    const plate = selectedPlate?.licensePlate?.trim();

    if (!plate) {
      return;
    }

    suppressNextPlatePressRef.current = true;

    try {
      await Clipboard.setStringAsync(plate);
      scheduleClipboardClear(plate);

      if (Platform.OS === "android") {
        ToastAndroid.show(
          "Matrícula copiada",
          ToastAndroid.SHORT,
        );
      }
    } catch (error) {
      console.error("Error al copiar la matrícula:", error);
      showDialog({
          title: "Error",
          message: "No se pudo copiar la matrícula al portapapeles.",
        });
    }

    setTimeout(() => {
      suppressNextPlatePressRef.current = false;
    }, 800);
  }

  function startEditingPlate(
    entry: LicensePlateEntry
  ) {
    setEditingPlateId(entry.id);
    setEditingText(entry.licensePlate);
    setEditingParkingLocation(
      entry.parkingLocation || null
    );
  }

  async function updateParkingLocation(
    entryId: string,
    parkingLocation: ParkingLocation
  ) {
    try {
      await updatePlate(entryId, {
        parkingLocation,
      });
    } catch (error) {
      console.error(
        "Error al actualizar ubicación:",
        error
      );

      return false;
    }

    if (Platform.OS !== "web") {
      try {
        await Haptics.impactAsync(
          Haptics.ImpactFeedbackStyle.Light
        );
      } catch (error) {
        console.error(
          "Error al ejecutar vibración:",
          error
        );
      }
    }

    return true;
  }

  function openParkingEditor(entry: LicensePlateEntry) {
    setParkingEditingId(entry.id);
    setEditingParkingLocation(
      entry.parkingLocation || null
    );
    setParkingEditorVisible(true);
  }

  function closeParkingEditor() {
    setParkingEditorVisible(false);
    setParkingEditingId(null);
    setEditingParkingLocation(null);
  }

  // Mueve una detección normal al almacén Parking OK: alta en el
  // almacén, verificación de que quedó guardada y solo entonces
  // borrado de la detección normal. Es la única vía manual de
  // establecer Parking OK, compartida por el editor de tipo y por
  // "Editar Matrícula" (antes esta última solo ponía el tipo en la
  // detección normal y el registro no entraba en el almacén: salía
  // en /OK! por la fusión de fuentes, pero no se exportaba, no
  // marcaba verde y no se podía editar ni borrar desde /OK!).
  // Si el alta o la verificación fallan, no se borra nada; si
  // falla el borrado tras el alta, ambas copias coexisten y /OK!
  // las fusiona por matrícula+fecha, así que reintentar es seguro.
  async function promoteDetectionToParkingOk(
    originalEntry: LicensePlateEntry,
    licensePlate: string = originalEntry.licensePlate
  ): Promise<void> {
    const newParkingOkEntry = buildParkingOkEntryFromDetection(
      originalEntry,
      createOpaqueId(),
      licensePlate
    );

    await addParkingOkEntries([newParkingOkEntry]);

    const verifiedEntries = await loadParkingOkEntries();

    if (!parkingOkEntryWasSaved(verifiedEntries, newParkingOkEntry)) {
      throw new Error(
        "No se pudo verificar el guardado de PARKING OK."
      );
    }

    await deletePlate(originalEntry.id);

    const normalizedPlates = parkingOkPlateSet(verifiedEntries);
    parkingOkPlatesCache = normalizedPlates;
    setParkingOkEntries(verifiedEntries);
    setParkingOkPlates(new Set(normalizedPlates));
  }

  async function saveParkingEditor() {
    if (!parkingEditingId || !editingParkingLocation) {
      return;
    }

    if (editingParkingLocation === "parking_ok") {
      const originalEntry = plates.find(
        (entry) => entry.id === parkingEditingId
      );

      if (
        manualParkingOkPromotion(
          editingParkingLocation,
          specialOptionsEnabled,
          originalEntry?.parkingLocation
        ) === "blocked"
      ) {
        addAlert("Las opciones especiales están desactivadas", "error");
        closeParkingEditor();
        return;
      }

      try {
        if (!originalEntry) {
          addAlert("No se encontró la detección original", "error");
          return;
        }

        await promoteDetectionToParkingOk(originalEntry);

        setSelectedPlate(null);
        closeParkingEditor();
        addAlert("Agregado PARKING OK", "success");
      } catch (error) {
        console.error("Error al guardar PARKING OK:", error);
        addAlert("No se pudo guardar PARKING OK", "error");
      }

      return;
    }

    // Mismo tipo que ya tenía: no se reescribe ni se marca como
    // editado; se avisa de que no se ha cambiado el valor. Este
    // editor no tenía toast de éxito y sigue sin tenerlo cuando el
    // tipo cambia de verdad.
    const originalEntry = plates.find(
      (entry) => entry.id === parkingEditingId
    );

    if (
      originalEntry &&
      (originalEntry.parkingLocation || null) === editingParkingLocation
    ) {
      addAlert("No se ha cambiado el valor", "info");
      closeParkingEditor();
      return;
    }

    const updated = await updateParkingLocation(
      parkingEditingId,
      editingParkingLocation
    );

    if (updated) {
      markEditedEntry(parkingEditingId);
      closeParkingEditor();
    }
  }

  async function saveEditedPlate() {
    if (!editingPlateId || !editingText.trim()) {
      return;
    }

    const newPlate = editingText.trim().toUpperCase();

    if (!/^\d{4}[BCDFGHJKLMNPRSTVWXYZ]{3}$/i.test(newPlate)) {
      addAlert(
        "Formato de matrícula española inválido",
        "error"
      );
      return;
    }

    try {
      if (isParkingOkCommand) {
        const currentEntries = await loadParkingOkEntries();
        const originalEntry = currentEntries.find(
          (entry) => entry.id === editingPlateId
        );

        if (!originalEntry) {
          throw new Error("No se encontró el registro Parking OK.");
        }

        // Misma matrícula que ya tenía: no se reescribe ni se toca
        // el vínculo de domicilio, y se avisa sin el toast verde.
        if (
          normalizePlateCompact(originalEntry.licensePlate) ===
          normalizePlateCompact(newPlate)
        ) {
          setEditingPlateId(null);
          setEditingText("");
          setEditingParkingLocation(null);
          addAlert("No se ha cambiado el valor", "info");
          return;
        }

        const currentHomes = await loadHomeLocations();

        const linkedHomes = currentHomes.filter(
          (home) => home.parkingOkEntryId === editingPlateId
        );

        const normalizedNewPlate = newPlate
          .trim()
          .toUpperCase()
          .replace(/\s+/g, "");

        const homePlateConflict = currentHomes.some(
          (home) =>
            home.parkingOkEntryId !== editingPlateId &&
            normalizeHistoryPlate(home.licensePlate) === normalizedNewPlate
        );

        if (linkedHomes.length > 0 && homePlateConflict) {
          addAlert(
            "Ya existe otro domicilio asociado a esa matrícula. No se ha modificado nada.",
            "error"
          );
          return;
        }

        const updatedEntries = currentEntries.map((entry) =>
          entry.id === editingPlateId
            ? { ...entry, licensePlate: newPlate }
            : entry
        );

        const updatedHomes = currentHomes.map((home) =>
          home.parkingOkEntryId === editingPlateId
            ? { ...home, licensePlate: newPlate }
            : home
        );

        let homesWereSaved = false;

        if (linkedHomes.length > 0) {
          await saveHomeLocations(updatedHomes);
          homesWereSaved = true;
        }

        try {
          await saveParkingOkEntries(updatedEntries);
        } catch (saveError) {
          if (homesWereSaved) {
            try {
              await saveHomeLocations(currentHomes);
            } catch (rollbackError) {
              console.error(
                "No se pudo restaurar el vínculo HomeOK:",
                rollbackError
              );
            }
          }
          throw saveError;
        }

        setParkingOkEntries(updatedEntries);

        const normalizedPlates = new Set(
          updatedEntries.map((entry) =>
            normalizePlateCompact(entry.licensePlate)
          )
        );

        parkingOkPlatesCache = normalizedPlates;
        setParkingOkPlates(new Set(normalizedPlates));

        if (linkedHomes.length > 0) {
          setHomeLocations(updatedHomes);
        }

        setSelectedPlate((current) => {
          if (!current) return current;

          return {
            ...current,
            licensePlate: newPlate,
            entries: current.entries.map((entry) =>
              entry.id === editingPlateId
                ? {
                    ...entry,
                    licensePlate: newPlate,
                    parkingLocation: "parking_ok",
                  }
                : entry
            ),
          };
        });
      } else if (editingParkingLocation === "parking_ok") {
        // Establecer Parking OK desde "Editar Matrícula" mueve el
        // registro al almacén Parking OK igual que el editor de
        // tipo, con la matrícula ya editada y el GPS que tuviera
        // la detección (p. ej. duplicar, editar GPS y guardar
        // como Parking OK). Antes solo se ponía el tipo en la
        // detección normal y no entraba en el almacén.
        const originalEntry = plates.find(
          (entry) => entry.id === editingPlateId
        );

        if (
          manualParkingOkPromotion(
            editingParkingLocation,
            specialOptionsEnabled,
            originalEntry?.parkingLocation
          ) === "blocked"
        ) {
          addAlert("Las opciones especiales están desactivadas", "error");
          return;
        }

        if (!originalEntry) {
          throw new Error("No se encontró la detección original.");
        }

        await promoteDetectionToParkingOk(originalEntry, newPlate);

        setEditingPlateId(null);
        setEditingText("");
        setEditingParkingLocation(null);
        setSelectedPlate(null);

        addAlert("Agregado PARKING OK", "success");
        return;
      } else {
        // Misma matrícula y mismo tipo de estacionamiento que ya
        // tenía: no se reescribe y se avisa sin el toast verde. Si
        // cambia cualquiera de los dos, guardado como hasta ahora.
        // (Elegir Parking OK no entra aquí: promociona el registro
        // al almacén Parking OK, que sí es un cambio real.)
        const originalEntry = plates.find(
          (entry) => entry.id === editingPlateId
        );

        if (
          originalEntry &&
          normalizePlateCompact(originalEntry.licensePlate) ===
            normalizePlateCompact(newPlate) &&
          (originalEntry.parkingLocation || null) ===
            editingParkingLocation
        ) {
          setEditingPlateId(null);
          setEditingText("");
          setEditingParkingLocation(null);
          addAlert("No se ha cambiado el valor", "info");
          return;
        }

        await updatePlate(editingPlateId, {
          licensePlate: newPlate,
          parkingLocation: editingParkingLocation,
        });
      }

      markEditedEntry(editingPlateId);

      setEditingPlateId(null);
      setEditingText("");
      setEditingParkingLocation(null);

      addAlert(
        "Matrícula actualizada correctamente",
        "success"
      );
    } catch (error) {
      console.error(
        "Error al editar matrícula:",
        error
      );

      addAlert(
        "Error al editar la matrícula",
        "error"
      );
    }
  }

  async function duplicateRecord(
    plate: GroupedLicensePlate
  ) {
    try {
      if (
        !plate ||
        !plate.entries ||
        plate.entries.length === 0
      ) {
        return;
      }

      const firstEntry = plate.entries[0];

      if (isParkingOkCommand) {
        const currentEntries = await loadParkingOkEntries();
        const originalEntry = currentEntries.find(
          (entry) => entry.id === firstEntry.id
        );

        if (!originalEntry) {
          throw new Error("No se encontró el registro Parking OK que se quiere duplicar.");
        }

        const newEntry: ParkingOkEntry = {
          ...originalEntry,
          id: createOpaqueId(),
          timestamp: Date.now(),
        };

        const updatedEntries = await addParkingOkEntries([newEntry]);

        // addParkingOkEntries deduplica por matrícula+timestamp: si
        // el duplicado no entró, no se anuncia éxito ni se pinta en
        // la lista como si existiera.
        if (!updatedEntries.some((entry) => entry.id === newEntry.id)) {
          addAlert("Error al duplicar el registro", "error");
          return;
        }

        const duplicatedAsHistoryEntry: LicensePlateEntry = {
          ...newEntry,
          confidence: "high",
          parkingLocation: "parking_ok",
        };

        if (historyCommand === "OK") {
          setSelectedPlate((current) =>
            current
              ? {
                  ...current,
                  count: current.count + 1,
                  entries: [
                    duplicatedAsHistoryEntry,
                    ...current.entries,
                  ],
                }
              : current
          );

          startEntryHighlight(newEntry.id);
        }

        if (Platform.OS !== "web") {
          Haptics.notificationAsync(
            Haptics.NotificationFeedbackType.Success
          );
        }

        addAlert(
          "Registro Parking OK duplicado con éxito",
          "success"
        );

        return;
      }

      const newEntry: LicensePlateEntry = {
        id: createOpaqueId(),
        licensePlate: firstEntry.licensePlate,
        timestamp: Date.now(),
        location: firstEntry.location,
        parkingLocation: firstEntry.parkingLocation,
        confidence: firstEntry.confidence || "high",
      };

      await addPlate(newEntry);
      startEntryHighlight(newEntry.id);

      if (Platform.OS !== "web") {
        Haptics.notificationAsync(
          Haptics.NotificationFeedbackType.Success
        );
      }

      addAlert(
        "Registro duplicado con éxito",
        "success"
      );
    } catch (error) {
      console.error(
        "Error al duplicar registro:",
        error
      );

      addAlert(
        "Error al duplicar el registro",
        "error"
      );
    }
  }

  async function deleteDetection(
    entryId: string
  ) {
    showDialog({
      type: "confirm",
      title: "Eliminar Detección",
      message: "¿Estás seguro de que deseas eliminar esta detección?",
      buttons: [
        {
          text: "Cancelar",
          style: "cancel",
        },
        {
          text: "Eliminar",
          style: "destructive",
          onPress: async () => {
            try {
              if (isParkingOkCommand) {
                const currentEntries = await loadParkingOkEntries();
                const deletedEntry = currentEntries.find(
                  (entry) => entry.id === entryId
                );

                if (!deletedEntry) {
                  throw new Error("No se encontró el registro Parking OK que se quiere eliminar.");
                }

                const updatedEntries = currentEntries.filter(
                  (entry) => entry.id !== entryId
                );

                const currentHomes = await loadHomeLocations();

                const updatedHomes = currentHomes.filter(
                  (home) =>
                    !(
                      home.parkingOkEntryId === entryId &&
                      normalizeHistoryPlate(home.licensePlate) ===
                        normalizeHistoryPlate(deletedEntry.licensePlate)
                    )
                );

                const homesChanged =
                  updatedHomes.length !== currentHomes.length;

                if (homesChanged) {
                  await saveHomeLocations(updatedHomes);
                }

                try {
                  await saveParkingOkEntries(updatedEntries);
                } catch (saveError) {
                  if (homesChanged) {
                    try {
                      await saveHomeLocations(currentHomes);
                    } catch (rollbackError) {
                      console.error(
                        "No se pudo restaurar el vínculo HomeOK:",
                        rollbackError
                      );
                    }
                  }
                  throw saveError;
                }

                setSelectedPlate(null);
                await refreshParkingOkState();

                addAlert(
                  "Registro Parking OK eliminado correctamente",
                  "success"
                );

                return;
              }

              const deletedEntry = plates.find(
                (entry) => entry.id === entryId
              );

              await deletePlate(entryId);

              let parkingCleanupFailed = false;

              if (deletedEntry) {
                const normalizePlateLocal = (plate: string) =>
                  normalizePlateCompact(plate);

                const plateStillHasDetections = plates.some(
                  (entry) =>
                    entry.id !== entryId &&
                    normalizePlateLocal(entry.licensePlate) ===
                      normalizePlateLocal(deletedEntry.licensePlate)
                );

                if (!plateStillHasDetections) {
                  try {
                    await removeParkingOkEntriesForPlates([
                      deletedEntry.licensePlate,
                    ]);

                    setParkingOkPlates((current) => {
                      const updated = new Set(current);
                      updated.delete(
                        normalizePlateLocal(deletedEntry.licensePlate)
                      );
                      return updated;
                    });
                  } catch (cleanupError) {
                    console.error(
                      "Error al limpiar Parking OK:",
                      cleanupError
                    );
                    parkingCleanupFailed = true;
                  }
                }
              }

              setSelectedPlate(null);

              if (!getHistoryCommand()) {
                updateSearchQuery("");
              }

              addAlert(
                parkingCleanupFailed
                  ? "Detección eliminada, pero no se pudo limpiar su registro PARKING OK"
                  : "Detección eliminada correctamente",
                parkingCleanupFailed ? "error" : "success"
              );
            } catch (error) {
              console.error(
                "Error al eliminar detección:",
                error
              );

              addAlert(
                "Error al eliminar la detección",
                "error"
              );
            }
          },
        },
      ],
    });
  }

  async function deleteSelectedEntries() {
    if (selectedForDeletion.size === 0) {
      return;
    }

    const count =
      selectedForDeletion.size;

    showDialog({
          type: "confirm",
          title: "Eliminar Matrículas",
          message: `¿Estás seguro de que deseas eliminar ${count} matr${
        count > 1 ? "ículas" : "ícula"
      }?`,
          buttons: [
        {
          text: "Cancelar",
          style: "cancel",
        },
        {
          text: "Eliminar",
          style: "destructive",
          onPress: () => {
            const normalizeSelectedPlate = (plate: string) =>
              normalizePlateCompact(plate);

            const selectedPlates =
              new Set(
                Array.from(selectedForDeletion).map(
                  normalizeSelectedPlate
                )
              );

            const idsToDelete = plates
              .filter((entry) =>
                selectedPlates.has(
                  normalizeSelectedPlate(entry.licensePlate)
                )
              )
              .map((entry) => entry.id);

            if (idsToDelete.length === 0) {
              return;
            }

            // Ocultar inmediatamente los controles de selección,
            // pero conservar temporalmente los registros para
            // animar su borde rojo antes de eliminarlos.
            setDeletingForDeletion(
              new Set(idsToDelete)
            );
            setIsSelectionMode(false);
            setSelectedForDeletion(
              new Set()
            );

            deletionFadeAnim.stopAnimation();
            deletionFadeAnim.setValue(1);

            Animated.timing(deletionFadeAnim, {
              toValue: 0,
              duration: DELETION_FADE_DURATION,
              useNativeDriver: true,
            }).start(({ finished }) => {
              if (!finished) {
                return;
              }

              void (async () => {
                try {
                  await deleteMultiplePlates(
                    idsToDelete
                  );

                  let parkingCleanupFailed = false;

                  const deletedIds = new Set(idsToDelete);
                  const normalizePlate = (plate: string) =>
                    normalizePlateCompact(plate);

                  const platesToClean = Array.from(selectedPlates).filter(
                    (selectedPlate) =>
                      !plates.some(
                        (entry) =>
                          !deletedIds.has(entry.id) &&
                          normalizePlate(entry.licensePlate) ===
                            normalizePlate(selectedPlate)
                      )
                  );

                  if (platesToClean.length > 0) {
                    try {
                      await removeParkingOkEntriesForPlates(platesToClean);

                      setParkingOkPlates((current) => {
                        const updated = new Set(current);
                        platesToClean.forEach((plate) =>
                          updated.delete(normalizePlate(plate))
                        );
                        return updated;
                      });
                    } catch (cleanupError) {
                      console.error(
                        "Error al limpiar Parking OK tras el borrado múltiple:",
                        cleanupError
                      );
                      parkingCleanupFailed = true;
                    }
                  }

                  setDeletingForDeletion(
                    new Set()
                  );
                  if (!getHistoryCommand()) {
                    updateSearchQuery("");
                  }
                  deletionFadeAnim.setValue(1);

                  addAlert(
                    parkingCleanupFailed
                      ? `${count} matrículas eliminadas, pero no se pudo limpiar todo PARKING OK`
                      : `${count} matr${
                          count > 1
                            ? "ículas"
                            : "ícula"
                        } eliminadas correctamente`,
                    parkingCleanupFailed ? "error" : "success"
                  );
                } catch (error) {
                  console.error(
                    "Error al eliminar matrículas:",
                    error
                  );

                  // Si falla el borrado, recuperar la selección.
                  setIsSelectionMode(true);
                  setSelectedForDeletion(
                    new Set(selectedPlates)
                  );
                  setDeletingForDeletion(
                    new Set()
                  );
                  deletionFadeAnim.setValue(1);

                  addAlert(
                    "Error al eliminar las matrículas",
                    "error"
                  );
                }
              })();
            });
          },
        },
      ],
        });
  }

  async function exportCSV() {
    if (exportAbortRef.current) {
      return;
    }
    const controller = new AbortController();
    exportAbortRef.current = controller;
    setIsExporting(true);
    try {
      if (plates.length === 0) {
        addAlert(
          "No hay datos para exportar",
          "info"
        );

        return;
      }

      // Con LOPD activo la exportación va cifrada igual que en
      // Ajustes; sin contraseña maestra no se exporta en claro
      // (antes Historial exportaba siempre en claro, también con
      // LOPD activo). Sin comillas en coordenadas, como siempre en
      // Historial (la exportación de Ajustes sí las pone; no
      // homogeneizar).
      const encryptionActive = await isEncryptionEnabled();
      const masterPassword = encryptionActive
        ? await getMasterPassword()
        : null;

      if (encryptionActive && !masterPassword) {
        addAlert(
          "No se puede exportar: falta la contraseña maestra",
          "error"
        );
        return;
      }

      // En claro se añade IS_HOME (domicilio HOME sobre Parking OK,
      // misma regla que el indicador ⦿) para que OCR lo muestre;
      // cifrado LOPD queda en cinco columnas, sin revelar domicilios.
      const homePlates =
        encryptionActive && masterPassword
          ? null
          : homeParkingOkPlates(
              await loadParkingOkEntries(),
              await loadHomeLocations()
            );
      const csvContent = serializePlateCsv(plates, {
        quoteCoordinates: false,
        lugarCode: (entry) => getParkingType(entry.parkingLocation).code,
        plateTransform:
          encryptionActive && masterPassword
            ? (plate) => encryptPlate(plate, masterPassword)
            : undefined,
        isHomeCode: homePlates
          ? (entry) =>
              homePlates.has(normalizeHistoryPlate(entry.licensePlate))
                ? "SI"
                : "NO"
          : undefined,
      });
      if (controller.signal.aborted) {
        return;
      }
      const shared = await shareCsvFile(
        `matrículas_${Date.now()}.csv`,
        csvContent,
        "Exportar Matrículas",
        { signal: controller.signal }
      );
      if (shared === "unavailable") {
        addAlert(
          "La función de compartir no está disponible en este dispositivo",
          "info"
        );
        return;
      }
    } catch (error) {
      console.error(
        "Error al exportar CSV:",
        error
      );

      addAlert(
        "Error al exportar el archivo",
        "error"
      );
    } finally {
      setIsExporting(false);
      if (exportAbortRef.current === controller) {
        exportAbortRef.current = null;
      }
    }
  }

  // Renderizar contenido basado en estado
  const renderContent = () => {
    if (isLoading) {
      return (
        <ScreenContainer className="items-center justify-center">
          <Text className="text-foreground">
            Cargando historial...
          </Text>
        </ScreenContainer>
      );
    }

    // Modal para editar matrícula
    if (editingPlateId) {
      return (
        <Modal transparent animationType="fade">
          <KeyboardAvoidingView
            behavior={Platform.OS === "ios" ? "padding" : "height"}
            style={{ flex: 1 }}
          >
            <Pressable
              style={{
                flex: 1,
                backgroundColor:
                  "rgba(0, 0, 0, 0.5)",
                justifyContent: "center",
                alignItems: "center",
              }}
              onPress={() => {
                setEditingPlateId(null);
                setEditingText("");
                setEditingParkingLocation(
                  null
                );
              }}
            >
              <View
                style={{
                  width: "100%",
                  paddingHorizontal: 16,
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
              <Pressable
                style={{
                  backgroundColor:
                    colors.surface,
                  borderRadius: 16,
                  padding: 24,
                  width: "100%",
                  maxWidth: 400,
                  shadowColor: "#000",
                  shadowOffset: {
                    width: 0,
                    height: 4,
                  },
                  shadowOpacity: 0.3,
                  shadowRadius: 8,
                  elevation: 8,
                }}
                onPress={(e) =>
                  e.stopPropagation()
                }
              >
                <View className="gap-4">
                  <Text className="text-xl font-bold text-foreground">
                    Editar Matrícula
                  </Text>

                  <TextInput
                    ref={
                      editingTextInputRef
                    }
                    value={editingText}
                    onChangeText={(text) =>
                      setEditingText(
                        text.toUpperCase()
                      )
                    }
                    onFocus={() =>
                      editingTextInputRef.current?.setSelection(
                        0,
                        editingText.length
                      )
                    }
                    placeholder="Ej: 0000BBB"
                    placeholderTextColor="#999"
                    selectionColor={
                      colors.primary
                    }
                    selectionHandleColor={
                      colors.primary
                    }
                    autoCapitalize="characters"
                    style={{
                      borderWidth: 2,
                      borderColor:
                        editingText.trim() &&
                        !/^\d{4}[BCDFGHJKLMNPRSTVWXYZ]{3}$/.test(
                          editingText
                        )
                          ? "#EF4444"
                          : colors.primary,
                      borderRadius: 8,
                      padding: 12,
                      fontSize: 16,
                      fontWeight: "bold",
                      color:
                        colors.foreground,
                      backgroundColor:
                        colors.background,
                      textAlign: "center",
                      marginBottom: 16,
                    }}
                  />

                  {!isParkingOkCommand && (
                  <View className="gap-3 mb-4">
                    <Text className="text-sm text-muted">
                      Ubicación de estacionamiento
                    </Text>

                    {parkingEditorTypes.map(
                      (type) => {
                        const selected =
                          editingParkingLocation ===
                          type.id;

                        return (
                          <TouchableOpacity
                            key={type.id}
                            onPress={() =>
                              setEditingParkingLocation(
                                type.id
                              )
                            }
                            className="flex-row items-center gap-3 p-3"
                          >
                            <View
                              style={{
                                width: 24,
                                height: 24,
                                borderRadius: 12,
                                borderWidth: 2,
                                borderColor:
                                  selected
                                    ? colors.primary
                                    : colors.border,
                                alignItems:
                                  "center",
                                justifyContent:
                                  "center",
                              }}
                            >
                              {selected && (
                                <View
                                  style={{
                                    width: 12,
                                    height: 12,
                                    borderRadius: 6,
                                    backgroundColor:
                                      colors.primary,
                                  }}
                                />
                              )}
                            </View>

                            <View
                              style={{
                                width: 10,
                                height: 10,
                                borderRadius: 5,
                                backgroundColor:
                                  type.color,
                              }}
                            />

                            <Text className="text-foreground">
                              {type.label}
                            </Text>
                          </TouchableOpacity>
                        );
                      }
                    )}
                  </View>
                  )}

                  <View className="flex-row gap-3 mt-4">
                    <TouchableOpacity
                      onPress={() => {
                        setEditingPlateId(
                          null
                        );
                        setEditingText("");
                        setEditingParkingLocation(
                          null
                        );
                      }}
                      className="flex-1 p-3 rounded-lg border border-border items-center"
                    >
                      <Text className="text-foreground font-semibold">
                        Cancelar
                      </Text>
                    </TouchableOpacity>

                    <TouchableOpacity
                      onPress={
                        saveEditedPlate
                      }
                      disabled={
                        !/^\d{4}[BCDFGHJKLMNPRSTVWXYZ]{3}$/i.test(
                          editingText.trim()
                        )
                      }
                      className={`flex-1 p-3 rounded-lg items-center ${
                        !/^\d{4}[BCDFGHJKLMNPRSTVWXYZ]{3}$/i.test(
                          editingText.trim()
                        )
                          ? "bg-primary/40 opacity-50"
                          : "bg-primary"
                      }`}
                    >
                      <Text className="text-white font-semibold">
                        Guardar
                      </Text>
                    </TouchableOpacity>
                  </View>
                </View>
              </Pressable>
            </View>
          </Pressable>
          </KeyboardAvoidingView>
          <AlertsModalLayer />
        </Modal>
      );
    }

    // Vista de detalle de matrícula
    if (selectedPlate) {
      return (
        <ScreenContainer className="flex-1 p-6">
          <View className="flex-1 gap-4">
            {/* Encabezado Anclado */}
            <View className="mb-4">
              <TouchableOpacity
                onPress={handleDetailBack}
                className="mb-2"
              >
                <Text className="text-primary font-semibold">
                  ← Volver
                </Text>
              </TouchableOpacity>

              <View className="flex-row items-center justify-between gap-3">
                <View className="flex-1">
                  <TouchableOpacity
                    delayLongPress={500}
                    onLongPress={() => {
                      void copySelectedPlate();
                    }}
                    onPress={() => {
                      if (suppressNextPlatePressRef.current) {
                        suppressNextPlatePressRef.current = false;
                        return;
                      }

                      startEditingPlate(
                        selectedPlate.entries[0]
                      );
                    }}
                  >
                    <Text
                      className="text-4xl font-bold text-foreground"
                      style={{
                        fontFamily:
                          Platform.OS === "ios"
                            ? "Courier"
                            : "monospace",
                      }}
                    >
                      {
                        anonymizePlate(selectedPlate.licensePlate)
                      }
                    </Text>
                  </TouchableOpacity>

                  <Text className="text-base text-muted mt-1">
                    {selectedPlate.count}{" "}
                    {selectedPlate.count === 1
                      ? "detección"
                      : "detecciones"}
                  </Text>

</View>

                <TouchableOpacity
                  onPress={() =>
                    duplicateRecord(
                      selectedPlate
                    )
                  }
                  className="p-3 rounded-lg bg-primary/10 mr-3"
                >
                  <MaterialIcons
                    name="content-copy"
                    size={24}
                    color={colors.primary}
                  />
                </TouchableOpacity>

                <TouchableOpacity
                  onPress={() => {
                    if (
                      Platform.OS !== "web"
                    ) {
                      Haptics.impactAsync(
                        Haptics.ImpactFeedbackStyle.Light
                      );
                    }

                    pushWhenReady({
                      pathname:
                        "/plate-map",
                      params: {
                        plate:
                          selectedPlate.licensePlate,
                      },
                    }, "historial-mapa");
                  }}
                  className="p-3 rounded-lg bg-primary/10"
                >
                  <MaterialIcons
                    name="map"
                    size={24}
                    color={colors.primary}
                  />
                </TouchableOpacity>
              </View>
            </View>

            {/* Lista de detecciones */}
            <FlatList
              data={selectedPlate.entries}
              renderItem={({
                item,
                index,
              }) => {
                const date =
                  new Date(
                    item.timestamp
                  );

                const hasValidLocation =
                  typeof item.location === "object" &&
                  item.location !== null &&
                  typeof item.location.latitude === "number" &&
                  Number.isFinite(item.location.latitude) &&
                  typeof item.location.longitude === "number" &&
                  Number.isFinite(item.location.longitude);

                const locationStr =
                  typeof item.location === "object" &&
                  item.location !== null &&
                  typeof item.location.latitude === "number" &&
                  Number.isFinite(item.location.latitude) &&
                  typeof item.location.longitude === "number" &&
                  Number.isFinite(item.location.longitude)
                    ? formatCoords(item.location.latitude, item.location.longitude, 4)
                    : "NO GPS";

                const parkingType =
                  getParkingType(
                    item.parkingLocation
                  );

                return (
                  <View
                    pointerEvents="auto"
                    className="bg-surface rounded-2xl p-4 mb-3 border border-border"
                  >
                    {/* DUPLICATE HIGHLIGHT */}
                    {highlightedEntryId === item.id && (
                      <Animated.View
                        pointerEvents="none"
                        style={{
                          position: "absolute",
                          top: 0,
                          right: 0,
                          bottom: 0,
                          left: 0,
                          borderWidth: 2,
                          borderColor: colors.primary,
                          borderRadius: 16,
                          opacity: entryHighlightAnim,
                          zIndex: 10,
                        }}
                      />
                    )}

                    <View className="flex-row items-center justify-between mb-2">
                      <Text className="font-semibold text-foreground">
                        Detección #
                        {selectedPlate.entries.length -
                          index}
                      </Text>

                      <TouchableOpacity
                        onPress={() =>
                          deleteDetection(
                            item.id
                          )
                        }
                        className="bg-error p-2 rounded-full"
                      >
                        <MaterialIcons
                          name="close"
                          size={16}
                          color="white"
                        />
                      </TouchableOpacity>
                    </View>

                    <View className="gap-2">
                      <View>
                        <Text className="text-xs text-muted">
                          Fecha y hora
                        </Text>

                        <View className="flex-row items-center gap-2 mt-1">
                          <TouchableOpacity
                            onPress={() =>
                              openDateEditor(
                                item.id,
                                item.timestamp
                              )
                            }
                            className="flex-1"
                          >
                            <Text className="text-sm text-primary font-bold">
                              {date.toLocaleDateString(
                                "es-ES"
                              )}{" "}
                              {date.toLocaleTimeString(
                                "es-ES"
                              )}
                            </Text>
                          </TouchableOpacity>

                          <TouchableOpacity
                            onPress={() =>
                              openDateEditor(
                                item.id,
                                item.timestamp
                              )
                            }
                            className="p-2"
                          >
                            <MaterialIcons
                              name="edit"
                              size={18}
                              color="#0066CC"
                            />
                          </TouchableOpacity>
                        </View>
                      </View>

                      <View>
                        <Text className="text-xs text-muted">
                          Ubicación
                        </Text>

                        <View className="flex-row items-center justify-between mt-1">
                          <TouchableOpacity
                            onPress={() =>
                              openMap(
                                item.location,
                                selectedPlate.licensePlate
                              )
                            }
                            className="flex-1"
                          >
                            <View className="flex-row items-center gap-2">
                              <MaterialIcons
                                name="location-on"
                                size={16}
                                color={
                                  locationStr === "NO GPS"
                                    ? colors.error
                                    : colors.primary
                                }
                              />

                              <Text
                                className="text-sm font-bold flex-1"
                                style={{
                                  color:
                                    locationStr === "NO GPS"
                                      ? colors.error
                                      : colors.primary,
                                }}
                              >
                                {
                                  locationStr
                                }
                              </Text>
                            </View>
                          </TouchableOpacity>

                          <TouchableOpacity
                            onPress={() =>
                              editLocationOnMap(
                                item.id,
                                item.location
                              )
                            }
                            className="p-2"
                          >
                            <MaterialIcons
                              name="edit"
                              size={18}
                              color="#0066CC"
                            />
                          </TouchableOpacity>
                        </View>
                      </View>

                      {/* Ubicación de estacionamiento */}
                      <View className="gap-2 mt-2">
                        <Text className="text-xs text-muted">
                          Ubicación de estacionamiento
                        </Text>

                        <View className="flex-row items-center justify-between">
                          <View className="flex-row items-center gap-2 flex-1">
                            {item.parkingLocation ? (
                              <>
                                <View
                                  style={{
                                    width: 8,
                                    height: 8,
                                    borderRadius: 4,
                                    backgroundColor:
                                      getParkingType(
                                        item.parkingLocation
                                      ).color,
                                  }}
                                />

                                <Text className="text-sm text-foreground">
                                  {
                                    getParkingType(
                                      item.parkingLocation
                                    ).label
                                  }
                                </Text>
                              </>
                            ) : (
                              <Text
                                className="text-sm"
                                style={{
                                  color: colors.error,
                                }}
                              >
                                Sin definir
                              </Text>
                            )}
                          </View>

                          <TouchableOpacity
                            disabled={isParkingOkCommand}
                            onPress={() =>
                              openParkingEditor(item)
                            }
                            className="p-2"
                          >
                            <MaterialIcons
                              name="edit"
                              size={18}
                              color="#0066CC"
                            />
                          </TouchableOpacity>
                        </View>
                      </View>

                    </View>
                  </View>
                );
              }}
              keyExtractor={(item) => item.id}
              showsVerticalScrollIndicator={false}
              contentContainerStyle={{
                paddingBottom: 100,
              }}
            />
          </View>
        </ScreenContainer>
      );
    }

    return (
      <ScreenContainer className="flex-1 px-4 pt-4 pb-0">
        <View className="flex-1 gap-4">
          {/* Encabezado */}
          <View className="gap-2">
            <View className="flex-row items-center justify-between">
              <Text className="text-2xl font-bold text-foreground">
                Historial
              </Text>

              {isSelectionMode && (
                <TouchableOpacity
                  onPress={() => {
                    setIsSelectionMode(
                      false
                    );
                    setSelectedForDeletion(
                      new Set()
                    );
                  }}
                  className="px-3 py-1 rounded-full bg-error/10"
                >
                  <Text className="text-error text-xs font-semibold">
                    Cancelar
                  </Text>
                </TouchableOpacity>
              )}
            </View>

            {/* Barra de búsqueda con filtro de fechas */}
            <View className="flex-row gap-2 items-center">
              <View className="flex-1 relative">
                <TextInput
                  ref={searchInputRef}
                  value={searchQuery}
                  onChangeText={(text) =>
                    updateSearchQuery(text)
                  }
                  placeholder="Buscar matrícula..."
                  autoCapitalize="characters"
                  placeholderTextColor="#999"
                  selectionColor={
                    colors.primary
                  }
                  selectionHandleColor={
                    colors.primary
                  }
                  style={{
                    height: 50,
                    borderWidth: 2,
                    borderColor: isCommandMode
                      ? colors.primary
                      : searchQuery.trim() &&
                        !/^\d{4}[BCDFGHJKLMNPRSTVWXYZ]{3}$/.test(
                          searchQuery
                        )
                        ? "#EF4444"
                        : colors.border,
                    borderRadius: 8,
                    paddingLeft: 12,
                    paddingRight: 40,
                    fontSize: 16,
                    color:
                      colors.foreground,
                    backgroundColor:
                      colors.background,
                  }}
                />

                {searchQuery && (
                  <TouchableOpacity
                    onPress={() => {
                      updateSearchQuery("");
                      Keyboard.dismiss();
                    }}
                    className="absolute right-3 top-1/2 -translate-y-1/2"
                  >
                    <MaterialIcons
                      name="close"
                      size={20}
                      color={
                        colors.muted
                      }
                    />
                  </TouchableOpacity>
                )}
              </View>

              <TouchableOpacity
                onPress={() =>
                  setIsFilterModalVisible(
                    true
                  )
                }
                style={{
                  width: 50,
                  height: 50,
                  borderRadius: 8,
                  borderWidth: 2,
                  borderColor:
                    colors.border,
                  backgroundColor:
                    colors.background,
                  alignItems: "center",
                  justifyContent:
                    "center",
                }}
              >
                <Ionicons
                  name="calendar-outline"
                  size={20}
                  color={
                    isFilterActive
                      ? colors.error
                      : colors.muted
                  }
                />

                {isFilterActive && (
                  <View
                    style={{
                      position:
                        "absolute",
                      top: -6,
                      right: -6,
                      width: 14,
                      height: 14,
                      borderRadius: 7,
                      backgroundColor:
                        colors.error,
                    }}
                  />
                )}
              </TouchableOpacity>
            </View>
          </View>

          {/* Botones de acción */}
          {isSelectionMode && (
            <View className="flex-row gap-2">
              <TouchableOpacity
                onPress={
                  deleteSelectedEntries
                }
                className="flex-1 bg-error p-3 rounded-lg items-center"
              >
                <Text className="text-white font-semibold">
                  Eliminar
                </Text>
              </TouchableOpacity>
            </View>
          )}

          {/* Lista de matrículas */}
          {filteredGrouped.length === 0 ? (
            <View className="flex-1 items-center justify-center gap-4">
              <Text className="text-muted">
                {historyCommand === "ESP"
                  ? "Sin patrones especiales"
                  : "No hay matrículas registradas"}
              </Text>

              {searchQuery.trim() &&
                /^\d{4}[BCDFGHJKLMNPRSTVWXYZ]{3}$/i.test(
                  searchQuery.toUpperCase()
                ) && (
                  <TouchableOpacity
                    onPress={() => {
                      const normalizedPlate =
                        searchQuery.toUpperCase();

                      setQuickEntryPlate(
                        normalizedPlate
                      );

                      setCapturedLocation(
                        null
                      );

                      // El buscador no debe conservar el foco
                      // mientras Entrada Rápida está abierta.
                      searchInputRef.current?.blur();
                      Keyboard.dismiss();

                      setIsQuickEntryVisible(
                        true
                      );

                      getCurrentLocation()
                        .then(
                          (location) => {
                            setCapturedLocation(
                              location &&
                                location !==
                                  "NO GPS"
                                ? location
                                : null
                            );
                          }
                        )
                        .catch(
                          (error) => {
                            console.error(
                              "Error al precapturar ubicación GPS:",
                              error
                            );
                          }
                        );
                    }}
                    style={{
                      paddingHorizontal: 16,
                      paddingVertical: 10,
                      borderRadius: 8,
                      borderWidth: 2,
                      borderColor:
                        colors.primary,
                      backgroundColor:
                        colors.primary +
                        "20",
                    }}
                  >
                    <View className="flex-row items-center justify-center gap-2">
                      <Ionicons
                        name="add-circle-outline"
                        size={18}
                        color={
                          colors.primary
                        }
                      />

                      <Text
                        style={{
                          color:
                            colors.primary,
                          fontWeight:
                            "600",
                        }}
                      >
                        Registrar{" "}
                        {searchQuery.toUpperCase()}
                      </Text>
                    </View>
                  </TouchableOpacity>
                )}
            </View>
          ) : (
            <View className="flex-1 relative">
            <FlatList
              ref={historyScrollbar.listRef}
              onScroll={historyScrollbar.onScroll}
              onLayout={historyScrollbar.onLayout}
              onContentSizeChange={
                historyScrollbar.onContentSizeChange
              }
              scrollEventThrottle={16}
              // Precarga al saltar con la barra: cada lote llena
              // la pantalla y su entorno de una vez (antes el
              // lote por defecto dejaba huecos cargando al llegar
              // abajo) y la ventana de renderizado no mantiene
              // filas a muchas pantallas de distancia. Sin
              // getItemLayout: la altura de fila varia (motivo
              // /ESP!, escala de fuente) y un alto fijo falso
              // provocaria saltos.
              initialNumToRender={16}
              maxToRenderPerBatch={16}
              windowSize={7}
              updateCellsBatchingPeriod={16}
              removeClippedSubviews
              data={filteredGrouped}
              renderItem={({
                item,
              }) => {
                const lastDate =
                  new Date(
                    item.lastSeen
                  );

                const dateStr =
                  lastDate.toLocaleDateString(
                    "es-ES"
                  );

                const timeStr =
                  lastDate.toLocaleTimeString(
                    "es-ES",
                    {
                      hour: "2-digit",
                      minute: "2-digit",
                    }
                  );

                const parkingType =
                  getParkingType(
                    item.parkingLocation
                  );

                const recidivismColor =
                  getRecidivismColor(
                    item.count,
                    maxDetections
                  );

                const normalizedItemPlate = item.licensePlate
                  .trim()
                  .toUpperCase()
                  .replace(/\s+/g, "");

                const hasParkingOk =
                  parkingOkPlates.has(normalizedItemPlate);

                // ⦾ solo Parking OK; ⦿ solo con domicilio (HOME).
                const parkingOkMark = parkingOkIndicator(
                  hasParkingOk,
                  homeParkingOkPlateSet.has(normalizedItemPlate)
                );

                const parkingOkColor =
                  getParkingType("parking_ok").color;

                const isSelectedForDeletion =
                  selectedForDeletion.has(
                    item.licensePlate
                  );

                const isDeleting =
                  item.entries.some((entry) =>
                    deletingForDeletion.has(entry.id)
                  );

                return (
                  <TouchableOpacity
                    onPress={() =>
                      setSelectedPlate(
                        item
                      )
                    }
                    onLongPress={() => {
                      if (!isParkingOkCommand) {
                        handleLongPress(item.licensePlate);
                      }
                    }}
                    className={`flex-row items-center justify-between p-4 rounded-lg mb-2 border ${
                      isSelectedForDeletion
                        ? "bg-error/10"
                        : "bg-surface"
                    }`}
                    style={{
                      borderColor:
                        isSelectedForDeletion && !isDeleting
                          ? colors.error
                          : colors.border,
                    }}
                  >
                    {item.entries.some((entry) => entry.id === highlightedEntryId) && (
                      <Animated.View
                        pointerEvents="none"
                        style={{
                          position: "absolute",
                          top: 0,
                          right: 0,
                          bottom: 0,
                          left: 0,
                          borderWidth: 2,
                          borderColor: colors.primary,
                          borderRadius: 8,
                          opacity: entryHighlightAnim,
                          zIndex: 20,
                          elevation: 2,
                        }}
                      />
                    )}

                    {isDeleting && (
                      <Animated.View
                        pointerEvents="none"
                        style={{
                          position: "absolute",
                          top: 0,
                          right: 0,
                          bottom: 0,
                          left: 0,
                          borderWidth: 2,
                          borderColor: colors.error,
                          borderRadius: 8,
                          opacity: deletionFadeAnim,
                          zIndex: 19,
                          elevation: 2,
                        }}
                      />
                    )}

                    <View className="flex-row items-center flex-1 gap-2">
                      <View
                        style={{
                          width: 10,
                          height: 10,
                          borderRadius: 5,
                          backgroundColor:
                            recidivismColor,
                        }}
                      />

                      <View className="flex-1">
                        <Text
                          className="text-lg font-bold text-foreground"
                          style={{
                            fontFamily:
                              Platform.OS ===
                              "ios"
                                ? "Courier"
                                : "monospace",
                          }}
                        >
                          {
                            anonymizePlate(item.licensePlate)
                          }
                        </Text>

                        <View className="flex-row items-center justify-between mt-1">
                          <Text className="text-sm text-muted">
                            {item.count}{" "}
                            {item.count === 1
                              ? "detección"
                              : "detecciones"} •{" "}
                            {dateStr}{" "}
                            {timeStr}
                            {parkingOkMark && (
                              <Text
                                style={{
                                  color: parkingOkColor,
                                  fontWeight: "700",
                                }}
                              >
                                {" "}
                                {parkingOkMark}
                              </Text>
                            )}
                          </Text>
                        </View>

                        {/* /ESP!: motivo por el que la matrícula
                            sale como especial. */}
                        {specialPlateReasons.get(
                          item.licensePlate
                        ) && (
                          <Text
                            className="text-sm mt-1"
                            style={{ color: colors.primary }}
                          >
                            {specialPlateReasons.get(
                              item.licensePlate
                            )}
                          </Text>
                        )}
                      </View>
                    </View>

                    <View className="items-end ml-2">
                      <Text
                        style={{
                          color:
                            parkingType.color,
                          fontWeight:
                            "600",
                          fontSize: 12,
                        }}
                      >
                        {
                          parkingType.label
                        }
                      </Text>

                      {selectedForDeletion.has(
                        item.licensePlate
                      ) && (
                        <MaterialIcons
                          name="check"
                          size={20}
                          color="#EF4444"
                        />
                      )}
                    </View>
                  </TouchableOpacity>
                );
              }}
              keyExtractor={(item) =>
                item.licensePlate
              }
              showsVerticalScrollIndicator={
                false
              }
              contentContainerStyle={{
                // Carril reservado a la derecha para la barra de
                // scroll arrastrable, sin tapar el tipo de
                // estacionamiento ni el indicador ⦾/⦿. El listado
                // llega hasta el tabBar (sin franja de fondo) y
                // solo deja un respiro tras la ultima tarjeta.
                paddingRight: 16,
                paddingBottom: 8,
              }}
            />
            {historyScrollbar.scrollbar}
            </View>
          )}
        </View>
      </ScreenContainer>
    );
  };

  // Renderizar con fragmento para siempre incluir
  // GPSEditorModal y AlertsOverlay en nivel superior
  return (
    <>
      {renderContent()}

      <ExportProgressOverlay
        visible={isExporting}
        onCancel={() => exportAbortRef.current?.abort()}
      />

      {/* GPS Editor Modal */}
      <GPSEditorModal
        visible={gpsEditorVisible}
        currentLatitude={gpsEditingLocation?.latitude ?? null}
        currentLongitude={gpsEditingLocation?.longitude ?? null}
        onClose={() => {
          setGpsEditorVisible(false);
          setGpsEditingId(null);
          setGpsEditingLocation(null);
        }}
        onSave={handleGpsSave}
      />

      {/* Modal de Edición de Ubicación de estacionamiento */}
      <Modal
        visible={parkingEditorVisible}
        transparent
        animationType="slide"
        onRequestClose={closeParkingEditor}
      >
        <View className="flex-1 bg-black/50 justify-end">
          <Animated.View
            style={{
              backgroundColor: colors.background,
              borderTopLeftRadius: 20,
              borderTopRightRadius: 20,
              padding: 20,
              paddingBottom: Math.max(20, insets.bottom + 12),
              transform: [{ translateY: offsetAnim }],
            }}
          >
            <Text className="text-lg font-bold text-foreground mb-4">
              Ubicación de estacionamiento
            </Text>

            <View className="gap-3">
              {parkingEditorTypes.map((type) => {
                const selected =
                  editingParkingLocation === type.id;

                return (
                  <TouchableOpacity
                    key={type.id}
                    onPress={() =>
                      setEditingParkingLocation(type.id)
                    }
                    className="flex-row items-center gap-3 p-3"
                  >
                    <View
                      style={{
                        width: 24,
                        height: 24,
                        borderRadius: 12,
                        borderWidth: 2,
                        borderColor: selected
                          ? colors.primary
                          : colors.border,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      {selected && (
                        <View
                          style={{
                            width: 12,
                            height: 12,
                            borderRadius: 6,
                            backgroundColor: colors.primary,
                          }}
                        />
                      )}
                    </View>

                    <View
                      style={{
                        width: 10,
                        height: 10,
                        borderRadius: 5,
                        backgroundColor: type.color,
                      }}
                    />

                    <Text className="text-foreground">
                      {type.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            <View className="flex-row gap-2 mt-4">
              <TouchableOpacity
                onPress={closeParkingEditor}
                className="flex-1 p-3 rounded-lg bg-muted/20"
              >
                <Text className="text-muted font-semibold text-center">
                  Cancelar
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                onPress={saveParkingEditor}
                disabled={!editingParkingLocation}
                className="flex-1 p-3 rounded-lg bg-primary"
                style={{
                  opacity: editingParkingLocation ? 1 : 0.5,
                }}
              >
                <Text className="text-white font-semibold text-center">
                  Guardar
                </Text>
              </TouchableOpacity>
            </View>
          </Animated.View>
        </View>
        <AlertsModalLayer />
      </Modal>

      {/* Modal de Filtro de Fechas */}
      <Modal
        visible={isFilterModalVisible}
        transparent
        animationType="slide"
        onRequestClose={() =>
          setIsFilterModalVisible(false)
        }
      >
        <View className="flex-1 bg-black/50">
          <View
            style={{
              position: "absolute",
              bottom: 0,
              left: 0,
              right: 0,
              backgroundColor:
                colors.background,
              borderTopLeftRadius: 20,
              borderTopRightRadius: 20,
              padding: 24,
              paddingBottom: Math.max(
                32,
                insets.bottom + 16
              ),
            }}
          >
            <Text className="text-xl font-bold text-foreground mb-6">
              Filtrar por fecha
            </Text>

            {/* Fecha Inicio */}
            <View className="mb-6">
              <Text className="text-sm font-semibold text-muted mb-2">
                Fecha Inicio
              </Text>

              <TouchableOpacity
                onPress={() =>
                  setShowStartDatePicker(
                    true
                  )
                }
                style={{
                  borderWidth: 2,
                  borderColor:
                    colors.border,
                  borderRadius: 8,
                  padding: 12,
                  backgroundColor:
                    colors.surface,
                }}
              >
                <Text className="text-foreground font-semibold">
                  {filterStartDate
                    ? filterStartDate.toLocaleDateString(
                        "es-ES"
                      )
                    : "Seleccionar fecha"}
                </Text>
              </TouchableOpacity>

              {showStartDatePicker && (
                <DateTimePicker
                  value={
                    filterStartDate ||
                    new Date()
                  }
                  mode="date"
                  display="default"
                  onChange={(
                    event: any,
                    date?: Date
                  ) => {
                    setShowStartDatePicker(
                      false
                    );

                    if (date) {
                      const selectedStart = new Date(
                        date.getFullYear(),
                        date.getMonth(),
                        date.getDate()
                      );

                      let selectedEnd = filterEndDate
                        ? new Date(
                            filterEndDate.getFullYear(),
                            filterEndDate.getMonth(),
                            filterEndDate.getDate()
                          )
                        : selectedStart;

                      if (selectedStart > selectedEnd) {
                        selectedEnd = selectedStart;
                      }

                      setFilterStartDate(selectedStart);
                      setFilterEndDate(selectedEnd);

                      saveHistoryDateFilter(selectedStart, selectedEnd).catch((error) =>
                        console.error(
                          "Error al guardar el filtro de fechas:",
                          error
                        )
                      );
                    }
                  }}
                />
              )}
            </View>

            {/* Fecha Fin */}
            <View className="mb-6">
              <Text className="text-sm font-semibold text-muted mb-2">
                Fecha Fin
              </Text>

              <TouchableOpacity
                onPress={() =>
                  setShowEndDatePicker(
                    true
                  )
                }
                style={{
                  borderWidth: 2,
                  borderColor:
                    colors.border,
                  borderRadius: 8,
                  padding: 12,
                  backgroundColor:
                    colors.surface,
                }}
              >
                <Text className="text-foreground font-semibold">
                  {filterEndDate
                    ? filterEndDate.toLocaleDateString(
                        "es-ES"
                      )
                    : "Seleccionar fecha"}
                </Text>
              </TouchableOpacity>

              {showEndDatePicker && (
                <DateTimePicker
                  value={
                    filterEndDate ||
                    new Date()
                  }
                  mode="date"
                  display="default"
                  onChange={(
                    event: any,
                    date?: Date
                  ) => {
                    setShowEndDatePicker(
                      false
                    );

                    if (date) {
                      const selectedEnd = new Date(
                        date.getFullYear(),
                        date.getMonth(),
                        date.getDate()
                      );

                      let selectedStart = filterStartDate
                        ? new Date(
                            filterStartDate.getFullYear(),
                            filterStartDate.getMonth(),
                            filterStartDate.getDate()
                          )
                        : selectedEnd;

                      if (selectedEnd < selectedStart) {
                        selectedStart = selectedEnd;
                      }

                      setFilterStartDate(selectedStart);
                      setFilterEndDate(selectedEnd);

                      saveHistoryDateFilter(selectedStart, selectedEnd).catch((error) =>
                        console.error(
                          "Error al guardar el filtro de fechas:",
                          error
                        )
                      );
                    }
                  }}
                />
              )}
            </View>

            {/* Botones de acción */}
            <View className="flex-row gap-3">
              <TouchableOpacity
                onPress={async () => {
                  setFilterStartDate(null);
                  setFilterEndDate(null);

                  try {
                    await clearHistoryDateFilter();
                  } catch (error) {
                    console.error(
                      "Error al limpiar el filtro de fechas:",
                      error
                    );
                  }

                  setIsFilterModalVisible(
                    false
                  );
                }}
                style={{
                  flex: 1,
                  borderWidth: 2,
                  borderColor:
                    colors.border,
                  borderRadius: 8,
                  padding: 12,
                  alignItems:
                    "center",
                  backgroundColor:
                    colors.surface,
                }}
              >
                <Text className="text-foreground font-semibold">
                  Limpiar
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                onPress={() =>
                  setIsFilterModalVisible(
                    false
                  )
                }
                style={{
                  flex: 1,
                  backgroundColor:
                    colors.primary,
                  borderRadius: 8,
                  padding: 12,
                  alignItems:
                    "center",
                }}
              >
                <Text className="text-white font-semibold">
                  Aplicar
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
        <AlertsModalLayer />
      </Modal>

      {/* Modal de Edición de Fecha */}
      <Modal
        visible={dateEditorVisible}
        transparent
        animationType="fade"
        onRequestClose={() =>
          setDateEditorVisible(false)
        }
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : "height"}
          style={{ flex: 1 }}
        >
          <View className="flex-1 bg-black/50 justify-center items-center p-4">
            <View className="bg-surface rounded-2xl p-6 w-full max-w-sm gap-4">
            <Text className="text-lg font-bold text-foreground">
              Editar fecha y hora
            </Text>

            <Text className="text-xs text-muted">
              Formato: YYYY-MM-DD HH:mm:ss
            </Text>

            <TextInput
              ref={dateInputRef}
              value={dateEditingValue}
              onChangeText={(text) => {
                const sanitized = text
                  .replace(/[^0-9:\- ]/g, "")
                  .slice(0, 19);

                setDateEditingValue(sanitized);

                const valid =
                  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(
                    sanitized
                  );

                setDateEditingError(
                  sanitized.length > 0 && !valid
                );
              }}
              placeholder={dateEditingPlaceholder}
              placeholderTextColor={
                colors.muted
              }
              selectionColor={
                colors.primary
              }
              selectionHandleColor={
                colors.primary
              }
              style={{
                borderWidth: 1,
                borderColor: dateEditingError
                  ? colors.error
                  : colors.border,
                borderRadius: 8,
                paddingHorizontal: 12,
                paddingVertical: 10,
                fontSize: 14,
                color:
                  colors.foreground,
                backgroundColor:
                  colors.background,
              }}
            />

            <View className="flex-row gap-2 mt-4">
              <TouchableOpacity
                onPress={() =>
                  setDateEditorVisible(
                    false
                  )
                }
                className="flex-1 p-3 rounded-lg bg-muted/20"
              >
                <Text className="text-muted font-semibold text-center">
                  Cancelar
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                onPress={handleDateSave}
                className="flex-1 p-3 rounded-lg bg-primary"
              >
                <Text className="text-white font-semibold text-center">
                  Guardar
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </KeyboardAvoidingView>
      <AlertsModalLayer />
    </Modal>

      {/* Modal de Entrada Rápida */}
      <QuickEntryModal
        visible={
          isQuickEntryVisible
        }
        initialPlate={
          quickEntryPlate
        }
        /* existingPlates={plates.map((p) => p.licensePlate)} */
        isLoading={
          quickEntryLoading
        }
        onClose={() => {
          setIsQuickEntryVisible(false);
          setQuickEntryPlate("");
          setCapturedLocation(null);
        }}
        onSubmit={async (
          licensePlate: string,
          parkingLocation: ParkingLocation
        ) => {
          if (
            quickEntryProcessingRef.current
          ) {
            return;
          }

          quickEntryProcessingRef.current =
            true;

          setQuickEntryLoading(true);

          try {
            // Usar primero la ubicación que se ha ido capturando
            // mientras el usuario rellenaba la matrícula.
            let finalLocation:
              | GeoLocation
              | "NO GPS" =
              capturedLocation ||
              "NO GPS";

            // Solo si no tenemos ninguna ubicación capturada,
            // hacer un último intento de obtener GPS.
            if (
              finalLocation ===
              "NO GPS"
            ) {
              try {
                const currentLocation =
                  await getCurrentLocation();

                if (
                  currentLocation &&
                  currentLocation !==
                    "NO GPS"
                ) {
                  finalLocation =
                    currentLocation;
                }
              } catch (
                locationError
              ) {
                console.error(
                  "Error en el último intento de obtener GPS:",
                  locationError
                );
              }
            }

            const newEntry:
              LicensePlateEntry =
              {
                id: createOpaqueId(),

                licensePlate:
                  licensePlate.toUpperCase(),

                timestamp:
                  Date.now(),

                location:
                  finalLocation,

                parkingLocation,

                confidence:
                  "high",
              };

            await addPlate(
              newEntry
            );

            startEntryHighlight(newEntry.id);

            if (
              Platform.OS !==
              "web"
            ) {
              Haptics.notificationAsync(
                Haptics.NotificationFeedbackType.Success
              );
            }

            addAlert(
              `Matrícula ${anonymizePlate(licensePlate.toUpperCase())} registrada con éxito`,
              "success"
            );

            searchInputRef.current?.blur();
            Keyboard.dismiss();

            setIsQuickEntryVisible(
              false
            );

            setQuickEntryPlate("");
            setCapturedLocation(
              null
            );
            if (!getHistoryCommand()) {
              updateSearchQuery("");
            }
          } catch (error) {
            console.error(
              "Error al registrar matrícula:",
              error
            );

            addAlert(
              "Error al registrar la matrícula",
              "error"
            );
          } finally {
            quickEntryProcessingRef.current =
              false;

            setQuickEntryLoading(
              false
            );
          }
        }}
      />

      {/* Alertas - Siempre renderizadas en nivel superior */}
    </>
  );
}
