/**
 * Aplicación principal - Ruta CV a Pie en Parque Industrial Gral. Savio (Mar del Plata).
 * Stack estático vanilla JS + Leaflet + TSP (Nearest Neighbor + 2-opt) + OSRM foot / fallback Haversine.
 */

import { optimizeRoute, matchPastedCompanyList, normalizeText } from "./tsp.js";
import { fetchWalkingRoute } from "./osrm.js";

// Acceso principal verificado sobre Av. Presidente Perón (Ruta 88) y Calle 6 (Ing. Huergo)
const ACCESS_POINT = {
  id: "__access__",
  nombre: "Acceso Principal · Av. Pte. Perón (Ruta 88) y Calle 6",
  lat: -38.00805,
  lng: -57.66403,
};

const STORAGE_STATE_KEY = "ruta_pimdp_state_v1";
const STORAGE_DATA_CACHE_KEY = "ruta_pimdp_dataset_cache_v5";

const DEFAULT_RUBROS = ["Alimenticios", "Cerealeras"];

const RUBRO_ORDER = [
  "Alimenticios",
  "Cerealeras",
  "Químico y Farmacéuticos",
  "Polímeros",
  "Metalúrgica y Construcción",
  "Madereras",
  "Informática",
  "Otros (Mapa Municipal)",
];

const STATUS_META = {
  pendiente: { label: "Pendiente", short: "Pendiente" },
  entregado: { label: "CV entregado", short: "Entregado" },
  mail_web: { label: "Pidieron mail/web", short: "Mail/Web" },
  cerrado: { label: "Cerrado / Saltada", short: "Cerrado" },
};

// Estado de la aplicación
const state = {
  companies: [],
  selectedRubros: new Set(DEFAULT_RUBROS),
  manualOverrides: {}, // { [companyId]: true | false }
  statuses: {},        // { [companyId]: 'pendiente' | 'entregado' | 'mail_web' | 'cerrado' }
  notes: {},           // { [companyId]: string }
  activeGid: {},       // { [companyId]: string } -> permite intercambiar sede principal con secundaria
  onlyPending: false,
  startMode: "access", // 'access' | 'gps' | 'company'
  startCompanyId: "",
  gpsPoint: null,      // { lat, lng, accuracy }
  roundTrip: true,
  minutesPerStop: 5,
  searchQuery: "",
  pastedText: "",
  pastedMatchedIds: null, // Set<string> | null
  pastedSummary: null,
  desktopTab: "walk",
  mobileView: "map",
};

// Estado de mapa y ruta calculada
let map = null;
let routeLayerGroup = null;
let markersLayerGroup = null;
let secondaryLayerGroup = null;
let connectionLineLayer = null;
let activeConnectedCompanyId = null;
let popupOpenCompanyId = null;
let currentRouteAbort = null;
let currentOrderedStops = [];
let currentRouteResult = null;
let markerByCompanyId = new Map();
let toastTimer = null;

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function showToast(msg, durationMs = 2600) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), durationMs);
}

