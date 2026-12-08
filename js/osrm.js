/**
 * Módulo de trazado peatonal con OSRM (perfil foot real)
 * y fallback limpio a líneas rectas Haversine en caso de error, timeout o rate-limit.
 *
 * Nota técnica: el servidor demo `router.project-osrm.org` suele servir el perfil vehicular
 * incluso bajo `/foot/` (dando velocidades de ~22 km/h y desvíos de mano única). Por eso
 * priorizamos el servidor público OSRM peatonal de OpenStreetMap (`routing.openstreetmap.de/routed-foot`),
 * hacemos fallback a `router.project-osrm.org` recalculando el tiempo a velocidad peatonal (4.5 km/h)
 * si la velocidad devuelta supera 6.5 km/h, y finalmente fallback a líneas rectas Haversine.
 */

import { haversineKm } from "./tsp.js";

const OSRM_ENDPOINTS = [
  {
    name: "OSRM Foot (OSM)",
    baseUrl: "https://routing.openstreetmap.de/routed-foot/route/v1/foot",
  },
  {
    name: "OSRM Público",
    baseUrl: "https://router.project-osrm.org/route/v1/foot",
  },
];

const DEFAULT_WALK_SPEED_KMH = 4.5; // Velocidad peatonal realista dentro de parque industrial
const MAX_PLAUSIBLE_WALK_KMH = 6.5; // Si OSRM devuelve velocidad mayor (perfil auto), recalculamos a pie
const MAX_WAYPOINTS_PER_CALL = 35;  // Evitar URLs demasiado largas en servidores públicos
const REQUEST_TIMEOUT_MS = 9000;

/**
 * Genera el fallback recto con distancia Haversine entre los waypoints ordenados.
 */
export function buildHaversineFallback(waypoints, reason = "Sin conexión a OSRM") {
  let totalKm = 0;
  const latLngs = waypoints.map((p) => [p.lat, p.lng]);

  for (let i = 0; i < waypoints.length - 1; i++) {
    totalKm += haversineKm(waypoints[i], waypoints[i + 1]);
  }

  const walkingMinutes = (totalKm / DEFAULT_WALK_SPEED_KMH) * 60;

  return {
    source: "haversine",
    provider: "Haversine",
    fallbackReason: reason,
    coordinates: latLngs,
    distanceKm: totalKm,
    walkingMinutes,
  };
}

/**
 * Ejecuta una petición individual a un servidor OSRM para un segmento de waypoints.
 */
async function fetchOsrmSegment(baseUrl, segment, signal) {
  const coordStr = segment.map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(";");
  const url = `${baseUrl}/${coordStr}?overview=full&geometries=geojson&steps=false`;

  const timeoutController = new AbortController();
  const timeoutId = setTimeout(() => timeoutController.abort(), REQUEST_TIMEOUT_MS);

  const onExternalAbort = () => timeoutController.abort();
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timeoutId);
      throw new DOMException("Aborted", "AbortError");
    }
    signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    const resp = await fetch(url, { signal: timeoutController.signal });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const data = await resp.json();
    if (data.code !== "Ok" || !Array.isArray(data.routes) || !data.routes[0]) {
      throw new Error(data.message || data.code || "Respuesta inválida de OSRM");
    }

    const route = data.routes[0];
    const latLngs = route.geometry.coordinates.map(([lng, lat]) => [lat, lng]);
    return {
      coordinates: latLngs,
      distanceMeters: route.distance || 0,
      durationSeconds: route.duration || 0,
    };
  } finally {
    clearTimeout(timeoutId);
    if (signal) {
      signal.removeEventListener("abort", onExternalAbort);
    }
  }
}

/**
 * Obtiene la ruta real siguiendo calles (perfil foot) desde OSRM para los waypoints ordenados.
 * Si hay muchos puntos, divide en tramos encadenados; si OSRM falla o limita, usa fallback Haversine.
 *
 * @param {Array<{lat: number, lng: number}>} waypoints
 * @param {{ signal?: AbortSignal }} options
 */
export async function fetchWalkingRoute(waypoints, { signal } = {}) {
  if (!waypoints || waypoints.length < 2) {
    return {
      source: "osrm",
      provider: "OSRM",
      fallbackReason: null,
      coordinates: waypoints ? waypoints.map((p) => [p.lat, p.lng]) : [],
      distanceKm: 0,
      walkingMinutes: 0,
    };
  }

  // Armar chunks superponiendo el último punto de cada tramo como primero del siguiente
  const segments = [];
  for (let i = 0; i < waypoints.length - 1; i += MAX_WAYPOINTS_PER_CALL - 1) {
    const chunk = waypoints.slice(i, i + MAX_WAYPOINTS_PER_CALL);
    if (chunk.length >= 2) {
      segments.push(chunk);
    }
  }

  let lastError = null;

  for (const endpoint of OSRM_ENDPOINTS) {
    try {
      const allCoords = [];
      let totalMeters = 0;
      let totalSeconds = 0;

      for (let s = 0; s < segments.length; s++) {
        const res = await fetchOsrmSegment(endpoint.baseUrl, segments[s], signal);
        if (s > 0 && allCoords.length > 0 && res.coordinates.length > 0) {
          allCoords.push(...res.coordinates.slice(1));
        } else {
          allCoords.push(...res.coordinates);
        }
        totalMeters += res.distanceMeters;
        totalSeconds += res.durationSeconds;
      }

      const distanceKm = totalMeters / 1000;
      const rawMinutes = totalSeconds / 60;
      const impliedKmh = rawMinutes > 0 ? distanceKm / (rawMinutes / 60) : 0;

      // Garantizar tiempo peatonal realista (si el servidor devolvió perfil auto > 6.5 km/h, recalcular a 4.5 km/h)
      const walkingMinutes =
        rawMinutes > 0 && impliedKmh <= MAX_PLAUSIBLE_WALK_KMH
          ? rawMinutes
          : (distanceKm / DEFAULT_WALK_SPEED_KMH) * 60;

      return {
        source: "osrm",
        provider: endpoint.name,
        fallbackReason: null,
        coordinates: allCoords,
        distanceKm,
        walkingMinutes,
      };
    } catch (err) {
      if (err && err.name === "AbortError" && signal && signal.aborted) {
        throw err;
      }
      lastError = err;
    }
  }

  const reason = lastError?.message ? `OSRM no disponible (${lastError.message})` : "OSRM no disponible";
  return buildHaversineFallback(waypoints, reason);
}
