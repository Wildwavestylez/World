/* Local road tile loader for World.
 * Talks only to the user's localhost helper; never calls Overpass from the browser.
 * All roads are rendered only as part of the one existing, growing game polygon.
 */
(() => {
    "use strict";

    const ROAD_API = "http://127.0.0.1:8765";
    const TILE_DEGREES = 0.1;
    const MAX_CELLS_PER_BATCH = 50;
    const MAX_NEW_CELLS_PER_SCAN = 100;
    const SCAN_INTERVAL_MS = 5000;
    const STATUS_ID = "roadDataStatus";

    const requestedCells = new Set();
    const loadedCells = new Set();
    const allSegments = new Map();
    const roadLayer = L.featureGroup().addTo(map);
    let lastPolygonSignature = "";
    let serviceAvailable = false;
    let scanInProgress = false;

    const statusNode = document.createElement("div");
    statusNode.id = STATUS_ID;
    statusNode.style.cssText = "margin-top:6px;font-size:13px;color:#555";
    statusNode.textContent = "Silnice: čekám na lokální datovou službu…";
    const infoNode = document.getElementById("info");
    if (infoNode) infoNode.appendChild(statusNode);

    map.attributionControl.addAttribution(
        '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a> (road data)'
    );

    function cellIndex(value) {
        // Tiny epsilon keeps exact upper bounds exclusive despite JS float noise.
        return Math.floor((value + 1e-10) / TILE_DEGREES);
    }

    function cellsForPolygon(points) {
        if (!Array.isArray(points) || points.length < 3) return [];
        const latitudes = points.map(point => Number(point[0]));
        const longitudes = points.map(point => Number(point[1]));
        if (![...latitudes, ...longitudes].every(Number.isFinite)) return [];

        const south = Math.min(...latitudes);
        const north = Math.max(...latitudes);
        const west = Math.min(...longitudes);
        const east = Math.max(...longitudes);
        const firstLat = Math.floor(south / TILE_DEGREES);
        const lastLat = cellIndex(north - 1e-10);
        const firstLon = Math.floor(west / TILE_DEGREES);
        const lastLon = cellIndex(east - 1e-10);
        const cells = [];

        for (let lat = firstLat; lat <= lastLat; lat++) {
            for (let lon = firstLon; lon <= lastLon; lon++) {
                cells.push("lat" + lat + "_lon" + lon);
            }
        }
        return cells;
    }

    function polygonSignature(points) {
        // Round to 5 decimal places; avoid work on every tiny animation movement.
        return points.map(point =>
            Number(point[0]).toFixed(5) + "," + Number(point[1]).toFixed(5)
        ).join("|");
    }

    async function apiFetch(path, options = {}) {
        const response = await fetch(ROAD_API + path, {
            cache: "no-store",
            ...options
        });
        if (!response.ok) {
            const detail = await response.text().catch(() => "");
            throw new Error("Lokální silniční služba HTTP " + response.status +
                (detail ? ": " + detail.slice(0, 180) : ""));
        }
        return response.json();
    }

    async function enqueueCells(cells) {
        const fresh = cells.filter(cell => !requestedCells.has(cell));
        const batch = fresh.slice(0, MAX_NEW_CELLS_PER_SCAN);
        if (!batch.length) return 0;

        let queued = 0;
        for (let offset = 0; offset < batch.length; offset += MAX_CELLS_PER_BATCH) {
            const group = batch.slice(offset, offset + MAX_CELLS_PER_BATCH);
            const result = await apiFetch("/api/roads/request", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ cells: group })
            });
            group.forEach(cell => requestedCells.add(cell));
            queued += (result.accepted || []).length;
        }
        return queued;
    }

    function segmentMidpoint(segment) {
        const coords = segment.coordinates || [];
        if (coords.length < 2) return null;
        const first = coords[0];
        const last = coords[coords.length - 1];
        return [(Number(first[1]) + Number(last[1])) / 2,
                (Number(first[0]) + Number(last[0])) / 2];
    }

    function segmentIsInsidePolygon(segment, points) {
        const midpoint = segmentMidpoint(segment);
        if (!midpoint || typeof isPointInPolygon !== "function") return false;
        return isPointInPolygon(midpoint, points);
    }

    function redrawRoads() {
        roadLayer.clearLayers();
        if (!Array.isArray(polygonPoints) || polygonPoints.length < 3) return;

        for (const segment of allSegments.values()) {
            if (!segmentIsInsidePolygon(segment, polygonPoints)) continue;
            const latLngs = (segment.coordinates || []).map(point => [point[1], point[0]]);
            if (latLngs.length < 2) continue;
            L.polyline(latLngs, {
                color: "#657786",
                weight: 2,
                opacity: 0.8,
                lineCap: "round",
                lineJoin: "round",
                interactive: false
            }).addTo(roadLayer);
        }
        roadLayer.bringToBack();
        if (typeof polygon !== "undefined" && polygon.bringToFront) polygon.bringToFront();
    }

    async function loadReadyCells(cells) {
        const ready = [];
        for (let offset = 0; offset < cells.length; offset += MAX_CELLS_PER_BATCH) {
            const group = cells.slice(offset, offset + MAX_CELLS_PER_BATCH);
            const query = encodeURIComponent(group.join(","));
            const result = await apiFetch("/api/roads/status?cells=" + query);
            for (const cell of (result.cells || [])) {
                if (cell.status === "ready" && !loadedCells.has(cell.cellId)) {
                    ready.push(cell.cellId);
                }
            }
        }

        for (let offset = 0; offset < ready.length; offset += MAX_CELLS_PER_BATCH) {
            const group = ready.slice(offset, offset + MAX_CELLS_PER_BATCH);
            const query = encodeURIComponent(group.join(","));
            const result = await apiFetch("/api/roads/segments?cells=" + query);
            for (const segment of (result.segments || [])) {
                allSegments.set(segment.id, segment);
            }
            group.forEach(cell => loadedCells.add(cell));
        }
        if (ready.length) redrawRoads();
    }

    async function scanPolygon() {
        if (scanInProgress || typeof awaitingStartingLocation !== "undefined" && awaitingStartingLocation) {
            return;
        }
        if (!Array.isArray(polygonPoints) || polygonPoints.length < 3) return;
        scanInProgress = true;

        try {
            const signature = polygonSignature(polygonPoints);
            const changed = signature !== lastPolygonSignature;
            const cells = cellsForPolygon(polygonPoints);
            const queued = await enqueueCells(cells);
            await loadReadyCells([...requestedCells]);

            serviceAvailable = true;
            const pending = [...requestedCells].length - loadedCells.size;
            statusNode.style.color = "#365b36";
            statusNode.textContent = "Silnice: " + allSegments.size.toLocaleString("cs-CZ") +
                " úseků načteno; " + pending.toLocaleString("cs-CZ") +
                " dlaždic čeká na dokončení." +
                (queued ? " Nově zařazeno: " + queued + "." : "");
            if (changed) {
                lastPolygonSignature = signature;
                redrawRoads();
            }
        } catch (error) {
            serviceAvailable = false;
            statusNode.style.color = "#9a4d16";
            statusNode.textContent =
                "Silnice: spusť lokální helper (python scripts/local_road_server.py). " +
                (error.message || "");
        } finally {
            scanInProgress = false;
        }
    }

    // Initial request after the existing game has initialized its polygon.
    setTimeout(scanPolygon, 1200);
    // The existing polygon grows continuously. A slow scan only requests new cells,
    // never repeats ready downloads, and does not interfere with the 400 ms game loop.
    setInterval(scanPolygon, SCAN_INTERVAL_MS);
    map.on("moveend", scanPolygon);

    window.addEventListener("beforeunload", () => {
        roadLayer.clearLayers();
    });
})();