function formatDuration(totalMinutes) {
  const mins = Math.max(0, Math.round(totalMinutes));
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

function formatKm(km) {
  return `${km.toFixed(2).replace(".", ",")} km`;
}

function googleMapsUrl(lat, lng) {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${lat},${lng}`)}`;
}

/**
 * Formatea visualmente la dirección del Mapa Municipal para pantalla chica
 * acortando "(PARQUE INDUSTRIAL)" sin alterar el dato original en empresas.json.
 */
function formatDisplayAddress(raw) {
  let addr = String(raw ?? "").trim();
  if (!addr) return "";
  addr = addr.replace(/\s*\(\s*parque\s+industrial\s*\)\s*/gi, " ");
  addr = addr.replace(/\s+/g, " ").trim();
  addr = addr.replace(/^calle\b/i, "Calle");
  addr = addr.replace(/^(Calle\s+\d+)\s+(\d+)$/i, "$1 al $2");
  return addr;
}

function hasValidCoords(company) {
  return typeof company.lat === "number" && typeof company.lng === "number" && !Number.isNaN(company.lat);
}

function getStatus(companyId) {
  const st = state.statuses[companyId];
  return STATUS_META[st] ? st : "pendiente";
}

/**
 * Devuelve la lista de ubicaciones de una empresa y resuelve cuál está activa como
 * sede principal (respetando swaps realizados por el usuario) y cuáles quedan como secundarias.
 */
function getResolvedLocations(company) {
  if (!hasValidCoords(company)) {
    return { primary: null, secondaries: [], isSwapped: false };
  }

  const basePrimary = {
    gid: company.gid_mapa || `${company.id}-main`,
    nombre_mapa: company.nombre_mapa || company.nombre,
    lat: company.lat,
    lng: company.lng,
    direccion: company.direccion || "",
    telefono: company.telefono || "",
    email: company.email || "",
    isOriginalPrimary: true,
  };

  const extras = (company.ubicaciones_adicionales || [])
    .filter((u) => typeof u.lat === "number" && typeof u.lng === "number")
    .map((u, idx) => ({
      gid: u.gid || `${company.id}-extra-${idx + 1}`,
      nombre_mapa: u.nombre_mapa || company.nombre,
      lat: u.lat,
      lng: u.lng,
      direccion: u.direccion || "",
      telefono: u.telefono || "",
      email: u.email || "",
      isOriginalPrimary: false,
    }));

  const allLocs = [basePrimary, ...extras];
  const preferredGid = state.activeGid[company.id];
  const activeIdx = preferredGid ? allLocs.findIndex((l) => l.gid === preferredGid) : 0;
  const resolvedIdx = activeIdx >= 0 ? activeIdx : 0;

  const primary = allLocs[resolvedIdx];
  const secondaries = allLocs.filter((_, idx) => idx !== resolvedIdx);

  return {
    primary,
    secondaries,
    isSwapped: resolvedIdx !== 0,
  };
}

/**
 * Construye el objeto efectivo de empresa con la coordenada/dirección principal vigente.
 */
function getEffectiveCompany(company) {
  const { primary, secondaries, isSwapped } = getResolvedLocations(company);
  if (!primary) {
    return {
      ...company,
      _resolvedPrimary: null,
      _resolvedSecondaries: [],
      _isSwapped: false,
    };
  }
  return {
    ...company,
    lat: primary.lat,
    lng: primary.lng,
    direccion: primary.direccion || company.direccion,
    telefono: primary.telefono || company.telefono,
    email: primary.email || company.email,
    _resolvedPrimary: primary,
    _resolvedSecondaries: secondaries,
    _isSwapped: isSwapped,
  };
}

// ---------------------------------------------------------------------------
// Persistencia en localStorage
// ---------------------------------------------------------------------------

function saveState() {
  try {
    const payload = {
      version: 1,
      selectedRubros: Array.from(state.selectedRubros),
      manualOverrides: state.manualOverrides,
      statuses: state.statuses,
      notes: state.notes,
      activeGid: state.activeGid,
      onlyPending: state.onlyPending,
      startMode: state.startMode,
      startCompanyId: state.startCompanyId,
      roundTrip: state.roundTrip,
      minutesPerStop: state.minutesPerStop,
      pastedText: state.pastedText,
    };
    localStorage.setItem(STORAGE_STATE_KEY, JSON.stringify(payload));
  } catch (err) {
    console.warn("No se pudo guardar en localStorage:", err);
  }
}

function loadSavedState() {
  try {
    const raw = localStorage.getItem(STORAGE_STATE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (Array.isArray(saved.selectedRubros)) {
      state.selectedRubros = new Set(saved.selectedRubros);
    }
    if (saved.manualOverrides && typeof saved.manualOverrides === "object") {
      state.manualOverrides = saved.manualOverrides;
    }
    if (saved.statuses && typeof saved.statuses === "object") {
      state.statuses = saved.statuses;
    }
    if (saved.notes && typeof saved.notes === "object") {
      state.notes = saved.notes;
    }
    if (saved.activeGid && typeof saved.activeGid === "object") {
      state.activeGid = saved.activeGid;
    }
    if (typeof saved.onlyPending === "boolean") {
      state.onlyPending = saved.onlyPending;
    }
    if (["access", "gps", "company"].includes(saved.startMode)) {
      state.startMode = saved.startMode;
    }
    if (typeof saved.startCompanyId === "string") {
      state.startCompanyId = saved.startCompanyId;
    }
    if (typeof saved.roundTrip === "boolean") {
      state.roundTrip = saved.roundTrip;
    }
    if (typeof saved.minutesPerStop === "number" && saved.minutesPerStop >= 0) {
      state.minutesPerStop = saved.minutesPerStop;
    }
    if (typeof saved.pastedText === "string") {
      state.pastedText = saved.pastedText;
    }
  } catch (err) {
    console.warn("Error leyendo estado guardado:", err);
  }
}

// ---------------------------------------------------------------------------
// Selección de empresas activas
// ---------------------------------------------------------------------------

/**
 * Determina si una empresa está incluida según rubros/lista pegada + override manual.
 */
function isCompanySelectedBase(company) {
  if (Object.prototype.hasOwnProperty.call(state.manualOverrides, company.id)) {
    return Boolean(state.manualOverrides[company.id]);
  }
  if (state.pastedMatchedIds !== null) {
    return state.pastedMatchedIds.has(company.id);
  }
  return state.selectedRubros.has(company.rubro);
}

/**
 * Devuelve las empresas seleccionadas separadas en:
 * - routable: con coordenadas (filtradas por solo pendientes si onlyPending está activo)
 * - allSelectedWithCoords: todas las seleccionadas con coordenadas (para progreso y selector de inicio)
 * - withoutCoords: seleccionadas sin ubicación en Mapa Municipal (ej. Destilería Kalmar, Snacks Papiks)
 */
function getSelectionBuckets() {
  const allSelectedWithCoords = [];
  const routable = [];
  const withoutCoords = [];

  for (const rawComp of state.companies) {
    if (!isCompanySelectedBase(rawComp)) continue;
    const comp = getEffectiveCompany(rawComp);
    if (!hasValidCoords(comp)) {
      withoutCoords.push(comp);
      continue;
    }
    allSelectedWithCoords.push(comp);
    if (!state.onlyPending || getStatus(comp.id) === "pendiente") {
      routable.push(comp);
    }
  }

  return { allSelectedWithCoords, routable, withoutCoords };
}

/**
 * Determina el punto de inicio efectivo según la configuración elegida.
 */
function getActiveStartPoint(routableStops) {
  if (state.startMode === "gps" && state.gpsPoint) {
    return {
      lat: state.gpsPoint.lat,
      lng: state.gpsPoint.lng,
      nombre: "Tu ubicación GPS actual",
      isGps: true,
    };
  }

  if (state.startMode === "company" && state.startCompanyId) {
    const found =
      routableStops.find((c) => c.id === state.startCompanyId) ||
      state.companies.map(getEffectiveCompany).find((c) => c.id === state.startCompanyId && hasValidCoords(c));
    if (found) {
      return {
        lat: found.lat,
        lng: found.lng,
        nombre: found.nombre,
        companyId: found.id,
      };
    }
  }

  return {
    lat: ACCESS_POINT.lat,
    lng: ACCESS_POINT.lng,
    nombre: ACCESS_POINT.nombre,
  };
}

// ---------------------------------------------------------------------------
// Inicialización del Mapa Leaflet
// ---------------------------------------------------------------------------

function initMap() {
  map = L.map("map", {
    center: [-38.001, -57.6645],
    zoom: 15,
    zoomControl: true,
  });

  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);

  routeLayerGroup = L.layerGroup().addTo(map);
  secondaryLayerGroup = L.layerGroup().addTo(map);
  markersLayerGroup = L.layerGroup().addTo(map);

  map.on("popupclose", () => {
    popupOpenCompanyId = null;
    clearConnectionLine();
  });

  map.on("click", () => {
    popupOpenCompanyId = null;
    clearConnectionLine();
  });
}

function clearConnectionLine() {
  if (connectionLineLayer && map) {
    map.removeLayer(connectionLineLayer);
    connectionLineLayer = null;
    activeConnectedCompanyId = null;
  }
}

/**
 * Dibuja una línea punteada sutil conectando la sede principal con las plantas secundarias
 * de una empresa multi-lote para identificarlas rápido de un vistazo.
 */
function drawMultiLocationConnection(company) {
  clearConnectionLine();
  if (!company._resolvedPrimary || !company._resolvedSecondaries || company._resolvedSecondaries.length === 0) {
    return;
  }

  const lines = company._resolvedSecondaries.map((sec) => [
    [company._resolvedPrimary.lat, company._resolvedPrimary.lng],
    [sec.lat, sec.lng],
  ]);

  connectionLineLayer = L.polyline(lines, {
    color: "#7c3aed",
    weight: 2.5,
    opacity: 0.85,
    dashArray: "6, 6",
    interactive: false,
  }).addTo(map);
  activeConnectedCompanyId = company.id;
}

function createPrimaryIcon(stopNumber, status, hasMulti) {
  const multiClass = hasMulti ? " has-multi" : "";
  return L.divIcon({
    className: "",
    html: `<div class="pin-primary status-${status}${multiClass}">${stopNumber}</div>`,
    iconSize: [30, 30],
    iconAnchor: [15, 15],
    popupAnchor: [0, -16],
  });
}

function createSecondaryIcon(label) {
  return L.divIcon({
    className: "",
    html: `<div class="pin-secondary">${escapeHtml(label)}</div>`,
    iconSize: [32, 22],
    iconAnchor: [16, 11],
    popupAnchor: [0, -12],
  });
}

function createStartIcon(isGps) {
  return L.divIcon({
    className: "",
    html: `<div class="pin-start">${isGps ? "◎" : "★"}</div>`,
    iconSize: [32, 32],
    iconAnchor: [16, 16],
    popupAnchor: [0, -16],
  });
}

function buildPopupProfileHtml(company) {
  const sub = (company.subrubro || "").trim();
  const desc = (company.descripcion || "").trim();
  if (!sub && !desc) return "";
  return `
    <div class="popup-profile">
      ${sub ? `<span class="pill pill-subrubro">${escapeHtml(sub)}</span>` : ""}
      ${desc ? `<p class="popup-desc">${escapeHtml(desc)}</p>` : ""}
    </div>
  `;
}

function buildPrimaryPopupHtml(company, orderNum) {
  const st = getStatus(company.id);
  const multiCount = company._resolvedSecondaries.length;
  const gmaps = googleMapsUrl(company.lat, company.lng);
  const profileHtml = buildPopupProfileHtml(company);

  const contactLines = [];
  const formattedAddr = formatDisplayAddress(company.direccion);
  if (formattedAddr) {
    contactLines.push(
      `<span class="popup-address"><span class="addr-pin" aria-hidden="true">📍</span>${escapeHtml(formattedAddr)}</span>`
    );
  }
  if (company.telefono) {
    contactLines.push(
      `<span><strong>Tel.:</strong> <a href="tel:${escapeHtml(company.telefono.replace(/\s+/g, ""))}">${escapeHtml(company.telefono)}</a></span>`
    );
  }
  if (company.email) {
    contactLines.push(
      `<span><strong>Email:</strong> <a href="mailto:${escapeHtml(company.email)}">${escapeHtml(company.email)}</a></span>`
    );
  }
  if (company.web) {
    const cleanWeb = company.web.replace(/^https?:\/\//i, "").replace(/\/$/, "");
    contactLines.push(
      `<span><strong>Web:</strong> <a href="${escapeHtml(company.web)}" target="_blank" rel="noopener">${escapeHtml(cleanWeb)}</a></span>`
    );
  }

  const multiInfo =
    multiCount > 0
      ? `<p class="popup-sub" style="color:#6d28d9;font-weight:600;">+${multiCount} ubicación${multiCount > 1 ? "es" : ""} adicional${multiCount > 1 ? "es" : ""} marcada${multiCount > 1 ? "s" : ""} en violeta${company._isSwapped ? " (sede principal intercambiada)" : ""}.</p>`
      : "";

  const statusButtons = Object.entries(STATUS_META)
    .map(([key, meta]) => {
      const active = key === st ? "active" : "";
      return `<button type="button" class="status-btn ${active}" data-popup-status="${key}" data-company-id="${escapeHtml(company.id)}">${escapeHtml(meta.short)}</button>`;
    })
    .join("");

  return `
    <div class="popup-box">
      <span class="popup-badge primary">Parada #${orderNum} · ${escapeHtml(company.rubro)}</span>
      <h3 class="popup-title">${escapeHtml(company.nombre)}</h3>
      ${profileHtml}
      ${multiInfo}
      <div class="popup-contact">${contactLines.join("")}</div>
      <div class="popup-status-row">${statusButtons}</div>
      <div class="popup-actions">
        <a class="popup-btn gmaps" href="${gmaps}" target="_blank" rel="noopener">Abrir en Google Maps</a>
      </div>
    </div>
  `;
}

function buildSecondaryPopupHtml(company, sec, secLabel) {
  const gmaps = googleMapsUrl(sec.lat, sec.lng);
  const profileHtml = buildPopupProfileHtml(company);
  const contactLines = [];
  const formattedSecAddr = formatDisplayAddress(sec.direccion);
  if (formattedSecAddr) {
    contactLines.push(
      `<span class="popup-address"><span class="addr-pin" aria-hidden="true">📍</span>${escapeHtml(formattedSecAddr)}</span>`
    );
  }
  if (sec.telefono) {
    contactLines.push(
      `<span><strong>Tel.:</strong> <a href="tel:${escapeHtml(sec.telefono.replace(/\s+/g, ""))}">${escapeHtml(sec.telefono)}</a></span>`
    );
  }
  if (sec.email) {
    contactLines.push(
      `<span><strong>Email:</strong> <a href="mailto:${escapeHtml(sec.email)}">${escapeHtml(sec.email)}</a></span>`
    );
  }

  return `
    <div class="popup-box">
      <span class="popup-badge secondary">Ubicación adicional (${escapeHtml(secLabel)})</span>
      <h3 class="popup-title">Ubicación adicional de ${escapeHtml(company.nombre)}</h3>
      ${profileHtml}
      <p class="popup-sub">No se duplica en el recorrido TSP; la ruta pasa por la sede principal.</p>
      <div class="popup-contact">${contactLines.join("")}</div>
      <div class="popup-actions">
        <a class="popup-btn gmaps" href="${gmaps}" target="_blank" rel="noopener">Abrir en Google Maps</a>
        <button
          type="button"
          class="popup-btn swap"
          data-swap-company="${escapeHtml(company.id)}"
          data-swap-gid="${escapeHtml(sec.gid)}"
        >
          Usar esta planta como parada principal
        </button>
      </div>
    </div>
  `;
}

/**
 * Intercambia la sede principal de una empresa multi-lote por una de sus ubicaciones secundarias
 * y recalcula la ruta automáticamente.
 */
function swapPrimaryLocation(companyId, newPrimaryGid) {
  const comp = state.companies.find((c) => c.id === companyId);
  if (!comp) return;

  if (newPrimaryGid === (comp.gid_mapa || `${comp.id}-main`)) {
    delete state.activeGid[companyId];
  } else {
    state.activeGid[companyId] = newPrimaryGid;
  }

  saveState();
  clearConnectionLine();
  showToast(`Sede principal de ${comp.nombre} actualizada. Recalculando ruta…`);
  recalculateAndRender({ fitBounds: false });
}

// ---------------------------------------------------------------------------
// Cálculo de ruta (TSP + OSRM con fallback Haversine) y renderizado en mapa
// ---------------------------------------------------------------------------

async function recalculateAndRender({ fitBounds = false } = {}) {
  const { allSelectedWithCoords, routable, withoutCoords } = getSelectionBuckets();

  // Actualizar selector de empresa de inicio
  renderStartCompanySelect(allSelectedWithCoords);

  const startPoint = getActiveStartPoint(routable);
  const { orderedStops } = optimizeRoute(startPoint, routable, {
    roundTrip: state.roundTrip,
  });

  currentOrderedStops = orderedStops;

  // Renderizar inmediatamente pines y paneles sin esperar a OSRM
  renderMapMarkers(startPoint, orderedStops);
  renderWalkPanel(orderedStops, withoutCoords, allSelectedWithCoords);
  renderCompanySelector();
  renderTopMetrics(orderedStops, null);

  // Construir secuencia de waypoints para trazado OSRM
  const waypoints = [];
  if (orderedStops.length > 0) {
    // Si el inicio no es ya la primera empresa, arrancar desde el punto de inicio
    if (!startPoint.companyId || orderedStops[0].id !== startPoint.companyId) {
      waypoints.push({ lat: startPoint.lat, lng: startPoint.lng });
    }
    for (const stop of orderedStops) {
      waypoints.push({ lat: stop.lat, lng: stop.lng });
    }
    if (state.roundTrip) {
      waypoints.push({ lat: startPoint.lat, lng: startPoint.lng });
    }
  }

  if (currentRouteAbort) {
    currentRouteAbort.abort();
  }
  currentRouteAbort = new AbortController();
  const { signal } = currentRouteAbort;

  const badge = document.getElementById("route-source-badge");
  if (waypoints.length < 2) {
    routeLayerGroup.clearLayers();
    currentRouteResult = { source: "osrm", coordinates: [], distanceKm: 0, walkingMinutes: 0 };
    renderTopMetrics(orderedStops, currentRouteResult);
    if (badge) {
      badge.textContent = "Sin recorrido";
      badge.className = "source-badge";
    }
    return;
  }

  if (badge) {
    badge.textContent = "Trazando calles…";
    badge.className = "source-badge";
  }

  try {
    const result = await fetchWalkingRoute(waypoints, { signal });
    if (signal.aborted) return;

    currentRouteResult = result;
    renderRoutePolyline(result);
    renderTopMetrics(orderedStops, result);

    if (fitBounds) {
      fitMapToCurrentRoute(startPoint, orderedStops);
    }
  } catch (err) {
    if (err && err.name === "AbortError") return;
    console.error("Error inesperado al trazar ruta:", err);
  }
}

function renderRoutePolyline(routeResult) {
  routeLayerGroup.clearLayers();
  if (!routeResult || !routeResult.coordinates || routeResult.coordinates.length < 2) return;

  const isFallback = routeResult.source === "haversine";

  // Halo blanco sutil para mejor contraste sobre el mapa
  L.polyline(routeResult.coordinates, {
    color: "#ffffff",
    weight: 7,
    opacity: 0.85,
    interactive: false,
  }).addTo(routeLayerGroup);

  // Línea principal de la ruta
  L.polyline(routeResult.coordinates, {
    color: isFallback ? "#d97706" : "#2563eb",
    weight: 4,
    opacity: 0.92,
    dashArray: isFallback ? "8, 8" : null,
    interactive: false,
  }).addTo(routeLayerGroup);
}

function renderMapMarkers(startPoint, orderedStops) {
  markersLayerGroup.clearLayers();
  secondaryLayerGroup.clearLayers();
  clearConnectionLine();
  markerByCompanyId.clear();

  // Marcador del punto de inicio (cuando es acceso o GPS; si es empresa ya tiene pin #1)
  if (!startPoint.companyId) {
    const startMarker = L.marker([startPoint.lat, startPoint.lng], {
      icon: createStartIcon(Boolean(startPoint.isGps)),
      zIndexOffset: 900,
    }).addTo(markersLayerGroup);

    startMarker.bindPopup(`
      <div class="popup-box">
        <span class="popup-badge primary">Punto de inicio</span>
        <h3 class="popup-title">${escapeHtml(startPoint.nombre)}</h3>
        <p class="popup-sub">${state.roundTrip ? "Recorrido ida y vuelta (regresa aquí)." : "Recorrido solo ida."}</p>
        <div class="popup-actions">
          <a class="popup-btn gmaps" href="${googleMapsUrl(startPoint.lat, startPoint.lng)}" target="_blank" rel="noopener">Abrir en Google Maps</a>
        </div>
      </div>
    `);
  }

  // Marcadores principales numerados + marcadores secundarios claramente diferenciados
  orderedStops.forEach((company, idx) => {
    const orderNum = idx + 1;
    const status = getStatus(company.id);
    const secondaries = company._resolvedSecondaries || [];
    const hasMulti = secondaries.length > 0;

    const primaryMarker = L.marker([company.lat, company.lng], {
      icon: createPrimaryIcon(orderNum, status, hasMulti),
      zIndexOffset: status === "pendiente" ? 500 : 250,
    }).addTo(markersLayerGroup);

    primaryMarker.bindPopup(() => buildPrimaryPopupHtml(company, orderNum));

    if (hasMulti) {
      primaryMarker.on("mouseover", () => drawMultiLocationConnection(company));
      primaryMarker.on("mouseout", () => {
        if (popupOpenCompanyId !== company.id && activeConnectedCompanyId === company.id) {
          clearConnectionLine();
        }
      });
      primaryMarker.on("click", () => drawMultiLocationConnection(company));
    }

    primaryMarker.on("popupopen", (ev) => {
      popupOpenCompanyId = company.id;
      if (hasMulti) drawMultiLocationConnection(company);
      wirePopupEvents(ev.popup.getElement());
    });

    markerByCompanyId.set(company.id, primaryMarker);

    // Renderizar ubicaciones adicionales (NO incluidas en el TSP)
    secondaries.forEach((sec, sIdx) => {
      const letter = String.fromCharCode(98 + sIdx); // b, c, d...
      const secLabel = `#${orderNum}${letter}`;

      const secMarker = L.marker([sec.lat, sec.lng], {
        icon: createSecondaryIcon(secLabel),
        zIndexOffset: 150,
      }).addTo(secondaryLayerGroup);

      secMarker.bindTooltip(`Ubicación adicional de ${company.nombre} (${secLabel})`, {
        direction: "top",
        offset: [0, -8],
      });

      secMarker.bindPopup(() => buildSecondaryPopupHtml(company, sec, secLabel));

      secMarker.on("mouseover", () => drawMultiLocationConnection(company));
      secMarker.on("mouseout", () => {
        if (popupOpenCompanyId !== company.id && activeConnectedCompanyId === company.id) {
          clearConnectionLine();
        }
      });
      secMarker.on("click", () => drawMultiLocationConnection(company));
      secMarker.on("popupopen", (ev) => {
        popupOpenCompanyId = company.id;
        drawMultiLocationConnection(company);
        wirePopupEvents(ev.popup.getElement());
      });
    });
  });
}

function wirePopupEvents(popupEl) {
  if (!popupEl) return;

  popupEl.querySelectorAll("[data-popup-status]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cid = btn.getAttribute("data-company-id");
      const newStatus = btn.getAttribute("data-popup-status");
      updateCompanyStatus(cid, newStatus);
    });
  });

  popupEl.querySelectorAll("[data-swap-company]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cid = btn.getAttribute("data-swap-company");
      const gid = btn.getAttribute("data-swap-gid");
      swapPrimaryLocation(cid, gid);
    });
  });
}

