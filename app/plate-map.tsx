import Constants from "expo-constants";
import { useCallback, useRef, useState, useMemo, useEffect } from "react";
import * as Haptics from "expo-haptics";
import {
  useRouter,
  useLocalSearchParams,
  useNavigationContainerRef,
} from "expo-router";
import {
  isNavigationReady,
  runWhenNavigationReady,
} from "@/lib/navigation-guard";
import {
  AppState,
  type AppStateStatus,
  Platform,
  Keyboard,
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
  ScrollView,
  Linking,
  FlatList,
} from "react-native";
import { MaterialIcons } from "@expo/vector-icons";
import { WebView } from "react-native-webview";
import * as Location from "expo-location";
import { useFocusEffect } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useColors } from "@/hooks/use-colors";
import {
  formatCoords,
  isUnchangedEditedCoordinates,
} from "@/lib/format";
import { loadExclusionZonesConfig } from "@/lib/exclusion-zone-storage";
import {
  loadHistoryDateFilterRaw,
  loadMapPreferences as loadStoredMapPreferences,
  loadSpecialOptionsVisible,
  saveMapClusteringEnabled,
  saveMapDarkMode,
} from "@/lib/preferences-storage";
import {
  SPANISH_PLATE_REGEX,
  normalizePlateCompact,
} from "@/lib/license-plate";
import { GPSEditorModal } from "@/components/gps-editor-modal";
import { mapPayloadSignature } from "@/lib/map-payload-signature";
import { usePlateAnonymization } from "@/lib/plate-anonymization-context";
import {
  loadParkingOkEntries,
  saveParkingOkEntries,
  type ParkingOkEntry,
} from "@/lib/parking-ok-storage";
import {
  loadHomeLocations,
  toggleHomeLocation,
  type HomeLocation,
} from "@/lib/home-location-storage";
import { useAlertActions } from "@/hooks/use-alerts";
import { useAppDialogActions } from "@/hooks/use-app-dialog";
import { usePlates } from "@/lib/plate-context";
import {
  combineParkingOkHistoryEntries,
  filterEntriesByHistoryCommand,
  filterParkingOkEntriesByHistoryCommand,
  getHistoryCommand,
  getHistorySearchQuery,
  isValidGpsLocation,
  normalizeHistoryPlate,
} from "@/lib/history-command-filter";
import type { LicensePlateEntry, GeoLocation } from "@/types/license-plate";
import type { ExclusionZonesConfig } from "@/types/exclusion-zone";
import { isInAnyExclusionZone } from "@/types/exclusion-zone";
import {
  PARKING_TYPE_LIST,
  getParkingType,
} from "@/constants/parking-types";

type MapLicensePlateEntry = LicensePlateEntry & {
  isHome?: boolean;
  displayLicensePlate?: string;
};

const cartoApiKey = Constants.expoConfig?.extra?.cartoApiKey || "";


// Tipos que pueden aparecer como marcador, en orden fijo. Al WebView
// solo viaja el índice numérico de cada marcador (payload compacto);
// los colores proceden de constants/parking-types.ts. Parking OK no
// forma parte del mapa general, pero sí de la vista de matrícula.
const MAP_MARKER_TYPES = [
  ...PARKING_TYPE_LIST.filter((type) => type.showInGeneralMap),
  getParkingType("parking_ok"),
];

const MAP_MARKER_TYPE_INDEX: Record<string, number> = Object.fromEntries(
  MAP_MARKER_TYPES.map((type, index) => [type.id, index])
);

const MAP_MARKER_TYPES_JSON = JSON.stringify(
  MAP_MARKER_TYPES.map((type) => ({ color: type.color }))
);

// HTML del mapa con Leaflet y MarkerCluster
const MAP_HTML = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Mapa de detecciones</title>
  <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
  <link rel="stylesheet" href="https://unpkg.com/leaflet.markercluster@1.4.1/dist/MarkerCluster.css" />
  <link rel="stylesheet" href="https://unpkg.com/leaflet.markercluster@1.4.1/dist/MarkerCluster.Default.css" />
  <style>
    * {
      margin: 0;
      padding: 0;
      box-sizing: border-box;
    }

    html,
    body {
      width: 100%;
      height: 100%;
      background-color: #000;
    }

    #map {
      position: absolute;
      top: 0;
      bottom: 0;
      left: 0;
      right: 0;
      width: 100%;
      height: 100%;
    }
    /* Halo animado de la posición GPS actual. */
    .gps-current-location-halo {
      transform-box: fill-box;
      transform-origin: center;
      animation: gps-current-location-pulse 1.8s ease-out infinite;
    }

    /* Sin foco o en segundo plano el halo deja de animarse: una
       animacion infinita sobre la superficie del WebView mantiene
       la GPU despierta aunque el mapa no se este mirando. */
    .gps-halo-paused .gps-current-location-halo {
      animation-play-state: paused;
    }

    @keyframes gps-current-location-pulse {
      0% {
        transform: scale(0.45);
        opacity: 0.48;
      }
      100% {
        transform: scale(2.0);
        opacity: 0;
      }
    }

  </style>
