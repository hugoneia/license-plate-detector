import type {
  GeoLocation,
  GroupedLicensePlate,
} from "@/types/license-plate";
import { isValidGpsLocation } from "./history-command-filter";

/**
 * Comando /ESP!: matrículas con patrones especiales.
 *
 * Módulo aislado a propósito, para poder eliminar el comando
 * entero si no gusta: borrar este archivo y su test, el import y
 * los bloques marcados "/ESP!" en app/(tabs)/history.tsx, y las
 * líneas marcadas "/ESP!" en lib/history-command-filter.ts. Nada
 * más depende de este módulo.
 *
 * Tres señales por matrícula, pedidas por el usuario:
 * 1. Muchas detecciones en sitios muy diferentes entre ellos:
 *    al menos dos zonas alejadas, y una zona solo cuenta con al
 *    menos dos detecciones en ella, para que un GPS erróneo
 *    suelto no ponga una matrícula arriba.
 * 2. Mucha variedad de tipo de estacionamiento (PM/DF/AC/OT/OK;
 *    SD "sin definir" no cuenta como variedad).
 * 3. Muchas detecciones en un lugar muy próximo: dentro de un
 *    radio de 60 m.
 *
 * No se usa la hora del día ni "saltos imposibles": el usuario
 * duplica registros y edita hora y coordenadas a mano, así que
 * esas señales darían falsos especiales.
 *
 * Rendimiento con 8.751 registros: una pasada sobre los grupos
 * ya calculados por HISTORIAL y, por matrícula, comparaciones
 * solo entre sus propias detecciones con coordenadas proyectadas
 * a metros (sin trigonometría por par). Solo se calcula cuando
 * el comando /ESP! está completo en el buscador, no al teclear.
 */

// Una zona agrupa detecciones a menos de este radio de la
// primera detección de la zona.
export const SPECIAL_ZONE_RADIUS_M = 500;
// Una zona lejana solo cuenta con al menos estas detecciones.
export const SPECIAL_MIN_DETECTIONS_PER_ZONE = 2;
// Distancia mínima entre zonas para contar como sitios muy
// diferentes.
export const SPECIAL_MIN_ZONE_DISTANCE_KM = 2;
// Variedad: tipos de estacionamiento distintos y detecciones
// mínimas para que la variedad sea un patrón y no casualidad.
export const SPECIAL_MIN_PARKING_TYPES = 3;
export const SPECIAL_MIN_DETECTIONS_FOR_VARIETY = 5;
// Lugar muy próximo: detecciones dentro de este radio.
export const SPECIAL_CLOSE_RADIUS_M = 60;
export const SPECIAL_MIN_CLOSE_DETECTIONS = 6;

const PARKING_TYPE_CODES: Record<string, string> = {
  parking_movilidad: "PM",
  doble_fila: "DF",
  acera: "AC",
  otro_tipo: "OT",
  parking_ok: "OK",
};
const PARKING_TYPE_ORDER = ["PM", "DF", "AC", "OT", "OK"];

export type SpecialPlate = {
  group: GroupedLicensePlate;
  /** Puntuación combinada de las tres señales; ordena la lista. */
  score: number;
  /** Motivo visible en claro, p. ej. "3 zonas · máx. 18 km ·
   * PM/DF/AC · 14 detecciones" o "12 detecciones en 60 m". */
  reason: string;
  detections: number;
  confirmedZones: number;
  maxZoneDistanceKm: number;
  parkingTypeCodes: string[];
  maxDetectionsWithinCloseRadius: number;
};

type Point = { x: number; y: number; latitude: number; longitude: number };

function platePoints(group: GroupedLicensePlate): Point[] {
  const locations = group.entries
    .map((entry) => entry.location)
    .filter((location): location is GeoLocation =>
      isValidGpsLocation(location)
    );
  if (locations.length === 0) {
    return [];
  }
  // Proyección local a metros: suficiente para radios de 60 y
  // 500 m y para comparar distancias entre zonas de una misma
  // matrícula; la distancia máxima que se muestra se calcula
  // después con haversine entre centroides de zona.
  const metersPerDegreeLat = 111_320;
  const metersPerDegreeLon =
    metersPerDegreeLat *
    Math.cos((locations[0].latitude * Math.PI) / 180);
  return locations.map((location) => ({
    x: location.longitude * metersPerDegreeLon,
    y: location.latitude * metersPerDegreeLat,
    latitude: location.latitude,
    longitude: location.longitude,
  }));
}