function fitMapToCurrentRoute(startPoint, orderedStops) {
  if (!map) return;
  const pts = [];
  if (startPoint && typeof startPoint.lat === "number") {
    pts.push([startPoint.lat, startPoint.lng]);
  }
  for (const stop of orderedStops) {
    pts.push([stop.lat, stop.lng]);
    for (const sec of stop._resolvedSecondaries || []) {
      pts.push([sec.lat, sec.lng]);
    }
  }
  if (pts.length === 0) return;
  if (pts.length === 1) {
    map.setView(pts[0], 16);
    return;
  }
  map.fitBounds(L.latLngBounds(pts), { padding: [36, 36] });
}

// ---------------------------------------------------------------------------
// Renderizado de métricas y paneles
// ---------------------------------------------------------------------------

function renderTopMetrics(orderedStops, routeResult) {
  const stopCount = orderedStops.length;
  const stopsEl = document.getElementById("metric-stops");
  const distEl = document.getElementById("metric-distance");
  const timeEl = document.getElementById("metric-time");
  const breakdownEl = document.getElementById("walk-time-breakdown");
  const badge = document.getElementById("route-source-badge");
  const walkCount = document.getElementById("walk-tab-count");
  const mobileBadge = document.getElementById("mobile-walk-badge");

  if (stopsEl) stopsEl.textContent = String(stopCount);
  if (walkCount) walkCount.textContent = String(stopCount);
  if (mobileBadge) mobileBadge.textContent = String(stopCount);

  if (!routeResult) {
    if (distEl) distEl.textContent = "…";
    if (timeEl) timeEl.textContent = "…";
    return;
  }

  const walkMins = routeResult.walkingMinutes || 0;
  const stopMins = stopCount * (Number(state.minutesPerStop) || 0);
  const totalMins = walkMins + stopMins;

  if (distEl) distEl.textContent = formatKm(routeResult.distanceKm || 0);
  if (timeEl) timeEl.textContent = formatDuration(totalMins);
  if (breakdownEl) {
    breakdownEl.textContent =
      stopCount > 0
        ? `${Math.round(walkMins)} min caminando + ${Math.round(stopMins)} min en porterías`
        : "";
  }

  if (badge) {
    if (stopCount === 0) {
      badge.textContent = "Sin paradas";
      badge.className = "source-badge";
      badge.title = "";
    } else if (routeResult.source === "osrm") {
      badge.textContent = "Calles (OSRM)";
      badge.className = "source-badge osrm";
      badge.title = "Ruta calculada sobre calles reales peatonales con OSRM";
    } else {
      badge.textContent = "Recta (Haversine)";
      badge.className = "source-badge haversine";
      badge.title = routeResult.fallbackReason || "Fallback Haversine activo";
    }
  }
}