</head>
<body>
  <div id="map"></div>

  <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
  <script src="https://unpkg.com/leaflet.markercluster@1.4.1/dist/leaflet.markercluster.js"></script>

  <script>
    const markerTypeConfig = ${MAP_MARKER_TYPES_JSON};

    window.onerror = function(msg, url, lineNo, columnNo, error) {
      if (window.ReactNativeWebView) {
        window.ReactNativeWebView.postMessage(JSON.stringify({
          type: 'error',
          message: msg,
          url: url,
          lineNo: lineNo,
          columnNo: columnNo
        }));
      }

      return false;
    };

    try {
      // Inicializar mapa con vista global
      const map = L.map('map', {
        center: [20, 0],
        zoom: 2,
        attributionControl: true,
        zoomControl: true
      });

      // CartoDB claro/oscuro
      const lightTileUrl =
        'https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}.png?key=${cartoApiKey}';

      const darkTileUrl =
        'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png?key=${cartoApiKey}';

      let isMapDarkMode = false;

      const tileLayer = L.tileLayer(
        lightTileUrl,
        {
          attribution: '&copy; OpenStreetMap &copy; CartoDB',
          maxZoom: 19,
          // Sin teselas retina y con una sola fila de margen:
          // menos pixeles y memoria GPU por tesela retenida. Las
          // teselas se ven algo menos nitidas, nada mas cambia.
          detectRetina: false,
          keepBuffer: 1
        }
      );

      tileLayer.on('tileerror', function() {
        window.ReactNativeWebView.postMessage(JSON.stringify({
          type: 'map-network-error'
        }));
      });

      tileLayer.addTo(map);

      // Crear grupo de clustering
      const markerClusterGroup = L.markerClusterGroup({
        maxClusterRadius: 80,
        chunkedLoading: true,
        // Antes 100/50: un tercio del tiempo de carga era espera
        // entre chunks. 200/10 termina antes y sigue cediendo el
        // hilo entre chunks para no bloquear el WebView.
        chunkInterval: 200,
        chunkDelay: 10,
        // map-loaded solo cuando el último chunk está pintado, no
        // al encolar addLayers: es lo que apaga el overlay de carga.
        chunkProgress: function(processed, total) {
          if (total > 0 && processed >= total) {
            window.ReactNativeWebView.postMessage(
              JSON.stringify({ type: 'map-loaded' })
            );
          }
        },

        iconCreateFunction: function(cluster) {
          const count = cluster.getChildCount();

          let color = '#83b867';

          if (count > 10) {
            color = '#f59a71';
          }

          if (count > 20) {
            color = '#e6575c';
          }

          if (count > 5 && count <= 10) {
            color = '#ffe373';
          }

          return L.divIcon({
            html:
              '<div style="background-color:' +
              color +
              '; border-radius: 50%; width: 40px; height: 40px; display: flex; align-items: center; justify-content: center; color: white; font-weight: bold; font-size: 14px;">' +
              count +
              '</div>',

            iconSize: [40, 40],
            className: 'marker-cluster'
          });
        }
      });

      map.addLayer(markerClusterGroup);

      // Grupo para mostrar los marcadores sin clustering.
      const plainMarkerGroup = L.featureGroup();

      // Estado actual dentro del WebView.
      let isClusteringEnabled = true;
      let currentMarkers = [];

      // Alternar clustering sin recargar el mapa.
      window.setMapClustering = function(enabled) {
        const center = map.getCenter();
        const zoom = map.getZoom();

        isClusteringEnabled = !!enabled;

        markerClusterGroup.clearLayers();
        plainMarkerGroup.clearLayers();

        if (map.hasLayer(markerClusterGroup)) {
          map.removeLayer(markerClusterGroup);
        }

        if (map.hasLayer(plainMarkerGroup)) {
          map.removeLayer(plainMarkerGroup);
        }

        if (isClusteringEnabled) {
          markerClusterGroup.addLayers(currentMarkers);
          map.addLayer(markerClusterGroup);
          if (currentMarkers.length === 0) {
            window.ReactNativeWebView.postMessage(
              JSON.stringify({ type: 'map-loaded' })
            );
          }
        } else {
          currentMarkers.forEach(function(marker) {
            plainMarkerGroup.addLayer(marker);
          });
          map.addLayer(plainMarkerGroup);
          window.ReactNativeWebView.postMessage(
            JSON.stringify({ type: 'map-loaded' })
          );
        }

        // Mantener exactamente centro y zoom.
        map.setView(center, zoom, {
          animate: false
        });
      };

      // Alternar mapa claro/oscuro sin recargar el mapa.
      window.setMapTheme = function(darkMode) {
        const center = map.getCenter();
        const zoom = map.getZoom();

        isMapDarkMode = !!darkMode;

        tileLayer.setUrl(
          isMapDarkMode ? darkTileUrl : lightTileUrl
        );

        // Adaptar el borde de los domicilios al tema actual.
        currentMarkers.forEach(function(marker) {
          if (marker.options.isHome === true) {
            marker.setStyle({
              color: isMapDarkMode ? "#FFFFFF" : "#000000"
            });
          }
        });

        // Mantener exactamente centro y zoom.
        map.setView(center, zoom, {
          animate: false
        });
      };

      // Capa exclusiva para la posición GPS actual.
      // Se mantiene por encima de marcadores, agrupaciones y zonas.
      const currentLocationPane =
        map.createPane("currentLocationPane");

      currentLocationPane.style.zIndex = "1000";
      currentLocationPane.style.pointerEvents = "none";

      let currentLocationCoordinates = null;
      let currentLocationLayers = [];

      let currentLocationHalo = null;
      let currentLocationWhiteBorder = null;
      let currentLocationBlueDot = null;

      function drawCurrentLocationMarker() {
        if (!currentLocationCoordinates) {
          currentLocationLayers.forEach(function(layer) {
            map.removeLayer(layer);
          });

          currentLocationLayers = [];
          currentLocationHalo = null;
          currentLocationWhiteBorder = null;
          currentLocationBlueDot = null;
          return;
        }

        // Los tamaños siguen adaptándose al zoom sin alterar
        // los radios de los marcadores de matrículas.
        const markerRadius =
          getMarkerRadiusForZoom(map.getZoom());

        // Halo ampliado y centro azul ligeramente más grueso.
        // El diámetro del centro aumenta 1,25 px.
        const haloRadius = markerRadius * 1.35;
        const whiteRadius = Math.max(1.5, markerRadius * 0.87);
        const blueRadius = Math.max(1.2, markerRadius * 0.51) + 0.625;

        if (!currentLocationHalo) {
          currentLocationHalo = L.circleMarker(
            currentLocationCoordinates,
            {
              pane: "currentLocationPane",
              radius: haloRadius,
              stroke: false,
              fillColor: "#4285F4",
              fillOpacity: 0.36,
              className: "gps-current-location-halo",
              interactive: false
            }
          );

          currentLocationWhiteBorder = L.circleMarker(
            currentLocationCoordinates,
            {
              pane: "currentLocationPane",
              radius: whiteRadius,
              color: "#FFFFFF",
              weight: 1.25,
              opacity: 1,
              fillColor: "#FFFFFF",
              fillOpacity: 1,
              interactive: false
            }
          );

          currentLocationBlueDot = L.circleMarker(
            currentLocationCoordinates,
            {
              pane: "currentLocationPane",
              radius: blueRadius,
              stroke: false,
              fillColor: "#4285F4",
              fillOpacity: 1,
              interactive: false
            }
          );

          currentLocationLayers = [
            currentLocationHalo,
            currentLocationWhiteBorder,
            currentLocationBlueDot
          ];

          currentLocationLayers.forEach(function(layer) {
            layer.addTo(map);
          });

          return;
        }

        // Actualizar las capas existentes evita reiniciar
        // la animación cuando llega una nueva lectura GPS.
        currentLocationHalo.setLatLng(currentLocationCoordinates);
        currentLocationHalo.setRadius(haloRadius);

        currentLocationWhiteBorder.setLatLng(currentLocationCoordinates);
        currentLocationWhiteBorder.setRadius(whiteRadius);

        currentLocationBlueDot.setLatLng(currentLocationCoordinates);
        currentLocationBlueDot.setRadius(blueRadius);
      }

      window.setCurrentLocation = function(location) {
        if (
          !location ||
          !Number.isFinite(location.latitude) ||
          !Number.isFinite(location.longitude) ||
          location.latitude < -90 ||
          location.latitude > 90 ||
          location.longitude < -180 ||
          location.longitude > 180
        ) {
          currentLocationCoordinates = null;
          drawCurrentLocationMarker();
          return;
        }

        currentLocationCoordinates = [
          location.latitude,
          location.longitude
        ];

        drawCurrentLocationMarker();
      };

      window.setGpsHaloPaused = function(paused) {
        document.documentElement.classList.toggle(
          'gps-halo-paused',
          !!paused
        );
      };

      document.addEventListener('visibilitychange', function() {
        window.setGpsHaloPaused(document.hidden);
      });

      // Renderer canvas unico para marcadores y zonas: con miles de
      // circleMarker el SVG crea un nodo DOM por punto y el mapa se
      // arrastra; en canvas es un solo lienzo. NO se usa
      // preferCanvas global porque el halo GPS de arriba es un
      // circleMarker SVG con animación CSS (transform/opacity sobre
      // el path) y en canvas dejaría de pulsar. Los iconos de
      // cluster son divIcon y no se ven afectados; conteos y
      // fitBounds no dependen del renderer. tolerance mantiene
      // pulsables los marcadores pequeños (radio 2 a zoom bajo).
      // padding 0.1 (el de Leaflet por defecto, como el SVG de
      // antes): con 0.5 el canvas medía el doble en cada eje
      // (4x píxeles, decenas de MB de bitmap) y se repintaba
      // entero en cada chunk/zoom, con presión de GPU/memoria.
      const markerCanvasRenderer = L.canvas({
        padding: 0.1,
        tolerance: 8
      });

      // Grupo para zonas de exclusión
      const exclusionZonesLayer = L.featureGroup();

      map.addLayer(exclusionZonesLayer);

      // Función para dibujar zonas de exclusión
      window.drawExclusionZones = function(zones) {
        exclusionZonesLayer.clearLayers();

        if (!zones || zones.length === 0) {
          return;
        }

        zones.forEach(function(zone) {
          if (!zone.enabled) {
            return;
          }

          const circle = L.circle(
            [zone.latitude, zone.longitude],
            {
              radius: zone.radiusMeters,
              // Mismo canvas que los marcadores: un solo lienzo a
              // pantalla completa en vez de dos. Las zonas se
              // dibujan antes y se mandan al fondo del canvas
              // para quedar por debajo de los puntos.
              renderer: markerCanvasRenderer,
              color: '#ff0000',
              weight: 2,
              opacity: 0.5,
              fillColor: '#ff0000',
              fillOpacity: 0.1
            }
          );

          circle.bindPopup(
            '<div style="font-size: 12px; color: #333;">' +
            '<strong>' +
            zone.name +
            '</strong><br/>Radio: ' +
            zone.radiusMeters +
            'm</div>'
          );

          exclusionZonesLayer.addLayer(circle);
          if (circle.bringToBack) {
            circle.bringToBack();
          }
        });
      };

      function getMarkerRadiusForZoom(zoom) {
        if (zoom >= 17) return 6;
        if (zoom === 16) return 5;
        if (zoom === 15) return 4;
        if (zoom === 14) return 3;
        return 2;
      }

      // Radio ya aplicado a los marcadores actuales. zoomend se
      // dispara también tras fitBounds programático; sin esta
      // guarda cada disparo recorría los miles de marcadores con
      // setRadius aunque el radio no cambiara.
      let lastAppliedMarkerRadius = null;

      function updateMarkerRadii() {
        const radius = getMarkerRadiusForZoom(map.getZoom());

        if (radius === lastAppliedMarkerRadius) {
          return;
        }

        lastAppliedMarkerRadius = radius;

        currentMarkers.forEach(function(marker) {
          const isHome = marker.options.isHome === true;
          marker.setRadius(isHome ? radius + 2 : radius);
        });
      }

      map.on("zoomend", function() {
        updateMarkerRadii();
        drawCurrentLocationMarker();
      });

      // Click compartido por todos los marcadores: sin closure por
      // marcador capturando el registro completo. Solo viaja el
      // índice; RN resuelve el detalle desde su copia en memoria.
      function onMarkerClick(event) {
        window.ReactNativeWebView.postMessage(
          JSON.stringify({
            type: 'marker-click',
            index: event.target.options.entryIndex
          })
        );
      }

      // Encuadre ligero sin reenviar marcadores (p. ej. "Ver todas"
      // o volver a la pantalla con los mismos datos ya pintados).
      window.fitMapBounds = function(bounds) {
        if (bounds) {
          map.fitBounds(bounds, { padding: [50, 50] });
        }
      };

      // Función para actualizar datos del mapa.
      // rows: [lat, lng, tipoIndice, esDomicilio, indiceRegistro]
      // ya validados y con bounds calculados en RN. El encuadre se
      // aplica ANTES de crear/agrupar marcadores: antes se agrupaba
      // a zoom global (2) y luego fitBounds obligaba a reagrupar,
      // repintar y pedir tiles de otra zona; además se veía el
      // mundo entero un segundo. Ahora el primer pintado ya está
      // encuadrado a los datos.
      window.updateMapData = function(rows, fitBounds, zones, bounds) {
        markerClusterGroup.clearLayers();
        plainMarkerGroup.clearLayers();
        currentMarkers = [];
        lastAppliedMarkerRadius = null;

        // Actualizar siempre la capa, incluso cuando no hay zonas.
        window.drawExclusionZones(zones || []);

        if (fitBounds && bounds) {
          map.fitBounds(bounds, { padding: [50, 50] });
        }

        if (!rows || rows.length === 0) {
          window.ReactNativeWebView.postMessage(
            JSON.stringify({
              type: 'no-data'
            })
          );

          return;
        }

        const markerRadius =
          getMarkerRadiusForZoom(map.getZoom());

        lastAppliedMarkerRadius = markerRadius;

        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          const parkingType = markerTypeConfig[row[2]];

          if (!parkingType) {
            continue;
          }

          const isHome = row[3] === 1;

          const marker = L.circleMarker(
            [row[0], row[1]],
            {
              radius: isHome ? markerRadius + 2 : markerRadius,
              renderer: markerCanvasRenderer,
              isHome: isHome,
              entryIndex: row[4],
              fillColor: parkingType.color,
              color: isHome ? (isMapDarkMode ? "#FFFFFF" : "#000000") : parkingType.color,
              weight: isHome ? 3 : 2,
              opacity: 0.8,
              fillOpacity: 0.6
            }
          );

          marker.on('click', onMarkerClick);
          currentMarkers.push(marker);
        }

        // Añadir los marcadores en un único lote.
        // MarkerCluster gestiona la carga progresiva (chunkedLoading)
        // y avisa con map-loaded al terminar el último chunk. Sin
        // clustering o con pocos marcadores el pintado es síncrono
        // y se avisa aquí.
        if (isClusteringEnabled) {
          markerClusterGroup.addLayers(currentMarkers);
          if (currentMarkers.length <= 1000) {
            window.ReactNativeWebView.postMessage(
              JSON.stringify({ type: 'map-loaded' })
            );
          }
        } else {
          currentMarkers.forEach(function(marker) {
            plainMarkerGroup.addLayer(marker);
          });
          window.ReactNativeWebView.postMessage(
            JSON.stringify({ type: 'map-loaded' })
          );
        }
      };

      // Notificar que el mapa está listo
      window.ReactNativeWebView.postMessage(
        JSON.stringify({
          type: 'map-ready'
        })
      );

      // Función para actualizar solo las zonas
      window.updateExclusionZones = function(zones) {
        window.drawExclusionZones(zones);
      };
    } catch (e) {
      window.ReactNativeWebView.postMessage(
        JSON.stringify({
          type: 'error',
          message: e.message
        })
      );
    }
  </script>
