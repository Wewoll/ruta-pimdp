/**
 * Optimizador TSP a pie (Nearest Neighbor + mejora local 2-opt)
 * y utilidades de distancia Haversine + fuzzy matching para listas pegadas.
 */

const EARTH_RADIUS_KM = 6371.0088;

export function toRad(deg) {
  return (deg * Math.PI) / 180;
}

/**
 * Distancia geodésica Haversine en kilómetros.
 */
export function haversineKm(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Construye una matriz de distancias Haversine entre los nodos dados.
 * nodes[0] es siempre el punto de inicio.
 */
function buildDistanceMatrix(nodes) {
  const n = nodes.length;
  const dist = Array.from({ length: n }, () => new Float64Array(n));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const d = haversineKm(nodes[i], nodes[j]);
      dist[i][j] = d;
      dist[j][i] = d;
    }
  }
  return dist;
}

/**
 * Calcula la longitud total de una ruta representada por índices en dist.
 * Si roundTrip es true, suma el regreso del último nodo al índice 0.
 */
function routeLength(order, dist, roundTrip) {
  let total = 0;
  for (let i = 0; i < order.length - 1; i++) {
    total += dist[order[i]][order[i + 1]];
  }
  if (roundTrip && order.length > 1) {
    total += dist[order[order.length - 1]][order[0]];
  }
  return total;
}

/**
 * Construye una solución inicial voraz (Nearest Neighbor) partiendo desde índice 0.
 */
function nearestNeighbor(n, dist) {
  const visited = new Uint8Array(n);
  const order = [0];
  visited[0] = 1;

  for (let step = 1; step < n; step++) {
    const curr = order[order.length - 1];
    let bestNext = -1;
    let bestDist = Infinity;

    for (let candidate = 1; candidate < n; candidate++) {
      if (!visited[candidate] && dist[curr][candidate] < bestDist) {
        bestDist = dist[curr][candidate];
        bestNext = candidate;
      }
    }

    if (bestNext !== -1) {
      visited[bestNext] = 1;
      order.push(bestNext);
    }
  }
  return order;
}

/**
 * Mejora local 2-opt manteniendo fijo el nodo de inicio (índice 0).
 * Funciona tanto para circuito cerrado (roundTrip = true) como abierto (roundTrip = false).
 */
function twoOpt(order, dist, roundTrip) {
  const n = order.length;
  if (n <= 3) return order;

  const best = order.slice();
  let improved = true;
  let iterations = 0;
  const MAX_ITERATIONS = 500;
  const EPS = 1e-9;

  while (improved && iterations < MAX_ITERATIONS) {
    improved = false;
    iterations++;

    // i comienza en 1 para no mover el punto de inicio best[0]
    for (let i = 1; i < n - 1; i++) {
      for (let k = i + 1; k < n; k++) {
        const a = best[i - 1];
        const b = best[i];
        const c = best[k];

        let delta = 0;
        if (k < n - 1) {
          const d = best[k + 1];
          delta = dist[a][c] + dist[b][d] - (dist[a][b] + dist[c][d]);
        } else if (roundTrip) {
          // Arista final vuelve a best[0]
          const d = best[0];
          delta = dist[a][c] + dist[b][d] - (dist[a][b] + dist[c][d]);
        } else {
          // Camino abierto: no hay arista saliente desde c
          delta = dist[a][c] - dist[a][b];
        }

        if (delta < -EPS) {
          // Invertir segmento [i..k]
          let left = i;
          let right = k;
          while (left < right) {
            const tmp = best[left];
            best[left] = best[right];
            best[right] = tmp;
            left++;
            right--;
          }
          improved = true;
        }
      }
    }
  }

  return best;
}

/**
 * Optimiza el orden de visita de un listado de empresas desde un punto de inicio.
 *
 * @param {{lat: number, lng: number, id?: string}} startPoint
 * @param {Array<{id: string, lat: number, lng: number}>} stops
 * @param {{ roundTrip?: boolean }} options
 * @returns {{ orderedStops: Array, totalHaversineKm: number }}
 */
export function optimizeRoute(startPoint, stops, { roundTrip = true } = {}) {
  const validStops = stops.filter(
    (s) => typeof s.lat === "number" && typeof s.lng === "number" && !Number.isNaN(s.lat) && !Number.isNaN(s.lng)
  );

  if (validStops.length === 0) {
    return { orderedStops: [], totalHaversineKm: 0 };
  }

  if (validStops.length === 1) {
    const d = haversineKm(startPoint, validStops[0]);
    return {
      orderedStops: validStops.slice(),
      totalHaversineKm: roundTrip ? d * 2 : d,
    };
  }

  // Si el inicio coincide con una empresa seleccionada, la colocamos primera y optimizamos el resto
  const startStopIndex = startPoint.companyId
    ? validStops.findIndex((s) => s.id === startPoint.companyId)
    : -1;

  let fixedFirst = null;
  let remaining = validStops;
  if (startStopIndex !== -1) {
    fixedFirst = validStops[startStopIndex];
    remaining = validStops.filter((_, idx) => idx !== startStopIndex);
  }

  const originNode = fixedFirst
    ? { lat: fixedFirst.lat, lng: fixedFirst.lng }
    : { lat: startPoint.lat, lng: startPoint.lng };

  const nodes = [originNode, ...remaining];
  const dist = buildDistanceMatrix(nodes);

  // Ejecutar Nearest Neighbor + 2-opt
  let bestOrder = twoOpt(nearestNeighbor(nodes.length, dist), dist, roundTrip);
  let bestLen = routeLength(bestOrder, dist, roundTrip);

  // Para conjuntos medianos (<= 45 paradas), probamos además multi-start variando la primera parada
  // para obtener recorridos todavía más cortos con costo de milisegundos.
  if (remaining.length >= 4 && remaining.length <= 45) {
    for (let firstIdx = 1; firstIdx < nodes.length; firstIdx++) {
      const visited = new Uint8Array(nodes.length);
      visited[0] = 1;
      visited[firstIdx] = 1;
      const candidate = [0, firstIdx];

      for (let step = 2; step < nodes.length; step++) {
        const curr = candidate[candidate.length - 1];
        let next = -1;
        let minD = Infinity;
        for (let j = 1; j < nodes.length; j++) {
          if (!visited[j] && dist[curr][j] < minD) {
            minD = dist[curr][j];
            next = j;
          }
        }
        if (next !== -1) {
          visited[next] = 1;
          candidate.push(next);
        }
      }

      const improved = twoOpt(candidate, dist, roundTrip);
      const len = routeLength(improved, dist, roundTrip);
      if (len < bestLen - 1e-9) {
        bestLen = len;
        bestOrder = improved;
      }
    }
  }

  const orderedRemaining = bestOrder.slice(1).map((nodeIdx) => remaining[nodeIdx - 1]);
  const orderedStops = fixedFirst ? [fixedFirst, ...orderedRemaining] : orderedRemaining;

  return {
    orderedStops,
    totalHaversineKm: bestLen,
  };
}