function renderWalkPanel(orderedStops, withoutCoords, allSelectedWithCoords) {
  const listEl = document.getElementById("walk-stop-list");
  const noCoordsSection = document.getElementById("no-coords-section");
  const noCoordsList = document.getElementById("no-coords-list");
  const noCoordsCount = document.getElementById("no-coords-count");
  const progressText = document.getElementById("walk-progress-text");
  const progressBar = document.getElementById("walk-progress-bar");
  const btnOnlyPending = document.getElementById("btn-only-pending");
  const btnShowAll = document.getElementById("btn-show-all-stops");
  const mapPendingBtn = document.getElementById("btn-map-only-pending");

  // Progreso general sobre todas las empresas seleccionadas con coordenadas
  const totalTracked = allSelectedWithCoords.length;
  const doneCount = allSelectedWithCoords.filter((c) => getStatus(c.id) !== "pendiente").length;
  const pct = totalTracked > 0 ? Math.round((doneCount / totalTracked) * 100) : 0;

  if (progressText) {
    progressText.textContent = `${doneCount} de ${totalTracked} gestionadas (${pct}%)`;
  }
  if (progressBar) {
    progressBar.style.width = `${pct}%`;
  }

  if (btnOnlyPending && btnShowAll) {
    if (state.onlyPending) {
      btnOnlyPending.textContent = "Recalcular pendientes";
      btnShowAll.classList.remove("hidden");
    } else {
      btnOnlyPending.textContent = "Recalcular ruta solo con pendientes";
      btnShowAll.classList.add("hidden");
    }
  }
  if (mapPendingBtn) {
    mapPendingBtn.classList.toggle("active", state.onlyPending);
    mapPendingBtn.textContent = state.onlyPending ? "Mostrando solo pendientes ✕" : "Solo pendientes";
  }

  // Lista de paradas ordenadas
  if (orderedStops.length === 0) {
    listEl.innerHTML = state.onlyPending
      ? `<div class="empty-state">No quedan paradas pendientes en los rubros seleccionados. ¡Excelente trabajo!</div>`
      : `<div class="empty-state">No hay empresas con coordenadas seleccionadas. Activá al menos un rubro o empresa en <strong>Ruta y Filtros</strong>.</div>`;
  } else {
    listEl.innerHTML = orderedStops.map((comp, idx) => renderStopCardHtml(comp, idx + 1)).join("");
    bindStopCardHandlers(listEl);
  }

  // Lista de empresas sin coordenadas municipales dentro de la selección actual
  if (withoutCoords.length > 0) {
    noCoordsSection.classList.remove("hidden");
    noCoordsCount.textContent = String(withoutCoords.length);
    noCoordsList.innerHTML = withoutCoords.map((comp) => renderNoCoordsCardHtml(comp)).join("");
    bindStopCardHandlers(noCoordsList);
  } else {
    noCoordsSection.classList.add("hidden");
    noCoordsList.innerHTML = "";
  }
}