</body>
</html>
`;


export default function PlateMapScreen() {
  const { plates, isLoading: platesLoading } = usePlates();
  const [searchPlate, setSearchPlate] = useState("");
  const [isValidPlate, setIsValidPlate] = useState(false);

  // Sin copia en estado: plates del contexto ya es la lista; antes
  // se guardaba otra referencia en un useState propio.
  const allEntries = plates;

  const [filteredEntries, setFilteredEntries] = useState<
    LicensePlateEntry[]
  >([]);

  const [selectedPlateParam, setSelectedPlateParam] =
    useState<string | null>(null);

  const [
    exclusionZonesConfig,
    setExclusionZonesConfig,
  ] = useState<ExclusionZonesConfig>({
    masterEnabled: false,
    zones: [],
  });

  const [detailModal, setDetailModal] =
    useState<LicensePlateEntry | null>(null);

  const [specialOptionsEnabled, setSpecialOptionsEnabled] =
    useState(false);

  const [parkingOkGpsEditorVisible, setParkingOkGpsEditorVisible] =
    useState(false);

  const [parkingOkGpsEditingId, setParkingOkGpsEditingId] =
    useState<string | null>(null);

  const [parkingOkGpsEditingLocation, setParkingOkGpsEditingLocation] =
    useState<GeoLocation | null>(null);

  const [webViewReady, setWebViewReady] =
    useState(false);

  const [mapReady, setMapReady] =
    useState(false);

  // Overlay "Cargando mapa…" hasta que el WebView confirma el
  // pintado (map-loaded/no-data). Cubre la vista global inicial y
  // la primera carga tras instalar (CDN/tiles sin caché, datos aún
  // cargando) en vez de mostrar un mapa vacío o a medio pintar.
  const [mapLoading, setMapLoading] =
    useState(true);

  // El WebView solo existe con la pantalla enfocada: al salir se
  // desmonta y su superficie grafica se destruye en vez de convivir
  // con Camara/Historial durante la transicion. Al volver se crea
  // de nuevo y recarga, como al entrar la primera vez.
  const [isMapFocused, setIsMapFocused] = useState(false);
  // Generacion del WebView: cambiarla lo recrea limpio si su
  // proceso renderizador muere.
  const [webViewGeneration, setWebViewGeneration] = useState(0);
  const [webViewFailed, setWebViewFailed] = useState(false);

  const [filteredSuggestions, setFilteredSuggestions] =
    useState<string[]>([]);

  const webViewRef = useRef<WebView>(null);
  // Espejos en referencia para inyectar GPS sin re-renderizar toda
  // la pantalla cada 3 segundos: la posicion vive en una referencia
  // y se manda directa al WebView.
  const webViewReadyRef = useRef(false);
  const mapReadyRef = useRef(false);
  const currentGpsLocationRef = useRef<{
    latitude: number;
    longitude: number;
  } | null>(null);
  const renderCrashTimesRef = useRef<number[]>([]);
  // Firma del último payload inyectado: si los datos no cambian no
  // se reinyectan miles de marcadores (loadMapData toca varios
  // estados seguidos y cada uno disparaba una inyección completa).
  const lastInjectedSignatureRef = useRef<string | null>(null);
  // Firma cuyo pintado ya confirmó el WebView.
  const paintedSignatureRef = useRef<string | null>(null);
  // Registros completos alineados con el índice que envía el
  // WebView al pulsar un marcador.
  const mapEntriesRef = useRef<MapLicensePlateEntry[]>([]);
  const markerCountRef = useRef(0);
  const firstPaintDoneRef = useRef(false);
  // loadMapData ha terminado al menos una vez: hasta entonces un
  // map-loaded/no-data es provisional (datos aún sin cargar) y no
  // debe apagar el overlay enseñando la vista global.
  const mapDataLoadedRef = useRef(false);
  const platesLoadingRef = useRef(platesLoading);
  platesLoadingRef.current = platesLoading;
  // Último valor enviado al WebView (sus valores por defecto al
  // crear el mapa) para no reenviar clustering/tema sin cambio:
  // reenviar clustering limpia y reagrupa todos los marcadores.
  const lastSentClusteringRef = useRef(true);
  const lastSentDarkModeRef = useRef(false);
  const searchInputRef = useRef<TextInput>(null);
  const mapNetworkErrorShownRef = useRef(false);

  // Solicita ajustar el mapa una sola vez en la siguiente
  // sincronización. Las siguientes actualizaciones deben
  // conservar exactamente el zoom y la posición actuales.
  const [fitBoundsRequest, setFitBoundsRequest] =
    useState(0);

  const lastAppliedFitBoundsRequestRef = useRef(0);
  // Un WebView recien creado arranca en vista global: su primera
  // inyeccion con datos encuadra siempre, aunque la peticion de
  // encuadre ya constara aplicada en el WebView anterior (al
  // volver a la pantalla o tras recrearlo si el renderizador
  // muere). Se apaga al encuadrar y las inyecciones siguientes
  // no pisan el zoom del usuario.
  const webViewNeedsInitialFitRef = useRef(true);

  // Red de seguridad: si el WebView no confirma (sin red para el
  // CDN de Leaflet, error JS), el overlay no debe quedarse fijo.
  useEffect(() => {
    if (!mapLoading) {
      return;
    }

    const timeout = setTimeout(() => {
      setMapLoading(false);
    }, 20000);

    return () => clearTimeout(timeout);
  }, [mapLoading]);

  const requestFitBounds = useCallback(() => {
    setFitBoundsRequest((value) => value + 1);
  }, []);

  const [isMapClusteringEnabled, setIsMapClusteringEnabled] =
    useState(true);

  const [isMapDarkMode, setIsMapDarkMode] =
    useState(false);

  const [hasHistoryDateFilter, setHasHistoryDateFilter] =
    useState(false);

  const [parkingOkEntries, setParkingOkEntries] =
    useState<ParkingOkEntry[]>([]);

  const [homeLocations, setHomeLocations] =
    useState<HomeLocation[]>([]);

  const [showParkingOk, setShowParkingOk] =
    useState(false);

  const [isSearchResultActive, setIsSearchResultActive] =
    useState(false);

  const router = useRouter();
  const navigationContainerRef = useNavigationContainerRef();
  const params = useLocalSearchParams();

  const routePlate = Array.isArray(params.plate)
    ? params.plate[0]
    : params.plate;
  const colors = useColors();
  const { anonymizePlate } = usePlateAnonymization();
  const { addAlert } = useAlertActions();
  const { showDialog } = useAppDialogActions();
  const insets = useSafeAreaInsets();

  const injectCurrentGpsLocation = useCallback(() => {
    if (
      !webViewReadyRef.current ||
      !mapReadyRef.current ||
      !webViewRef.current
    ) {
      return;
    }

    const location = currentGpsLocationRef.current
      ? JSON.stringify(currentGpsLocationRef.current)
      : "null";

    webViewRef.current.injectJavaScript(
      `if (window.setCurrentLocation) {
        window.setCurrentLocation(${location});
      }
      true;`
    );
  }, []);

  const updateCurrentGpsLocation = useCallback(
    (
      location: { latitude: number; longitude: number } | null
    ) => {
      currentGpsLocationRef.current = location;
      injectCurrentGpsLocation();
    },
    [injectCurrentGpsLocation]
  );

  const setGpsHaloPaused = useCallback((paused: boolean) => {
    if (!webViewReadyRef.current || !webViewRef.current) {
      return;
    }

    webViewRef.current.injectJavaScript(
      `if (window.setGpsHaloPaused) {
        window.setGpsHaloPaused(${paused});
      }
      true;`
    );
  }, []);

  // Deja el mapa como recien creado: el siguiente WebView tiene que
  // reinyectar datos y preferencias aunque en RN no hayan cambiado.
  const resetWebViewState = useCallback(() => {
    webViewReadyRef.current = false;
    mapReadyRef.current = false;
    setWebViewReady(false);
    setMapReady(false);
    lastInjectedSignatureRef.current = null;
    paintedSignatureRef.current = null;
    lastSentClusteringRef.current = true;
    lastSentDarkModeRef.current = false;
    firstPaintDoneRef.current = false;
    webViewNeedsInitialFitRef.current = true;
    setMapLoading(true);
  }, []);

  // Si el proceso renderizador del WebView muere (memoria/GPU), se
  // recrea el mapa limpio en vez de quedarse a medias. Tope de 3
  // recreaciones por minuto para no entrar en bucle si muere al
  // instante; salir y volver a entrar reintenta.
  const handleWebViewRenderGone = useCallback(() => {
    const now = Date.now();
    renderCrashTimesRef.current = [
      ...renderCrashTimesRef.current.filter(
        (time) => now - time < 60000
      ),
      now,
    ];

    resetWebViewState();

    if (renderCrashTimesRef.current.length > 3) {
      setWebViewFailed(true);
      setMapLoading(false);
      addAlert(
        "El mapa no pudo cargarse. Sal y vuelve a entrar para reintentarlo",
        "error",
        4000
      );
      return;
    }

    setWebViewGeneration((value) => value + 1);
  }, [addAlert, resetWebViewState]);

  useEffect(() => {
    const loadHistoryDateFilterState = async () => {
      try {
        const stored = await loadHistoryDateFilterRaw();

        if (!stored) {
          setHasHistoryDateFilter(false);
          return;
        }

        const parsed = JSON.parse(stored);

        setHasHistoryDateFilter(
          Boolean(parsed.startDate || parsed.endDate)
        );
      } catch (error) {
        console.error(
          "Error comprobando el filtro de fechas del historial:",
          error
        );

        setHasHistoryDateFilter(false);
      }
    };

    loadHistoryDateFilterState();
  }, []);

  useEffect(() => {
    const loadMapPreferences = async () => {
      try {
        const { clustering, darkMode } = await loadStoredMapPreferences();

        if (clustering !== null) {
          setIsMapClusteringEnabled(clustering);
        }

        if (darkMode !== null) {
          setIsMapDarkMode(darkMode);
        }
      } catch (error) {
        console.error(
          "Error cargando preferencias del mapa:",
          error
        );
      }
    };

    loadMapPreferences();
  }, []);

  // Clustering y tema en efectos separados y solo si cambian:
  // antes, cambiar solo el tema reenviaba setMapClustering, que
  // limpia y reagrupa los miles de marcadores otra vez.
  useEffect(() => {
    if (
      !webViewReady ||
      !webViewRef.current ||
      lastSentClusteringRef.current === isMapClusteringEnabled
    ) {
      return;
    }

    lastSentClusteringRef.current = isMapClusteringEnabled;

    if (markerCountRef.current > 500) {
      setMapLoading(true);
    }

    webViewRef.current.injectJavaScript(`
      if (window.setMapClustering) {
        window.setMapClustering(${isMapClusteringEnabled});
      }

      true;
    `);
  }, [
    webViewReady,
    isMapClusteringEnabled,
  ]);

  useEffect(() => {
    if (
      !webViewReady ||
      !webViewRef.current ||
      lastSentDarkModeRef.current === isMapDarkMode
    ) {
      return;
    }

    lastSentDarkModeRef.current = isMapDarkMode;

    webViewRef.current.injectJavaScript(`
      if (window.setMapTheme) {
        window.setMapTheme(${isMapDarkMode});
      }

      true;
    `);
  }, [
    webViewReady,
    isMapDarkMode,
  ]);

  // Al quedar listo un WebView nuevo se le manda la ultima posicion
  // conocida; las siguientes van directas por referencia, sin
  // estado ni re-render de la pantalla.
  useEffect(() => {
    if (webViewReady && mapReady) {
      injectCurrentGpsLocation();
    }
  }, [webViewReady, mapReady, injectCurrentGpsLocation]);

  const handleToggleMapClustering = useCallback(async () => {
    const nextValue = !isMapClusteringEnabled;

    setIsMapClusteringEnabled(nextValue);

    try {
      await saveMapClusteringEnabled(nextValue);
    } catch (error) {
      console.error(
        "Error guardando preferencia de clustering:",
        error
      );
    }
  }, [isMapClusteringEnabled]);

  const handleToggleMapDarkMode = useCallback(async () => {
    const nextValue = !isMapDarkMode;

    setIsMapDarkMode(nextValue);

    try {
      await saveMapDarkMode(nextValue);
    } catch (error) {
      console.error(
        "Error guardando preferencia de tema del mapa:",
        error
      );
    }
  }, [isMapDarkMode]);

  // Obtener lista de matrículas únicas
  const uniquePlates = useMemo(() => {
    const plates = new Set<string>();

    allEntries.forEach((entry) => {
      plates.add(entry.licensePlate);
    });

    return Array.from(plates).sort();
  }, [allEntries]);

  // Generar sugerencias filtradas
  const updateSuggestions = useCallback(
    (text: string) => {
      if (text.length === 0) {
        setFilteredSuggestions([]);
        return;
      }

      const upperText = text.toUpperCase();

      const hasExactMatch = uniquePlates.some(
        (plate) =>
          plate.toUpperCase() === upperText
      );

      if (hasExactMatch) {
        setFilteredSuggestions([]);
        return;
      }

      const suggestions = uniquePlates
        .filter(
          (plate) =>
            plate.startsWith(upperText) ||
            plate.includes(upperText)
        )
        .slice(0, 5);

      setFilteredSuggestions(suggestions);
    },
    [uniquePlates]
  );

  // Filtrar detecciones por el rango de fechas activo del historial.
  // Esta función NO se usa para la vista de matrícula abierta desde el detalle
  // de History, ya que esa vista debe ignorar el filtro de fechas.
  const filterEntriesByHistoryDate = useCallback(
    async (entries: LicensePlateEntry[]) => {
      try {
        const stored = await loadHistoryDateFilterRaw();

        if (!stored) {
          return entries;
        }

        const parsed = JSON.parse(stored);

        const startDate = parsed.startDate
          ? new Date(parsed.startDate)
          : null;

        const endDate = parsed.endDate
          ? new Date(parsed.endDate)
          : null;

        if (startDate) {
          startDate.setHours(0, 0, 0, 0);
        }

        if (endDate) {
          endDate.setHours(23, 59, 59, 999);
        }

        if (!startDate && !endDate) {
          return entries;
        }

        return entries.filter((entry) => {
          const entryDate = new Date(entry.timestamp);

          if (startDate && entryDate < startDate) {
            return false;
          }

          if (endDate && entryDate > endDate) {
            return false;
          }

          return true;
        });
      } catch (error) {
        console.error(
          "Error aplicando el filtro de fechas al mapa:",
          error
        );

        return entries;
      }
    },
    []
  );

  // Manejar selección de sugerencia.
  // Seleccionar una sugerencia solo rellena el buscador.
  // El mapa se actualiza al pulsar "Mostrar".
  const handleSelectSuggestion = useCallback(
    (plate: string) => {
      const uppercase = plate.toUpperCase();

      setSearchPlate(uppercase);
      setIsValidPlate(
        SPANISH_PLATE_REGEX.test(uppercase)
      );

      setFilteredSuggestions([]);
      Keyboard.dismiss();
    },
    []
  );

  // Determinar si es vista de matrícula específica
  const isPlateView =
    selectedPlateParam !== null;

  // Cargar zonas de exclusión
  const loadExclusionZones = useCallback(
    async () => {
      try {
        const data = await loadExclusionZonesConfig();

        if (data) {
          setExclusionZonesConfig(data);
        }
      } catch (error) {
        console.error(
          "Error loading exclusion zones:",
          error
        );
      }
    },
    []
  );

  //   // Calcular entries visibles
  //   const getVisibleEntries = useCallback(
  //     (
  //       entries: LicensePlateEntry[]
  //     ) => {
  //       if (
  //         !exclusionZonesConfig.masterEnabled ||
  //         exclusionZonesConfig.zones.length === 0
  //       ) {
  //         return entries;
  //       }
  //
  //       return entries.filter((entry) => {
  //         if (entry.location === "NO GPS") {
  //           return true;
  //         }
  //
  //         if (
  //           typeof entry.location === "object" &&
  //           entry.location.latitude &&
  //           entry.location.longitude
  //         ) {
  //           return !isInAnyExclusionZone(
  //             entry.location.latitude,
  //             entry.location.longitude,
  //             exclusionZonesConfig.zones
  //           );
  //         }
  //
  //         return true;
  //       });
  //     },
  //     [exclusionZonesConfig]
  //   );

  // Cargar datos del almacenamiento
  const loadMapData = useCallback(
    async () => {
      try {
        // PlateDataProvider is the single UI source of truth. It loads the
        // storage representation and exposes plain-text plates when LOPD is
        // enabled, so the map must not read encrypted AsyncStorage directly.
        const entries: LicensePlateEntry[] = plates;


        // Cargas independientes en paralelo: en serie, cada espera
        // (zonas, Parking OK, domicilios, filtro) retrasaba el
        // primer pintado con el mapa ya visible en vista global.
        const [
          loadedParkingOkEntries,
          specialOptionsVisible,
          homeResult,
          storedDateFilter,
        ] = await Promise.all([
          loadParkingOkEntries(),
          loadSpecialOptionsVisible(),
          loadHomeLocations().then(
            (value) => ({ ok: true as const, value }),
            (error) => ({ ok: false as const, error })
          ),
          loadHistoryDateFilterRaw(),
          loadExclusionZones(),
        ]);

        setParkingOkEntries(
          loadedParkingOkEntries
        );

        let loadedHomeLocations: HomeLocation[] = [];

        setSpecialOptionsEnabled(specialOptionsVisible);

        if (homeResult.ok) {
          loadedHomeLocations = homeResult.value;
          setHomeLocations(loadedHomeLocations);
        } else {
          setHomeLocations([]);

          console.error(
            "Error loading home locations:",
            homeResult.error
          );

          showDialog({
          title: "Error al cargar domicilios",
          message: "No se pudieron cargar los domicilios guardados. El resto del mapa seguirá disponible.",
        });
        }

        // Actualizar el indicador del filtro de fechas cada vez
        // que el mapa recupera el foco (ya leído en paralelo).

        if (storedDateFilter) {
          const parsedDateFilter =
            JSON.parse(storedDateFilter);

          setHasHistoryDateFilter(
            Boolean(
              parsedDateFilter.startDate ||
              parsedDateFilter.endDate
            )
          );
        } else {
          setHasHistoryDateFilter(false);
        }

        // Si hay parámetro de placa, filtrar automáticamente
        if (routePlate) {
          const plate = routePlate;

          const filtered = entries.filter(
            (e) =>
              e.licensePlate.toUpperCase() ===
              plate.toUpperCase()
          );

          setFilteredEntries(filtered);

          setSelectedPlateParam(
            plate.toUpperCase()
          );

          setShowParkingOk(false);
          setIsSearchResultActive(false);

          requestFitBounds();

          setSearchPlate(
            plate.toUpperCase()
          );

          if (filtered.length === 0) {
            if (__DEV__) {
              console.warn("No se encontraron detecciones para la matrícula buscada");
            }
          }
        } else {
          const command = getHistoryCommand(
            getHistorySearchQuery()
          );

          if (command === "OK" || command === "HOME") {
            const parkingOkCommandEntries =
              combineParkingOkHistoryEntries(
                entries,
                loadedParkingOkEntries
              );

            const selectedParkingOk =
              filterParkingOkEntriesByHistoryCommand(
                parkingOkCommandEntries,
                command,
                loadedHomeLocations
              );

            const parkingOkByDate =
              await filterEntriesByHistoryDate(
                selectedParkingOk
              );

            const mapEntries: MapLicensePlateEntry[] =
              parkingOkByDate.map((entry) => ({
                id: entry.id,
                licensePlate: entry.licensePlate,
                timestamp: entry.timestamp,
                confidence: entry.confidence,
                location: entry.location,
                parkingLocation: "parking_ok",
                isHome: loadedHomeLocations.some(
                  (home) =>
                    normalizeHistoryPlate(home.licensePlate) ===
                      normalizeHistoryPlate(entry.licensePlate) &&
                    home.parkingOkEntryId === entry.id
                ),
              }));

            setFilteredEntries(
              mapEntries.filter((entry) =>
                isValidGpsLocation(entry.location)
              )
            );
          } else {
            const filteredByDate =
              await filterEntriesByHistoryDate(entries);

            const filteredByCommand =
              filterEntriesByHistoryCommand(
                filteredByDate,
                command
              );

            setFilteredEntries(
              filteredByCommand.filter((entry) =>
                isValidGpsLocation(entry.location)
              )
            );
          }
          setSelectedPlateParam(null);
          setShowParkingOk(false);
          setIsSearchResultActive(false);

          requestFitBounds();

          if (entries.length === 0) {
            console.warn(
              "No hay datos en AsyncStorage para mostrar en el mapa general"
            );
          }
        }
        mapDataLoadedRef.current = true;
      } catch (error) {
        mapDataLoadedRef.current = true;

        console.error(
          "Error loading map data:",
          error
        );

        showDialog({
          title: "Error",
          message: "No se pudieron cargar los datos del mapa",
        });
      }
    },
    [
      routePlate,
      filterEntriesByHistoryDate,
      requestFitBounds,
      loadExclusionZones,
      plates,
    ]
  );

  useFocusEffect(
    useCallback(() => {
      loadMapData();
    }, [loadMapData])
  );

  // Montar el WebView solo con foco y desmontarlo al salir, dejando
  // un fondo neutro durante la transicion.
  useFocusEffect(
    useCallback(() => {
      renderCrashTimesRef.current = [];
      setWebViewFailed(false);
      setIsMapFocused(true);

      return () => {
        setIsMapFocused(false);
        currentGpsLocationRef.current = null;
        resetWebViewState();
      };
    }, [resetWebViewState])
  );

  // Posición actual del dispositivo:
  // - No solicita permisos automáticamente.
  // - No centra ni cambia el zoom del mapa.
  // - Detiene el seguimiento al salir o pasar a segundo plano.
  // - Revalida permisos y servicios al volver a primer plano.
  // - Invalida operaciones asíncronas anteriores para evitar
  //   suscripciones GPS que se creen después de la limpieza.
  useFocusEffect(
    useCallback(() => {
      let isFocused = true;
      let isAppActive = AppState.currentState === "active";
      let trackingGeneration = 0;

      let locationSubscription:
        Location.LocationSubscription | null = null;

      const stopWatching = () => {
        if (locationSubscription) {
          locationSubscription.remove();
          locationSubscription = null;
        }
      };

      const startLocationTracking = async () => {
        if (!isFocused || !isAppActive) {
          return;
        }

        // Cada intento invalida cualquier operación anterior.
        const generation = ++trackingGeneration;

        stopWatching();

        const isCurrentAttempt = () =>
          isFocused &&
          isAppActive &&
          generation === trackingGeneration;

        try {
          const [permission, servicesEnabled] =
            await Promise.all([
              Location.getForegroundPermissionsAsync(),
              Location.hasServicesEnabledAsync(),
            ]);

          if (!isCurrentAttempt()) {
            return;
          }

          if (
            permission.status !== "granted" ||
            !servicesEnabled
          ) {
            updateCurrentGpsLocation(null);
            return;
          }

          const position =
            await Location.getCurrentPositionAsync({
              accuracy: Location.Accuracy.Balanced,
            });

          if (!isCurrentAttempt()) {
            return;
          }

          updateCurrentGpsLocation({
            latitude: position.coords.latitude,
            longitude: position.coords.longitude,
          });

          const subscription =
            await Location.watchPositionAsync(
              {
                accuracy: Location.Accuracy.Balanced,
                timeInterval: 3000,
                distanceInterval: 5,
              },
              (updatedPosition) => {
                if (!isCurrentAttempt()) {
                  return;
                }

                updateCurrentGpsLocation({
                  latitude: updatedPosition.coords.latitude,
                  longitude: updatedPosition.coords.longitude,
                });
              }
            );

          // La pantalla podría haber perdido el foco mientras
          // watchPositionAsync estaba pendiente. En ese caso,
          // se elimina inmediatamente la nueva suscripción.
          if (!isCurrentAttempt()) {
            subscription.remove();
            return;
          }

          locationSubscription = subscription;
        } catch (error) {
          if (isCurrentAttempt()) {
            console.warn(
              "No se pudo obtener la posición GPS actual:",
              error
            );

            updateCurrentGpsLocation(null);
          }
        }
      };

      const appStateSubscription =
        AppState.addEventListener("change", (nextState) => {
          if (nextState === "active") {
            setGpsHaloPaused(false);
            if (!isAppActive) {
              isAppActive = true;
              startLocationTracking();
            }
          } else {
            setGpsHaloPaused(true);
            isAppActive = false;

            // Invalida cualquier petición GPS pendiente.
            trackingGeneration++;

            stopWatching();
            updateCurrentGpsLocation(null);
          }
        });

      startLocationTracking();

      return () => {
        isFocused = false;

        // Invalida cualquier operación asíncrona pendiente.
        trackingGeneration++;

        stopWatching();
        appStateSubscription.remove();
        updateCurrentGpsLocation(null);
      };
    }, [updateCurrentGpsLocation, setGpsHaloPaused])
  );

  const getParkingOkMapEntries = useCallback(
    (
      plate: string
    ): MapLicensePlateEntry[] => {
      const normalizedPlate =
        plate.toUpperCase();

      return parkingOkEntries
        .filter(
          (entry) =>
            entry.licensePlate.toUpperCase() ===
            normalizedPlate
        )
        .map(
          (entry): MapLicensePlateEntry => ({
            id: entry.id,
            licensePlate: entry.licensePlate,
            timestamp: entry.timestamp,
            confidence: "high",
            location: entry.location,
            parkingLocation: "parking_ok",
            isHome: homeLocations.some(
              (home) =>
                home.licensePlate === normalizePlateCompact(entry.licensePlate) &&
                home.parkingOkEntryId === entry.id
            ),
          })
        );
    },
    [parkingOkEntries, homeLocations]
  );

  const getSelectedPlateMapEntries = useCallback(
    (plate: string): LicensePlateEntry[] => {
      const normalizedPlate =
        plate.toUpperCase();

      return allEntries.filter(
        (entry) =>
          entry.licensePlate.toUpperCase() ===
          normalizedPlate
      );
    },
    [allEntries]
  );

  const getVisiblePlateMapEntries = useCallback(
    (
      plate: string,
      includeParkingOk: boolean
    ): MapLicensePlateEntry[] => {
      const normalEntries =
        getSelectedPlateMapEntries(plate);

      if (!includeParkingOk) {
        return normalEntries;
      }

      return [
        ...normalEntries,
        ...getParkingOkMapEntries(plate),
      ];
    },
    [
      getSelectedPlateMapEntries,
      getParkingOkMapEntries,
    ]
  );

  const handlePlateChange = (
    text: string
  ) => {
    const uppercase =
      text.toUpperCase();

    setSearchPlate(uppercase);

    setIsValidPlate(
      SPANISH_PLATE_REGEX.test(uppercase)
    );

    updateSuggestions(uppercase);
  };

  const handleShowMap = async () => {
    if (!isValidPlate) {
      showDialog({
          title: "Error",
          message: "Por favor, ingresa una matrícula válida (0000BBB)",
        });

      return;
    }

    const normalizedPlate =
      searchPlate.toUpperCase();

    let filtered: LicensePlateEntry[];

    if (isPlateView) {
      setSelectedPlateParam(normalizedPlate);
      setShowParkingOk(false);

      filtered =
        getSelectedPlateMapEntries(
          normalizedPlate
        );

      setFilteredEntries(filtered);
    } else {
      filtered =
        await filterEntriesByHistoryDate(
          allEntries.filter(
            (e) =>
              e.licensePlate.toUpperCase() ===
              normalizedPlate
          )
        );

      setFilteredEntries(filtered);
    }

    if (filtered.length === 0) {
      showDialog({
          title: "Sin resultados",
          message: `No se encontraron detecciones para ${searchPlate}`,
        });

      return;
    }

    if (!isPlateView) {
      setIsSearchResultActive(true);
    }

    requestFitBounds();

    Haptics.impactAsync(
      Haptics.ImpactFeedbackStyle.Light
    );
  };

  const handleShowAll = async () => {
    Keyboard.dismiss();

    searchInputRef.current?.blur();

    setSearchPlate("");
    setIsValidPlate(false);

    const filteredByDate =
      await filterEntriesByHistoryDate(
        allEntries
      );

    setFilteredEntries(filteredByDate);

    setSelectedPlateParam(null);
    setIsSearchResultActive(false);

    requestFitBounds();

    if (allEntries.length === 0) {
      showDialog({
          title: "Sin datos",
          message: "No hay detecciones de matrículas para mostrar en el mapa",
        });

      return;
    }

    setShowParkingOk(false);

    Haptics.impactAsync(
      Haptics.ImpactFeedbackStyle.Light
    );
  };

  const handleClearSearch = async () => {
    setSearchPlate("");
    setIsValidPlate(false);

    const filteredByDate =
      await filterEntriesByHistoryDate(
        allEntries
      );

    setFilteredEntries(filteredByDate);
    setFilteredSuggestions([]);

    Keyboard.dismiss();

    setSelectedPlateParam(null);
    setIsSearchResultActive(false);

    requestFitBounds();
    setShowParkingOk(false);
  };

  const handleBack = useCallback(async () => {
    if (!routePlate && isSearchResultActive) {
      setSearchPlate("");
      setIsValidPlate(false);
      setFilteredSuggestions([]);
      setSelectedPlateParam(null);
      setShowParkingOk(false);
      setIsSearchResultActive(false);

      const filteredByDate =
        await filterEntriesByHistoryDate(
          allEntries
        );

      setFilteredEntries(filteredByDate);
      requestFitBounds();

      return;
    }

    // back() llama a assertIsReady() de forma síncrona: con el
    // navegador raíz no listo (remontaje en caliente) lanzaría
    // "Attempted to navigate before mounting the Root Layout" y
    // cerraría la app. Se encola hasta que esté listo; si nunca lo
    // está, no hace nada y el tap se puede repetir.
    runWhenNavigationReady({
      isReady: () => isNavigationReady(navigationContainerRef),
      label: "mapa-back",
      action: () => router.back(),
    });
  }, [
    routePlate,
    isSearchResultActive,
    allEntries,
    filterEntriesByHistoryDate,
    requestFitBounds,
    router,
    navigationContainerRef,
  ]);

  // Registros que debe mostrar el mapa ahora mismo.
  const dataToSend = useMemo<MapLicensePlateEntry[]>(() => {
    if (selectedPlateParam) {
      return getVisiblePlateMapEntries(
        selectedPlateParam,
        showParkingOk
      );
    }

    return filteredEntries;
  }, [
    selectedPlateParam,
    showParkingOk,
    filteredEntries,
    getVisiblePlateMapEntries,
  ]);

  // Payload compacto para el WebView: una fila numérica por
  // marcador [lat, lng, tipo, domicilio, índice] y bounds ya
  // calculados, en vez de los registros completos (id, matrícula,
  // timestamps, confianza…: ~2 MB con 8.751 registros frente a
  // ~0,27 MB). Mismos marcadores visibles: se descartan igual que
  // antes los sin GPS válido y los tipos fuera del mapa general
  // (sin_definir), y el detalle se resuelve en RN por índice.
  const mapPayload = useMemo(() => {
    const rows: number[][] = [];
    let minLat = Infinity;
    let maxLat = -Infinity;
    let minLng = Infinity;
    let maxLng = -Infinity;

    dataToSend.forEach((entry, index) => {
      const typeIndex =
        MAP_MARKER_TYPE_INDEX[entry.parkingLocation ?? ""];

      if (typeIndex === undefined) {
        return;
      }

      let lat: number | undefined;
      let lng: number | undefined;

      if (
        typeof entry.location === "object" &&
        entry.location !== null
      ) {
        lat = entry.location.latitude;
        lng = entry.location.longitude;
      } else if (
        // Ubicaciones heredadas pueden venir como texto "lat,lng"
        // aunque el tipo actual solo admite objeto o "NO GPS".
        typeof (entry.location as unknown) === "string" &&
        entry.location !== "NO GPS"
      ) {
        const parts = (entry.location as unknown as string)
          .split(",")
          .map((part: string) => parseFloat(part.trim()));

        lat = parts[0];
        lng = parts[1];
      }

      if (
        lat === undefined ||
        lng === undefined ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < -90 ||
        lat > 90 ||
        lng < -180 ||
        lng > 180
      ) {
        return;
      }

      // 6 decimales (~0,1 m): posición visible idéntica.
      const roundedLat = Math.round(lat * 1e6) / 1e6;
      const roundedLng = Math.round(lng * 1e6) / 1e6;
      const isHome =
        entry.parkingLocation === "parking_ok" &&
        entry.isHome === true;

      rows.push([
        roundedLat,
        roundedLng,
        typeIndex,
        isHome ? 1 : 0,
        index,
      ]);

      if (roundedLat < minLat) minLat = roundedLat;
      if (roundedLat > maxLat) maxLat = roundedLat;
      if (roundedLng < minLng) minLng = roundedLng;
      if (roundedLng > maxLng) maxLng = roundedLng;
    });

    const activeZones = exclusionZonesConfig.masterEnabled
      ? exclusionZonesConfig.zones.filter((z) => z.enabled)
      : [];

    const rowsJson = JSON.stringify(rows);
    const zonesJson = JSON.stringify(activeZones);
    const boundsJson =
      rows.length > 0
        ? JSON.stringify([
            [minLat, minLng],
            [maxLat, maxLng],
          ])
        : "null";

    return {
      rowsJson,
      zonesJson,
      boundsJson,
      markerCount: rows.length,
      // Firma corta (hash), no el JSON completo retenido.
      signature: mapPayloadSignature(rowsJson, zonesJson, rows.length),
    };
  }, [dataToSend, exclusionZonesConfig]);

  useEffect(() => {
    if (
      !mapReady ||
      !webViewReady ||
      !webViewRef.current
    ) {
      return;
    }

    const fitBounds =
      fitBoundsRequest >
        lastAppliedFitBoundsRequestRef.current ||
      webViewNeedsInitialFitRef.current;

    // Sin cambios de datos no se reinyecta nada: loadMapData toca
    // varios estados seguidos y antes cada uno reenviaba los miles
    // de registros, limpiando y reagrupando el mapa 3-4 veces por
    // visita. Si solo se pidió encuadre, basta fitMapBounds.
    if (mapPayload.signature === lastInjectedSignatureRef.current) {
      // Ya pintado y confirmado: no dejar el overlay esperando un
      // map-loaded que no volverá (p. ej. 0 registros tras cargar).
      if (
        paintedSignatureRef.current === mapPayload.signature &&
        !platesLoading &&
        mapDataLoadedRef.current
      ) {
        firstPaintDoneRef.current = true;
        setMapLoading(false);
      }

      if (fitBounds) {
        lastAppliedFitBoundsRequestRef.current =
          fitBoundsRequest;
        if (mapPayload.boundsJson !== "null") {
          webViewNeedsInitialFitRef.current = false;
        }

        webViewRef.current.injectJavaScript(
          `if (window.fitMapBounds) {
            window.fitMapBounds(${mapPayload.boundsJson});
          }
          true;`
        );
      }

      return;
    }

    if (fitBounds) {
      lastAppliedFitBoundsRequestRef.current =
        fitBoundsRequest;
      if (mapPayload.boundsJson !== "null") {
        webViewNeedsInitialFitRef.current = false;
      }
    }

    lastInjectedSignatureRef.current = mapPayload.signature;
    mapEntriesRef.current = dataToSend;
    markerCountRef.current = mapPayload.markerCount;

    // Overlay solo cuando el pintado puede tardar (primera vez o
    // miles de marcadores); búsquedas pequeñas son instantáneas y
    // un overlay parpadeante sería peor.
    if (
      !firstPaintDoneRef.current ||
      mapPayload.markerCount > 500
    ) {
      setMapLoading(true);
    }

    webViewRef.current.injectJavaScript(
      `window.updateMapData(${mapPayload.rowsJson}, ${fitBounds}, ${mapPayload.zonesJson}, ${mapPayload.boundsJson}); true;`
    );
  }, [
    mapReady,
    webViewReady,
    mapPayload,
    dataToSend,
    fitBoundsRequest,
    platesLoading,
  ]);

  function openParkingOkGpsEditor() {
    if (
      !specialOptionsEnabled ||
      detailModal?.parkingLocation !== "parking_ok"
    ) {
      return;
    }

    const currentLocation =
      typeof detailModal.location === "object" && detailModal.location
        ? detailModal.location
        : null;

    setParkingOkGpsEditingId(detailModal.id);
    setParkingOkGpsEditingLocation(currentLocation);
    setParkingOkGpsEditorVisible(true);
  }

  async function saveParkingOkGps(
    latitude: number | null,
    longitude: number | null
  ): Promise<boolean> {
    if (!parkingOkGpsEditingId || !specialOptionsEnabled) {
      return false;
    }

    // Mismo valor que ya tenía, igual que en el detalle de
    // HISTORIAL: no se reescribe (ni se renueva el timestamp de la
    // ubicación) y se avisa sin el toast verde de éxito.
    if (
      isUnchangedEditedCoordinates(
        parkingOkGpsEditingLocation,
        latitude,
        longitude
      )
    ) {
      addAlert("No se ha cambiado el valor", "info");
      return true;
    }

    try {
      const entries = await loadParkingOkEntries();
      const exists = entries.some(
        (entry) => entry.id === parkingOkGpsEditingId
      );

      if (!exists) {
        throw new Error("No se encontró el registro PARKING OK");
      }

      const updatedEntries = entries.map((entry) =>
        entry.id === parkingOkGpsEditingId
          ? {
              ...entry,
              location:
                latitude === null || longitude === null
                  ? ("NO GPS" as const)
                  : {
                      latitude,
                      longitude,
                      timestamp: Date.now(),
                    },
            }
          : entry
      );

      await saveParkingOkEntries(updatedEntries);
      setParkingOkEntries(updatedEntries);

      const updatedEntry = updatedEntries.find(
        (entry) => entry.id === parkingOkGpsEditingId
      );

      if (updatedEntry) {
        setDetailModal((current) =>
          current?.id === parkingOkGpsEditingId
            ? { ...current, location: updatedEntry.location }
            : current
        );
      }

      addAlert("Coordenadas GPS actualizadas", "success");
      return true;
    } catch (error) {
      console.error("Error al guardar coordenadas PARKING OK:", error);
      addAlert("No se pudieron guardar las coordenadas GPS", "error");
      return false;
    }
  }

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: colors.background,
        paddingTop: insets.top,
        paddingBottom: insets.bottom,
      }}
    >

      {/* Header Anclado */}
      <View
        style={{
          backgroundColor: colors.surface,
          borderBottomColor: colors.border,
          borderBottomWidth: 1,
          padding: 16,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            marginBottom: 12,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              flex: 1,
            }}
          >
            <TouchableOpacity
              onPress={handleBack}
              hitSlop={{
                top: 10,
                bottom: 10,
                left: 10,
                right: 10,
              }}
            >
              <MaterialIcons
                name="arrow-back"
                size={24}
                color={colors.primary}
              />
            </TouchableOpacity>

            <Text
              style={{
                fontSize: 20,
                fontWeight: "bold",
                color: colors.foreground,
              }}
            >
              Mapa
            </Text>
          </View>

          {!isPlateView && hasHistoryDateFilter && (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                backgroundColor:
                  colors.error + "15",
                paddingHorizontal: 8,
                paddingVertical: 4,
                borderRadius: 12,
              }}
            >
              <MaterialIcons
                name="event"
                size={14}
                color={colors.error}
              />

              <Text
                style={{
                  fontSize: 11,
                  fontWeight: "600",
                  color: colors.error,
                }}
              >
                Filtro
              </Text>
            </View>
          )}
        </View>

        {/* CASO A: Vista de Matrícula Específica */}
        {isPlateView ? (
          <View style={{ gap: 12 }}>
            <View
              style={{
                backgroundColor:
                  colors.primary + "20",
                borderRadius: 8,
                padding: 12,
                borderLeftWidth: 4,
                borderLeftColor:
                  colors.primary,
              }}
            >
              <Text
                style={{
                  fontSize: 14,
                  color: colors.muted,
                  marginBottom: 4,
                }}
              >
                Matrícula
              </Text>

              <Text
                style={{
                  fontSize: 18,
                  fontWeight: "bold",
                  color: colors.foreground,
                  marginBottom: 4,
                }}
              >
                {selectedPlateParam
                  ? anonymizePlate(selectedPlateParam)
                  : ""}
              </Text>

              <Text
                style={{
                  fontSize: 12,
                  color: colors.muted,
                }}
              >
                {filteredEntries.length}{" "}
                {filteredEntries.length === 1
                  ? "detección"
                  : "detecciones"}
              </Text>
            </View>
          </View>
        ) : (
          /* CASO B: Vista General con Búsqueda */
          <View style={{ gap: 12 }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                position: "relative",
              }}
            >
              <View
                style={{
                  flex: 1,
                  flexDirection: "row",
                  alignItems: "center",
                  paddingHorizontal: 12,
                  paddingVertical: 0,
                  borderRadius: 8,
                  borderWidth: 2,
                  borderColor: searchPlate
                    ? isValidPlate
                      ? colors.primary
                      : colors.error
                    : colors.border,
                  backgroundColor:
                    colors.background,
                  height: 45,
                }}
              >
                <TextInput
                  ref={searchInputRef}
                  placeholder="Buscar matrícula..."
                  placeholderTextColor={
                    colors.muted
                  }
                  value={searchPlate}
                  onChangeText={
                    handlePlateChange
                  }
                  autoCapitalize="characters"
                  maxLength={7}
                  selectionColor={
                    colors.primary
                  }
                  selectionHandleColor={
                    colors.primary
                  }
                  style={{
                    flex: 1,
                    color: colors.foreground,
                    fontSize: 16,
                    paddingVertical: 10,
                    paddingHorizontal: 4,
                  }}
                />

                {searchPlate && (
                  <TouchableOpacity
                    onPress={
                      handleClearSearch
                    }
                    hitSlop={{
                      top: 10,
                      bottom: 10,
                      left: 10,
                      right: 10,
                    }}
                  >
                    <MaterialIcons
                      name="close"
                      size={20}
                      color={colors.muted}
                    />
                  </TouchableOpacity>
                )}
              </View>

              {filteredSuggestions.length >
                0 && (
                <View
                  style={{
                    position: "absolute",
                    top: 45,
                    left: 0,
                    right: 0,
                    backgroundColor:
                      "rgba(30, 30, 30, 0.9)",
                    borderRadius: 8,
                    borderTopLeftRadius: 0,
                    borderTopRightRadius: 0,
                    borderWidth: 1,
                    borderColor: colors.border,
                    borderTopWidth: 0,
                    zIndex: 1000,
                    maxHeight: 200,
                  }}
                >
                  <FlatList
                    data={
                      filteredSuggestions
                    }
                    keyExtractor={(item) =>
                      item
                    }
                    scrollEnabled={
                      filteredSuggestions.length >
                      3
                    }
                    renderItem={({
                      item: plate,
                      index,
                    }) => (
                      <TouchableOpacity
                        onPress={() =>
                          handleSelectSuggestion(
                            plate
                          )
                        }
                        style={{
                          paddingVertical: 12,
                          paddingHorizontal: 12,
                          borderBottomWidth:
                            index <
                            filteredSuggestions.length -
                              1
                              ? 1
                              : 0,
                          borderBottomColor:
                            colors.border,
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 16,
                            fontWeight: "600",
                            color: "#FFFFFF",
                            fontFamily:
                              Platform.OS ===
                              "ios"
                                ? "Courier"
                                : "monospace",
                          }}
                        >
                          {plate}
                        </Text>
                      </TouchableOpacity>
                    )}
                  />
                </View>
              )}

              <TouchableOpacity
                onPress={() => {
                  handleShowMap();
                  Keyboard.dismiss();
                }}
                disabled={!isValidPlate}
                style={{
                  paddingHorizontal: 16,
                  paddingVertical: 0,
                  borderRadius: 8,
                  height: 45,
                  backgroundColor:
                    isValidPlate
                      ? colors.primary
                      : "#333",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text
                  style={{
                    color: "#fff",
                    fontWeight: "bold",
                    textAlign: "center",
                    fontSize: 16,
                  }}
                >
                  Mostrar
                </Text>
              </TouchableOpacity>
            </View>

            {/* Botón Ver todas las detecciones */}
            <TouchableOpacity
              onPress={handleShowAll}
              style={{
                paddingVertical: 12,
                paddingHorizontal: 16,
                backgroundColor:
                  colors.primary,
                borderRadius: 8,
              }}
            >
              <Text
                style={{
                  color: "#fff",
                  fontWeight: "bold",
                  textAlign: "center",
                  fontSize: 14,
                }}
              >
                Ver todas las detecciones
              </Text>
            </TouchableOpacity>
          </View>
        )}
      </View>

      {/* Mapa y controles superpuestos */}
      <View
        style={{
          flex: 1,
          position: "relative",
        }}
      >
        {/* WebView solo con foco; sin foco, fondo neutro y la
            superficie grafica del WebView destruida. */}
        {isMapFocused && !webViewFailed ? (
        <WebView
          key={webViewGeneration}
          ref={webViewRef}
        source={{
          html: MAP_HTML,
        }}
        style={{ flex: 1 }}
        containerStyle={{
          flex: 1,
        }}
        originWhitelist={["*"]}
        javaScriptEnabled={true}
        domStorageEnabled={true}
        startInLoadingState={false}
        // Fase 6 diagnostica (A/B): la corrupcion de glifos volvio
        // en dispositivo tras las fases 1 a 5, asi que este
        // WebView dibuja por software para aislar la ruta
        // GPU/compositor. Si el mapa va lento o sigue igual, se
        // revierte esta unica prop y se pasa a viewport/carga.
        androidLayerType="software"
        onLoadStart={() => {
          // WebView nuevo = mapa vacio: hay que reinyectar datos y
          // reenviar preferencias aunque no hayan cambiado en RN.
          resetWebViewState();
        }}
        onLoad={() => {
          webViewReadyRef.current = true;
          setWebViewReady(true);
        }}
        onLoadEnd={() => {
          webViewReadyRef.current = true;
          setWebViewReady(true);
        }}
        onRenderProcessGone={handleWebViewRenderGone}
        onContentProcessDidTerminate={handleWebViewRenderGone}
        onError={() => {
          if (!mapNetworkErrorShownRef.current) {
            mapNetworkErrorShownRef.current = true;

            addAlert(
              "Error de conexión al mostrar el mapa",
              "error",
              3000
            );

            setTimeout(() => {
              mapNetworkErrorShownRef.current = false;
            }, 5000);
          }
        }}
        onHttpError={() => {
          if (!mapNetworkErrorShownRef.current) {
            mapNetworkErrorShownRef.current = true;

            addAlert(
              "Error de conexión al mostrar el mapa",
              "error",
              3000
            );

            setTimeout(() => {
              mapNetworkErrorShownRef.current = false;
            }, 5000);
          }
        }}
        onMessage={(event) => {
          try {
            const data = JSON.parse(
              event.nativeEvent.data
            );

            if (data.type === "error") {
              console.error(
                "WebView error:",
                data
              );
            } else if (data.type === "map-network-error") {
              if (!mapNetworkErrorShownRef.current) {
                mapNetworkErrorShownRef.current = true;

                addAlert(
                  "Error de conexión al mostrar el mapa",
                  "error",
                  3000
                );

                setTimeout(() => {
                  mapNetworkErrorShownRef.current = false;
                }, 5000);
              }
            } else if (
              data.type === "marker-click"
            ) {
              const entry =
                mapEntriesRef.current[data.index];

              if (entry) {
                setDetailModal(entry);
              }
            } else if (
              data.type === "map-ready"
            ) {
              mapReadyRef.current = true;
              setMapReady(true);
            } else if (
              data.type === "map-loaded" ||
              data.type === "no-data"
            ) {
              // Si las matrículas aún cargan (primera instalación /
              // migración), un no-data provisional no debe apagar
              // el overlay: los datos reales vienen detrás.
              paintedSignatureRef.current =
                lastInjectedSignatureRef.current;

              if (
                !platesLoadingRef.current &&
                mapDataLoadedRef.current &&
                lastInjectedSignatureRef.current !== null
              ) {
                firstPaintDoneRef.current = true;
                setMapLoading(false);
              }
            }
          } catch (e) {
            console.error(
              "Error parsing WebView message:",
              e
            );
          }
        }}
        />
        ) : (
          <View
            style={{
              flex: 1,
              backgroundColor: colors.background,
            }}
          />
        )}

        {/* Overlay de carga hasta que el WebView confirma el
            pintado de los marcadores. */}
        {mapLoading && isMapFocused && !webViewFailed && (
          <View
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              backgroundColor: colors.background,
              alignItems: "center",
              justifyContent: "center",
              gap: 12,
              zIndex: 30,
            }}
          >
            <ActivityIndicator
              size="large"
              color={colors.primary}
            />
            <Text
              style={{
                fontSize: 15,
                color: colors.foreground,
              }}
            >
              Cargando mapa…
            </Text>
          </View>
        )}

        {/* Botón Parking OK */}
        {isPlateView &&
          selectedPlateParam &&
          parkingOkEntries.some(
            (entry) =>
              entry.licensePlate.toUpperCase() ===
              selectedPlateParam.toUpperCase()
          ) && (
            <TouchableOpacity
              onPress={() => {
                requestFitBounds();

                setShowParkingOk(
                  (currentValue) => !currentValue
                );

                Haptics.impactAsync(
                  Haptics.ImpactFeedbackStyle.Light
                );
              }}
              accessibilityRole="button"
              accessibilityLabel={
                showParkingOk
                  ? "Ocultar Parking OK"
                  : "Mostrar Parking OK"
              }
              style={{
                position: "absolute",
                top: 16,
                right: 16,
                width: 46,
                height: 46,
                borderRadius: 23,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: "#FFFFFF",
                borderWidth: 1,
                borderColor: "#d1d5db",
                elevation: 4,
                shadowColor: "#000",
                shadowOpacity: 0.18,
                shadowRadius: 2,
                shadowOffset: {
                  width: 0,
                  height: 0,
                },
                zIndex: 20,
              }}
            >
              <MaterialIcons
                name={
                  showParkingOk
                    ? "thumb-down"
                    : "thumb-up"
                }
                size={24}
                color="#000000"
              />
            </TouchableOpacity>
          )}

        {/* Controles del mapa */}
        <View
          pointerEvents="box-none"
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: Math.max(insets.bottom, 12) + 42,
          paddingHorizontal: 16,
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "center",
        }}
      >
        {/* Agrupación */}
        <TouchableOpacity
          onPress={handleToggleMapClustering}
          accessibilityRole="button"
          accessibilityLabel={
            isMapClusteringEnabled
              ? "Desactivar agrupación de marcadores"
              : "Activar agrupación de marcadores"
          }
          style={{
            width: 46,
            height: 46,
            borderRadius: 23,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: "#FFFFFF",
            borderWidth: 1,
            borderColor: "#d1d5db",
            elevation: 4,
            shadowColor: "#000",
            shadowOpacity: 0.18,
            shadowRadius: 2,
            shadowOffset: { width: 0, height: 0 },
          }}
        >
          <MaterialIcons
            name={
              isMapClusteringEnabled
                ? "grain"
                : "hdr-strong"
            }
            size={24}
            color="#000000"
          />
        </TouchableOpacity>

        {/* Claro / oscuro */}
        <TouchableOpacity
          onPress={handleToggleMapDarkMode}
          accessibilityRole="button"
          accessibilityLabel={
            isMapDarkMode
              ? "Cambiar mapa a modo claro"
              : "Cambiar mapa a modo oscuro"
          }
          style={{
            width: 46,
            height: 46,
            borderRadius: 23,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: "#FFFFFF",
            borderWidth: 1,
            borderColor: "#d1d5db",
            elevation: 4,
            shadowColor: "#000",
            shadowOpacity: 0.18,
            shadowRadius: 2,
            shadowOffset: { width: 0, height: 0 },
          }}
        >
          <MaterialIcons
            name={
              isMapDarkMode
                ? "bedtime-off"
                : "bedtime"
            }
            size={24}
            color="#000000"
          />
        </TouchableOpacity>
        </View>
      </View>

      {/* Modal de Detalle */}
      {detailModal && (
        <View
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            backgroundColor:
              "rgba(0, 0, 0, 0.5)",
            justifyContent: "flex-end",
            zIndex: 2000,
          }}
        >
          <View
            style={{
              backgroundColor:
                colors.surface,
              borderTopLeftRadius: 16,
              borderTopRightRadius: 16,
              padding: 20,
              paddingBottom: Math.max(
                20,
                insets.bottom
              ),
            }}
          >
            <View
              style={{
                flexDirection: "row",
                justifyContent:
                  "space-between",
                alignItems: "center",
                marginBottom: 16,
              }}
            >
              <Text
                style={{
                  fontSize: 18,
                  fontWeight: "bold",
                  color: colors.foreground,
                }}
              >
                Detalle de detección
              </Text>

              <TouchableOpacity
                onPress={() =>
                  setDetailModal(null)
                }
              >
                <MaterialIcons
                  name="close"
                  size={24}
                  color={colors.muted}
                />
              </TouchableOpacity>
            </View>

            <View style={{ gap: 12 }}>
              <View>
                <Text
                  style={{
                    fontSize: 12,
                    color: colors.muted,
                    marginBottom: 4,
                  }}
                >
                  Matrícula
                </Text>

                <Text
                  style={{
                    fontSize: 16,
                    fontWeight: "bold",
                    color:
                      colors.foreground,
                  }}
                >
                  {anonymizePlate(detailModal.licensePlate)}
                </Text>
              </View>

              <View>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    marginBottom: 4,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      color: colors.muted,
                    }}
                  >
                    Tipo de estacionamiento
                  </Text>

                  {detailModal.parkingLocation === "parking_ok" && (() => {
                    const isHome = homeLocations.some(
                      (home) =>
                        home.licensePlate ===
                          detailModal.licensePlate
                            .trim()
                            .toUpperCase()
                            .replace(/\s+/g, "") &&
                        home.parkingOkEntryId === detailModal.id
                    );

                    return (
                      <TouchableOpacity
                        accessibilityLabel={
                          isHome
                            ? "Quitar domicilio"
                            : "Marcar como domicilio"
                        }
                        onPress={async () => {
                          try {
                            await toggleHomeLocation(
                              detailModal.licensePlate,
                              detailModal.id
                            );
                            setHomeLocations(
                              await loadHomeLocations()
                            );
                          } catch (error) {
                            console.error(
                              "Error al actualizar el domicilio:",
                              error
                            );
                            showDialog({
          title: "Error",
          message: error instanceof Error
                                ? error.message
                                : "No se pudo actualizar el domicilio.",
        });
                          }
                        }}
                        style={{
                          width: 36,
                          height: 36,
                          borderRadius: 18,
                          alignItems: "center",
                          justifyContent: "center",
                          backgroundColor: isHome
                            ? colors.primary
                            : colors.background,
                          borderWidth: 1,
                          borderColor: isHome
                            ? colors.primary
                            : colors.border,
                        }}
                      >
                        <MaterialIcons
                          name="house"
                          size={20}
                          color={
                            isHome
                              ? "#FFFFFF"
                              : colors.foreground
                          }
                        />
                      </TouchableOpacity>
                    );
                  })()}
                </View>

                {(() => {
                  const parkingType =
                    getParkingType(
                      detailModal.parkingLocation
                    );

                  return (
                    <View
                      style={{
                        flexDirection:
                          "row",
                        alignItems:
                          "center",
                        gap: 8,
                      }}
                    >
                      <View
                        style={{
                          width: 10,
                          height: 10,
                          borderRadius: 5,
                          backgroundColor:
                            parkingType.color,
                        }}
                      />

                      <Text
                        style={{
                          fontSize: 14,
                          color:
                            colors.foreground,
                        }}
                      >
                        {parkingType.label}
                      </Text>
                    </View>
                  );
                })()}
              </View>

              <View>
                <Text
                  style={{
                    fontSize: 12,
                    color: colors.muted,
                    marginBottom: 4,
                  }}
                >
                  Fecha
                </Text>

                <Text
                  style={{
                    fontSize: 14,
                    color:
                      colors.foreground,
                  }}
                >
                  {new Date(
                    detailModal.timestamp
                  ).toLocaleString(
                    "es-ES"
                  )}
                </Text>
              </View>

              <View>
                <Text
                  style={{
                    fontSize: 12,
                    color: colors.muted,
                    marginBottom: 4,
                  }}
                >
                  Ubicación
                </Text>

                {detailModal.parkingLocation === "parking_ok" &&
                specialOptionsEnabled ? (
                  <TouchableOpacity onPress={openParkingOkGpsEditor}>
                    <Text
                      style={{
                        fontSize: 14,
                        color: colors.primary,
                      }}
                    >
                      {typeof detailModal.location === "object" &&
                      detailModal.location
                        ? formatCoords(detailModal.location.latitude, detailModal.location.longitude, 4)
                        : "Sin coordenadas · Tocar para añadir"}
                    </Text>
                  </TouchableOpacity>
                ) : (
                  <Text
                    style={{
                      fontSize: 14,
                      color: colors.foreground,
                    }}
                  >
                    {typeof detailModal.location === "object" &&
                    detailModal.location
                      ? formatCoords(detailModal.location.latitude, detailModal.location.longitude, 4)
                      : String(detailModal.location)}
                  </Text>
                )}
              </View>

              <View
                style={{
                  flexDirection: "row",
                  gap: 10,
                  marginTop: 8,
                }}
              >
                <TouchableOpacity
                  onPress={() => {
                    if (
                      detailModal.location &&
                      detailModal.location !==
                        "NO GPS"
                    ) {
                      const location =
                        detailModal.location as GeoLocation;

                      const {
                        latitude,
                        longitude,
                      } = location;

                      const plateLabel =
                        anonymizePlate(detailModal.licensePlate || "") ||
                        "Vehículo";

                      const scheme =
                        Platform.OS ===
                        "ios"
                          ? "maps:0,0?q="
                          : "geo:0,0?q=";

                      const latLng =
                        `${latitude},${longitude}`;

                      const url =
                        Platform.select({
                          ios: `${scheme}${plateLabel}@${latLng}&z=20`,
                          android: `${scheme}${latLng}(${plateLabel})?z=20`,
                        });

                      if (url) {
                        Linking.openURL(
                          url
                        ).catch(() => {
                          showDialog({
          title: "Error",
          message: "No se pudo abrir la aplicación de mapas",
        });
                        });
                      }
                    }
                  }}
                  disabled={
                    !detailModal.location ||
                    detailModal.location ===
                      "NO GPS"
                  }
                  style={{
                    flex: 1,
                    paddingVertical: 12,
                    paddingHorizontal: 16,
                    backgroundColor:
                      colors.primary +
                      "20",
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor:
                      colors.primary,
                    opacity:
                      !detailModal.location ||
                      detailModal.location ===
                        "NO GPS"
                        ? 0.5
                        : 1,
                  }}
                >
                  <Text
                    style={{
                      color:
                        colors.primary,
                      fontWeight:
                        "bold",
                      textAlign:
                        "center",
                    }}
                  >
                    Ver Satélite
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  onPress={() =>
                    setDetailModal(null)
                  }
                  style={{
                    flex: 1,
                    paddingVertical: 12,
                    paddingHorizontal: 16,
                    backgroundColor:
                      colors.primary,
                    borderRadius: 8,
                  }}
                >
                  <Text
                    style={{
                      color: "#fff",
                      fontWeight:
                        "bold",
                      textAlign:
                        "center",
                    }}
                  >
                    Cerrar
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        </View>
      )}

      <GPSEditorModal
        visible={parkingOkGpsEditorVisible}
        currentLatitude={parkingOkGpsEditingLocation?.latitude ?? null}
        currentLongitude={parkingOkGpsEditingLocation?.longitude ?? null}
        onClose={() => {
          setParkingOkGpsEditorVisible(false);
          setParkingOkGpsEditingId(null);
          setParkingOkGpsEditingLocation(null);
        }}
        onSave={saveParkingOkGps}
      />
    </View>
  );
}