// ---------------------------------------------------------------------------
// Normalización y fuzzy matching en frontend (para filtro de lista pegada)
// ---------------------------------------------------------------------------

const STOPWORDS = new Set([
  "sa",
  "srl",
  "saic",
  "sacif",
  "saci",
  "sau",
  "sas",
  "ltda",
  "cia",
  "hnos",
  "hijos",
  "y",
  "e",
  "de",
  "del",
  "la",
  "el",
]);

export function normalizeText(str) {
  if (!str) return "";
  return str
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/['´’`]/g, "")
    .replace(/\bs\.?\s*a\.?\s*c\.?\s*i\.?\s*f\.?\b/g, " ")
    .replace(/\bs\.?\s*a\.?\s*i\.?\s*c\.?\b/g, " ")
    .replace(/\bs\.?\s*r\.?\s*l\.?\b/g, " ")
    .replace(/\bs\.?\s*a\.?\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function getCleanTokens(str) {
  return normalizeText(str)
    .split(/\s+/)
    .filter((t) => t && !STOPWORDS.has(t));
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  const prev = new Array(b.length + 1);
  const curr = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }
  return prev[b.length];
}

function stringSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  return 1 - levenshtein(a, b) / maxLen;
}

/**
 * Puntúa similitud entre una línea pegada por el usuario y una empresa del dataset.
 */
export function fuzzyScoreCompany(queryLine, company) {
  const qNorm = normalizeText(queryLine);
  const qTokens = getCleanTokens(queryLine);
  if (!qNorm || qTokens.length === 0) return 0;

  const candidates = [company.nombre, company.nombre_mapa].filter(Boolean);
  let best = 0;

  for (const rawName of candidates) {
    const segments = [rawName, ...rawName.split(/\s*(?:\/|–|—|\s-\s)\s*/)];
    for (const seg of segments) {
      const sNorm = normalizeText(seg);
      const sTokens = getCleanTokens(seg);
      if (!sNorm || sTokens.length === 0) continue;

      if (qNorm === sNorm) return 1.0;

      // Coincidencia directa por inclusión de palabra distintiva
      if (qNorm.length >= 4 && (sNorm.includes(qNorm) || qNorm.includes(sNorm))) {
        best = Math.max(best, 0.9);
      }

      // Cobertura de tokens de la consulta sobre los tokens de la empresa
      let matchedSum = 0;
      for (const qt of qTokens) {
        let tokBest = 0;
        for (const st of sTokens) {
          if (qt === st) {
            tokBest = 1;
            break;
          }
          if (qt.length >= 4 && (st.startsWith(qt) || qt.startsWith(st))) {
            tokBest = Math.max(tokBest, 0.88);
          } else if (qt.length >= 4 && st.length >= 4) {
            const sim = stringSimilarity(qt, st);
            if (sim >= 0.72) tokBest = Math.max(tokBest, sim);
          }
        }
        matchedSum += tokBest;
      }
      const coverage = matchedSum / qTokens.length;
      const wholeSim = stringSimilarity(qTokens.join(" "), sTokens.join(" "));
      best = Math.max(best, 0.72 * coverage + 0.28 * wholeSim);
    }
  }

  return best;
}

/**
 * Dado un texto con nombres de empresas (uno por línea), devuelve IDs matcheados y líneas sin match.
 */
export function matchPastedCompanyList(rawText, companies, threshold = 0.68) {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const matchedIds = new Set();
  const matchedDetails = [];
  const unmatchedLines = [];

  for (const line of lines) {
    let bestCompany = null;
    let bestScore = 0;

    for (const comp of companies) {
      const sc = fuzzyScoreCompany(line, comp);
      if (sc > bestScore) {
        bestScore = sc;
        bestCompany = comp;
      }
    }

    if (bestCompany && bestScore >= threshold) {
      matchedIds.add(bestCompany.id);
      matchedDetails.push({ query: line, company: bestCompany, score: bestScore });
    } else {
      unmatchedLines.push(line);
    }
  }

  return { matchedIds, matchedDetails, unmatchedLines };
}