function renderStopCardHtml(comp, orderNum) {
  const status = getStatus(comp.id);
  const note = state.notes[comp.id] || "";
  const multiCount = (comp._resolvedSecondaries || []).length;
  const gmaps = googleMapsUrl(comp.lat, comp.lng);

  const statusBtns = Object.entries(STATUS_META)
    .map(([key, meta]) => {
      const active = key === status ? "active" : "";
      return `<button type="button" class="status-btn ${active}" data-status="${key}" data-company-id="${escapeHtml(comp.id)}">${escapeHtml(meta.short)}</button>`;
    })
    .join("");

  const links = [
    `<a class="chip-link gmaps" href="${gmaps}" target="_blank" rel="noopener">Abrir en Google Maps</a>`,
    `<button type="button" class="chip-link focus-map" data-focus-company="${escapeHtml(comp.id)}">Ver en mapa</button>`,
  ];
  if (comp.telefono) {
    links.push(
      `<a class="chip-link" href="tel:${escapeHtml(comp.telefono.replace(/\s+/g, ""))}">Tel: ${escapeHtml(comp.telefono)}</a>`
    );
  }
  if (comp.email) {
    links.push(`<a class="chip-link" href="mailto:${escapeHtml(comp.email)}">Email</a>`);
  }
  if (comp.web) {
    links.push(`<a class="chip-link" href="${escapeHtml(comp.web)}" target="_blank" rel="noopener">Web</a>`);
  }

  const multiBadge =
    multiCount > 0
      ? `<button type="button" class="pill pill-multi" data-highlight-multi="${escapeHtml(comp.id)}" title="Ver ubicaciones adicionales en el mapa">+${multiCount} planta${multiCount > 1 ? "s" : ""} extra${comp._isSwapped ? " · swap" : ""}</button>`
      : "";
  const subrubroBadge = (comp.subrubro || "").trim()
    ? `<span class="pill pill-subrubro">${escapeHtml(comp.subrubro.trim())}</span>`
    : "";
  const descHtml = (comp.descripcion || "").trim()
    ? `<p class="stop-desc">${escapeHtml(comp.descripcion.trim())}</p>`
    : "";
  const formattedAddr = formatDisplayAddress(comp.direccion);
  const addrHtml = formattedAddr
    ? `<p class="stop-address"><span class="addr-pin" aria-hidden="true">📍</span><span>${escapeHtml(formattedAddr)}</span></p>`
    : "";

  return `
    <article class="stop-card status-${status}" data-card-id="${escapeHtml(comp.id)}">
      <div class="stop-header">
        <span class="stop-num status-${status}">${orderNum}</span>
        <div class="stop-title-block">
          <h3 class="stop-name">${escapeHtml(comp.nombre)}</h3>
          <div class="stop-meta">
            <span class="pill">${escapeHtml(comp.rubro)}</span>
            ${subrubroBadge}
            ${multiBadge}
          </div>
          ${descHtml}
          ${addrHtml}
        </div>
      </div>

      <div class="stop-links">${links.join("")}</div>

      <div class="status-pills" role="group" aria-label="Estado de entrega">${statusBtns}</div>

      <input
        type="text"
        class="note-input"
        data-note-company="${escapeHtml(comp.id)}"
        value="${escapeHtml(note)}"
        placeholder="Notas (ej. dejaron mail rrhh@...)"
      />
    </article>
  `;
}

function renderNoCoordsCardHtml(comp) {
  const status = getStatus(comp.id);
  const note = state.notes[comp.id] || "";

  const statusBtns = Object.entries(STATUS_META)
    .map(([key, meta]) => {
      const active = key === status ? "active" : "";
      return `<button type="button" class="status-btn ${active}" data-status="${key}" data-company-id="${escapeHtml(comp.id)}">${escapeHtml(meta.short)}</button>`;
    })
    .join("");

  const links = [];
  if (comp.web) {
    links.push(`<a class="chip-link gmaps" href="${escapeHtml(comp.web)}" target="_blank" rel="noopener">Abrir web / contacto</a>`);
  }
  if (comp.telefono) {
    links.push(`<a class="chip-link" href="tel:${escapeHtml(comp.telefono.replace(/\s+/g, ""))}">Tel: ${escapeHtml(comp.telefono)}</a>`);
  }
  if (comp.email) {
    links.push(`<a class="chip-link" href="mailto:${escapeHtml(comp.email)}">Email</a>`);
  }

  const subrubroBadge = (comp.subrubro || "").trim()
    ? `<span class="pill pill-subrubro">${escapeHtml(comp.subrubro.trim())}</span>`
    : "";
  const descHtml = (comp.descripcion || "").trim()
    ? `<p class="stop-desc">${escapeHtml(comp.descripcion.trim())}</p>`
    : "";
  const formattedAddr = formatDisplayAddress(comp.direccion);
  const addrHtml = formattedAddr
    ? `<p class="stop-address"><span class="addr-pin" aria-hidden="true">📍</span><span>${escapeHtml(formattedAddr)}</span></p>`
    : "";

  return `
    <article class="stop-card no-coords-card status-${status}" data-card-id="${escapeHtml(comp.id)}">
      <div class="stop-header">
        <span class="stop-num no-coords-num">S/U</span>
        <div class="stop-title-block">
          <h3 class="stop-name">${escapeHtml(comp.nombre)}</h3>
          <div class="stop-meta">
            <span class="pill">${escapeHtml(comp.rubro)}</span>
            ${subrubroBadge}
            <span class="pill pill-warn">Sin ubicación en Mapa Municipal</span>
          </div>
          ${descHtml}
          ${addrHtml}
        </div>
      </div>
      ${links.length ? `<div class="stop-links">${links.join("")}</div>` : ""}
      <div class="status-pills">${statusBtns}</div>
      <input
        type="text"
        class="note-input"
        data-note-company="${escapeHtml(comp.id)}"
        value="${escapeHtml(note)}"
        placeholder="Notas (ej. enviado por web/Instagram)"
      />
    </article>
  `;
}