function distanceKm(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number }
): number {
  const earthRadiusKm = 6371;
  const dLat = ((b.latitude - a.latitude) * Math.PI) / 180;
  const dLon = ((b.longitude - a.longitude) * Math.PI) / 180;
  const lat1 = (a.latitude * Math.PI) / 180;
  const lat2 = (b.latitude * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * earthRadiusKm * Math.asin(Math.sqrt(h));
}

type Zone = {
  leader: Point;
  count: number;
  latitudeSum: number;
  longitudeSum: number;
};

function confirmedZones(points: Point[]): {
  zones: number;
  maxDistanceKm: number;
} {
  const zoneRadiusSquared = SPECIAL_ZONE_RADIUS_M ** 2;
  const zones: Zone[] = [];
  for (const point of points) {
    const zone = zones.find(
      (candidate) =>
        (point.x - candidate.leader.x) ** 2 +
          (point.y - candidate.leader.y) ** 2 <=
        zoneRadiusSquared
    );
    if (zone) {
      zone.count += 1;
      zone.latitudeSum += point.latitude;
      zone.longitudeSum += point.longitude;
    } else {
      zones.push({
        leader: point,
        count: 1,
        latitudeSum: point.latitude,
        longitudeSum: point.longitude,
      });
    }
  }

  const confirmed = zones
    .filter((zone) => zone.count >= SPECIAL_MIN_DETECTIONS_PER_ZONE)
    .map((zone) => ({
      latitude: zone.latitudeSum / zone.count,
      longitude: zone.longitudeSum / zone.count,
    }));

  let maxDistanceKm = 0;
  for (let i = 0; i < confirmed.length; i += 1) {
    for (let j = i + 1; j < confirmed.length; j += 1) {
      maxDistanceKm = Math.max(
        maxDistanceKm,
        distanceKm(confirmed[i], confirmed[j])
      );
    }
  }
  return { zones: confirmed.length, maxDistanceKm };
}

function maxDetectionsWithinCloseRadius(points: Point[]): number {
  const radiusSquared = SPECIAL_CLOSE_RADIUS_M ** 2;
  let max = 0;
  for (const center of points) {
    let count = 0;
    for (const point of points) {
      if (
        (point.x - center.x) ** 2 + (point.y - center.y) ** 2 <=
        radiusSquared
      ) {
        count += 1;
      }
    }
    if (count > max) {
      max = count;
    }
  }
  return max;
}

function formatKm(km: number): string {
  const rounded =
    km >= 10 ? Math.round(km).toString() : km.toFixed(1);
  return rounded.replace(".", ",");
}

/**
 * Matrículas especiales ordenadas por puntuación combinada
 * (desempate: más detecciones, más reciente, matrícula). Solo
 * entra una matrícula si al menos una señal supera su umbral;
 * el motivo dice en claro qué señales la han metido.
 */
export function rankSpecialPlates(
  groups: GroupedLicensePlate[]
): SpecialPlate[] {
  const ranked: SpecialPlate[] = [];

  for (const group of groups) {
    const detections = group.entries.length;
    const points = platePoints(group);
    const { zones, maxDistanceKm } = confirmedZones(points);
    const closeDetections = maxDetectionsWithinCloseRadius(points);

    const parkingTypeCodes = PARKING_TYPE_ORDER.filter((code) =>
      group.entries.some(
        (entry) =>
          entry.parkingLocation != null &&
          PARKING_TYPE_CODES[entry.parkingLocation] === code
      )
    );

    const isFarApart =
      zones >= 2 && maxDistanceKm >= SPECIAL_MIN_ZONE_DISTANCE_KM;
    const isVaried =
      parkingTypeCodes.length >= SPECIAL_MIN_PARKING_TYPES &&
      detections >= SPECIAL_MIN_DETECTIONS_FOR_VARIETY;
    const isCloseCluster =
      closeDetections >= SPECIAL_MIN_CLOSE_DETECTIONS;

    if (!isFarApart && !isVaried && !isCloseCluster) {
      continue;
    }

    const score =
      (isFarApart
        ? 40 + (zones - 2) * 10 + Math.min(25, maxDistanceKm)
        : 0) +
      (isVaried
        ? 25 +
          (parkingTypeCodes.length - SPECIAL_MIN_PARKING_TYPES) * 12 +
          Math.min(15, detections)
        : 0) +
      (isCloseCluster
        ? 25 +
          Math.min(
            35,
            (closeDetections - SPECIAL_MIN_CLOSE_DETECTIONS) * 4
          )
        : 0);

    const reasonParts: string[] = [];
    if (isFarApart) {
      reasonParts.push(
        `${zones} zonas · máx. ${formatKm(maxDistanceKm)} km`
      );
    }
    if (isVaried) {
      reasonParts.push(parkingTypeCodes.join("/"));
    }
    if (isCloseCluster) {
      reasonParts.push(
        `${closeDetections} detecciones en ${SPECIAL_CLOSE_RADIUS_M} m`
      );
    }
    if (!isCloseCluster || detections > closeDetections) {
      reasonParts.push(
        `${detections} ${detections === 1 ? "detección" : "detecciones"}`
      );
    }

    ranked.push({
      group,
      score,
      reason: reasonParts.join(" · "),
      detections,
      confirmedZones: zones,
      maxZoneDistanceKm: maxDistanceKm,
      parkingTypeCodes,
      maxDetectionsWithinCloseRadius: closeDetections,
    });
  }

  return ranked.sort(
    (a, b) =>
      b.score - a.score ||
      b.detections - a.detections ||
      b.group.lastSeen - a.group.lastSeen ||
      a.group.licensePlate.localeCompare(b.group.licensePlate)
  );
}
