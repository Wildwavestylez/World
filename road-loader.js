/* Phone-first OSM road loader for World.
 * Runs in the browser, requests one small geographic tile at a time,
 * and persists raw road ways in IndexedDB on this device.
 * The geographic cache grid is NOT the game's custom polygon territory.
 */
(() => {
    "use strict";

    const TILE_DEGREES = 0.02;
    const SEGMENT_LENGTH_M = 200;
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
    let selectedSegmentId = null;
    let segmentLayerById = new Map();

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
        for (const endpoint of OVERPASS_ENDPOINTS) {
            try {
                const response = await fetch(endpoint, {
                    method: "POST",
                    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
                    body: "data=" + encodeURIComponent(query),
                    signal: typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
                        ? AbortSignal.timeout(45000) : undefined
                });
                if (response.status === 429 || response.status === 504) {
                    const wait = retryDelayFromHeader(response.headers.get("Retry-After"));
                    throw Object.assign(new Error("OpenStreetMap žádá o pauzu. Další pokus nejdříve za " +
                        Math.ceil(wait / 1000) + " s."), { waitMs: wait, rateLimited: true });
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
                if (error.rateLimited) throw error;
            }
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

    function saveSegmentState(id, condition) {
        segmentStates.set(id, condition);
        openDatabase().then(db => new Promise((resolve, reject) => {
            const tx = db.transaction("segments", "readwrite");
            tx.objectStore("segments").put({ id, condition, updatedAt: Date.now() });
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
        })).catch(error => console.warn("Stav opravy se nepodařilo uložit:", error));
    }

    function redrawRoads() {
        roadLayer.clearLayers();
        segmentLayerById.clear();
        if (!Array.isArray(polygonPoints) || polygonPoints.length < 3) return;
        const seen = new Set();
        let count = 0;
        for (const way of allWays.values()) {
            for (const segment of splitWay(way)) {
                if (seen.has(segment.id) || !segmentInsidePolygon(segment, polygonPoints)) continue;
                seen.add(segment.id);
                const condition = segmentStates.get(segment.id) || "red";
                const colors = { red: "#e53935", orange: "#f39c12", green: "#2e9d50" };
                const line = L.polyline(segment.coordinates.map(p => [p[1], p[0]]), {
                    color: colors[condition] || colors.red, weight: selectedSegmentId === segment.id ? 6 : 4,
                    opacity: 0.92, lineCap: "round", lineJoin: "round", interactive: true
                }).addTo(roadLayer);
                line.on("click", () => selectSegment(segment, condition));
                segmentLayerById.set(segment.id, line);
                count++;
            }
        }
        totalSegments = count;
        if (typeof polygon !== "undefined" && polygon.bringToFront) polygon.bringToFront();
    }


    function selectSegment(segment, condition) {
        selectedSegmentId = segment.id;
        redrawRoads();
        const status = document.getElementById("roadDataStatus");
        const label = condition === "red" ? "🔴 Špatný stav – tankodrom" :
            condition === "orange" ? "🟠 Provizorně opraveno" : "🟢 Dobrý stav";
        if (status) status.textContent = "Vybrán úsek " + segment.id + " (" +
            Math.round(segment.lengthM) + " m): " + label +
            (condition === "red" ? ". Multicara může provést provizorní opravu." :
            condition === "orange" ? ". Tento úsek už Multicara opravit neumí." : ". Oprava není potřeba.");
        window.selectedRoadSegment = { id: segment.id, condition };
    }

    window.sendMaintenanceVehicle = function() {
        if (!selectedSegmentId) {
            alert("Nejdřív klepni na červený úsek silnice.");
            return;
        }
        const condition = segmentStates.get(selectedSegmentId) || "red";
        if (condition !== "red") {
            alert("Multicara umí opravit pouze červené úseky na oranžové.");
            return;
        }
        if (typeof baseState === "undefined" || !baseState) {
            alert("Nejdřív umísti základnu 🏚️.");
            return;
        }
        saveSegmentState(selectedSegmentId, "orange");
        selectedSegmentId = null;
        redrawRoads();
        const status = document.getElementById("roadDataStatus");
        if (status) status.textContent = "🟠 Úsek byl provizorně opraven. Multicara může pokračovat k dalšímu červenému úseku.";
    };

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
                    for (const way of ways) {
                        allWays.set(String(way.id), {
                            id: String(way.id),
                            highway: way.tags.highway,
                            coordinates: way.geometry.map(p => [Number(p.lon), Number(p.lat)])
                        });
                    }
                    totalWays = allWays.size;
                    redrawRoads();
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
            const signature = polygonPoints.map(p => Number(p[0]).toFixed(5) + "," +
                Number(p[1]).toFixed(5)).join("|");
            if (signature !== lastPolygonSignature) {
                lastPolygonSignature = signature;
                redrawRoads();
            }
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

    async function init() {
        try {
            const [tiles, ways] = await Promise.all([readAll("tiles"), readAll("ways")]);
            await loadSegmentStates();
            tiles.forEach(tile => cachedTiles.add(tile.id));
            ways.forEach(way => allWays.set(String(way.id), way));
            totalWays = allWays.size;
            redrawRoads();
            updateStatus("Silnice: obnoveno z telefonu " + totalWays.toLocaleString("cs-CZ") +
                " unikátních silnic / " + cachedTiles.size + " uložených oblastí. " +
                "Nová data se doplňují podle růstu území.", false);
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
