/* WORLD SETTLEMENTS
 * Discovers OSM settlements near the expanding boundary, but only displays
 * them after their mapped center is inside the player's territory.
 * OSM facts and game-state placeholders are kept separate.
 */
(() => {
    "use strict";

    const DB_NAME = "world-settlements";
    const DB_VERSION = 2;
    const STORE_SETTLEMENTS = "settlements";
    const STORE_SCANNED = "scannedTiles";
    const STORE_TRANSFORMERS = "transformers";
    const SEARCH_RADIUS_M = 1800;
    const TILE_SIZE = 0.02;
    const MIN_REQUEST_GAP_MS = 15000;
    const OVERPASS_ENDPOINTS = [
        "https://overpass.private.coffee/api/interpreter",
        "https://maps.vk.com/osm/tools/overpass/api/interpreter",
        "https://overpass-api.de/api/interpreter"
    ];

    const markers = new Map();
    const transformerMarkers = new Map();
    const transformerStates = new Map();
    const knownSettlements = new Map();
    const inactiveSettlementsByCell = new Map();
    const inactiveSettlementCellById = new Map();
    let transformerVersion = 0;
    const scannedTiles = new Set();
    const pendingTiles = new Map();
    let dbPromise = null;
    let workerRunning = false;
    let lastRequestAt = 0;
    let statusNode = null;
    let currentTerritory = null;
    let currentMap = null;
    let viewportListenerMap = null;
    let cullTimer = null;
    let cullGeneration = 0;
    // Viewport culling: markers for a huge territory stay as objects, but
    // only those near the visible map are attached to the DOM. Data,
    // discovery and game rules are unchanged.
    function viewportBounds() {
        if (!currentMap || typeof currentMap.getBounds !== "function") return null;
        try { return currentMap.getBounds().pad(0.35); } catch (_) { return null; }
    }
    function inViewport(lat, lon) {
        const bounds = viewportBounds();
        return !bounds || bounds.contains([lat, lon]);
    }
    function scheduleCull() {
        if (cullTimer) clearTimeout(cullTimer);
        cullTimer = setTimeout(cullMarkersToViewport, 120);
    }
    function ensureViewportListener() {
        if (!currentMap || viewportListenerMap === currentMap) return;
        viewportListenerMap = currentMap;
        currentMap.on("moveend zoomend", scheduleCull);
    }
    function cullMarkersToViewport() {
        if (!currentMap) return;
        const generation = ++cullGeneration;
        const bounds = viewportBounds();
        if (!bounds) return;
        const entries = [];
        for (const [id, marker] of markers) {
            const item = knownSettlements.get(id);
            if (item) entries.push([marker, bounds.contains([item.lat, item.lon])]);
        }
        for (const [id, marker] of transformerMarkers) {
            const item = knownSettlements.get(id);
            if (!item) continue;
            const pos = marker.getLatLng();
            entries.push([marker, bounds.contains(pos) && !isTransformerComplete(item)]);
        }
        let index = 0;
        (function step() {
            if (generation !== cullGeneration) return;
            const end = Math.min(entries.length, index + 400);
            for (; index < end; index++) {
                const [marker, show] = entries[index];
                if (show && !currentMap.hasLayer(marker)) marker.addTo(currentMap);
                else if (!show && currentMap.hasLayer(marker)) currentMap.removeLayer(marker);
            }
            if (index < entries.length) setTimeout(step, 0);
        })();
    }

    function getStatusNode() {
        if (statusNode) return statusNode;
        statusNode = document.createElement("div");
        statusNode.id = "settlementStatus";
        statusNode.style.cssText = "margin-top:6px;font-size:12px;color:#536273";
        statusNode.textContent = "Obce: připravuji databázi sídel…";
        const info = document.getElementById("info");
        if (info) info.appendChild(statusNode);
        return statusNode;
    }

    function setStatus(message, isError = false) {
        const node = getStatusNode();
        node.textContent = message;
        node.style.color = isError ? "#a33" : "#536273";
    }

    function openDb() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise((resolve, reject) => {
            if (!("indexedDB" in window)) {
                reject(new Error("IndexedDB není dostupná."));
                return;
            }
            const request = indexedDB.open(DB_NAME, DB_VERSION);
            request.onupgradeneeded = () => {
                const db = request.result;
                if (!db.objectStoreNames.contains(STORE_SETTLEMENTS)) {
                    db.createObjectStore(STORE_SETTLEMENTS, { keyPath: "id" });
                }
                if (!db.objectStoreNames.contains(STORE_SCANNED)) {
                    db.createObjectStore(STORE_SCANNED, { keyPath: "id" });
                }
                if (!db.objectStoreNames.contains(STORE_TRANSFORMERS)) {
                    db.createObjectStore(STORE_TRANSFORMERS, { keyPath: "id" });
                }
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error || new Error("Databázi sídel nelze otevřít."));
        });
        return dbPromise;
    }

    async function readAll(storeName) {
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, "readonly");
            const request = tx.objectStore(storeName).getAll();
            request.onsuccess = () => resolve(request.result || []);
            request.onerror = () => reject(request.error);
        });
    }

    async function putMany(storeName, records) {
        if (!records.length) return;
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, "readwrite");
            const store = tx.objectStore(storeName);
            records.forEach(record => store.put(record));
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error || new Error("Uložení sídel selhalo."));
            tx.onabort = () => reject(tx.error || new Error("Uložení sídel bylo přerušeno."));
        });
    }

    function escapeHtml(value) {
        return String(value ?? "").replace(/[&<>"']/g, char => ({
            "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
        })[char]);
    }

    function settlementType(tags) {
        const place = tags.place || "settlement";
        return ({
            city: "Velké město",
            town: "Město",
            village: "Vesnice",
            hamlet: "Osada",
            isolated_dwelling: "Samota",
            locality: "Pojmenovaná lokalita"
        })[place] || "Sídlo";
    }

    function isInhabitedSettlement(item) {
        return ["city", "town", "village", "hamlet", "isolated_dwelling"].includes(item.tags?.place);
    }

    function markerIcon(place) {
        const symbol = place === "city" ? "🏙️" :
            place === "town" ? "🏢" :
            place === "hamlet" || place === "isolated_dwelling" ? "🏡" :
            place === "locality" ? "📍" : "🏘️";
        return L.divIcon({
            className: "world-settlement-marker",
            html: '<div style="width:34px;height:34px;border:2px solid #fff;border-radius:50%;background:#245b8f;box-shadow:0 2px 7px #0006;display:flex;align-items:center;justify-content:center;font-size:19px">' + symbol + '</div>',
            iconSize: [38, 38],
            iconAnchor: [19, 19]
        });
    }

    function electricalSupplyLabel(item) {
        if (!isInhabitedSettlement(item)) return "Neeviduje se samostatně";
        const network = window.WorldElectricalNetwork;
        const state = network && typeof network.getState === "function" ? network.getState() : null;
        const settlement = state?.settlements?.find(entry => entry.id === item.id);
        if (!settlement) return "Síť se připravuje";
        if (settlement.status === "green") return "🟢 Propojeno · plný přívod 100 %";
        if (settlement.status === "orange") return "🟠 Omezený přívod · " + settlement.supply + " %";
        return "🔴 Bez proudu · 0 %";
    }

    function transformerConditionLabel(item) {
        const network = window.WorldElectricalNetwork;
        const record = network && typeof network.getTransformerState === "function"
            ? network.getTransformerState(item.id) : null;
        if (!record) return "Čeká na evidenci";
        const repair = record.repairSeconds === 0 ? "Bez plánované opravy" :
            record.repairSeconds + " s · " + record.spareParts + " náhradních dílů";
        return record.conditionPercent + " % · " + record.yearsWithoutMaintenance +
            " let bez údržby · " + (record.repairLabel || "Stav nevyhodnocen") + " · " + repair;
    }

    function transformerRepairEvidenceLabel(item, saved) {
        const network = window.WorldElectricalNetwork;
        const transformer = network && typeof network.getTransformerState === "function"
            ? network.getTransformerState(item.id) : null;
        const state = network && typeof network.getState === "function" ? network.getState() : null;
        const settlement = state?.settlements?.find(entry => entry.id === item.id);
        const transformerReady = transformer &&
            transformer.repairClass === "functional" &&
            Number(transformer.conditionPercent) >= 75;
        const supplyReady = settlement && settlement.status === "green" &&
            Number(settlement.supply) >= 99;
        if (transformerReady && supplyReady) return "🟢 Trafo i přívod opraveny";
        if (transformerReady) return "🟠 Trafo opraveno · přívod není plný";
        if (saved?.status === "restored") return "🟢 Oprava evidována";
        return "🔴 Čeká na opravu";
    }

    function transformerLoadLabel(item) {
        const network = window.WorldElectricalNetwork;
        const record = network && typeof network.getTransformerState === "function"
            ? network.getTransformerState(item.id) : null;
        return record ? record.loadPercent + " % · odhad podle počtu obyvatel" : "Čeká na výpočet";
    }

    const ROAD_SETTLEMENT_RADIUS_M = 1000;

    function roadDistanceM(a, b) {
        const rad = value => value * Math.PI / 180;
        const dLat = rad(b[1] - a[1]);
        const dLon = rad(b[0] - a[0]);
        const lat1 = rad(a[1]), lat2 = rad(b[1]);
        const h = Math.sin(dLat / 2) ** 2 +
            Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
        return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
    }

    function roadConditionLabel(item) {
        const roads = window.WorldRoads;
        if (!roads || typeof roads.getSegments !== "function") return "Herní stav se připravuje";
        const segments = roads.getSegments();
        if (!Array.isArray(segments) || !segments.length) return "Silniční úseky se načítají";
        const settlements = Array.from(knownSettlements.values()).filter(isInhabitedSettlement);
        if (!settlements.some(entry => entry.id === item.id)) settlements.push(item);
        const counts = { red: 0, orange: 0, green: 0 };

        for (const segment of segments) {
            const coords = segment.coordinates;
            if (!Array.isArray(coords) || coords.length < 2) continue;
            const mid = coords[Math.floor(coords.length / 2)];
            if (!Array.isArray(mid) || mid.length < 2) continue;

            let nearest = null;
            let nearestDistance = Infinity;
            for (const settlement of settlements) {
                const distance = roadDistanceM(mid, [Number(settlement.lon), Number(settlement.lat)]);
                if (distance < nearestDistance ||
                    (Math.abs(distance - nearestDistance) < 0.01 && nearest && settlement.id < nearest.id)) {
                    nearestDistance = distance;
                    nearest = settlement;
                }
            }

            // Each road segment belongs to exactly one nearest settlement.
            // This prevents adjacent villages' 1 km areas from double-counting roads.
            if (!nearest || nearest.id !== item.id || nearestDistance > ROAD_SETTLEMENT_RADIUS_M) continue;
            const condition = ["red", "orange", "green"].includes(segment.condition) ? segment.condition : "red";
            counts[condition]++;
        }

        const total = counts.red + counts.orange + counts.green;
        if (!total) return "Silniční úseky v okolí zatím nejsou načtené";
        const pct = value => Math.round(value / total * 100);
        const dominant = ["red", "orange", "green"].sort((a, b) => counts[b] - counts[a])[0];
        const labels = {
            red: "🔴 Neudržované",
            orange: "🟠 Základní údržba",
            green: "🟢 Kompletně opravené"
        };
        return labels[dominant] + " · 🔴 " + pct(counts.red) + " % · 🟠 " +
            pct(counts.orange) + " % · 🟢 " + pct(counts.green) + " %";
    }

    function popupHtml(item) {
        const population = item.population ? Number(item.population).toLocaleString("cs-CZ") : "Nezjištěno";
        const inhabited = isInhabitedSettlement(item);
        const economy = inhabited ? "<b>Nezaměstnanost:</b> Herní simulace se připravuje" : "<b>Ekonomika:</b> Pojmenovaná lokalita – bez samostatné ekonomiky";
        const power = inhabited ? "<b>Elektřina:</b> " + electricalSupplyLabel(item) : "<b>Elektřina:</b> Neeviduje se samostatně";
        return '<div style="min-width:220px;font-family:Arial,sans-serif">' +
            '<div style="font-size:19px;font-weight:700;margin-bottom:3px">' + (inhabited ? "🏘️ " : "📍 ") + escapeHtml(item.name) + '</div>' +
            '<div style="color:#66717d;font-size:12px;margin-bottom:10px">' + escapeHtml(settlementType(item.tags)) + '</div>' +
            '<div style="font-size:13px;line-height:1.65">' +
            "<b>Obyvatelé:</b> " + (inhabited ? population : "Není samostatně evidováno") + "<br>" +
            "<b>Silnice:</b> " + roadConditionLabel(item) + "<br>" + power + "<br>"
            "<b>Mobilní signál:</b> Herní stav se připravuje<br>" + economy +
            '</div><div style="margin-top:9px;padding-top:7px;border-top:1px solid #ddd;color:#78838e;font-size:10px">WORLD SETTLEMENTS · OSM ID ' +
            escapeHtml(item.id) + '</div></div>';
    }

    function stableAngle(id) {
        let hash = 0;
        for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) | 0;
        return (Math.abs(hash) % 360) * Math.PI / 180;
    }

    function transformerPosition(item) {
        const angle = stableAngle(item.id);
        const distance = 0.00045;
        const cosLat = Math.max(0.2, Math.cos(item.lat * Math.PI / 180));
        return [item.lat + Math.cos(angle) * distance, item.lon + Math.sin(angle) * distance / cosLat];
    }

    function transformerIcon() {
        return L.divIcon({
            className: "world-transformer-marker",
            html: '<div title="Herní trafostanice" style="width:25px;height:25px;border:2px solid #fff;border-radius:7px;background:#d69e28;box-shadow:0 2px 6px #0007;display:flex;align-items:center;justify-content:center;font-size:15px">⚡</div>',
            iconSize: [29, 29],
            iconAnchor: [14, 14]
        });
    }

    // A fully repaired transformer (100 %) with a green (full) supply no
    // longer needs a marker: the settlement icon remains, the transformer
    // data and power supply stay untouched. If the transformer degrades
    // below 100 % or the supply stops being green, the marker returns.
    function isTransformerComplete(item, supplyById) {
        const network = window.WorldElectricalNetwork;
        const record = network && typeof network.getTransformerState === "function"
            ? network.getTransformerState(item.id) : null;
        if (!record || Number(record.conditionPercent) < 100) return false;
        let settlement = supplyById ? supplyById.get(item.id) : null;
        if (!settlement && !supplyById && network && typeof network.getState === "function") {
            settlement = network.getState()?.settlements?.find(entry => entry.id === item.id) || null;
        }
        return !!settlement && settlement.status === "green" && Number(settlement.supply) >= 99;
    }

    function refreshTransformerVisibility() {
        if (!currentMap || !transformerMarkers.size) return;
        const network = window.WorldElectricalNetwork;
        if (!network || typeof network.getState !== "function") return;
        const state = network.getState();
        if (!state || !Array.isArray(state.settlements) || !state.settlements.length) return;
        const supplyById = new Map(state.settlements.map(entry => [entry.id, entry]));
        for (const [id, marker] of transformerMarkers) {
            const item = knownSettlements.get(id);
            if (!item) continue;
            const hide = isTransformerComplete(item, supplyById);
            if (hide && currentMap.hasLayer(marker)) currentMap.removeLayer(marker);
            else if (!hide && !currentMap.hasLayer(marker) && isInsideTerritory(item) &&
                inViewport(marker.getLatLng().lat, marker.getLatLng().lng)) marker.addTo(currentMap);
        }
    }

    function showTransformer(item) {
        const saved = transformerStates.get(item.id);
        if (transformerMarkers.has(item.id)) return saved?.coordinates || transformerPosition(item);
        if (!currentMap || !isInhabitedSettlement(item) || !isInsideTerritory(item)) return null;
        const position = saved?.coordinates || transformerPosition(item);
        const popup = () => '<div style="min-width:190px;font-family:Arial,sans-serif"><b style="font-size:15px">⚡ Herní trafostanice</b><br>' +
            '<span style="color:#66717d;font-size:12px">Zásobuje oblast: ' + escapeHtml(item.name) + '</span><br>' +
            '<div style="margin-top:8px;font-size:13px"><b>Přívod elektřiny:</b> ' + electricalSupplyLabel(item) + '</div>' +
            '<div style="margin-top:6px;font-size:12px"><b>Zatížení trafa:</b> ' + transformerLoadLabel(item) + '</div>' +
            '<div style="margin-top:4px;font-size:12px"><b>Stav trafa:</b> ' + transformerConditionLabel(item) + '</div>' +
            '<div style="margin-top:6px;font-size:12px"><b>Evidence opravy:</b> ' + transformerRepairEvidenceLabel(item, saved) + '</div>' +
            '<div style="margin-top:7px;color:#8a6a22;font-size:10px">Herně generovaný objekt · nikoli ověřená poloha skutečného transformátoru</div></div>';
        const marker = L.marker(position, { icon: transformerIcon(), keyboard: true, title: "Herní trafostanice – " + item.name, zIndexOffset: 500 }).bindPopup(popup, { maxWidth: 260 });
        if (!isTransformerComplete(item) && inViewport(position[0], position[1])) marker.addTo(currentMap);
        transformerMarkers.set(item.id, marker);
        if (!saved) {
            const state = { id: item.id, settlementId: item.id, coordinates: position, status: "damaged", generated: true, createdAt: Date.now(), _version: ++transformerVersion };
            transformerStates.set(item.id, state);
            putMany(STORE_TRANSFORMERS, [state]).catch(error => console.warn("WORLD SETTLEMENTS: trafostanici se nepodařilo uložit:", error));
        }
        return position;
    }
    function isInsideTerritory(item) {
        const polygon = currentTerritory;
        if (!Array.isArray(polygon) || polygon.length < 3) return false;
        if (typeof isPointInPolygon === "function") {
            return isPointInPolygon([item.lat, item.lon], polygon);
        }
        const x = item.lon, y = item.lat;
        let inside = false;
        for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
            const xi = polygon[i][1], yi = polygon[i][0];
            const xj = polygon[j][1], yj = polygon[j][0];
            const intersects = ((yi > y) !== (yj > y)) &&
                (x < (xj - xi) * (y - yi) / (yj - yi) + xi);
            if (intersects) inside = !inside;
        }
        return inside;
    }
    function settlementCellKey(item) {
        return Math.floor(item.lat / TILE_SIZE) + ":" + Math.floor(item.lon / TILE_SIZE);
    }
    function indexInactiveSettlement(item) {
        if (!isInhabitedSettlement(item) || markers.has(item.id) || inactiveSettlementCellById.has(item.id)) return;
        const key = settlementCellKey(item);
        if (!inactiveSettlementsByCell.has(key)) inactiveSettlementsByCell.set(key, new Set());
        inactiveSettlementsByCell.get(key).add(item);
        inactiveSettlementCellById.set(item.id, key);
    }
    function unindexInactiveSettlement(item) {
        const key = inactiveSettlementCellById.get(item.id);
        if (!key) return;
        const cell = inactiveSettlementsByCell.get(key);
        if (cell) {
            cell.delete(item);
            if (!cell.size) inactiveSettlementsByCell.delete(key);
        }
        inactiveSettlementCellById.delete(item.id);
    }
    function electricalItem(item, transformerCoordinates) {
        return {
            ...item,
            transformerCoordinates: transformerCoordinates ||
                transformerStates.get(item.id)?.coordinates || transformerPosition(item)
        };
    }
    function showSettlement(item) {
        // Pojmenované lokality ponecháme v cache, ale na herní mapě je nezobrazujeme: často jde o pole, lesy nebo pomístní názvy bez samostatného osídlení.
        if (markers.has(item.id)) return null;
        if (!currentMap || !isInhabitedSettlement(item) || !isInsideTerritory(item)) {
            indexInactiveSettlement(item);
            return null;
        }
        const marker = L.marker([item.lat, item.lon], {
            icon: markerIcon(item.tags.place),
            keyboard: true,
            title: item.name
        }).bindPopup(() => popupHtml(item), { maxWidth: 300 });
        if (inViewport(item.lat, item.lon)) marker.addTo(currentMap);
        markers.set(item.id, marker);
        unindexInactiveSettlement(item);
        return electricalItem(item, showTransformer(item));
    }
    function inactiveSettlementsInBounds(bounds) {
        const result = [];
        if (!bounds) return result;
        const margin = TILE_SIZE;
        const minLat = Math.floor((bounds.south - margin) / TILE_SIZE);
        const maxLat = Math.floor((bounds.north + margin) / TILE_SIZE);
        const minLon = Math.floor((bounds.west - margin) / TILE_SIZE);
        const maxLon = Math.floor((bounds.east + margin) / TILE_SIZE);
        for (let lat = minLat; lat <= maxLat; lat++) {
            for (let lon = minLon; lon <= maxLon; lon++) {
                const cell = inactiveSettlementsByCell.get(lat + ":" + lon);
                if (cell) result.push(...cell);
            }
        }
        return result;
    }
    let fullRefreshRunning = false;
    async function refreshVisibleMarkers(options = {}) {
        const full = options.full === true;
        if (full && fullRefreshRunning) return [];
        if (full) fullRefreshRunning = true;
        try {
        const candidates = full
            ? Array.from(knownSettlements.values())
            : (options.candidates || inactiveSettlementsInBounds(options.dirtyBounds));
        const added = [];
        const fullElectricalItems = [];
        let processed = 0;
        for (const item of candidates) {
            // Yield during the startup full pass so creating hundreds of
            // settlement/transformer markers does not freeze the phone.
            if (full && ++processed % 60 === 0) {
                setStatus("Obce: obnovuji sídla " + processed.toLocaleString("cs-CZ") +
                    " / " + candidates.length.toLocaleString("cs-CZ") + "…");
                await new Promise(resolve => setTimeout(resolve, 0));
            }
            if (!isInhabitedSettlement(item)) continue;
            if (full && markers.has(item.id)) {
                if (isInsideTerritory(item)) fullElectricalItems.push(electricalItem(item));
                continue;
            }
            const shown = showSettlement(item);
            if (shown) {
                added.push(shown);
                if (full) fullElectricalItems.push(shown);
            }
        }
        if (window.WorldElectricalNetwork) {
            if (full) window.WorldElectricalNetwork.sync(fullElectricalItems, currentMap);
            else if (added.length && typeof window.WorldElectricalNetwork.syncDelta === "function") {
                window.WorldElectricalNetwork.syncDelta(added, currentMap);
            } else if (added.length) {
                // Compatibility fallback if an older electrical script is cached.
                window.WorldElectricalNetwork.sync(
                    Array.from(knownSettlements.values())
                        .filter(item => markers.has(item.id))
                        .map(item => electricalItem(item)),
                    currentMap
                );
            }
        }
        if (full || added.length) {
            setStatus("Obce: " + markers.size.toLocaleString("cs-CZ") +
                " objevených sídel v území · data uložena v tomto zařízení.");
        }
        return added;
        } finally {
            if (full) fullRefreshRunning = false;
        }
    }

    function tileId(lat, lon) {
        return Math.floor(lat / TILE_SIZE) + ":" + Math.floor(lon / TILE_SIZE);
    }

    function enqueueAround(lat, lon) {
        const id = tileId(lat, lon);
        if (scannedTiles.has(id) || pendingTiles.has(id)) return;
        pendingTiles.set(id, { id, lat, lon });
        processQueue();
    }

    async function queryOverpass(lat, lon) {
        const around = 'around:' + SEARCH_RADIUS_M + ',' + lat.toFixed(5) + ',' + lon.toFixed(5);
        const query = '[out:json][timeout:25];(node(' + around + ')[place~"^(city|town|village|hamlet|isolated_dwelling|locality)$"];way(' + around + ')[place~"^(city|town|village|hamlet|isolated_dwelling|locality)$"];relation(' + around + ')[place~"^(city|town|village|hamlet|isolated_dwelling|locality)$"];);out center tags;';
        let lastError;
        for (const endpoint of OVERPASS_ENDPOINTS) {
            try {
                const response = await fetch(endpoint, {
                    method: "POST",
                    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
                    body: "data=" + encodeURIComponent(query)
                });
                if (!response.ok) throw new Error("Overpass HTTP " + response.status);
                return await response.json();
            } catch (error) {
                lastError = error;
            }
        }
        throw lastError || new Error("Overpass není dostupný.");
    }

    async function processQueue() {
        if (workerRunning) return;
        workerRunning = true;
        try {
            while (pendingTiles.size) {
                const elapsed = Date.now() - lastRequestAt;
                if (elapsed < MIN_REQUEST_GAP_MS) {
                    await new Promise(resolve => setTimeout(resolve, MIN_REQUEST_GAP_MS - elapsed));
                }
                const [id, tile] = pendingTiles.entries().next().value;
                pendingTiles.delete(id);
                try {
                    const data = await queryOverpass(tile.lat, tile.lon);
                    const settlements = [];
                    for (const element of data.elements || []) {
                        const tags = element.tags || {};
                        if (!tags.place) continue;
                        const lat = Number(element.lat ?? element.center?.lat);
                        const lon = Number(element.lon ?? element.center?.lon);
                        if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
                        const name = tags.name || tags["name:cs"] || tags["name:en"];
                        if (!name) continue;
                        const item = {
                            id: String(element.type) + "/" + String(element.id),
                            osmType: element.type,
                            osmId: String(element.id),
                            name,
                            lat,
                            lon,
                            population: tags.population || null,
                            tags,
                            discoveredAt: Date.now()
                        };
                        settlements.push(item);
                        knownSettlements.set(item.id, item);
                    }
                    await putMany(STORE_SETTLEMENTS, settlements);
                    scannedTiles.add(id);
                    await putMany(STORE_SCANNED, [{ id, scannedAt: Date.now(), count: settlements.length }]);
                    refreshVisibleMarkers({ candidates: settlements });
                } catch (error) {
                    console.warn("WORLD SETTLEMENTS: oblast se nepodařilo načíst:", error);
                    setStatus("Obce: načtení oblasti se nezdařilo; zkusím to znovu později.", true);
                }
                lastRequestAt = Date.now();
            }
        } finally {
            workerRunning = false;
        }
    }

    async function init() {
        try {
            const [settlements, tiles, transformers] = await Promise.all([
                readAll(STORE_SETTLEMENTS),
                readAll(STORE_SCANNED),
                readAll(STORE_TRANSFORMERS)
            ]);
            settlements.forEach(item => knownSettlements.set(item.id, item));
            tiles.forEach(item => scannedTiles.add(item.id));
            transformers.forEach(item => {
                transformerStates.set(item.id, item);
                transformerVersion = Math.max(transformerVersion, Number(item._version) || 0);
            });
            refreshVisibleMarkers({ full: true });
            // Supply/transformer state changes asynchronously (line and
            // transformer repairs); re-check marker visibility regularly so
            // completed transformers disappear and faulty ones reappear.
            setInterval(refreshTransformerVisibility, 6000);
            setStatus("Obce: databáze připravena · " + knownSettlements.size.toLocaleString("cs-CZ") + " sídel v místní cache.");
        } catch (error) {
            console.warn("WORLD SETTLEMENTS: inicializace selhala:", error);
            setStatus("Obce: místní databázi se nepodařilo připravit.", true);
        }
    }

    window.WorldSettlements = {
        getSettlements() { return Array.from(knownSettlements.values()).filter(isInhabitedSettlement); },
        getTransformers() { return Array.from(transformerStates.values()).map(item => ({...item})); },
        getTransformersSince(version) {
            return {
                items: Array.from(transformerStates.values())
                    .filter(item => (Number(item._version) || 0) > (Number(version) || 0))
                    .map(item => ({...item})),
                version: transformerVersion
            };
        },
        scanExpansionPoint(point, territory, leafletMap, dirtyBounds) {
            if (!Array.isArray(point) || point.length < 2) return;
            if (Array.isArray(territory)) currentTerritory = territory;
            if (leafletMap) { currentMap = leafletMap; ensureViewportListener(); }
            enqueueAround(Number(point[0]), Number(point[1]));
            if (dirtyBounds) refreshVisibleMarkers({ dirtyBounds });
            else refreshVisibleMarkers({ full: true });
        },
        refresh(territory, leafletMap) {
            if (Array.isArray(territory)) currentTerritory = territory;
            if (leafletMap) { currentMap = leafletMap; ensureViewportListener(); }
            refreshVisibleMarkers({ full: true });
        }
    };

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init, { once: true });
    } else {
        init();
    }
})();