function bindStopCardHandlers(container) {
  container.querySelectorAll(".status-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cid = btn.getAttribute("data-company-id");
      const st = btn.getAttribute("data-status");
      updateCompanyStatus(cid, st);
    });
  });

  container.querySelectorAll("[data-note-company]").forEach((input) => {
    let debounce = null;
    input.addEventListener("input", () => {
      const cid = input.getAttribute("data-note-company");
      clearTimeout(debounce);
      debounce = setTimeout(() => {
        const val = input.value.trim();
        if (val) {
          state.notes[cid] = val;
        } else {
          delete state.notes[cid];
        }
        saveState();
      }, 250);
    });
  });

  container.querySelectorAll("[data-focus-company]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cid = btn.getAttribute("data-focus-company");
      focusCompanyOnMap(cid);
    });
  });

  container.querySelectorAll("[data-highlight-multi]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cid = btn.getAttribute("data-highlight-multi");
      focusCompanyOnMap(cid, { highlightMulti: true });
    });
  });
}

function focusCompanyOnMap(companyId, { highlightMulti = false } = {}) {
  const comp = currentOrderedStops.find((c) => c.id === companyId);
  const marker = markerByCompanyId.get(companyId);
  if (!comp || !marker || !map) return;

  // En móvil cambiamos automáticamente a la vista de mapa
  if (window.innerWidth < 900) {
    setMobileView("map");
  }

  setTimeout(() => {
    map.invalidateSize();
    if (highlightMulti && comp._resolvedSecondaries.length > 0) {
      const pts = [
        [comp.lat, comp.lng],
        ...comp._resolvedSecondaries.map((s) => [s.lat, s.lng]),
      ];
      map.fitBounds(L.latLngBounds(pts), { padding: [60, 60], maxZoom: 17 });
      drawMultiLocationConnection(comp);
    } else {
      map.setView([comp.lat, comp.lng], 17, { animate: true });
    }
    marker.openPopup();
  }, 60);
}

function updateCompanyStatus(companyId, newStatus) {
  if (!STATUS_META[newStatus]) return;
  state.statuses[companyId] = newStatus;
  saveState();

  // Actualizar icono del pin en el mapa sin cerrar el popup abierto
  const idx = currentOrderedStops.findIndex((c) => c.id === companyId);
  const marker = markerByCompanyId.get(companyId);
  if (idx !== -1 && marker) {
    const comp = currentOrderedStops[idx];
    const hasMulti = (comp._resolvedSecondaries || []).length > 0;
    marker.setIcon(createPrimaryIcon(idx + 1, newStatus, hasMulti));
    marker.setZIndexOffset(newStatus === "pendiente" ? 500 : 250);
    if (marker.isPopupOpen()) {
      const popupEl = marker.getPopup()?.getElement();
      if (popupEl) {
        popupEl.querySelectorAll("[data-popup-status]").forEach((btn) => {
          btn.classList.toggle("active", btn.getAttribute("data-popup-status") === newStatus);
        });
      }
    }
  }

  // Actualizar tarjetas de Modo Caminata y barra de progreso
  const { allSelectedWithCoords, withoutCoords } = getSelectionBuckets();
  renderWalkPanel(currentOrderedStops, withoutCoords, allSelectedWithCoords);
}

// ---------------------------------------------------------------------------
// Panel de filtros, rubros y selector individual
// ---------------------------------------------------------------------------

function renderRubrosCheckboxes() {
  const container = document.getElementById("rubros-container");
  if (!container) return;

  const counts = {};
  for (const c of state.companies) {
    counts[c.rubro] = (counts[c.rubro] || 0) + 1;
  }

  const rubros = RUBRO_ORDER.filter((r) => counts[r] > 0);
  // Sumar cualquier rubro extra no contemplado en RUBRO_ORDER
  for (const r of Object.keys(counts)) {
    if (!rubros.includes(r)) rubros.push(r);
  }

  container.innerHTML = rubros
    .map((rubro) => {
      const checked = state.selectedRubros.has(rubro) ? "checked" : "";
      const withCoords = state.companies.filter((c) => c.rubro === rubro && hasValidCoords(c)).length;
      const total = counts[rubro];
      const countLabel = withCoords === total ? `${total}` : `${withCoords}/${total} GPS`;
      return `
        <label class="rubro-item">
          <span class="rubro-item-left">
            <input type="checkbox" data-rubro="${escapeHtml(rubro)}" ${checked} />
            <span>${escapeHtml(rubro)}</span>
          </span>
          <span class="pill">${countLabel}</span>
        </label>
      `;
    })
    .join("");

  container.querySelectorAll("input[data-rubro]").forEach((cb) => {
    cb.addEventListener("change", () => {
      const r = cb.getAttribute("data-rubro");
      if (cb.checked) state.selectedRubros.add(r);
      else state.selectedRubros.delete(r);

      // Al tocar rubros, limpiar overrides manuales solo si el usuario cambia filtro de lista pegada no;
      // mantenemos overrides manuales explícitos salvo que use "Restablecer manuales".
      saveState();
      recalculateAndRender({ fitBounds: true });
    });
  });
}

function renderCompanySelector() {
  const listEl = document.getElementById("company-selector-list");
  const countEl = document.getElementById("company-list-count");
  const resetOverridesBtn = document.getElementById("btn-reset-overrides");
  if (!listEl) return;

  const q = normalizeText(state.searchQuery);
  const filtered = state.companies.filter((c) => {
    if (!q) return true;
    const hay = normalizeText(
      `${c.nombre} ${c.nombre_mapa || ""} ${c.rubro} ${c.subrubro || ""} ${c.descripcion || ""} ${c.direccion || ""}`
    );
    return hay.includes(q);
  });

  if (countEl) countEl.textContent = String(filtered.length);
  if (resetOverridesBtn) {
    resetOverridesBtn.classList.toggle("hidden", Object.keys(state.manualOverrides).length === 0);
  }

  if (filtered.length === 0) {
    listEl.innerHTML = `<div class="empty-state" style="border:0;border-radius:0;">Sin resultados para "${escapeHtml(state.searchQuery)}".</div>`;
    return;
  }

  listEl.innerHTML = filtered
    .map((c) => {
      const hasCoords = hasValidCoords(c);
      const checked = isCompanySelectedBase(c) ? "checked" : "";
      const multiCount = (c.ubicaciones_adicionales || []).length;
      const subrubroText = (c.subrubro || "").trim();
      const webLink = c.web
        ? `<a href="${escapeHtml(c.web)}" target="_blank" rel="noopener" style="color:var(--primary);text-decoration:none;">Web ↗</a>`
        : "";

      return `
        <label class="selector-row ${hasCoords ? "" : "no-coords-row"}">
          <input
            type="checkbox"
            data-select-company="${escapeHtml(c.id)}"
            ${checked}
            ${hasCoords ? "" : "disabled"}
          />
          <div class="selector-row-info">
            <span class="selector-row-name">${escapeHtml(c.nombre)}</span>
            <div class="selector-row-sub">
              <span>${escapeHtml(c.rubro)}${subrubroText ? ` · ${escapeHtml(subrubroText)}` : ""}</span>
              ${!hasCoords ? `<span class="pill pill-warn">Sin ubicación en Mapa Municipal</span>` : ""}
              ${multiCount > 0 ? `<span class="pill pill-multi">+${multiCount} lote${multiCount > 1 ? "s" : ""}</span>` : ""}
              ${webLink}
            </div>
          </div>
        </label>
      `;
    })
    .join("");

  listEl.querySelectorAll("input[data-select-company]").forEach((cb) => {
    cb.addEventListener("change", () => {
      const cid = cb.getAttribute("data-select-company");
      state.manualOverrides[cid] = cb.checked;
      saveState();
      recalculateAndRender({ fitBounds: false });
    });
  });
}

