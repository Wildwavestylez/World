/* WORLD ELECTRICAL NETWORK: persistent game network over discovered settlement transformers. */
(() => {
  "use strict";
  const DB = "world-electrical-network", STORE = "connections", META = "meta";
  const edges = new Map(), lines = new Map(), faults = new Map();
  const edgeIdsByNode = new Map();
  let dbPromise = null, mapRef = null, queue = Promise.resolve(), currentNodes = new Map(), currentTransformerStates = new Map(), sourceId = null, edgesLoaded = false;
  let cachedSupply = null, cachedState = null;
  let viewportListenerMap = null, cullTimer = null;
  function viewportBounds() {
    if (!mapRef || typeof mapRef.getBounds !== "function") return null;
    try { return mapRef.getBounds().pad(0.35); } catch (_) { return null; }
  }
  function lineInViewport(positions) {
    const bounds = viewportBounds();
    return !bounds || positions.some(p => bounds.contains(p));
  }
  function cullToViewport() {
    if (!mapRef) return;
    const bounds = viewportBounds();
    if (!bounds) return;
    for (const line of lines.values()) {
      const show = lineInViewport(line.getLatLngs());
      if (show && !mapRef.hasLayer(line)) line.addTo(mapRef);
      else if (!show && mapRef.hasLayer(line)) mapRef.removeLayer(line);
    }
    for (const marker of faults.values()) {
      const show = bounds.contains(marker.getLatLng());
      if (show && !mapRef.hasLayer(marker)) marker.addTo(mapRef);
      else if (!show && mapRef.hasLayer(marker)) mapRef.removeLayer(marker);
    }
  }
  function ensureViewportListener() {
    if (!mapRef || viewportListenerMap === mapRef) return;
    viewportListenerMap = mapRef;
    mapRef.on("moveend zoomend", () => {
      if (cullTimer) clearTimeout(cullTimer);
      cullTimer = setTimeout(cullToViewport, 120);
    });
  }
  function invalidateState() { cachedSupply = null; cachedState = null; }
  function indexEdge(edge) {
    for (const nodeId of [edge.fromId, edge.toId]) {
      if (!edgeIdsByNode.has(nodeId)) edgeIdsByNode.set(nodeId, new Set());
      edgeIdsByNode.get(nodeId).add(edge.id);
    }
  }
  function rebuildEdgeIndex() {
    edgeIdsByNode.clear();
    for (const edge of edges.values()) indexEdge(edge);
  }
  async function ensureEdgesLoaded() {
    if (edgesLoaded) return;
    (await all()).forEach(x => { if (x && x.id && x.fromId && x.toId) edges.set(x.id, x); });
    rebuildEdgeIndex();
    edgesLoaded = true;
  }

  function db() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const r = indexedDB.open(DB, 2);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE, { keyPath: "id" });
        if (!d.objectStoreNames.contains(META)) d.createObjectStore(META, { keyPath: "id" });
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    return dbPromise;
  }
  async function all() {
    const d = await db();
    return new Promise((resolve, reject) => {
      const r = d.transaction(STORE).objectStore(STORE).getAll();
      r.onsuccess = () => resolve(r.result || []);
      r.onerror = () => reject(r.error);
    });
  }
  async function put(record) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const t = d.transaction(STORE, "readwrite");
      t.objectStore(STORE).put(record);
      t.oncomplete = resolve;
      t.onerror = () => reject(t.error);
    });
  }
  async function getMeta(id) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const r = d.transaction(META).objectStore(META).get(id);
      r.onsuccess = () => resolve(r.result || null);
      r.onerror = () => reject(r.error);
    });
  }
  async function putMeta(record) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const t = d.transaction(META, "readwrite");
      t.objectStore(META).put(record);
      t.oncomplete = resolve;
      t.onerror = () => reject(t.error);
    });
  }
  const km = (a, b) => {
    const rad = x => x * Math.PI / 180;
    const p1 = rad(a.lat), p2 = rad(b.lat), dp = rad(b.lat - a.lat), dl = rad(b.lon - a.lon);
    const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  };
  function roll(id) {
    let h = 2166136261;
    for (let i = 0; i < id.length; i++) { h ^= id.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0) / 4294967296;
  }
  function statusOf(edge) {
    if (edge.fault && edge.fault.status === "repaired") return "green";
    if (edge.status === "fault" || edge.status === "red") return "red";
    if (edge.status === "orange") return "orange";
    return "green"; // Legacy "working" edges remain fully functional.
  }
  function normalizedLegacyGreen(edge) { return edge.status === "green" || edge.status === "working"; }
  function capacityOf(status) { return status === "red" ? 0 : status === "orange" ? 0.6 : 1; }

  function estimateLoad(item) {
    const population = Math.max(0, Number(item.population) || 0);
    if (population >= 10000) return 90;
    if (population >= 2000) return 75;
    if (population >= 500) return 60;
    if (population >= 100) return 45;
    return 30;
  }

  function repairProfile(conditionPercent) {
    if (conditionPercent >= 75) return { repairClass: "functional", repairLabel: "Funkční", repairSeconds: 0, spareParts: 0 };
    if (conditionPercent >= 50) return { repairClass: "minor", repairLabel: "Drobná závada", repairSeconds: 10, spareParts: 0 };
    if (conditionPercent >= 25) return { repairClass: "medium", repairLabel: "Střední závada", repairSeconds: 60, spareParts: 1 };
    return { repairClass: "major", repairLabel: "Vážná závada", repairSeconds: 180, spareParts: 3 };
  }

  function inheritedWear(id, kind) {
    const value = roll(kind + ":" + id);
    const conditionRoll = roll("condition-v3:" + kind + ":" + id);
    let conditionPercent;
    // Most inherited faults need one spare part; the two other repair classes
    // are deliberately uncommon. A minority of assets remain fully functional.
    if (conditionRoll < 0.15) conditionPercent = 75 + Math.floor(conditionRoll / 0.15 * 26);
    else if (conditionRoll < 0.30) conditionPercent = 50 + Math.floor((conditionRoll - 0.15) / 0.15 * 25);
    else if (conditionRoll < 0.95) conditionPercent = 25 + Math.floor((conditionRoll - 0.30) / 0.65 * 25);
    else conditionPercent = Math.floor((conditionRoll - 0.95) / 0.05 * 25);
    conditionPercent = Math.max(0, Math.min(100, conditionPercent));
    return {
      yearsWithoutMaintenance: 20 + Math.floor(value * 11),
      conditionPercent,
      ...repairProfile(conditionPercent)
    };
  }

  async function getTransformerRecord(item) {
    const id = "transformer:" + item.id;
    let record = await getMeta(id);
    if (!record) {
      const wear = inheritedWear(item.id, "transformer");
      record = {
        id, settlementId: item.id, name: item.name,
        loadPercent: estimateLoad(item),
        ...wear,
        status: "degraded", maintenanceHistory: [], inheritedWearApplied: true, wearModelVersion: 3,
        createdAt: Date.now(), updatedAt: Date.now()
      };
      await putMeta(record);
    } else {
      const loadPercent = estimateLoad(item);
      let changed = false;
      if (record.name !== item.name || record.loadPercent !== loadPercent) {
        record = { ...record, name: item.name, loadPercent };
        changed = true;
      }
      if ((!record.wearModelVersion || record.wearModelVersion < 3)) {
        if (!record.maintenanceHistory?.length && !record.lastRepairAt) {
          record = { ...record, ...inheritedWear(item.id, "transformer"), status: "degraded", inheritedWearApplied: true };
        }
        record.wearModelVersion = 3;
        changed = true;
      }
      if (changed) { record.updatedAt = Date.now(); await putMeta(record); }
    }
    return record;
  }

  function inheritedLineWear(id) {
    const ageRoll = roll("line-age:" + id);
    const conditionRoll = roll("line-condition-v1:" + id);
    let conditionPercent;
    if (conditionRoll < 0.15) conditionPercent = 75 + Math.floor(conditionRoll / 0.15 * 26);
    else if (conditionRoll < 0.30) conditionPercent = 50 + Math.floor((conditionRoll - 0.15) / 0.15 * 25);
    else if (conditionRoll < 0.95) conditionPercent = 25 + Math.floor((conditionRoll - 0.30) / 0.65 * 25);
    else conditionPercent = Math.floor((conditionRoll - 0.95) / 0.05 * 25);
    return {
      yearsWithoutMaintenance: 20 + Math.floor(ageRoll * 11),
      conditionPercent: Math.max(0, Math.min(100, conditionPercent)),
      lineWearModelVersion: 1
    };
  }

  function lineFaultProfile(id, conditionPercent) {
    const value = roll("line-fault-type:" + id);
    let type;
    if (value < 0.20) type = "insulator";
    else if (value < 0.40) type = "conductor";
    else if (value < 0.60) type = "tree";
    else if (value < 0.82) type = "broken";
    else type = "pole";
    const profiles = {
      insulator: { label: "Lehká závada izolátoru", repairSeconds: 30, spareParts: 1, status: "orange" },
      conductor: { label: "Poškozený vodič", repairSeconds: 120, spareParts: 2, status: "orange" },
      tree: { label: "Strom nebo větev ve vedení", repairSeconds: 180, spareParts: 1, status: "orange" },
      broken: { label: "Přetržené vedení", repairSeconds: 300, spareParts: 3, status: "red" },
      pole: { label: "Poškozený podpěrný sloup", repairSeconds: 600, spareParts: 5, status: "red" }
    };
    return {
      lineFaultType: type,
      lineFaultLabel: profiles[type].label,
      lineRepairSeconds: profiles[type].repairSeconds,
      lineSpareParts: profiles[type].spareParts,
      conditionPercent: Number.isFinite(Number(conditionPercent)) ? Number(conditionPercent) : 0,
      status: profiles[type].status,
      fault: { status: "unrepaired" }
    };
  }
  async function applyInheritedLineWear(edge) {
    if (!edge.inheritedWearApplied) {
      const wear = inheritedLineWear(edge.id);
      Object.assign(edge, wear);
      edge.inheritedWearApplied = true;
      edge.wearModelVersion = 3;
    }
    if (!edge.lineFaultType && edge.status !== "green" && edge.fault?.status !== "repaired") {
      Object.assign(edge, lineFaultProfile(edge.id, edge.conditionPercent));
      await put(edge);
    }
    delete edge.repairClass;
    delete edge.repairLabel;
    delete edge.repairSeconds;
    delete edge.spareParts;
  }
  function makeEdge(parent, child) {
    const id = "v1:" + parent.id + "=>" + child.id;
    const from = { lat: parent.transformerCoordinates[0], lon: parent.transformerCoordinates[1] };
    const to = { lat: child.transformerCoordinates[0], lon: child.transformerCoordinates[1] };
    const wear = inheritedLineWear(id);
    return {
      id, fromId: parent.id, toId: child.id, fromName: parent.name, toName: child.name,
      from, to, lengthKm: Number(km(from, to).toFixed(3)),
      // New links use their own power-line wear and fault model, independent of transformers.
      ...wear,
      ...lineFaultProfile(id, wear.conditionPercent),
      inheritedWearApplied: true,
      wearModelVersion: 3,
      generated: true, createdAt: Date.now()
    };
  }
  function safe(value) {
    return String(value || "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  }
  function ensureElectricalPane() {
    if (!mapRef) return;
    let pane = mapRef.getPane("worldElectricalNetworkPane");
    if (!pane) pane = mapRef.createPane("worldElectricalNetworkPane");
    // Keep the network above territory polygons (overlayPane: 400), but below markers.
    pane.style.zIndex = "450";
  }
  function lineStyle(edge) {
    const status = statusOf(edge);
    return {
      pane: "worldElectricalNetworkPane",
      color: status === "red" ? "#c43b35" : status === "orange" ? "#d97706" : "#238348",
      weight: 5, opacity: 1, lineCap: "round", lineJoin: "round",
      dashArray: status === "red" ? "10 7" : status === "orange" ? "9 6" : "10 8"
    };
  }
  function popupHtml(edge) {
    const status = statusOf(edge);
    const label = status === "red" ? "🔴 Přerušené – 0 %"
      : status === "orange" ? "🟠 Provizorní – 60 %"
      : "🟢 Funkční – 100 %";
    return "<b>⚡ Herní elektrické propojení</b><br>" +
      safe(edge.fromName) + " – " + safe(edge.toName) +
      "<br><b>Délka:</b> " + Number(edge.lengthKm || 0).toLocaleString("cs-CZ") + " km" +
      "<br><b>Stav:</b> " + label +
      "<br><small>Schematická herní trasa, nikoli skutečné vedení OSM.</small>";
  }
  function hasCoordinates(point) {
    return point && Number.isFinite(Number(point.lat)) && Number.isFinite(Number(point.lon));
  }
  function draw(edge, byId) {
    if (!mapRef) return;
    ensureElectricalPane();
    const a = byId.get(edge.fromId), b = byId.get(edge.toId);
    if (!a || !b || !Array.isArray(a.transformerCoordinates) || !Array.isArray(b.transformerCoordinates)) return;

    // Stored legacy endpoints may be absent or malformed; use current transformer positions.
    const from = hasCoordinates(edge.from)
      ? { lat: Number(edge.from.lat), lon: Number(edge.from.lon) }
      : { lat: Number(a.transformerCoordinates[0]), lon: Number(a.transformerCoordinates[1]) };
    const to = hasCoordinates(edge.to)
      ? { lat: Number(edge.to.lat), lon: Number(edge.to.lon) }
      : { lat: Number(b.transformerCoordinates[0]), lon: Number(b.transformerCoordinates[1]) };
    if (![from.lat, from.lon, to.lat, to.lon].every(Number.isFinite)) return;
    const positions = [[from.lat, from.lon], [to.lat, to.lon]];
    const status = statusOf(edge);
    const faultPoint = hasCoordinates(edge.fault)
      ? [Number(edge.fault.lat), Number(edge.fault.lon)]
      : [(from.lat + to.lat) / 2, (from.lon + to.lon) / 2];
    const signature = [status, from.lat, from.lon, to.lat, to.lon,
      edge.lineFaultType || "", edge.lineFaultLabel || "",
      faultPoint[0], faultPoint[1]].join("|");
    let line = lines.get(edge.id);
    if (line && line._worldRenderSignature === signature &&
        line.options && line.options.pane === "worldElectricalNetworkPane") return;

    // Leaflet's setStyle() cannot change a layer's pane. Recreate older lines
    // that were originally added to overlayPane so they cannot be covered by polygons.
    if (line && line.options && line.options.pane !== "worldElectricalNetworkPane") {
      if (mapRef.hasLayer(line)) mapRef.removeLayer(line);
      lines.delete(edge.id);
      line = null;
    }
    if (!line) {
      line = L.polyline(positions, lineStyle(edge));
      if (lineInViewport(positions)) line.addTo(mapRef);
      lines.set(edge.id, line);
      line.bindPopup(() => popupHtml(edge));
    } else {
      line.setLatLngs(positions);
      line.setStyle(lineStyle(edge));
    }
    line._worldRenderSignature = signature;

    const shouldShowFault = status === "red" || status === "orange";
    let marker = faults.get(edge.id);
    if (shouldShowFault) {
      const icon = L.divIcon({
        className: "world-power-fault",
        html: '<div style="width:27px;height:27px;border:2px solid white;border-radius:50%;background:' +
          (status === "red" ? "#b83232" : "#d97706") +
          ';display:flex;align-items:center;justify-content:center">⚠️</div>',
        iconSize: [31, 31], iconAnchor: [15, 15]
      });
      if (!marker) {
        marker = L.marker(faultPoint, {
          pane: "markerPane", icon,
          title: edge.lineFaultLabel || "Porucha elektrického vedení",
          zIndexOffset: 700
        });
        faults.set(edge.id, marker);
        if (!viewportBounds() || viewportBounds().contains(faultPoint)) marker.addTo(mapRef);
        marker.bindPopup(() => "<b>⚠️ Porucha elektrického vedení</b><br>" +
          safe(edge.fromName) + " – " + safe(edge.toName) + "<br><b>" +
          safe(edge.lineFaultLabel || "Porucha vedení") + "</b><br>Čeká na opravu · " +
          Number(edge.lineRepairSeconds || 0) + " s · " +
          Number(edge.lineSpareParts || 0) +
          " součástek<br><small>Herně generovaná porucha.</small>");
      } else {
        marker.setLatLng(faultPoint);
        marker.setIcon(icon);
        if (!mapRef.hasLayer(marker) && (!viewportBounds() || viewportBounds().contains(faultPoint))) marker.addTo(mapRef);
      }
    } else if (marker) {
      if (mapRef.hasLayer(marker)) mapRef.removeLayer(marker);
      faults.delete(edge.id);
    }
  }

  function calculateSupply(nodes, allEdges, rootId) {
    const adjacency = new Map();
    for (const node of nodes) adjacency.set(node.id, []);
    for (const edge of allEdges) {
      if (!adjacency.has(edge.fromId) || !adjacency.has(edge.toId)) continue;
      const capacity = capacityOf(statusOf(edge));
      if (capacity <= 0) continue;
      adjacency.get(edge.fromId).push({ id: edge.toId, capacity });
      adjacency.get(edge.toId).push({ id: edge.fromId, capacity });
    }
    const supply = new Map();
    if (!adjacency.has(rootId)) return supply;
    supply.set(rootId, 1);
    const queue = [rootId];
    for (let queueIndex = 0; queueIndex < queue.length; queueIndex++) {
      const id = queue[queueIndex], current = supply.get(id) || 0;
      for (const next of adjacency.get(id) || []) {
        const candidate = Math.min(current, next.capacity);
        if (candidate > (supply.get(next.id) || 0)) {
          supply.set(next.id, candidate);
          queue.push(next.id);
        }
      }
    }
    return supply;
  }

  function renderStatus(nodes, allEdges, supply) {
    let node = document.getElementById("electricalNetworkStatus");
    if (!node) {
      node = document.createElement("div");
      node.id = "electricalNetworkStatus";
      node.style.cssText = "margin-top:4px;font-size:12px;color:#536273";
      const info = document.getElementById("info");
      if (info) info.appendChild(node);
    }
    const powered = nodes.filter(x => (supply.get(x.id) || 0) >= 0.999).length;
    const partial = nodes.filter(x => (supply.get(x.id) || 0) > 0 && (supply.get(x.id) || 0) < 0.999).length;
    const offline = nodes.length - powered - partial;
    const red = allEdges.filter(x => statusOf(x) === "red").length;
    const orange = allEdges.filter(x => statusOf(x) === "orange").length;
    const source = nodes.find(x => x.id === sourceId);
    node.textContent = "Elektřina · zdroj: " + (source ? source.name : "čeká na první sídlo") +
      " · plný přívod: " + powered + " · omezený: " + partial + " · bez proudu: " + offline +
      " · vedení: " + red + " přerušených / " + orange + " provizorních";
  }

  async function syncNow(items, map) {
    if (map) { mapRef = map; ensureViewportListener(); }
    if (!mapRef || !Array.isArray(items) || !items.length) return;
    await ensureEdgesLoaded();
    const sorted = items.slice().sort((a, b) =>
      (Number(a.discoveredAt) || 0) - (Number(b.discoveredAt) || 0) || a.id.localeCompare(b.id));
    const meta = await getMeta("power-source");
    sourceId = meta?.settlementId || sourceId;
    if (!sourceId || !sorted.some(x => x.id === sourceId)) {
      sourceId = sorted[0].id;
      await putMeta({ id: "power-source", settlementId: sourceId, createdAt: Date.now() });
    }

    // Keep only nodes with usable transformer coordinates. Build a connected
    // visible network from the existing saved links, then bridge every
    // disconnected component to the source component using its nearest node.
    const visibleNodes = sorted.filter(item =>
      Array.isArray(item.transformerCoordinates) &&
      Number.isFinite(Number(item.transformerCoordinates[0])) &&
      Number.isFinite(Number(item.transformerCoordinates[1]))
    );
    const byId = new Map(visibleNodes.map(item => [item.id, item]));
    if (!visibleNodes.length) return;
    if (!byId.has(sourceId)) {
      sourceId = visibleNodes[0].id;
      await putMeta({ id: "power-source", settlementId: sourceId, updatedAt: Date.now() });
    }
    const visibleIds = new Set(byId.keys());
    const parent = new Map(visibleNodes.map(item => [item.id, item.id]));
    function findRoot(id) {
      let root = id;
      while (parent.get(root) !== root) root = parent.get(root);
      let current = id;
      while (parent.get(current) !== current) {
        const next = parent.get(current);
        parent.set(current, root);
        current = next;
      }
      return root;
    }
    function join(a, b) {
      const ra = findRoot(a), rb = findRoot(b);
      if (ra === rb) return false;
      parent.set(rb, ra);
      return true;
    }
    for (const edge of edges.values()) {
      if (visibleIds.has(edge.fromId) && visibleIds.has(edge.toId)) join(edge.fromId, edge.toId);
    }
    const sourceRoot = findRoot(sourceId);
    const sourceComponent = visibleNodes.filter(item => findRoot(item.id) === sourceRoot);
    for (const item of visibleNodes) {
      if (findRoot(item.id) === sourceRoot) continue;
      // Linear nearest scan; the old filter+sort recomputed km() inside
      // the comparator for every disconnected node (quadratic log).
      let nearest = null, nearestKm = Infinity;
      const from = { lat: item.transformerCoordinates[0], lon: item.transformerCoordinates[1] };
      for (const candidate of sourceComponent) {
        if (candidate.id === item.id) continue;
        const d = km(from, { lat: candidate.transformerCoordinates[0], lon: candidate.transformerCoordinates[1] });
        if (d < nearestKm) { nearestKm = d; nearest = candidate; }
      }
      if (!nearest) continue;
      const edge = makeEdge(nearest, item);
      edges.set(edge.id, edge);
      indexEdge(edge);
      try {
        await put(edge);
        join(nearest.id, item.id);
        sourceComponent.push(item);
      } catch (error) {
        edges.delete(edge.id);
        rebuildEdgeIndex();
        throw error;
      }
    }
    currentNodes = byId;
    for (const edge of edges.values()) {
      const a = byId.get(edge.fromId), b = byId.get(edge.toId);
      if (!a || !b) continue;
      if (!edge.wearModelVersion || edge.wearModelVersion < 3) {
        if (!edge.lastRepairAt && edge.fault?.status !== "repaired") Object.assign(edge, inheritedLineWear(edge.id));
        edge.wearModelVersion = 3;
        edge.inheritedWearApplied = true;
        await put(edge);
      }
      await applyInheritedLineWear(edge);
      const from = { lat: a.transformerCoordinates[0], lon: a.transformerCoordinates[1] };
      const to = { lat: b.transformerCoordinates[0], lon: b.transformerCoordinates[1] };
      const changed = !edge.from || !edge.to ||
        Math.abs(edge.from.lat - from.lat) > 1e-10 || Math.abs(edge.from.lon - from.lon) > 1e-10 ||
        Math.abs(edge.to.lat - to.lat) > 1e-10 || Math.abs(edge.to.lon - to.lon) > 1e-10;
      const legacyStatus = edge.status;
      // Old automatically generated green links were never inspected or repaired.
      // Keep explicitly confirmed states, but downgrade unverified legacy links.
      if (edge.generated && normalizedLegacyGreen(edge) && edge.statusConfirmed !== true) {
        edge.status = "orange";
        edge.fault = null;
      }
      const normalizedStatus = statusOf(edge);
      if (changed) {
        edge.from = from; edge.to = to;
        edge.lengthKm = Number(km(from, to).toFixed(3));
        if (edge.fault) { edge.fault.lat = (from.lat + to.lat) / 2; edge.fault.lon = (from.lon + to.lon) / 2; }
      }
      if (legacyStatus !== edge.status || changed) await put(edge);
    }
    const allEdges = Array.from(edges.values());
    const supply = calculateSupply(sorted, allEdges, sourceId);
    const missingTransformerItems = sorted.filter(item => !currentTransformerStates.has(item.id));
    const loadedTransformerStates = await Promise.all(
      missingTransformerItems.map(item => getTransformerRecord(item)));
    missingTransformerItems.forEach((item, index) =>
      currentTransformerStates.set(item.id, loadedTransformerStates[index]));
    for (let i = 0; i < allEdges.length; i++) {
      draw(allEdges[i], byId);
      if (i % 80 === 79) await new Promise(resolve => setTimeout(resolve, 0));
    }
    renderStatus(sorted, allEdges, supply);
    cachedSupply = supply;
    cachedState = null;
  }

  async function syncDeltaNow(items, map) {
    if (map) { mapRef = map; ensureViewportListener(); }
    if (!mapRef || !Array.isArray(items) || !items.length) return;
    if (!currentNodes.size) {
      await syncNow(items, map);
      return;
    }
    await ensureEdgesLoaded();
    if (!sourceId) {
      const meta = await getMeta("power-source");
      sourceId = meta?.settlementId || null;
    }
    const addedItems = [];
    const changedEdges = new Set();
    const sourceComponent = new Set();
    if (sourceId && currentNodes.has(sourceId)) {
      const stack = [sourceId];
      while (stack.length) {
        const nodeId = stack.pop();
        if (sourceComponent.has(nodeId)) continue;
        sourceComponent.add(nodeId);
        for (const edgeId of edgeIdsByNode.get(nodeId) || []) {
          const edge = edges.get(edgeId);
          if (!edge) continue;
          stack.push(edge.fromId === nodeId ? edge.toId : edge.fromId);
        }
      }
    }
    for (const item of items) {
      if (!item || !item.id || !Array.isArray(item.transformerCoordinates) ||
          !Number.isFinite(Number(item.transformerCoordinates[0])) ||
          !Number.isFinite(Number(item.transformerCoordinates[1]))) continue;
      const existing = currentNodes.get(item.id);
      if (existing) {
        const old = existing.transformerCoordinates || [];
        if (old[0] !== item.transformerCoordinates[0] || old[1] !== item.transformerCoordinates[1] ||
            existing.name !== item.name || existing.population !== item.population) {
          currentNodes.set(item.id, item);
          for (const edgeId of edgeIdsByNode.get(item.id) || []) {
            const edge = edges.get(edgeId);
            if (edge) changedEdges.add(edge);
          }
        }
        continue;
      }
      let parent = null, parentDistance = Infinity;
      for (const candidate of currentNodes.values()) {
        if (sourceComponent.size && !sourceComponent.has(candidate.id)) continue;
        const distance = km(
          { lat: item.transformerCoordinates[0], lon: item.transformerCoordinates[1] },
          { lat: candidate.transformerCoordinates[0], lon: candidate.transformerCoordinates[1] });
        if (distance < parentDistance) {
          parentDistance = distance;
          parent = candidate;
        }
      }
      currentNodes.set(item.id, item);
      addedItems.push(item);
      if (!sourceComponent.size || parent) sourceComponent.add(item.id);
      if (!sourceId) {
        sourceId = item.id;
        await putMeta({ id: "power-source", settlementId: sourceId, createdAt: Date.now() });
      } else if (parent) {
        let edge = null;
        for (const edgeId of edgeIdsByNode.get(parent.id) || []) {
          const candidate = edges.get(edgeId);
          if (candidate && ((candidate.fromId === parent.id && candidate.toId === item.id) ||
              (candidate.fromId === item.id && candidate.toId === parent.id))) {
            edge = candidate;
            break;
          }
        }
        if (!edge) {
          edge = makeEdge(parent, item);
          edges.set(edge.id, edge);
          indexEdge(edge);
          await put(edge);
        }
        changedEdges.add(edge);
      }
    }
    if (!addedItems.length && !changedEdges.size) return;
    const transformerRecords = await Promise.all(addedItems.map(item => getTransformerRecord(item)));
    addedItems.forEach((item, index) => currentTransformerStates.set(item.id, transformerRecords[index]));
    for (const edge of changedEdges) {
      const a = currentNodes.get(edge.fromId), b = currentNodes.get(edge.toId);
      if (!a || !b) continue;
      await applyInheritedLineWear(edge);
      const from = { lat: a.transformerCoordinates[0], lon: a.transformerCoordinates[1] };
      const to = { lat: b.transformerCoordinates[0], lon: b.transformerCoordinates[1] };
      const changed = !edge.from || !edge.to ||
        Math.abs(edge.from.lat - from.lat) > 1e-10 || Math.abs(edge.from.lon - from.lon) > 1e-10 ||
        Math.abs(edge.to.lat - to.lat) > 1e-10 || Math.abs(edge.to.lon - to.lon) > 1e-10;
      if (changed) {
        edge.from = from; edge.to = to;
        edge.lengthKm = Number(km(from, to).toFixed(3));
        if (edge.fault) { edge.fault.lat = (from.lat + to.lat) / 2; edge.fault.lon = (from.lon + to.lon) / 2; }
        await put(edge);
      }
      draw(edge, currentNodes);
    }
    const nodes = Array.from(currentNodes.values());
    const allEdges = Array.from(edges.values());
    const supply = calculateSupply(nodes, allEdges, sourceId);
    renderStatus(nodes, allEdges, supply);
    cachedSupply = supply;
    cachedState = null;
  }

  window.WorldElectricalNetwork = {
    sync(items, map) {
      queue = queue.then(() => syncNow(items, map)).catch(error => {
        console.warn("WORLD ELECTRICAL NETWORK: první pokus selhal, opakuji:", error);
        return new Promise(resolve => setTimeout(resolve, 700)).then(() => syncNow(items, map))
          .catch(retryError => console.warn("WORLD ELECTRICAL NETWORK: opakovaný pokus selhal:", retryError));
      });
    },
    syncDelta(items, map) {
      queue = queue.then(() => syncDeltaNow(items, map)).catch(error => {
        console.warn("WORLD ELECTRICAL NETWORK delta selhala, opakuji:", error);
        return new Promise(resolve => setTimeout(resolve, 700)).then(() => syncDeltaNow(items, map))
          .catch(retryError => console.warn("WORLD ELECTRICAL NETWORK delta opakovaně selhala:", retryError));
      });
    },
    retryConnections() {
      const items = Array.from(currentNodes.values());
      if (!items.length || !mapRef) return false;
      this.sync(items, mapRef);
      return true;
    },
    async setConnectionStatus(edgeId, status) {
      if (!["green", "orange", "red"].includes(status)) return false;
      const edge = edges.get(edgeId);
      if (!edge) return false;
      edge.status = status;
      edge.statusConfirmed = true;
      if (status === "red") {
        Object.assign(edge, { lineFaultType: "broken", lineFaultLabel: "Přetržené vedení", lineRepairSeconds: 300, lineSpareParts: 3 });
        const from = edge.from, to = edge.to;
        edge.fault = { lat: (from.lat + to.lat) / 2, lon: (from.lon + to.lon) / 2, status: "unrepaired" };
      } else if (status === "orange") {
        Object.assign(edge, { lineFaultType: "conductor", lineFaultLabel: "Poškozený vodič", lineRepairSeconds: 120, lineSpareParts: 2 });
        edge.fault = { ...(edge.fault || {}), lat: (edge.from.lat + edge.to.lat) / 2, lon: (edge.from.lon + edge.to.lon) / 2, status: "temporary" };
      } else {
        edge.fault = null;
        edge.lineFaultType = null;
        edge.lineFaultLabel = null;
        edge.lineRepairSeconds = 0;
        edge.lineSpareParts = 0;
      }
      await put(edge);
      const allEdges = Array.from(edges.values());
      const nodes = Array.from(currentNodes.values());
      const supply = calculateSupply(nodes, allEdges, sourceId);
      draw(edge, currentNodes);
      renderStatus(nodes, allEdges, supply);
      cachedSupply = supply;
      cachedState = null;
      return true;
    },
    getPowerLineRepairJobs() {
      return Array.from(edges.values()).filter(edge =>
        edge.lineFaultType && (statusOf(edge) === "red" || statusOf(edge) === "orange") &&
        edge.fault?.status !== "repaired"
      ).map(edge => ({ ...edge, fault: edge.fault ? { ...edge.fault } : null }));
    },
    async repairPowerLine(edgeId, vehicleId) {
      const edge = edges.get(edgeId);
      if (!edge || !edge.lineFaultType || edge.fault?.status === "repaired" ||
          (statusOf(edge) !== "red" && statusOf(edge) !== "orange")) {
        return { success: false, reason: "not-needed" };
      }
      const now = Date.now();
      edge.status = "green";
      edge.statusConfirmed = true;
      edge.conditionPercent = 100;
      edge.fault = { ...(edge.fault || {}), status: "repaired", repairedAt: now };
      edge.lastRepairAt = now;
      edge.lastRepairVehicle = vehicleId || "electrician-powerline-truck-1";
      edge.maintenanceHistory = [...(Array.isArray(edge.maintenanceHistory) ? edge.maintenanceHistory : []), {
        type: "power-line-repair", at: now, faultType: edge.lineFaultType,
        conditionAfter: 100, vehicle: edge.lastRepairVehicle
      }];
      await put(edge);
      const allEdges = Array.from(edges.values());
      const nodes = Array.from(currentNodes.values());
      const supply = calculateSupply(nodes, allEdges, sourceId);
      draw(edge, currentNodes);
      renderStatus(nodes, allEdges, supply);
      cachedSupply = supply;
      cachedState = null;
      return { success: true, connection: { ...edge } };
    },
    getTransformerState(settlementId) {
      const record = currentTransformerStates.get(settlementId);
      return record ? { ...record } : null;
    },
    async repairTransformer(settlementId) {
      const item = currentNodes.get(settlementId);
      const record = currentTransformerStates.get(settlementId);
      if (!item || !record || record.repairClass === "functional") return { success: false, reason: "not-needed" };
      const now = Date.now();
      const repaired = {
        ...record,
        conditionPercent: 100,
        ...repairProfile(100),
        status: "functional",
        yearsWithoutMaintenance: 0,
        lastRepairAt: now,
        maintenanceHistory: [...(Array.isArray(record.maintenanceHistory) ? record.maintenanceHistory : []), {
          type: "transformer-repair", at: now, conditionBefore: record.conditionPercent,
          conditionAfter: 100, vehicle: "electrician-felicia-1"
        }]
      };
      await putMeta(repaired);
      currentTransformerStates.set(settlementId, repaired);
      cachedState = null;
      return { success: true, transformer: { ...repaired } };
    },
    getState() {
      if (cachedState) return cachedState;
      const nodes = Array.from(currentNodes.values());
      const connections = Array.from(edges.values());
      const supply = cachedSupply || calculateSupply(nodes, connections, sourceId);
      cachedSupply = supply;
      cachedState = {
        sourceId,
        connections,
        settlements: nodes.map(item => ({
          id: item.id, name: item.name, coordinates: Array.isArray(item.transformerCoordinates) ? item.transformerCoordinates.slice() : null, supply: Math.round((supply.get(item.id) || 0) * 100),
          status: (supply.get(item.id) || 0) >= 0.999 ? "green" : (supply.get(item.id) || 0) > 0 ? "orange" : "red",
          transformer: currentTransformerStates.get(item.id) ? { ...currentTransformerStates.get(item.id) } : null
        })),
        faultCount: connections.filter(x => statusOf(x) === "red").length
      };
      return cachedState;
    }
  };
})();