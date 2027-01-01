/* Phone-first OSM road loader for World.
 * Runs in the browser, requests one small geographic tile at a time,
 * and persists raw road ways in IndexedDB on this device.
 * The geographic cache grid is NOT the game's custom polygon territory.
 */
(() => {
    "use strict";

    const TILE_DEGREES = 0.02;
    const SEGMENT_LENGTH_M = 200;
    const REPAIR_COST_PER_200M = 25;
    // Maximální rychlost podle stavu silnice (km/h).
    const ROAD_SPEED_PROFILES = {
        felicia: { red: 20, orange: 45, green: 80 },
        liaz: { red: 20, orange: 45, green: 80 },
        fabia: { red: 20, orange: 50, green: 100 },
        caddy: { red: 20, orange: 50, green: 100 },
        smalltractor: { red: 20, orange: 30, green: 50 },
        largetractor: { red: 20, orange: 45, green: 80 },
        multicar: { red: 12, orange: 25, green: 35 }
    };
    const REPAIR_DURATION_MS = 15000; // Multikára: 15 sekund na 200m úsek.
    const VEHICLE_POLL_MS = 5000;
    const TERRAIN_SPEED_MPS = 10 / 3.6;
    const LIAZ_REPAIR_DURATION_MS = 8000;
    const LIAZ_REPAIR_COST_PER_200M = 40;
    const FINISHER_SPEED_MPS = 18 / 3.6;
    const FINISHER_WORK_DURATION_MS = 45000;
    const FINISHER_COST_PER_200M = 350;
    const MODERN_FINISHER_SPEED_MPS = 30 / 3.6;
    const MODERN_FINISHER_WORK_DURATION_MS = 30000;
    const MODERN_FINISHER_COST_PER_200M = 300;
    const SCAN_INTERVAL_MS = 12000;
    const REQUEST_GAP_MS = 10000;
    const MAX_NEW_TILES_PER_SCAN = 8;
    const DB_NAME = "world-road-cache";
    const DB_VERSION = 2;
    const STATUS_ID = "roadDataStatus";
    const HIGHWAY_CLASSES = new Set([
        "motorway", "motorway_link", "trunk", "trunk_link",
        "primary", "primary_link", "secondary", "secondary_link",
        "tertiary", "tertiary_link", "unclassified", "residential",
        "living_street", "road"
    ]);
    // Primary public instance: Private.coffee (formerly Kumi Systems).
    // VK Maps is a second independent public instance; overpass-api.de is
    // retained only as a last fallback because its public status is degraded.
    const OVERPASS_ENDPOINTS = [
        "https://overpass.private.coffee/api/interpreter",
        "https://maps.vk.com/osm/tools/overpass/api/interpreter",
        "https://overpass-api.de/api/interpreter"
    ];

    const roadLayer = L.featureGroup().addTo(map);
    const cachedTiles = new Set();
    const queuedTiles = [];
    const inFlightTiles = new Set();
    const retryAtByTile = new Map();
    const allWays = new Map();
    let dbPromise;
    let workerRunning = false;
    let scanRunning = false;
    let lastPolygonSignature = "";
    let lastRequestAt = 0;
    let totalWays = 0;
    let totalSegments = 0;
    const segmentStates = new Map();
    let segmentLayerById = new Map();
    const segmentObjects = new Map();
    // Segments already downloaded but still outside the territory, indexed
    // by midpoint. Territory growth checks only cells in the changed strip.
    const inactiveSegmentsByCell = new Map();
    const inactiveSegmentCellById = new Map();
    let roadGraph = new Map();
    const graphNodeGrid = new Map(); // cell -> node keys, for nearest-node lookup
    const segmentsByNodeKey = new Map(); // node key -> segments touching it
    let vehicleMarker = null;
    let vehicleBusy = false;
    let vehicleTimer = null;
    let vehiclePosition = null;
    let vehicleStatusText = "Čeká na základnu.";
    const liazMarkers = new Map();
    const liazBusy = new Set();
    const liazTimers = new Map();
    const liazPositions = new Map();
    const finisherMarkers = new Map();
    const finisherBusy = new Set();
    const finisherTimers = new Map();
    const finisherPositions = new Map();
    const modernFinisherMarkers = new Map();
    const modernFinisherBusy = new Set();
    const modernFinisherTimers = new Map();
    const modernFinisherPositions = new Map();
    const claimedSegments = new Set();
    const claimedSegmentPoints = new Map(); // id -> {kind, point:[lon,lat]}
    const TERRITORY_RADIUS_M = 10000, TERRITORY_PENALTY_M = 25000;
    function territoryPenalty(kind, point) {
        if (!kind || !point) return 0;
        for (const claim of claimedSegmentPoints.values()) {
            if (claim.kind === kind && haversine(point, claim.point) < TERRITORY_RADIUS_M) return TERRITORY_PENALTY_M;
        }
        return 0;
    }
    // Vehicles sold while deployed: their cycles/animations must stop
    // immediately instead of finishing the segment or driving home.
    const removedVehicleIds = new Set();
    const VEHICLE_POSITION_STORAGE_KEY = "worldRoadVehiclePositions";

    function readSavedVehiclePosition(vehicleId) {
        try {
            const saved = JSON.parse(localStorage.getItem(VEHICLE_POSITION_STORAGE_KEY) || "{}");
            const point = saved && saved[String(vehicleId)];
            return Array.isArray(point) && point.length >= 2 && point.every(Number.isFinite) ? point.slice(0, 2) : null;
        } catch (_) { return null; }
    }

    const vehiclePositionSaveAt = new Map();
    let vehiclePositionsCache = null;
    let vehiclePositionsDirty = false;
    let vehiclePositionsFlushTimer = null;
    function flushVehiclePositions() {
        if (!vehiclePositionsDirty || !vehiclePositionsCache) return;
        vehiclePositionsDirty = false;
        try {
            localStorage.setItem(VEHICLE_POSITION_STORAGE_KEY, JSON.stringify(vehiclePositionsCache));
        } catch (error) { console.warn("Nepodařilo se uložit polohu vozidla:", error); }
    }
    function saveVehiclePosition(vehicleId, point, force = false) {
        if (!vehicleId || !Array.isArray(point) || point.length < 2 || !point.every(Number.isFinite)) return;
        const now = Date.now(), last = vehiclePositionSaveAt.get(String(vehicleId)) || 0;
        if (!force && now - last < 1000) return;
        vehiclePositionSaveAt.set(String(vehicleId), now);
        if (!vehiclePositionsCache) {
            try { vehiclePositionsCache = JSON.parse(localStorage.getItem(VEHICLE_POSITION_STORAGE_KEY) || "{}") || {}; }
            catch (_) { vehiclePositionsCache = {}; }
        }
        vehiclePositionsCache[String(vehicleId)] = [Number(point[0]), Number(point[1])];
        vehiclePositionsDirty = true;
        if (force) { flushVehiclePositions(); return; }
        if (!vehiclePositionsFlushTimer) {
            vehiclePositionsFlushTimer = setTimeout(() => {
                vehiclePositionsFlushTimer = null;
                flushVehiclePositions();
            }, 3000);
        }
    }
    window.addEventListener("beforeunload", flushVehiclePositions);
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") flushVehiclePositions();
    });

    function clearVehiclePosition(vehicleId) {
        if (vehiclePositionsCache) delete vehiclePositionsCache[String(vehicleId)];
        vehiclePositionsDirty = true;
        flushVehiclePositions();
    }

    const statusNode = document.createElement("div");
    statusNode.id = STATUS_ID;
    statusNode.style.cssText = "margin-top:6px;font-size:13px;color:#365b36;line-height:1.4";
    statusNode.textContent = "Silnice: připravuji mobilní cache…";
    const infoNode = document.getElementById("info");
    if (infoNode) infoNode.appendChild(statusNode);

    map.attributionControl.addAttribution(
        '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a> (silniční data)'
    );

    function openDatabase() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise((resolve, reject) => {
            if (!("indexedDB" in window)) {
                reject(new Error("Tento prohlížeč nepodporuje místní ukládání silnic."));
                return;
            }
            const request = indexedDB.open(DB_NAME, DB_VERSION);
            request.onupgradeneeded = () => {
                const db = request.result;
                if (!db.objectStoreNames.contains("tiles")) {
                    db.createObjectStore("tiles", { keyPath: "id" });
                }
                if (!db.objectStoreNames.contains("ways")) {
                    db.createObjectStore("ways", { keyPath: "id" });
                }
                if (!db.objectStoreNames.contains("segments")) {
                    db.createObjectStore("segments", { keyPath: "id" });
                }
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error || new Error("Nelze otevřít IndexedDB."));
        });
        return dbPromise;
    }

    async function readAll(storeName) {
        const db = await openDatabase();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, "readonly");
            const request = tx.objectStore(storeName).getAll();
            request.onsuccess = () => resolve(request.result || []);
            request.onerror = () => reject(request.error);
        });
    }

    async function saveTileAndWays(tileId, ways) {
        const db = await openDatabase();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(["tiles", "ways"], "readwrite");
            tx.objectStore("tiles").put({ id: tileId, savedAt: Date.now(), wayCount: ways.length });
            const store = tx.objectStore("ways");
            for (const way of ways) {
                store.put({
                    id: String(way.id),
                    highway: way.tags.highway,
                    coordinates: way.geometry.map(p => [Number(p.lon), Number(p.lat)])
                });
            }
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error || new Error("Uložení silnic selhalo."));
            tx.onabort = () => reject(tx.error || new Error("Uložení silnic bylo přerušeno."));
        });
    }

    function tileId(latIndex, lonIndex) {
        return "lat" + latIndex + "_lon" + lonIndex;
    }

    function tilesForPolygon(points) {
        if (!Array.isArray(points) || points.length < 3) return [];
        const lats = points.map(p => Number(p[0]));
        const lons = points.map(p => Number(p[1]));
        if (![...lats, ...lons].every(Number.isFinite)) return [];
        const south = Math.min(...lats), north = Math.max(...lats);
        const west = Math.min(...lons), east = Math.max(...lons);
        const minLat = Math.floor(south / TILE_DEGREES);
        const maxLat = Math.floor((north - 1e-10) / TILE_DEGREES);
        const minLon = Math.floor(west / TILE_DEGREES);
        const maxLon = Math.floor((east - 1e-10) / TILE_DEGREES);
        const result = [];
        for (let lat = minLat; lat <= maxLat; lat++) {
            for (let lon = minLon; lon <= maxLon; lon++) {
                const southEdge = lat * TILE_DEGREES;
                const westEdge = lon * TILE_DEGREES;
                const northEdge = (lat + 1) * TILE_DEGREES;
                const eastEdge = (lon + 1) * TILE_DEGREES;
                const corners = [
                    [southEdge, westEdge], [southEdge, eastEdge],
                    [northEdge, westEdge], [northEdge, eastEdge],
                    [(southEdge + northEdge) / 2, (westEdge + eastEdge) / 2]
                ];
                const cornerInside = typeof isPointInPolygon === "function" &&
                    corners.some(point => isPointInPolygon(point, points));
                const vertexInside = points.some(point =>
                    point[0] >= southEdge && point[0] <= northEdge &&
                    point[1] >= westEdge && point[1] <= eastEdge);
                if (cornerInside || vertexInside) {
                    result.push({
                        id: tileId(lat, lon),
                        south: southEdge,
                        west: westEdge,
                        north: northEdge,
                        east: eastEdge
                    });
                }
            }
        }
        return result;
    }

    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    function retryDelayFromHeader(value) {
        if (!value) return 60000;
        const seconds = Number(value);
        if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds, 300) * 1000;
        const date = Date.parse(value);
        if (Number.isFinite(date)) return Math.max(1000, Math.min(date - Date.now(), 300000));
        return 60000;
    }

    function responseErrorMessage(body) {
        const xmlMessage = body.match(/<(?:remark|error)[^>]*>([\s\S]*?)<\/(?:remark|error)>/i);
        if (xmlMessage) {
            return "Overpass vrátil XML: " + xmlMessage[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 180);
        }
        if (/^\s*<\?xml|^\s*<!doctype html|^\s*<html/i.test(body)) {
            return "Overpass vrátil XML/HTML místo JSON (serverová chyba nebo omezení).";
        }
        return "Overpass vrátil neplatná data místo JSON.";
    }

    async function fetchTile(tile) {
        const query = '[out:json][timeout:35];way["highway"~"^(motorway|motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street|road)$"](' +
            tile.south.toFixed(5) + "," + tile.west.toFixed(5) + "," +
            tile.north.toFixed(5) + "," + tile.east.toFixed(5) +
            ');out body geom;';
        let lastError;
        let rateLimitWaitMs = null;
        for (const endpoint of OVERPASS_ENDPOINTS) {
            try {
                const response = await fetch(endpoint, {
                    method: "POST",
                    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
                    body: "data=" + encodeURIComponent(query),
                    signal: typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
                        ? AbortSignal.timeout(45000) : undefined
                });
                // 504 je výpadek konkrétního serveru, ne rate-limit:
                // pokračuj na další endpoint. I 429 platí jen pro daný
                // endpoint, ostatní mohou fungovat; pauzu hlas až tehdy,
                // když selžou všechny.
                if (response.status === 429) {
                    const wait = retryDelayFromHeader(response.headers.get("Retry-After"));
                    rateLimitWaitMs = rateLimitWaitMs === null ? wait : Math.min(rateLimitWaitMs, wait);
                    throw Object.assign(new Error("Overpass endpoint omezil požadavky (429)."),
                        { waitMs: wait, rateLimited: true });
                }
                if (response.status === 504) {
                    throw new Error("Overpass endpoint neodpovídá (504).");
                }
                if (!response.ok) {
                    const detail = (await response.text()).replace(/\\s+/g, " ").slice(0, 140);
                    throw new Error("Overpass HTTP " + response.status + (detail ? ": " + detail : ""));
                }
                const body = await response.text();
                let payload;
                try {
                    payload = JSON.parse(body);
                } catch (_) {
                    throw new Error(responseErrorMessage(body));
                }
                if (!payload || !Array.isArray(payload.elements)) {
                    throw new Error("Overpass JSON neobsahuje pole elements.");
                }
                return payload.elements.filter(element =>
                    element.type === "way" &&
                    element.tags &&
                    HIGHWAY_CLASSES.has(element.tags.highway) &&
                    Array.isArray(element.geometry) &&
                    element.geometry.length >= 2
                );
            } catch (error) {
                lastError = error;
                // Zkus další endpoint; rate-limit jednoho serveru nesmí
                // zastavit načítání, dokud zbývají záložní servery.
            }
        }
        if (rateLimitWaitMs !== null && lastError && lastError.rateLimited) {
            throw Object.assign(new Error("OpenStreetMap žádá o pauzu. Další pokus nejdříve za " +
                Math.ceil(rateLimitWaitMs / 1000) + " s."),
                { waitMs: rateLimitWaitMs, rateLimited: true });
        }
        throw lastError || new Error("Silniční data nejsou momentálně dostupná.");
    }

    function haversine(a, b) {
        const rad = value => value * Math.PI / 180;
        const dLat = rad(b[1] - a[1]);
        const dLon = rad(b[0] - a[0]);
        const lat1 = rad(a[1]), lat2 = rad(b[1]);
        const h = Math.sin(dLat / 2) ** 2 +
            Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
        return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
    }

    function interpolate(a, b, fraction) {
        return [a[0] + (b[0] - a[0]) * fraction, a[1] + (b[1] - a[1]) * fraction];
    }

    function splitWay(way) {
        const points = way.coordinates;
        if (!Array.isArray(points) || points.length < 2) return [];
        const output = [];
        let current = [points[0]];
        let accumulated = 0;
        let index = 0;
        for (let i = 1; i < points.length; i++) {
            let start = current[current.length - 1];
            const end = points[i];
            let remaining = haversine(start, end);
            if (remaining <= 0) continue;
            while (accumulated + remaining >= SEGMENT_LENGTH_M) {
                const cut = interpolate(start, end, (SEGMENT_LENGTH_M - accumulated) / remaining);
                current.push(cut);
                output.push({ id: "osm:" + way.id + ":" + index++, highway: way.highway,
                    lengthM: SEGMENT_LENGTH_M, coordinates: current });
                current = [cut];
                start = cut;
                remaining = haversine(start, end);
                accumulated = 0;
            }
            current.push(end);
            accumulated += remaining;
        }
        if (current.length >= 2 && accumulated > 1) {
            output.push({ id: "osm:" + way.id + ":" + index, highway: way.highway,
                lengthM: Math.round(accumulated * 10) / 10, coordinates: current });
        }
        return output;
    }

    function segmentInsidePolygon(segment, points) {
        const coords = segment.coordinates;
        if (!coords || coords.length < 2) return false;
        const mid = coords[Math.floor(coords.length / 2)];
        return typeof isPointInPolygon === "function" && isPointInPolygon([mid[1], mid[0]], points);
    }

    async function loadSegmentStates() {
        const records = await readAll("segments");
        records.forEach(record => segmentStates.set(record.id, record.condition));
    }

    async function saveSegmentState(id, condition) {
        const db = await openDatabase();
        await new Promise((resolve, reject) => {
            const tx = db.transaction("segments", "readwrite");
            tx.objectStore("segments").put({ id, condition, updatedAt: Date.now() });
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error || new Error("Uložení stavu silnice selhalo."));
            tx.onabort = () => reject(tx.error || new Error("Uložení stavu silnice bylo přerušeno."));
        });
        segmentStates.set(id, condition);
        const layer = segmentLayerById.get(id);
        if (layer) {
            const colors = { red: "#e53935", orange: "#f39c12", green: "#2e9d50" };
            layer.setStyle({ color: colors[condition] || colors.red });
        }
    }

    const splitWaysCache = new Map();

    function addSegmentToGraph(segment) {
        const coords = segment.coordinates || [];
        for (let i = 1; i < coords.length; i++) {
            const a = coords[i - 1], b = coords[i];
            const ka = graphNodeKey(a), kb = graphNodeKey(b);
            if (ka === kb) continue;
            if (!roadGraph.has(ka)) { roadGraph.set(ka, { key: ka, point: a, edges: [] }); indexGraphNode(ka, a); }
            if (!roadGraph.has(kb)) { roadGraph.set(kb, { key: kb, point: b, edges: [] }); indexGraphNode(kb, b); }
            const na = roadGraph.get(ka), nb = roadGraph.get(kb);
            // Each OSM segment is inserted only once, so duplicate graph edges are avoided.
            na.edges.push({ to: kb, length: haversine(a, b), segmentId: segment.id });
            nb.edges.push({ to: ka, length: haversine(a, b), segmentId: segment.id });
        }
    }

    // Road LOD/viewport culling: segment layers exist for the whole
    // territory, but only those near the visible map are attached to the
    // canvas layer group. Graph, routing and repair rules are unchanged.
    let roadCullTimer = null;
    let roadCullGeneration = 0;
    function segmentInViewport(segment, bounds) {
        if (!bounds) return true;
        return (segment.coordinates || []).some(p => bounds.contains([p[1], p[0]]));
    }
    function cullRoadLayers() {
        let bounds = null;
        try { bounds = map.getBounds().pad(0.4); } catch (_) { return; }
        const generation = ++roadCullGeneration;
        const entries = Array.from(segmentLayerById.entries());
        let index = 0;
        (function step() {
            if (generation !== roadCullGeneration) return;
            const end = Math.min(entries.length, index + 600);
            for (; index < end; index++) {
                const [id, layer] = entries[index];
                const segment = segmentObjects.get(id);
                if (!segment) continue;
                const show = segmentInViewport(segment, bounds);
                if (show && !roadLayer.hasLayer(layer)) roadLayer.addLayer(layer);
                else if (!show && roadLayer.hasLayer(layer)) roadLayer.removeLayer(layer);
            }
            if (index < entries.length) setTimeout(step, 0);
        })();
    }
    map.on("moveend zoomend", () => {
        if (roadCullTimer) clearTimeout(roadCullTimer);
        roadCullTimer = setTimeout(cullRoadLayers, 150);
    });
    function drawSegment(segment) {
        const condition = segmentStates.get(segment.id) || "red";
        const colors = { red: "#e53935", orange: "#f39c12", green: "#2e9d50" };
        const layer = L.polyline(segment.coordinates.map(p => [p[1], p[0]]), {
            color: colors[condition] || colors.red, weight: 4,
            opacity: 0.92, lineCap: "round", lineJoin: "round", interactive: false
        });
        let bounds = null;
        try { bounds = map.getBounds().pad(0.4); } catch (_) {}
        if (segmentInViewport(segment, bounds)) layer.addTo(roadLayer);
        segmentLayerById.set(segment.id, layer);
    }

    function segmentCellKey(segment) {
        const coords = segment.coordinates || [];
        const mid = coords[Math.floor(coords.length / 2)] || [0, 0];
        return Math.floor(mid[1] / TILE_DEGREES) + ":" + Math.floor(mid[0] / TILE_DEGREES);
    }
    function indexInactiveSegment(segment) {
        if (segmentObjects.has(segment.id) || inactiveSegmentCellById.has(segment.id)) return;
        const key = segmentCellKey(segment);
        if (!inactiveSegmentsByCell.has(key)) inactiveSegmentsByCell.set(key, new Set());
        inactiveSegmentsByCell.get(key).add(segment);
        inactiveSegmentCellById.set(segment.id, key);
    }
    function unindexInactiveSegment(segment) {
        const key = inactiveSegmentCellById.get(segment.id);
        if (!key) return;
        const cell = inactiveSegmentsByCell.get(key);
        if (cell) {
            cell.delete(segment);
            if (!cell.size) inactiveSegmentsByCell.delete(key);
        }
        inactiveSegmentCellById.delete(segment.id);
    }
    function activateSegment(segment, activated) {
        if (segmentObjects.has(segment.id)) return false;
        unindexInactiveSegment(segment);
        segmentObjects.set(segment.id, segment);
        addSegmentToGraph(segment);
        for (const point of segment.coordinates || []) {
            const key = graphNodeKey(point);
            if (!segmentsByNodeKey.has(key)) segmentsByNodeKey.set(key, []);
            segmentsByNodeKey.get(key).push(segment);
        }
        drawSegment(segment);
        activated.push({
            id: segment.id, highway: segment.highway,
            coordinates: segment.coordinates.map(point => point.slice()),
            lengthM: segment.lengthM,
            condition: segmentStates.get(segment.id) || "red"
        });
        return true;
    }
    function redrawRoads(waysToProcess = null) {
        const activated = [];
        if (!Array.isArray(polygonPoints) || polygonPoints.length < 3) return activated;
        // Full cache scan is reserved for startup restore. Runtime updates
        // process only newly fetched ways; active segments are never redrawn.
        const ways = waysToProcess === null ? allWays.values() : waysToProcess;
        for (const way of ways) {
            let segments = splitWaysCache.get(String(way.id));
            if (!segments) {
                segments = splitWay(way);
                splitWaysCache.set(String(way.id), segments);
            }
            for (const segment of segments) {
                if (segmentObjects.has(segment.id)) continue;
                if (segmentInsidePolygon(segment, polygonPoints)) activateSegment(segment, activated);
                else indexInactiveSegment(segment);
            }
        }
        totalSegments = segmentObjects.size;
        if (activated.length && typeof polygon !== "undefined" && polygon.bringToFront) polygon.bringToFront();
        return activated;
    }
    function activateInactiveSegmentsInBounds(bounds) {
        const activated = [];
        if (!bounds || !Array.isArray(polygonPoints) || polygonPoints.length < 3) return activated;
        const margin = TILE_DEGREES;
        const minLat = Math.floor((bounds.south - margin) / TILE_DEGREES);
        const maxLat = Math.floor((bounds.north + margin) / TILE_DEGREES);
        const minLon = Math.floor((bounds.west - margin) / TILE_DEGREES);
        const maxLon = Math.floor((bounds.east + margin) / TILE_DEGREES);
        for (let lat = minLat; lat <= maxLat; lat++) {
            for (let lon = minLon; lon <= maxLon; lon++) {
                const cell = inactiveSegmentsByCell.get(lat + ":" + lon);
                if (!cell) continue;
                for (const segment of Array.from(cell)) {
                    if (segmentInsidePolygon(segment, polygonPoints)) activateSegment(segment, activated);
                }
            }
        }
        totalSegments = segmentObjects.size;
        if (activated.length && typeof polygon !== "undefined" && polygon.bringToFront) polygon.bringToFront();
        return activated;
    }

    function graphNodeKey(point) {
        return Number(point[0]).toFixed(6) + "," + Number(point[1]).toFixed(6);
    }

    function rebuildRoadGraph() {
        // Retained for compatibility/debugging only. Normal map growth uses addSegmentToGraph().
        const graph = new Map();
        const ensure = (key, point) => {
            if (!graph.has(key)) graph.set(key, { key, point, edges: [] });
            return graph.get(key);
        };
        for (const segment of segmentObjects.values()) {
            const coords = segment.coordinates || [];
            for (let i = 1; i < coords.length; i++) {
                const a = coords[i - 1], b = coords[i];
                const ka = graphNodeKey(a), kb = graphNodeKey(b);
                if (ka === kb) continue;
                const na = ensure(ka, a), nb = ensure(kb, b);
                const length = haversine(a, b);
                na.edges.push({ to: kb, length, segmentId: segment.id });
                nb.edges.push({ to: ka, length, segmentId: segment.id });
            }
        }
        roadGraph = graph;
        graphNodeGrid.clear();
        for (const node of graph.values()) indexGraphNode(node.key, node.point);
    }

    function indexGraphNode(key, point) {
        const cell = Math.floor(point[1] / TILE_DEGREES) + ":" + Math.floor(point[0] / TILE_DEGREES);
        if (!graphNodeGrid.has(cell)) graphNodeGrid.set(cell, []);
        graphNodeGrid.get(cell).push(key);
    }
    function nearestGraphNode(point) {
        // Grid search in expanding rings instead of scanning every graph
        // node for every vehicle cycle. Input point is [lat, lon]; graph
        // nodes are [lon, lat] and indexGraphNode keys cells "lat:lon",
        // so the lookup key must be latCell:lonCell in that order.
        // (The first version looked up lonCell:latCell, never found a
        // node, and every road vehicle stood still.)
        if (!roadGraph.size) return null;
        const target = [point[1], point[0]];
        const latCell = Math.floor(point[0] / TILE_DEGREES);
        const lonCell = Math.floor(point[1] / TILE_DEGREES);
        const cellM = TILE_DEGREES * 110540;
        let best = null, bestDistance = Infinity;
        for (let ring = 0; ring < 200; ring++) {
            for (let dy = -ring; dy <= ring; dy++) for (let dx = -ring; dx <= ring; dx++) {
                if (ring && Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
                const cell = graphNodeGrid.get((latCell + dy) + ":" + (lonCell + dx));
                if (!cell) continue;
                for (const key of cell) {
                    const node = roadGraph.get(key);
                    if (!node) continue;
                    const distance = haversine(target, node.point);
                    if (distance < bestDistance) { bestDistance = distance; best = node; }
                }
            }
            if (best && ring * cellM > bestDistance + cellM) break;
        }
        if (!best) {
            // Safety net: if the grid ever misses (e.g. graph rebuilt
            // without indexing), fall back to the old full scan rather
            // than leaving every vehicle parked forever.
            for (const node of roadGraph.values()) {
                const distance = haversine(target, node.point);
                if (distance < bestDistance) { bestDistance = distance; best = node; }
            }
        }
        return best ? { node: best, distance: bestDistance } : null;
    }

    // Připojí skutečnou polohu vozidla k silniční trase terénním úsekem.
    // Souřadnice polohy jsou ve formátu [lat, lon], silniční graf [lon, lat].
    function withOffroadStart(path, location) {
        if (!path || !path.coordinates || !path.coordinates.length || !Array.isArray(location)) return path;
        const point = [location[1], location[0]];
        if (haversine(point, path.coordinates[0]) <= 1) return path;
        return { ...path, coordinates: [point, ...path.coordinates], keys: [null, ...(path.keys || [])] };
    }
    function withOffroadEnd(path, location) {
        if (!path || !path.coordinates || !path.coordinates.length || !Array.isArray(location)) return path;
        const point = [location[1], location[0]];
        if (haversine(path.coordinates[path.coordinates.length - 1], point) <= 1) return path;
        return { ...path, coordinates: [...path.coordinates, point], keys: [...(path.keys || []), null] };
    }

    // Binary min-heap priority queue for Dijkstra; lazy duplicate entries are skipped
    // when a popped distance is no longer the current best.
    function heapPush(heap, item) {
        let i = heap.length;
        heap.push(item);
        while (i > 0) {
            const parent = (i - 1) >> 1;
            if (heap[parent].distance <= item.distance) break;
            heap[i] = heap[parent];
            i = parent;
        }
        heap[i] = item;
    }

    function heapPop(heap) {
        if (!heap.length) return null;
        const root = heap[0];
        const last = heap.pop();
        if (heap.length) {
            let i = 0;
            while (true) {
                const left = i * 2 + 1, right = left + 1;
                if (left >= heap.length) break;
                let child = left;
                if (right < heap.length && heap[right].distance < heap[left].distance) child = right;
                if (heap[child].distance >= last.distance) break;
                heap[i] = heap[child];
                i = child;
            }
            heap[i] = last;
        }
        return root;
    }

    function dijkstra(startKey, endKey = null) {
        if (!roadGraph.has(startKey)) return { distances: new Map(), previous: new Map() };
        const distances = new Map([[startKey, 0]]);
        const previous = new Map();
        const pending = [];
        // endKey may be a Set of target keys: stop once every target has
        // been settled instead of exploring the whole graph. getRoute
        // passes both endpoints of the destination edge; without this it
        // ran two full-graph searches per route.
        const remaining = endKey instanceof Set ? new Set(endKey)
            : endKey !== null ? new Set([endKey]) : null;
        heapPush(pending, { key: startKey, distance: 0 });
        while (pending.length) {
            const current = heapPop(pending);
            if (current.distance !== distances.get(current.key)) continue;
            if (remaining) {
                remaining.delete(current.key);
                if (!remaining.size) break;
            }
            const node = roadGraph.get(current.key);
            if (!node) continue;
            for (const edge of node.edges) {
                const candidate = current.distance + edge.length;
                if (candidate < (distances.get(edge.to) ?? Infinity)) {
                    distances.set(edge.to, candidate);
                    previous.set(edge.to, current.key);
                    heapPush(pending, { key: edge.to, distance: candidate });
                }
            }
        }
        return { distances, previous };
    }

    function shortestPath(startKey, endKey) {
        if (!roadGraph.has(startKey) || !roadGraph.has(endKey)) return null;
        const result = dijkstra(startKey, endKey);
        if (!result.distances.has(endKey)) return null;
        const keys = [];
        let cursor = endKey;
        while (cursor) {
            keys.push(cursor);
            if (cursor === startKey) break;
            cursor = result.previous.get(cursor);
        }
        if (keys[keys.length - 1] !== startKey) return null;
        keys.reverse();
        return { keys, distance: result.distances.get(endKey), coordinates: keys.map(key => roadGraph.get(key).point) };
    }

    function nearestNodeForSegment(segment, startNode) {
        let best = null, bestPath = null;
        const seen = new Set();
        for (const point of segment.coordinates) {
            const node = roadGraph.get(graphNodeKey(point));
            if (!node || seen.has(node.key)) continue;
            seen.add(node.key);
            const path = shortestPath(startNode.key, node.key);
            if (path && (!bestPath || path.distance < bestPath.distance)) {
                best = node;
                bestPath = path;
            }
        }
        return best ? { node: best, path: bestPath } : null;
    }

    function updateVehiclePanel(status, task) {
        const statusNode = document.getElementById("vehicleStatus");
        const taskNode = document.getElementById("vehicleTask");
        if (statusNode) statusNode.textContent = "🚚 Multicara: " + status;
        if (taskNode) taskNode.textContent = task || "";
    }

    function renderVehicleMarker(point) {
        if (!vehicleMarker) {
            const icon = L.divIcon({
                className: "maintenance-vehicle-marker",
                html: '<div style="font-size:25px;line-height:28px;text-shadow:0 1px 3px #fff,1px 1px 3px #fff;transform:none">🚚</div>',
                iconSize: [30, 30], iconAnchor: [15, 15]
            });
            vehicleMarker = L.marker([point[1], point[0]], { icon, interactive: false, zIndexOffset: 1000 }).addTo(map);
        } else {
            vehicleMarker.setLatLng([point[1], point[0]]);
        }
    }

    function roadSpeedMps(vehicleType, fromKey, toKey) {
        if (fromKey == null || toKey == null) return TERRAIN_SPEED_MPS;
        const node = roadGraph.get(fromKey);
        const edge = node?.edges.find(item => item.to === toKey);
        const condition = edge ? (segmentStates.get(edge.segmentId) || "red") : "red";
        const profile = ROAD_SPEED_PROFILES[vehicleType] || ROAD_SPEED_PROFILES.multicar;
        return (profile[condition] || profile.red) / 3.6;
    }
    async function animateVehicleAlong(path) {
        if (baseState?.legacyMulticarSold) return;
        const coords = path.coordinates;
        if (!coords || coords.length < 2) return;
        for (let i = 1; i < coords.length; i++) {
            if (baseState?.legacyMulticarSold) return;
            const a = coords[i - 1], b = coords[i];
            const length = haversine(a, b);
            const fromKey = path.keys?.[i - 1] ?? graphNodeKey(a);
            const toKey = path.keys?.[i] ?? graphNodeKey(b);
            const speed = roadSpeedMps("multicar", fromKey, toKey);
            const duration = Math.max(180, length / speed * 1000);
            const started = performance.now();
            await new Promise(resolve => {
                function frame(now) {
                    if (baseState?.legacyMulticarSold) { resolve(); return; }
                    const t = Math.min(1, (now - started) / duration);
                    const point = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
                    renderVehicleMarker(point, b);
                    vehiclePosition = [point[1], point[0]];
                    saveVehiclePosition("vehicle-multicar-1", vehiclePosition, t >= 1);
                    if (t < 1) requestAnimationFrame(frame);
                    else resolve();
                }
                requestAnimationFrame(frame);
            });
        }
    }

    function bearingDegrees(from, to) {
        const lat1 = from[1] * Math.PI / 180;
        const lat2 = to[1] * Math.PI / 180;
        const dLon = (to[0] - from[0]) * Math.PI / 180;
        const y = Math.sin(dLon) * Math.cos(lat2);
        const x = Math.cos(lat1) * Math.sin(lat2) -
            Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
        return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
    }

    function angularDifference(a, b) {
        const diff = Math.abs(a - b) % 360;
        return Math.min(diff, 360 - diff);
    }


    // Dijkstra that stops as soon as the popped distance exceeds the best
    // job score found: scores are distance + non-negative penalties, so no
    // later node can win. The old version explored the whole graph and
    // scanned every segment for every vehicle cycle.
    function findNearestJob(startNode, condition, directionOrigin, preferredBearing, kind) {
        const distances = new Map([[startNode.key, 0]]);
        const previous = new Map();
        const pending = [];
        heapPush(pending, { key: startNode.key, distance: 0 });
        let best = null;
        const evaluated = new Set();
        while (pending.length) {
            const current = heapPop(pending);
            if (current.distance !== distances.get(current.key)) continue;
            if (best && current.distance > best.score) break;
            const node = roadGraph.get(current.key);
            if (!node) continue;
            for (const segment of segmentsByNodeKey.get(current.key) || []) {
                if (evaluated.has(segment.id)) continue;
                if ((segmentStates.get(segment.id) || "red") !== condition ||
                    claimedSegments.has(segment.id)) continue;
                evaluated.add(segment.id);
                let score = current.distance + territoryPenalty(kind, node.point);
                if (directionOrigin && preferredBearing !== null) {
                    const bearing = bearingDegrees(directionOrigin, node.point);
                    score += 3000 * (angularDifference(bearing, preferredBearing) / 180);
                }
                if (!best || score < best.score) {
                    best = { segment, targetKey: current.key, distance: current.distance, score };
                }
            }
            for (const edge of node.edges) {
                const candidate = current.distance + edge.length;
                if (candidate < (distances.get(edge.to) ?? Infinity)) {
                    distances.set(edge.to, candidate);
                    previous.set(edge.to, current.key);
                    heapPush(pending, { key: edge.to, distance: candidate });
                }
            }
        }
        if (!best) return null;
        const keys = [];
        let cursor = best.targetKey;
        while (cursor) {
            keys.push(cursor);
            if (cursor === startNode.key) break;
            cursor = previous.get(cursor);
        }
        if (keys[keys.length - 1] !== startNode.key) return null;
        keys.reverse();
        return {
            segment: best.segment,
            target: roadGraph.get(best.targetKey),
            path: { keys, distance: best.distance, coordinates: keys.map(key => roadGraph.get(key).point) }
        };
    }
    function findNearestRedJob(startNode, directionOrigin = null, preferredBearing = null, kind = null) {
        return findNearestJob(startNode, "red", directionOrigin, preferredBearing, kind);
    }
    function findNearestOrangeJob(startNode, directionOrigin = null, preferredBearing = null, kind = null) {
        return findNearestJob(startNode, "orange", directionOrigin, preferredBearing, kind);
    }

    function repairCost(segment) {
        return Math.max(1, Math.ceil(segment.lengthM / SEGMENT_LENGTH_M * REPAIR_COST_PER_200M));
    }

    async function returnToBase() {
        if (!baseState || !Array.isArray(baseState.coordinates)) return;
        const nearest = nearestGraphNode(baseState.coordinates);
        if (!nearest) {
            updateVehiclePanel("čeká", "V okolí základny zatím není načtená žádná silnice.");
            return;
        }
        const currentNode = vehiclePosition ? nearestGraphNode(vehiclePosition) : nearest;
        if (!currentNode) return;
        const path = withOffroadEnd(shortestPath(currentNode.node.key, nearest.node.key), baseState.coordinates);
        if (path) {
            updateVehiclePanel("vrací se do základny", "Nedostatek prostředků nebo žádná další práce.");
            await animateVehicleAlong(path);
        }
        vehiclePosition = null;
        clearVehiclePosition("vehicle-multicar-1");
        if (vehicleMarker) { map.removeLayer(vehicleMarker); vehicleMarker = null; }
        updateVehiclePanel("v základně", "Čeká na další dostupnou práci a dostatek peněz.");
    }

    async function maintenanceCycle() {
        if (vehicleBusy || !baseState || baseState.legacyMulticarSold || !Array.isArray(baseState.coordinates) || roadGraph.size === 0) return;
        vehicleBusy = true;
        let claimedId = null;
        try {
            const base = nearestGraphNode(baseState.coordinates);
            if (!base) {
                updateVehiclePanel("v základně", "V okolí základny není silniční síť.");
                return;
            }
            const origin = vehiclePosition ? nearestGraphNode(vehiclePosition) : base;
            if (!origin) return;
            const preferredBearing = preferredFleetBearing("vehicle-multicar-1", true);
            const job = findNearestRedJob(origin.node, base.node.point, preferredBearing, "patch");
            // Vehicle/base coordinates are [lat, lon]; graph path coordinates are [lon, lat].
            // Start the route from the actual parked/current vehicle position exactly once.
            if (job) job.path = withOffroadStart(job.path, vehiclePosition || baseState.coordinates);
            if (!job) {
                await returnToBase();
                updateVehiclePanel("v základně", "V dostupné silniční síti není žádný volný červený úsek.");
                return;
            }
            if (claimedSegments.has(job.segment.id)) return;
            claimedSegments.add(job.segment.id); claimedSegmentPoints.set(job.segment.id,{kind:"patch",point:job.target.point});
            claimedId = job.segment.id;
            renderVehicleMarker(job.path.coordinates[0], job.path.coordinates[1]);
            updateVehiclePanel("na cestě", "Jede k červenému úseku (" + Math.round(job.path.distance) + " m).");
            await animateVehicleAlong(job.path);
            if (baseState?.legacyMulticarSold) return;
            vehiclePosition = [job.target.point[1], job.target.point[0]];
            const cost = repairCost(job.segment);
            const wallet = typeof window.getWorldWalletBalance === "function" ? window.getWorldWalletBalance() : 0;
            if (wallet + 1e-8 < cost || typeof window.spendWorldWallet !== "function" || !window.spendWorldWallet(cost)) {
                updateVehiclePanel("bez práce – nedostatek peněz", "Oprava stojí " + cost.toFixed(2) + " Kč. Multicara se vrací do základny.");
                await returnToBase();
                return;
            }
            updateVehiclePanel("opravuje silnici", "Provizorní oprava úseku " + Math.round(job.segment.lengthM) + " m · " + cost.toFixed(2) + " Kč.");
            await new Promise(resolve => setTimeout(resolve, REPAIR_DURATION_MS));
            if (baseState?.legacyMulticarSold) return;
            await saveSegmentState(job.segment.id, "orange");
            vehiclePosition = [job.target.point[1], job.target.point[0]];
            updateVehiclePanel("hotovo", "Úsek byl změněn na oranžový. Hledám další práci.");
        } catch (error) {
            console.warn("Automatická údržba selhala:", error);
            updateVehiclePanel("čeká", "Navigační chyba: " + (error.message || "neznámá chyba"));
            await returnToBase();
        } finally {
            if (claimedId) { claimedSegments.delete(claimedId); claimedSegmentPoints.delete(claimedId); }
            vehicleBusy = false;
        }
    }

    function startMaintenanceAutomation() {
        if (baseState?.legacyMulticarSold) {
            if (vehicleTimer) clearInterval(vehicleTimer);
            vehicleTimer = null;
            if (vehicleMarker) { map.removeLayer(vehicleMarker); vehicleMarker = null; }
            return;
        }
        if (vehicleTimer) clearInterval(vehicleTimer);
        if (!vehiclePosition) vehiclePosition = readSavedVehiclePosition("vehicle-multicar-1");
        if (vehiclePosition) renderVehicleMarker([vehiclePosition[1], vehiclePosition[0]]);
        vehicleTimer = setInterval(maintenanceCycle, VEHICLE_POLL_MS);
        maintenanceCycle();
    }

    // Drive a maintenance vehicle back to the garage under its own power
    // and only then take it off the map. Parking used to just flip the
    // deployed flag: the marker vanished (or the vehicle kept working)
    // and the saved position made it look teleported after a refresh.
    async function driveVehicleHome(vehicleId, animateFn, positions, markers) {
        const position = positions.get(vehicleId) || readSavedVehiclePosition(vehicleId);
        const marker = markers.get(vehicleId);
        if (!position) {
            if (marker) { map.removeLayer(marker); markers.delete(vehicleId); }
            return true;
        }
        if (!baseState || !Array.isArray(baseState.coordinates) || roadGraph.size === 0) return false;
        const base = nearestGraphNode(baseState.coordinates);
        const origin = nearestGraphNode(position);
        if (!base || !origin) return false;
        const home = withOffroadStart(
            withOffroadEnd(shortestPath(origin.node.key, base.node.key), baseState.coordinates),
            position);
        if (!home) return false;
        await animateFn(home, vehicleId);
        positions.delete(vehicleId);
        clearVehiclePosition(vehicleId);
        const arrivedMarker = markers.get(vehicleId);
        if (arrivedMarker) { map.removeLayer(arrivedMarker); markers.delete(vehicleId); }
        return true;
    }

    function getAllVehicleIds(collection) {
        try {
            const state = JSON.parse(localStorage.getItem("worldBaseState") || "null");
            return state && Array.isArray(state[collection])
                ? state[collection].filter(v => v && v.id).map(v => String(v.id)) : [];
        } catch (_) { return []; }
    }

    // Reconcile automation timers with deployment state. A vehicle sent
    // to the garage keeps its timer until it has driven home; a vehicle
    // deployed from the garage appears at the garage immediately and
    // starts looking for work without waiting for a refresh.
    function reconcileVehicleAutomation(activeIds, allIds, timers, positions, markers, cycleFn, renderFn) {
        const active = new Set(activeIds);
        for (const [id, timer] of Array.from(timers)) {
            if (active.has(id)) continue;
            const returning = positions.has(id) || readSavedVehiclePosition(id);
            if (returning) { cycleFn(id); continue; }
            clearInterval(timer);
            timers.delete(id);
            const marker = markers.get(id);
            if (marker) { map.removeLayer(marker); markers.delete(id); }
            positions.delete(id);
        }
        for (const id of allIds) {
            if (timers.has(id)) continue;
            const savedPosition = readSavedVehiclePosition(id);
            if (!active.has(id) && !savedPosition) continue;
            if (savedPosition) {
                positions.set(id, savedPosition);
                renderFn([savedPosition[1], savedPosition[0]], id);
            } else if (baseState && Array.isArray(baseState.coordinates)) {
                renderFn([baseState.coordinates[1], baseState.coordinates[0]], id);
            }
            timers.set(id, setInterval(() => cycleFn(id), VEHICLE_POLL_MS));
            cycleFn(id);
        }
    }

    function renderLiazMarker(point, vehicleId) {
        const icon = L.divIcon({
            className: "maintenance-liaz-marker",
            html: '<div style="font-size:27px;line-height:30px;text-shadow:0 1px 3px #fff,1px 1px 3px #fff;transform:none">🚛</div>',
            iconSize: [32, 32], iconAnchor: [16, 16]
        });
        let marker = liazMarkers.get(vehicleId);
        if (!marker) {
            marker = L.marker([point[1], point[0]], { icon, interactive: false, zIndexOffset: 1001 }).addTo(map);
            // Vehicle icons are visual-only. Prevent taps on their DOM element
            // from bubbling into map click handlers (e.g. base placement).
            const element = marker.getElement();
            if (element && L.DomEvent) L.DomEvent.disableClickPropagation(element);
            liazMarkers.set(vehicleId, marker);
        } else marker.setLatLng([point[1], point[0]]);
    }

    async function animateLiazAlong(path, vehicleId) {
        const coords = path.coordinates;
        if (!coords || coords.length < 2) return;
        for (let i = 1; i < coords.length; i++) {
            if (removedVehicleIds.has(vehicleId)) return;
            const a = coords[i - 1], b = coords[i];
            const fromKey = path.keys?.[i - 1] ?? graphNodeKey(a);
            const toKey = path.keys?.[i] ?? graphNodeKey(b);
            const speed = roadSpeedMps("liaz", fromKey, toKey);
            const duration = Math.max(180, haversine(a, b) / speed * 1000);
            const started = performance.now();
            await new Promise(resolve => {
                function frame(now) {
                    if (removedVehicleIds.has(vehicleId)) { resolve(); return; }
                    const t = Math.min(1, (now - started) / duration);
                    const point = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
                    renderLiazMarker(point, vehicleId);
                    const savedPoint = [point[1], point[0]];
                    liazPositions.set(vehicleId, savedPoint);
                    saveVehiclePosition(vehicleId, savedPoint, t >= 1);
                    if (t < 1) requestAnimationFrame(frame);
                    else resolve();
                }
                requestAnimationFrame(frame);
            });
        }
    }

    function getDeployedLiazIds() {
        try {
            const state = JSON.parse(localStorage.getItem("worldBaseState") || "null");
            if (!state) return [];
            if (Array.isArray(state.liazVehicles)) return state.liazVehicles.filter(v => v && v.deployed).map(v => String(v.id));
            return state.liazOwned && state.liazDeployed ? ["vehicle-liaz-1"] : [];
        } catch (_) { return []; }
    }

    // Stabilní rozdělení pracovních vozidel do různých směrů od základny.
    function preferredFleetBearing(vehicleId, includeMulticar = false) {
        const ids = getDeployedLiazIds().slice().sort();
        const fleet = includeMulticar ? ["vehicle-multicar-1", ...ids] : ids;
        const index = fleet.indexOf(vehicleId);
        if (index < 0 || fleet.length < 2) return null;
        return index * (360 / fleet.length);
    }

    function updateLiazPanel(vehicleId, status, task) {
        const node = document.getElementById("liazStatus");
        const taskNode = document.getElementById("liazTask");
        if (node) node.textContent = "🚛 " + vehicleId + ": " + status;
        if (taskNode) taskNode.textContent = task || "";
    }

    async function liazCycle(vehicleId) {
        const deployed = getDeployedLiazIds().includes(vehicleId);
        const knownPosition = liazPositions.get(vehicleId) || readSavedVehiclePosition(vehicleId);
        if (liazBusy.has(vehicleId) || (!deployed && !knownPosition) ||
            !baseState || !Array.isArray(baseState.coordinates) || roadGraph.size === 0) return;
        liazBusy.add(vehicleId);
        let claimedId = null;
        try {
            if (!deployed) {
                updateLiazPanel(vehicleId, "vrací se do garáže", "Dokončil úkol a jede po vlastní ose do garáže.");
                if (await driveVehicleHome(vehicleId, animateLiazAlong, liazPositions, liazMarkers))
                    updateLiazPanel(vehicleId, "v garáži", "Zaparkováno v garáži.");
                return;
            }
            const base = nearestGraphNode(baseState.coordinates);
            if (!base) { updateLiazPanel(vehicleId, "čeká", "V okolí základny zatím není silniční síť."); return; }
            const position = liazPositions.get(vehicleId) || readSavedVehiclePosition(vehicleId) || null;
            if (position) liazPositions.set(vehicleId, position);
            const origin = position ? nearestGraphNode(position) : base;
            if (!origin) return;
            const preferredBearing = preferredFleetBearing(vehicleId, true);
            const job = findNearestRedJob(origin.node, base.node.point, preferredBearing, "patch");
            if (job) job.path = withOffroadStart(job.path, position || baseState.coordinates);
            if (!job) {
                if (position) await driveVehicleHome(vehicleId, animateLiazAlong, liazPositions, liazMarkers);
                updateLiazPanel(vehicleId, "v základně", "V dostupné síti není žádný volný červený úsek.");
                return;
            }
            if (claimedSegments.has(job.segment.id)) return;
            claimedSegments.add(job.segment.id); claimedSegmentPoints.set(job.segment.id,{kind:"patch",point:job.target.point});
            claimedId = job.segment.id;
            renderLiazMarker(job.path.coordinates[0], vehicleId);
            updateLiazPanel(vehicleId, "na cestě", "Jede k červenému úseku (" + Math.round(job.path.distance) + " m).");
            await animateLiazAlong(job.path, vehicleId);
            if (removedVehicleIds.has(vehicleId)) return;
            liazPositions.set(vehicleId, [job.target.point[1], job.target.point[0]]);
            const cost = Math.max(1, Math.ceil(job.segment.lengthM / SEGMENT_LENGTH_M * LIAZ_REPAIR_COST_PER_200M));
            const wallet = typeof window.getWorldWalletBalance === "function" ? window.getWorldWalletBalance() : 0;
            if (wallet + 1e-8 < cost || typeof window.spendWorldWallet !== "function" || !window.spendWorldWallet(cost)) {
                updateLiazPanel(vehicleId, "bez práce – nedostatek peněz", "Oprava stojí " + cost.toFixed(2) + " Kč.");
                if (!getDeployedLiazIds().includes(vehicleId))
                    await driveVehicleHome(vehicleId, animateLiazAlong, liazPositions, liazMarkers);
                return;
            }
            updateLiazPanel(vehicleId, "opravuje silnici", "Provizorní oprava úseku " + Math.round(job.segment.lengthM) + " m · " + cost.toFixed(2) + " Kč.");
            await new Promise(resolve => setTimeout(resolve, LIAZ_REPAIR_DURATION_MS));
            if (removedVehicleIds.has(vehicleId)) return;
            await saveSegmentState(job.segment.id, "orange");
            updateLiazPanel(vehicleId, "hotovo", "Úsek změněn na oranžový. Hledám další práci.");
            // Sent to the garage while working: finish this segment first,
            // then drive home in the same cycle.
            if (!getDeployedLiazIds().includes(vehicleId)) {
                updateLiazPanel(vehicleId, "vrací se do garáže", "Úsek dokončen, jede po vlastní ose do garáže.");
                if (await driveVehicleHome(vehicleId, animateLiazAlong, liazPositions, liazMarkers))
                    updateLiazPanel(vehicleId, "v garáži", "Zaparkováno v garáži.");
            }
        } catch (error) {
            console.warn("Údržba " + vehicleId + " selhala:", error);
            updateLiazPanel(vehicleId, "čeká", "Navigační chyba: " + (error.message || "neznámá chyba"));
        } finally {
            if (claimedId) { claimedSegments.delete(claimedId); claimedSegmentPoints.delete(claimedId); }
            liazBusy.delete(vehicleId);
        }
    }

    function startLiazAutomation() {
        reconcileVehicleAutomation(getDeployedLiazIds(), getAllVehicleIds("liazVehicles"),
            liazTimers, liazPositions, liazMarkers, liazCycle, renderLiazMarker);
    }


    function renderFinisherMarker(point, vehicleId) {
        const icon = L.divIcon({ className: "maintenance-finisher-marker", html: '<div style="font-size:27px;line-height:30px;text-shadow:0 1px 3px #fff,1px 1px 3px #fff">🚜</div>', iconSize: [32,32], iconAnchor: [16,16] });
        let marker = finisherMarkers.get(vehicleId);
        if (!marker) { marker = L.marker([point[1],point[0]],{icon,interactive:false,zIndexOffset:1002}).addTo(map); finisherMarkers.set(vehicleId,marker); }
        else marker.setLatLng([point[1],point[0]]);
    }
    async function animateFinisherAlong(path, vehicleId) {
        const coords=path.coordinates; if(!coords||coords.length<2)return;
        for(let i=1;i<coords.length;i++){
            if(removedVehicleIds.has(vehicleId))return;
            const from=coords[i-1],to=coords[i],fromKey=path.keys?.[i-1]??graphNodeKey(from),toKey=path.keys?.[i]??graphNodeKey(to),speed=(fromKey==null||toKey==null)?TERRAIN_SPEED_MPS:FINISHER_SPEED_MPS,duration=Math.max(180,haversine(from,to)/speed*1000),started=performance.now();
            await new Promise(resolve=>{function frame(now){if(removedVehicleIds.has(vehicleId)){resolve();return;}const t=Math.min(1,(now-started)/duration),point=[from[0]+(to[0]-from[0])*t,from[1]+(to[1]-from[1])*t],savedPoint=[point[1],point[0]];renderFinisherMarker(point,vehicleId);finisherPositions.set(vehicleId,savedPoint);saveVehiclePosition(vehicleId,savedPoint,t>=1);if(t<1)requestAnimationFrame(frame);else resolve();}requestAnimationFrame(frame);});
        }
    }
    function getDeployedFinisherIds() {
        try { const state=JSON.parse(localStorage.getItem("worldBaseState")||"null"); return state&&Array.isArray(state.finisherVehicles)?state.finisherVehicles.filter(v=>v&&v.deployed).map(v=>String(v.id)):[]; }
        catch(_){return [];}
    }
    async function finisherCycle(vehicleId) {
        const deployed=getDeployedFinisherIds().includes(vehicleId);
        const knownPosition=finisherPositions.get(vehicleId)||readSavedVehiclePosition(vehicleId);
        if(finisherBusy.has(vehicleId)||(!deployed&&!knownPosition)||!baseState||!Array.isArray(baseState.coordinates)||roadGraph.size===0)return;
        finisherBusy.add(vehicleId);let claimedId=null;
        try{
            if(!deployed){await driveVehicleHome(vehicleId,animateFinisherAlong,finisherPositions,finisherMarkers);return;}
            const base=nearestGraphNode(baseState.coordinates);if(!base)return;
            const position=finisherPositions.get(vehicleId)||readSavedVehiclePosition(vehicleId)||null;if(position)finisherPositions.set(vehicleId,position);const origin=position?nearestGraphNode(position):base;if(!origin)return;
            const activeIds=getDeployedFinisherIds().slice().sort();
            const fleetIndex=activeIds.indexOf(vehicleId);
            const preferredBearing=activeIds.length>1&&fleetIndex>=0?fleetIndex*(360/activeIds.length):null;
            const job=findNearestOrangeJob(origin.node,base.node.point,preferredBearing,"finisher");
            if(job)job.path=withOffroadStart(job.path,position||baseState.coordinates);
            if(!job){
                if(position)await driveVehicleHome(vehicleId,animateFinisherAlong,finisherPositions,finisherMarkers);
                return;
            }
            if(claimedSegments.has(job.segment.id))return;
            claimedSegments.add(job.segment.id);claimedSegmentPoints.set(job.segment.id,{kind:"finisher",point:job.target.point});claimedId=job.segment.id;renderFinisherMarker(job.path.coordinates[0],vehicleId);
            await animateFinisherAlong(job.path,vehicleId);
            if(removedVehicleIds.has(vehicleId))return;
            finisherPositions.set(vehicleId,[job.target.point[1],job.target.point[0]]);
            const cost=Math.max(1,Math.ceil(job.segment.lengthM/SEGMENT_LENGTH_M*FINISHER_COST_PER_200M));
            const wallet=typeof window.getWorldWalletBalance==="function"?window.getWorldWalletBalance():0;
            if(wallet+1e-8<cost||typeof window.spendWorldWallet!=="function"||!window.spendWorldWallet(cost)){console.info("Finišer čeká na finance; potřebuje "+cost+" Kč.");if(!getDeployedFinisherIds().includes(vehicleId))await driveVehicleHome(vehicleId,animateFinisherAlong,finisherPositions,finisherMarkers);return;}
            await new Promise(resolve=>setTimeout(resolve,FINISHER_WORK_DURATION_MS));
            if(removedVehicleIds.has(vehicleId))return;
            await saveSegmentState(job.segment.id,"green");
            // Sent to the garage while working: finish this segment, then drive home.
            if(!getDeployedFinisherIds().includes(vehicleId))await driveVehicleHome(vehicleId,animateFinisherAlong,finisherPositions,finisherMarkers);
        }catch(error){console.warn("Práce finišeru "+vehicleId+" selhala:",error);}
        finally{if(claimedId){claimedSegments.delete(claimedId);claimedSegmentPoints.delete(claimedId);}finisherBusy.delete(vehicleId);}
    }
    function startFinisherAutomation() {
        reconcileVehicleAutomation(getDeployedFinisherIds(),getAllVehicleIds("finisherVehicles"),
            finisherTimers,finisherPositions,finisherMarkers,finisherCycle,renderFinisherMarker);
    }

    function renderModernFinisherMarker(point, vehicleId) {
        const icon = L.divIcon({ className: "maintenance-modern-finisher-marker", html: '<div style="font-size:27px;line-height:30px;text-shadow:0 1px 3px #fff,1px 1px 3px #fff">🚜</div>', iconSize: [32,32], iconAnchor: [16,16] });
        let marker = modernFinisherMarkers.get(vehicleId);
        if (!marker) { marker = L.marker([point[1],point[0]],{icon,interactive:false,zIndexOffset:1002}).addTo(map); modernFinisherMarkers.set(vehicleId,marker); }
        else marker.setLatLng([point[1],point[0]]);
    }
    async function animateModernFinisherAlong(path, vehicleId) {
        const coords=path.coordinates; if(!coords||coords.length<2)return;
        for(let i=1;i<coords.length;i++){
            if(removedVehicleIds.has(vehicleId))return;
            const from=coords[i-1],to=coords[i],fromKey=path.keys?.[i-1]??graphNodeKey(from),toKey=path.keys?.[i]??graphNodeKey(to),speed=(fromKey==null||toKey==null)?TERRAIN_SPEED_MPS:MODERN_FINISHER_SPEED_MPS,duration=Math.max(180,haversine(from,to)/speed*1000),started=performance.now();
            await new Promise(resolve=>{function frame(now){if(removedVehicleIds.has(vehicleId)){resolve();return;}const t=Math.min(1,(now-started)/duration),point=[from[0]+(to[0]-from[0])*t,from[1]+(to[1]-from[1])*t],savedPoint=[point[1],point[0]];renderModernFinisherMarker(point,vehicleId);modernFinisherPositions.set(vehicleId,savedPoint);saveVehiclePosition(vehicleId,savedPoint);if(t<1)requestAnimationFrame(frame);else resolve();}requestAnimationFrame(frame);});
        }
    }
    function getDeployedModernFinisherIds() {
        try { const state=JSON.parse(localStorage.getItem("worldBaseState")||"null"); return state&&Array.isArray(state.modernFinisherVehicles)?state.modernFinisherVehicles.filter(v=>v&&v.deployed).map(v=>String(v.id)):[]; }
        catch(_){return [];}
    }
    async function modernFinisherCycle(vehicleId) {
        const deployed=getDeployedModernFinisherIds().includes(vehicleId);
        const knownPosition=modernFinisherPositions.get(vehicleId)||readSavedVehiclePosition(vehicleId);
        if(modernFinisherBusy.has(vehicleId)||(!deployed&&!knownPosition)||!baseState||!Array.isArray(baseState.coordinates)||roadGraph.size===0)return;
        modernFinisherBusy.add(vehicleId);let claimedId=null;
        try{
            if(!deployed){await driveVehicleHome(vehicleId,animateModernFinisherAlong,modernFinisherPositions,modernFinisherMarkers);return;}
            const base=nearestGraphNode(baseState.coordinates);if(!base)return;
            const position=modernFinisherPositions.get(vehicleId)||readSavedVehiclePosition(vehicleId)||null;if(position)modernFinisherPositions.set(vehicleId,position);const origin=position?nearestGraphNode(position):base;if(!origin)return;
            const activeIds=getDeployedFinisherIds().slice().sort();
            const fleetIndex=activeIds.indexOf(vehicleId);
            const preferredBearing=activeIds.length>1&&fleetIndex>=0?fleetIndex*(360/activeIds.length):null;
            const job=findNearestOrangeJob(origin.node,base.node.point,preferredBearing,"finisher");
            if(job)job.path=withOffroadStart(job.path,position||baseState.coordinates);
            if(!job){
                if(position)await driveVehicleHome(vehicleId,animateModernFinisherAlong,modernFinisherPositions,modernFinisherMarkers);
                return;
            }
            if(claimedSegments.has(job.segment.id))return;
            claimedSegments.add(job.segment.id);claimedSegmentPoints.set(job.segment.id,{kind:"finisher",point:job.target.point});claimedId=job.segment.id;renderModernFinisherMarker(job.path.coordinates[0],vehicleId);
            await animateModernFinisherAlong(job.path,vehicleId);
            if(removedVehicleIds.has(vehicleId))return;
            modernFinisherPositions.set(vehicleId,[job.target.point[1],job.target.point[0]]);
            const cost=Math.max(1,Math.ceil(job.segment.lengthM/SEGMENT_LENGTH_M*MODERN_FINISHER_COST_PER_200M));
            const wallet=typeof window.getWorldWalletBalance==="function"?window.getWorldWalletBalance():0;
            if(wallet+1e-8<cost||typeof window.spendWorldWallet!=="function"||!window.spendWorldWallet(cost)){console.info("Finišer čeká na finance; potřebuje "+cost+" Kč.");if(!getDeployedModernFinisherIds().includes(vehicleId))await driveVehicleHome(vehicleId,animateModernFinisherAlong,modernFinisherPositions,modernFinisherMarkers);return;}
            await new Promise(resolve=>setTimeout(resolve,MODERN_FINISHER_WORK_DURATION_MS));
            if(removedVehicleIds.has(vehicleId))return;
            await saveSegmentState(job.segment.id,"green");
            // Sent to the garage while working: finish this segment, then drive home.
            if(!getDeployedModernFinisherIds().includes(vehicleId))await driveVehicleHome(vehicleId,animateModernFinisherAlong,modernFinisherPositions,modernFinisherMarkers);
        }catch(error){console.warn("Práce finišeru "+vehicleId+" selhala:",error);}
        finally{if(claimedId){claimedSegments.delete(claimedId);claimedSegmentPoints.delete(claimedId);}modernFinisherBusy.delete(vehicleId);}
    }
    function startModernFinisherAutomation() {
        reconcileVehicleAutomation(getDeployedModernFinisherIds(),getAllVehicleIds("modernFinisherVehicles"),
            modernFinisherTimers,modernFinisherPositions,modernFinisherMarkers,modernFinisherCycle,renderModernFinisherMarker);
    }

    function updateStatus(message, warning) {
        statusNode.style.color = warning ? "#9a4d16" : "#365b36";
        statusNode.textContent = message;
    }

    async function runQueue() {
        if (workerRunning) return;
        workerRunning = true;
        try {
            while (queuedTiles.length) {
                const tile = queuedTiles.shift();
                if (cachedTiles.has(tile.id) || inFlightTiles.has(tile.id)) continue;
                inFlightTiles.add(tile.id);
                try {
                    const wait = Math.max(0, REQUEST_GAP_MS - (Date.now() - lastRequestAt));
                    if (wait) await sleep(wait);
                    lastRequestAt = Date.now();
                    updateStatus("Silnice: načítám oblast " + tile.id + "… (šetřím veřejný server OSM)", false);
                    const ways = await fetchTile(tile);
                    await saveTileAndWays(tile.id, ways);
                    cachedTiles.add(tile.id);
                    retryAtByTile.delete(tile.id);
                    const newlyAddedWays = [];
                    for (const way of ways) {
                        const id = String(way.id);
                        if (allWays.has(id)) continue;
                        const record = {
                            id,
                            highway: way.tags.highway,
                            coordinates: way.geometry.map(p => [Number(p.lon), Number(p.lat)])
                        };
                        allWays.set(id, record);
                        newlyAddedWays.push(record);
                    }
                    totalWays = allWays.size;
                    if (newlyAddedWays.length) {
                        const activatedSegments = redrawRoads(newlyAddedWays);
                        if (activatedSegments.length && window.WorldScrap &&
                            typeof window.WorldScrap.onSegmentsActivated === "function") {
                            window.WorldScrap.onSegmentsActivated(activatedSegments);
                        }
                    }
                    if (!vehicleBusy && baseState) maintenanceCycle();
                    updateStatus("Silnice: " + totalWays.toLocaleString("cs-CZ") +
                        " unikátních silnic, " + totalSegments.toLocaleString("cs-CZ") +
                        " úseků. Uloženo v telefonu: " + cachedTiles.size + " oblastí.", false);
                } catch (error) {
                    const waitMs = error.rateLimited ? (error.waitMs || 60000) : 30000;
                    retryAtByTile.set(tile.id, Date.now() + waitMs);
                    if (error.rateLimited) {
                        updateStatus("Silnice: OpenStreetMap omezil požadavky. Oblast " + tile.id +
                            " zkusím znovu za " + Math.ceil(waitMs / 1000) +
                            " s; hra i uložená data zůstávají dostupné.", true);
                    } else {
                        updateStatus("Silnice: oblast " + tile.id + " se nepodařilo načíst (" +
                            (error.message || "síťová chyba") + "). Opakování přibližně za 30 s.", true);
                    }
                } finally {
                    inFlightTiles.delete(tile.id);
                }
            }
        } finally {
            workerRunning = false;
        }
    }

    async function scanPolygon() {
        if (scanRunning ||
            (typeof awaitingStartingLocation !== "undefined" && awaitingStartingLocation) ||
            !Array.isArray(polygonPoints) || polygonPoints.length < 3) return;
        scanRunning = true;
        try {
            const tiles = tilesForPolygon(polygonPoints);
            const now = Date.now();
            const fresh = tiles.filter(tile => !cachedTiles.has(tile.id) &&
                !inFlightTiles.has(tile.id) &&
                !queuedTiles.some(item => item.id === tile.id) &&
                now >= (retryAtByTile.get(tile.id) || 0));
            fresh.slice(0, MAX_NEW_TILES_PER_SCAN).forEach(tile => queuedTiles.push(tile));
            // Territory growth discovers new tiles; existing road ways are not rescanned on every polygon change.
            lastPolygonSignature = polygonPoints.map(p => Number(p[0]).toFixed(5) + "," +
                Number(p[1]).toFixed(5)).join("|");
            if (fresh.length) {
                updateStatus("Silnice: " + totalWays.toLocaleString("cs-CZ") +
                    " unikátních silnic; čeká " + queuedTiles.length +
                    " oblastí. Nová data se stahují postupně.", false);
            }
            runQueue();
        } catch (error) {
            updateStatus("Silnice: " + (error.message || "chyba místní cache"), true);
        } finally {
            scanRunning = false;
        }
    }

    // Snap a [lon, lat] point to the closest point ON a road segment, not
    // merely to the closest graph node. Graph nodes can be up to ~200 m
    // apart along a straight road, so node snapping made vehicles cut
    // diagonally across fields to reach the road. Segment snapping joins
    // the road at the perpendicular point instead.
    function nearestRoadSnap(point) {
        const cosLat = Math.max(0.2, Math.cos(point[1] * Math.PI / 180));
        let best = null;
        for (const segment of segmentObjects.values()) {
            const coords = segment.coordinates || [];
            if (coords.length < 2) continue;
            // Skip segments whose bounding box cannot beat the current
            // best snap; scanning every point of every segment on each
            // route was a major cost on the phone.
            if (!segment._snapBBox) {
                let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
                for (const coord of coords) {
                    if (coord[0] < minLon) minLon = coord[0];
                    if (coord[0] > maxLon) maxLon = coord[0];
                    if (coord[1] < minLat) minLat = coord[1];
                    if (coord[1] > maxLat) maxLat = coord[1];
                }
                segment._snapBBox = { minLon, maxLon, minLat, maxLat };
            }
            if (best) {
                const box = segment._snapBBox;
                const dxM = Math.max(box.minLon - point[0], 0, point[0] - box.maxLon) * cosLat * 111320;
                const dyM = Math.max(box.minLat - point[1], 0, point[1] - box.maxLat) * 110540;
                if (Math.hypot(dxM, dyM) > best.distanceM) continue;
            }
            for (let i = 1; i < coords.length; i++) {
                const a = coords[i - 1], b = coords[i];
                const ax = (a[0] - point[0]) * cosLat, ay = a[1] - point[1];
                const bx = (b[0] - point[0]) * cosLat, by = b[1] - point[1];
                const dx = bx - ax, dy = by - ay;
                const lengthSq = dx * dx + dy * dy;
                const t = lengthSq > 0
                    ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lengthSq))
                    : 0;
                const snapped = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
                const distanceM = haversine(point, snapped);
                if (!best || distanceM < best.distanceM) {
                    best = {
                        point: snapped,
                        distanceM,
                        segmentId: segment.id,
                        fromKey: graphNodeKey(a),
                        toKey: graphNodeKey(b),
                        fromPoint: a,
                        toPoint: b,
                        edgeLengthM: haversine(a, b),
                        t
                    };
                }
            }
        }
        return best;
    }

    function reconstructKeys(previous, startKey, endKey) {
        const keys = [];
        let cursor = endKey;
        while (cursor) {
            keys.push(cursor);
            if (cursor === startKey) break;
            cursor = previous.get(cursor);
        }
        if (keys[keys.length - 1] !== startKey) return null;
        keys.reverse();
        return keys;
    }

    // A destination farther than this from any road (e.g. a power-line
    // fault midway between two villages) is served from the roadside:
    // the route ends at the snapped road point instead of driving a long
    // straight line across fields to the exact off-road point. Scrap
    // piles sit 10-24 m beside roads and transformers near settlements,
    // so their exact destinations stay reachable within this limit.
    const MAX_DESTINATION_TERRAIN_M = 300;

    window.WorldRoads = {
        onTerritoryExpanded(dirtyBounds) {
            // Only inactive segments near changed boundary edges can newly
            // enter the territory. Without bounds (manual/full refresh),
            // fall back to the startup-style full scan.
            const activated = dirtyBounds
                ? activateInactiveSegmentsInBounds(dirtyBounds)
                : redrawRoads(allWays.values());
            scanPolygon();
            return activated;
        },
        stopMulticarAutomation() {
            if (baseState) baseState.legacyMulticarSold = true;
            if (vehicleTimer) clearInterval(vehicleTimer);
            vehicleTimer = null;
            vehicleBusy = false;
            if (vehicleMarker) { map.removeLayer(vehicleMarker); vehicleMarker = null; }
        },
        // Called right after a Zaparkovat/Nasadit toggle so the vehicle
        // reacts immediately instead of on the next poll or after refresh.
        refreshVehicleAutomation() {
            startLiazAutomation();
            startFinisherAutomation();
            startModernFinisherAutomation();
        },
        // Sold vehicle: stop its automation, animation and marker at once,
        // even if it was deployed or mid-segment when sold.
        removeVehicle(vehicleId) {
            removedVehicleIds.add(String(vehicleId));
            for (const [timers, positions, markers] of [
                [liazTimers, liazPositions, liazMarkers],
                [finisherTimers, finisherPositions, finisherMarkers],
                [modernFinisherTimers, modernFinisherPositions, modernFinisherMarkers]
            ]) {
                const timer = timers.get(vehicleId);
                if (timer) { clearInterval(timer); timers.delete(vehicleId); }
                positions.delete(vehicleId);
                const marker = markers.get(vehicleId);
                if (marker) { map.removeLayer(marker); markers.delete(vehicleId); }
            }
            clearVehiclePosition(vehicleId);
        },
        getSegments() { return Array.from(segmentObjects.values()).map(segment => ({ id: segment.id, highway: segment.highway, coordinates: segment.coordinates.map(point => point.slice()), lengthM: segment.lengthM, condition: segmentStates.get(segment.id) || "red" })); },
        getRoute(from, to) {
            // from/to are [lat, lon]; the road graph uses [lon, lat].
            const origin = [from[1], from[0]];
            const destination = [to[1], to[0]];
            const startSnap = nearestRoadSnap(origin);
            const endSnap = nearestRoadSnap(destination);
            if (!startSnap || !endSnap) return null;

            const points = [];
            const pushPoint = (point, key) => {
                const last = points[points.length - 1];
                if (last && haversine(last.point, point) <= 1) {
                    if (key) last.key = key;
                    return;
                }
                points.push({ point: point.slice(), key: key || null });
            };
            const finish = () => {
                if (endSnap.distanceM <= MAX_DESTINATION_TERRAIN_M) {
                    pushPoint(destination, null);
                }
                if (points.length < 2) return null;
                const coordinates = points.map(item => item.point);
                const keys = points.map(item => item.key);
                const distanceM = coordinates.slice(1).reduce(
                    (sum, point, index) => sum + haversine(coordinates[index], point), 0);
                return { coordinates, keys, distanceM };
            };

            pushPoint(origin, null);

            // Both ends snap onto the same road edge: drive along it.
            if (startSnap.fromKey === endSnap.fromKey && startSnap.toKey === endSnap.toKey) {
                pushPoint(startSnap.point, startSnap.fromKey);
                pushPoint(endSnap.point, endSnap.fromKey);
                return finish();
            }

            // Otherwise join the graph at either endpoint of the snapped
            // edges, whichever combination gives the shortest road route.
            const startEnds = [
                { key: startSnap.fromKey, alongM: startSnap.t * startSnap.edgeLengthM },
                { key: startSnap.toKey, alongM: (1 - startSnap.t) * startSnap.edgeLengthM }
            ];
            const endEnds = [
                { key: endSnap.fromKey, alongM: endSnap.t * endSnap.edgeLengthM },
                { key: endSnap.toKey, alongM: (1 - endSnap.t) * endSnap.edgeLengthM }
            ];
            let best = null;
            for (const startEnd of startEnds) {
                if (!roadGraph.has(startEnd.key)) continue;
                const { distances, previous } = dijkstra(
                    startEnd.key, new Set(endEnds.map(endEnd => endEnd.key)));
                for (const endEnd of endEnds) {
                    const graphM = distances.get(endEnd.key);
                    if (!Number.isFinite(graphM)) continue;
                    const totalM = startEnd.alongM + graphM + endEnd.alongM;
                    if (best && totalM >= best.totalM) continue;
                    const keys = reconstructKeys(previous, startEnd.key, endEnd.key);
                    if (!keys) continue;
                    best = { totalM, keys, startEnd, endEnd };
                }
            }
            if (!best) return null;

            pushPoint(startSnap.point, best.startEnd.key);
            for (const key of best.keys) {
                const node = roadGraph.get(key);
                if (node) pushPoint(node.point, key);
            }
            pushPoint(endSnap.point, best.endEnd.key);
            return finish();
        },
        getVehicleSpeed(vehicleType, fromKey, toKey) {
            return roadSpeedMps(vehicleType, fromKey, toKey);
        }
    };

    async function init() {
        try {
            const [tiles, ways] = await Promise.all([readAll("tiles"), readAll("ways")]);
            await loadSegmentStates();
            tiles.forEach(tile => cachedTiles.add(tile.id));
            ways.forEach(way => allWays.set(String(way.id), way));
            totalWays = allWays.size;
            // Chunked startup restore: activating/drawing every saved
            // segment in one synchronous pass froze the phone for a long
            // time on a large territory. Yield regularly and report
            // progress; vehicles start only after roads are ready.
            {
                const ways = Array.from(allWays.values());
                for (let i = 0; i < ways.length; i += 200) {
                    redrawRoads(ways.slice(i, i + 200));
                    updateStatus("Silnice: obnovuji z telefonu " +
                        Math.min(i + 200, ways.length).toLocaleString("cs-CZ") + " / " +
                        ways.length.toLocaleString("cs-CZ") + " silnic…", false);
                    await sleep(0);
                }
            }
            updateStatus("Silnice: obnoveno z telefonu " + totalWays.toLocaleString("cs-CZ") +
                " unikátních silnic / " + cachedTiles.size + " uložených oblastí. " +
                "Nová data se doplňují podle růstu území.", false);
            // Stagger fleet startup so every vehicle does not run its
            // first job search in the same frame as the restore.
            setTimeout(startMaintenanceAutomation, 1000);
            setTimeout(startLiazAutomation, 2500);
            setInterval(startLiazAutomation, VEHICLE_POLL_MS);
            setTimeout(startFinisherAutomation, 4000);
            setInterval(startFinisherAutomation, VEHICLE_POLL_MS);
            setTimeout(startModernFinisherAutomation, 5500);
            setInterval(startModernFinisherAutomation, VEHICLE_POLL_MS);
            scanPolygon();
            setInterval(scanPolygon, SCAN_INTERVAL_MS);
            map.on("moveend", scanPolygon);
        } catch (error) {
            updateStatus("Silnice: místní cache není dostupná – " +
                (error.message || "zkontroluj nastavení prohlížeče").toString(), true);
        }
    }

    init();
})();