function renderStartCompanySelect(availableCompanies) {
  const select = document.getElementById("start-company-select");
  if (!select) return;

  const sorted = availableCompanies.slice().sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
  const prev = state.startCompanyId;

  select.innerHTML =
    `<option value="">Elegí una empresa…</option>` +
    sorted
      .map(
        (c) =>
          `<option value="${escapeHtml(c.id)}" ${c.id === prev ? "selected" : ""}>${escapeHtml(c.nombre)} (${escapeHtml(c.rubro)})</option>`
      )
      .join("");
}

function syncRouteControlsFromState() {
  const startModeEl = document.getElementById("start-mode");
  const gpsControls = document.getElementById("gps-controls");
  const startCompGroup = document.getElementById("start-company-group");
  const btnRound = document.getElementById("btn-roundtrip");
  const btnOneWay = document.getElementById("btn-oneway");
  const minInput = document.getElementById("minutes-per-stop");
  const pasteInput = document.getElementById("paste-list-input");
  const pastePill = document.getElementById("paste-active-pill");

  if (startModeEl) startModeEl.value = state.startMode;
  if (gpsControls) gpsControls.classList.toggle("hidden", state.startMode !== "gps");
  if (startCompGroup) startCompGroup.classList.toggle("hidden", state.startMode !== "company");

  if (btnRound && btnOneWay) {
    btnRound.classList.toggle("active", state.roundTrip);
    btnOneWay.classList.toggle("active", !state.roundTrip);
  }
  if (minInput) minInput.value = String(state.minutesPerStop);
  if (pasteInput && pasteInput.value !== state.pastedText) {
    pasteInput.value = state.pastedText;
  }
  if (pastePill) {
    pastePill.classList.toggle("hidden", state.pastedMatchedIds === null);
  }
}

// ---------------------------------------------------------------------------
// GPS del usuario
// ---------------------------------------------------------------------------

function requestUserGps() {
  const statusEl = document.getElementById("gps-status-text");
  if (!("geolocation" in navigator)) {
    if (statusEl) statusEl.textContent = "GPS no soportado en este navegador";
    showToast("Tu navegador no soporta geolocalización.");
    return;
  }

  if (statusEl) statusEl.textContent = "Obteniendo señal GPS…";
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      state.gpsPoint = {
        lat: pos.coords.latitude,
        lng: pos.coords.longitude,
        accuracy: Math.round(pos.coords.accuracy || 0),
      };
      if (statusEl) {
        statusEl.textContent = `GPS fijado (±${state.gpsPoint.accuracy} m)`;
      }
      showToast("Ubicación GPS fijada. Recalculando ruta…");
      recalculateAndRender({ fitBounds: true });
    },
    (err) => {
      const msg =
        err.code === 1
          ? "Permiso de ubicación denegado"
          : err.code === 2
          ? "Señal GPS no disponible"
          : "Tiempo de espera agotado";
      if (statusEl) statusEl.textContent = msg;
      showToast(`No se pudo obtener GPS: ${msg}`);
    },
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 15000 }
  );
}

// ---------------------------------------------------------------------------
// Filtro de lista pegada (fuzzy matching)
// ---------------------------------------------------------------------------

function applyPastedList(silent = false) {
  const input = document.getElementById("paste-list-input");
  const feedback = document.getElementById("paste-feedback");
  const raw = input ? input.value : state.pastedText;
  state.pastedText = raw;

  if (!raw.trim()) {
    state.pastedMatchedIds = null;
    state.pastedSummary = null;
    if (feedback) feedback.classList.add("hidden");
    syncRouteControlsFromState();
    saveState();
    if (!silent) recalculateAndRender({ fitBounds: true });
    return;
  }

  const { matchedIds, matchedDetails, unmatchedLines } = matchPastedCompanyList(raw, state.companies);
  state.pastedMatchedIds = matchedIds;
  state.manualOverrides = {}; // La lista pegada manda hasta que el usuario toque checkboxes manuales
  state.pastedSummary = { matchedCount: matchedDetails.length, unmatchedLines };

  if (feedback) {
    const missHtml =
      unmatchedLines.length > 0
        ? `<br/><strong>Sin coincidencia (${unmatchedLines.length}):</strong> ${unmatchedLines.map(escapeHtml).join(", ")}`
        : "";
    feedback.innerHTML = `<strong>${matchedIds.size} empresa(s) encontrada(s)</strong> de ${matchedDetails.length + unmatchedLines.length} línea(s).${missHtml}`;
    feedback.classList.remove("hidden");
  }

  syncRouteControlsFromState();
  saveState();
  if (!silent) {
    showToast(`Filtro fuzzy aplicado: ${matchedIds.size} empresas.`);
    recalculateAndRender({ fitBounds: true });
  }
}

// ---------------------------------------------------------------------------
// Exportar / Importar JSON
// ---------------------------------------------------------------------------

function exportBackupJson() {
  const backup = {
    app: "ruta-pimdp",
    version: 1,
    exportedAt: new Date().toISOString(),
    selectedRubros: Array.from(state.selectedRubros),
    manualOverrides: state.manualOverrides,
    statuses: state.statuses,
    notes: state.notes,
    activeGid: state.activeGid,
    roundTrip: state.roundTrip,
    minutesPerStop: state.minutesPerStop,
    onlyPending: state.onlyPending,
  };

  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const dateStr = new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = `estado-ruta-pimdp-${dateStr}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast("Respaldo JSON descargado.");
}

async function importBackupJson(file) {
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object") {
      throw new Error("Formato JSON inválido");
    }

    if (Array.isArray(parsed.selectedRubros)) {
      state.selectedRubros = new Set(parsed.selectedRubros);
    }
    if (parsed.manualOverrides && typeof parsed.manualOverrides === "object") {
      state.manualOverrides = parsed.manualOverrides;
    }
    if (parsed.statuses && typeof parsed.statuses === "object") {
      state.statuses = parsed.statuses;
    }
    if (parsed.notes && typeof parsed.notes === "object") {
      state.notes = parsed.notes;
    }
    if (parsed.activeGid && typeof parsed.activeGid === "object") {
      state.activeGid = parsed.activeGid;
    }
    if (typeof parsed.roundTrip === "boolean") {
      state.roundTrip = parsed.roundTrip;
    }
    if (typeof parsed.minutesPerStop === "number") {
      state.minutesPerStop = parsed.minutesPerStop;
    }
    if (typeof parsed.onlyPending === "boolean") {
      state.onlyPending = parsed.onlyPending;
    }

    saveState();
    renderRubrosCheckboxes();
    syncRouteControlsFromState();
    await recalculateAndRender({ fitBounds: true });
    showToast("Respaldo JSON restaurado correctamente.");
  } catch (err) {
    showToast(`No se pudo importar el JSON: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Navegación responsive (Desktop tabs + Mobile bottom nav)
// ---------------------------------------------------------------------------

function setDesktopTab(panelName) {
  state.desktopTab = panelName;
  document.querySelectorAll(".desktop-tab").forEach((btn) => {
    const active = btn.getAttribute("data-panel") === panelName;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  document.getElementById("panel-walk")?.classList.toggle("active", panelName === "walk");
  document.getElementById("panel-filters")?.classList.toggle("active", panelName === "filters");
}

function setMobileView(viewName) {
  state.mobileView = viewName;
  document.body.setAttribute("data-mobile-view", viewName);
  document.querySelectorAll(".mobile-nav-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-mobile-target") === viewName);
  });
  if (viewName === "map" && map) {
    setTimeout(() => map.invalidateSize(), 60);
  }
}

// ---------------------------------------------------------------------------
// Carga de datos y wiring de eventos
// ---------------------------------------------------------------------------

async function loadDataset() {
  try {
    const resp = await fetch("./data/empresas.json", { cache: "no-cache" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    try {
      localStorage.setItem(STORAGE_DATA_CACHE_KEY, JSON.stringify(data));
    } catch {
      // Ignorar si quota llena
    }
    return data;
  } catch (err) {
    // Fallback offline desde cache local
    const cached = localStorage.getItem(STORAGE_DATA_CACHE_KEY);
    if (cached) {
      showToast("Modo offline: usando datos en caché local.");
      return JSON.parse(cached);
    }
    throw err;
  }
}

function bindGlobalEvents() {
  // Desktop tabs
  document.querySelectorAll(".desktop-tab").forEach((btn) => {
    btn.addEventListener("click", () => setDesktopTab(btn.getAttribute("data-panel")));
  });

  // Mobile nav
  document.querySelectorAll(".mobile-nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => setMobileView(btn.getAttribute("data-mobile-target")));
  });

  // Punto de inicio
  document.getElementById("start-mode")?.addEventListener("change", (ev) => {
    state.startMode = ev.target.value;
    syncRouteControlsFromState();
    saveState();
    if (state.startMode === "gps" && !state.gpsPoint) {
      requestUserGps();
    } else {
      recalculateAndRender({ fitBounds: true });
    }
  });

  document.getElementById("btn-locate-gps")?.addEventListener("click", requestUserGps);

  document.getElementById("start-company-select")?.addEventListener("change", (ev) => {
    state.startCompanyId = ev.target.value;
    saveState();
    recalculateAndRender({ fitBounds: true });
  });

  // Tipo de recorrido
  document.getElementById("btn-roundtrip")?.addEventListener("click", () => {
    if (state.roundTrip) return;
    state.roundTrip = true;
    syncRouteControlsFromState();
    saveState();
    recalculateAndRender({ fitBounds: false });
  });

  document.getElementById("btn-oneway")?.addEventListener("click", () => {
    if (!state.roundTrip) return;
    state.roundTrip = false;
    syncRouteControlsFromState();
    saveState();
    recalculateAndRender({ fitBounds: false });
  });

  // Minutos por portería
  document.getElementById("minutes-per-stop")?.addEventListener("input", (ev) => {
    const v = Math.max(0, Math.min(60, Number(ev.target.value) || 0));
    state.minutesPerStop = v;
    saveState();
    renderTopMetrics(currentOrderedStops, currentRouteResult);
  });

  // Botón recalcular
  document.getElementById("btn-recalculate")?.addEventListener("click", () => {
    recalculateAndRender({ fitBounds: true });
    showToast("Ruta óptima recalculada.");
  });

  // Solo pendientes (tanto en Walk como en botón flotante del mapa)
  const triggerOnlyPending = () => {
    state.onlyPending = true;
    saveState();
    recalculateAndRender({ fitBounds: true });
    showToast("Ruta recalculada solo con empresas pendientes.");
  };

  document.getElementById("btn-only-pending")?.addEventListener("click", triggerOnlyPending);

  document.getElementById("btn-show-all-stops")?.addEventListener("click", () => {
    state.onlyPending = false;
    saveState();
    recalculateAndRender({ fitBounds: true });
    showToast("Mostrando todas las empresas del filtro.");
  });

  document.getElementById("btn-map-only-pending")?.addEventListener("click", () => {
    state.onlyPending = !state.onlyPending;
    saveState();
    recalculateAndRender({ fitBounds: true });
    showToast(
      state.onlyPending
        ? "Ruta filtrada solo con pendientes."
        : "Mostrando todas las empresas del filtro."
    );
  });

  document.getElementById("btn-fit-route")?.addEventListener("click", () => {
    fitMapToCurrentRoute(getActiveStartPoint(currentOrderedStops), currentOrderedStops);
  });

  // Atajos de rubros
  document.getElementById("btn-rubros-default")?.addEventListener("click", () => {
    state.selectedRubros = new Set(DEFAULT_RUBROS);
    state.pastedMatchedIds = null;
    state.pastedText = "";
    state.manualOverrides = {};
    saveState();
    renderRubrosCheckboxes();
    syncRouteControlsFromState();
    document.getElementById("paste-feedback")?.classList.add("hidden");
    recalculateAndRender({ fitBounds: true });
  });

  document.getElementById("btn-rubros-all")?.addEventListener("click", () => {
    state.selectedRubros = new Set(state.companies.map((c) => c.rubro));
    state.pastedMatchedIds = null;
    state.manualOverrides = {};
    saveState();
    renderRubrosCheckboxes();
    syncRouteControlsFromState();
    recalculateAndRender({ fitBounds: true });
  });

  document.getElementById("btn-rubros-none")?.addEventListener("click", () => {
    state.selectedRubros = new Set();
    state.pastedMatchedIds = null;
    state.manualOverrides = {};
    saveState();
    renderRubrosCheckboxes();
    syncRouteControlsFromState();
    recalculateAndRender({ fitBounds: false });
  });

  // Lista pegada fuzzy
  document.getElementById("btn-apply-paste")?.addEventListener("click", () => applyPastedList(false));
  document.getElementById("btn-clear-paste")?.addEventListener("click", () => {
    const input = document.getElementById("paste-list-input");
    if (input) input.value = "";
    state.pastedText = "";
    state.pastedMatchedIds = null;
    document.getElementById("paste-feedback")?.classList.add("hidden");
    syncRouteControlsFromState();
    saveState();
    recalculateAndRender({ fitBounds: true });
    showToast("Lista pegada limpiada.");
  });

  // Buscador individual
  document.getElementById("company-search")?.addEventListener("input", (ev) => {
    state.searchQuery = ev.target.value;
    renderCompanySelector();
  });

  document.getElementById("btn-reset-overrides")?.addEventListener("click", () => {
    state.manualOverrides = {};
    saveState();
    recalculateAndRender({ fitBounds: true });
    showToast("Selecciones manuales restablecidas.");
  });

  // Exportar / importar / resetear estados
  document.getElementById("btn-export-json")?.addEventListener("click", exportBackupJson);

  document.getElementById("input-import-json")?.addEventListener("change", (ev) => {
    const file = ev.target.files?.[0];
    if (file) {
      importBackupJson(file);
      ev.target.value = "";
    }
  });

  document.getElementById("btn-reset-statuses")?.addEventListener("click", () => {
    if (!confirm("¿Reiniciar todos los estados y notas a Pendiente?")) return;
    state.statuses = {};
    state.notes = {};
    state.onlyPending = false;
    saveState();
    recalculateAndRender({ fitBounds: true });
    showToast("Estados y notas reiniciados.");
  });

  window.addEventListener("resize", () => {
    if (map) map.invalidateSize();
  });
}

function registerServiceWorker() {
  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
    navigator.serviceWorker
      .register("./sw.js", { updateViaCache: "none" })
      .then((reg) => reg.update().catch(() => {}))
      .catch(() => {
        // Silencioso si no aplica
      });
  }
}

async function init() {
  loadSavedState();
  initMap();
  bindGlobalEvents();
  registerServiceWorker();

  try {
    state.companies = await loadDataset();
  } catch (err) {
    const banner = document.getElementById("fatal-banner");
    if (banner) {
      banner.innerHTML = `
        <strong>No se pudo cargar <code>data/empresas.json</code>.</strong><br/>
        Si abriste <code>index.html</code> directamente como archivo (<code>file://</code>), levantá un servidor estático local:<br/>
        <code>python -m http.server 8000</code> y abrí <code>http://localhost:8000</code>.
      `;
      banner.classList.remove("hidden");
    }
    return;
  }

  renderRubrosCheckboxes();
  syncRouteControlsFromState();

  if (state.pastedText && state.pastedText.trim()) {
    applyPastedList(true);
  }

  await recalculateAndRender({ fitBounds: true });
}

init();
