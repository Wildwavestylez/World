/* ELECTRICIAN FELICIA: automatic transformer service vehicle. */
(() => {
  "use strict";

  const BASE_KEY = "worldElectricianBaseState";
  const WAREHOUSE_KEY = "worldElectricianWarehouseState";
  const VEHICLE_ID = "electrician-felicia-1";
  const POLL_MS = 7000;
  const CARGO_CAPACITY = 5;
  const REPAIR_COSTS = { minor: 300, medium: 600, major: 1000 };
  const REPAIR_LABELS = { minor: "malá", medium: "střední", major: "velká" };
  let busy = false;
  let marker = null;
  let position = null;
  let timer = null;
  // Persisted task state, restored after a refresh (like tractors/finishers).
  let phase = null, targetId = null, targetName = null, targetPoint = null;
  let repairEndsAt = 0, repairParts = 0, repairCost = 0;
  let lastStatus = "", lastTask = "", lastPersistAt = 0, restored = false;

  const readJson = (key) => {
    try { return JSON.parse(localStorage.getItem(key) || "null"); }
    catch (_) { return null; }
  };
  const readBase = () => readJson(BASE_KEY);
  const readWarehouse = () => Object.assign({
    version: 1, ironScrapKg: 0, electricalScrapKg: 0,
    transformerParts: 0, powerLineParts: 0
  }, readJson(WAREHOUSE_KEY) || {});
  function getVehicle(base) {
    return base && Array.isArray(base.vehicles)
      ? base.vehicles.find(item => item && item.type === "transformer-felicia" && item.purchased === true) || null
      : null;
  }
  function saveVehicle(status, task) {
    const base = readBase();
    if (!base || !Array.isArray(base.vehicles)) return;
    let vehicle = base.vehicles.find(item => item && item.type === "transformer-felicia");
    if (!vehicle) {
      vehicle = { id: VEHICLE_ID, type: "transformer-felicia",
        name: "Škoda Felicia – servis trafostanic", garageId: base.id,
        createdAt: Date.now() };
      base.vehicles.push(vehicle);
    }
    if (!Number.isFinite(Number(vehicle.cargoParts))) vehicle.cargoParts = 0;
    vehicle.cargoParts = Math.max(0, Math.min(CARGO_CAPACITY, Math.floor(Number(vehicle.cargoParts) || 0)));
    vehicle.status = status;
    vehicle.currentTask = task || "";
    vehicle.updatedAt = Date.now();
    lastStatus = status; lastTask = task || "";
    vehicle.savedState = {
      position: position ? position.slice(0, 2) : null,
      phase, targetId, targetName,
      targetPoint: targetPoint ? targetPoint.slice(0, 2) : null,
      repairEndsAt: repairEndsAt || 0, repairParts: repairParts || 0,
      repairCost: repairCost || 0, cargoParts: vehicle.cargoParts,
      savedAt: Date.now()
    };
    localStorage.setItem(BASE_KEY, JSON.stringify(base));
  }
  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, ch => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[ch]));
  }
  function cargoCount() {
    const vehicle = getVehicle(readBase());
    return Math.max(0, Math.min(CARGO_CAPACITY, Math.floor(Number(vehicle && vehicle.cargoParts) || 0)));
  }
  function updateMarkerPopup(status, task) {
    if (!marker) return;
    marker.setPopupContent(
      "<b>🚗 Škoda Felicia – servis trafostanic</b><br>" +
      "Stav: " + escapeHtml(status) + "<br>" +
      "Součástky v kufru: <b>" + cargoCount() + "/" + CARGO_CAPACITY + " ks</b><br>" +
      escapeHtml(task || "")
    );
  }
  function show(status, task) {
    const a = document.getElementById("electricianFeliciaStatus");
    const b = document.getElementById("electricianFeliciaTask");
    if (a) a.textContent = "🚗 Felicia: " + status;
    if (b) b.textContent = (task || "") + " · Součástky v kufru: " + cargoCount() + "/" + CARGO_CAPACITY + " ks.";
    saveVehicle(status, task);
    updateMarkerPopup(status, task);
  }
  function renderVehicle(point) {
    const icon = L.divIcon({
      className: "electrician-felicia-marker",
      html: '<div style="font-size:29px;line-height:32px;text-shadow:0 1px 3px #fff,1px 1px 3px #fff">🚗⚡</div>',
      iconSize: [42, 36], iconAnchor: [21, 18]
    });
    if (!marker) {
      marker = L.marker([point[1], point[0]], {
        icon, interactive: true, zIndexOffset: 1150, title: "Škoda Felicia – servis trafostanic"
      });
      marker.bindPopup("<b>🚗 Škoda Felicia</b><br>Servisní vůz elektrikářské základny.");
    } else {
      marker.setLatLng([point[1], point[0]]);
    }
    // Other map systems may redraw or clear layers. Reattach the same marker
    // instead of leaving a live vehicle with an invisible, detached marker.
    if (typeof map !== "undefined" && map && !map.hasLayer(marker)) marker.addTo(map);
  }
  function distance(a, b) {
    const rad = x => x * Math.PI / 180;
    const p1 = rad(a[1]), p2 = rad(b[1]);
    const dp = rad(b[1] - a[1]), dl = rad(b[0] - a[0]);
    const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 6371008.8 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  }
  const jobClaims = () => window.__worldJobClaims || (window.__worldJobClaims = {});
  function territoryPenalty(kind, myId, pointLonLat) {
    const claims = jobClaims()[kind] || {};
    for (const [id, claim] of Object.entries(claims)) {
      if (id !== myId && Date.now() - claim.at < 1800000 && distance(pointLonLat, claim.point) < 10000) return 25000;
    }
    return 0;
  }
  function claimJob(kind, myId, pointLonLat, targetId) {
    (jobClaims()[kind] = jobClaims()[kind] || {})[myId] = { point: pointLonLat, targetId, at: Date.now() };
  }
  function claimedByOther(kind, myId, targetId) {
    if (targetId == null) return false;
    return Object.entries(jobClaims()[kind] || {}).some(([id, claim]) =>
      id !== myId && claim.targetId === targetId && Date.now() - claim.at < 1800000);
  }
  async function animate(route) {
    const coords = route && route.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) return false;
    for (let i = 1; i < coords.length; i++) {
      const from = coords[i - 1], to = coords[i];
      const fromKey = route.keys && route.keys[i - 1];
      const toKey = route.keys && route.keys[i];
      let speed = window.WorldRoads.getVehicleSpeed("felicia", fromKey, toKey);
      if (!Number.isFinite(speed) || speed <= 0) speed = 12 / 3.6;
      const duration = Math.max(180, distance(from, to) / speed * 1000);
      const started = performance.now();
      await new Promise(resolve => {
        function frame(now) {
          const t = Math.min(1, (now - started) / duration);
          const lon = from[0] + (to[0] - from[0]) * t;
          const lat = from[1] + (to[1] - from[1]) * t;
          renderVehicle([lon, lat]);
          position = [lat, lon];
          if (Date.now() - lastPersistAt > 2000) {
            lastPersistAt = Date.now();
            saveVehicle(lastStatus || "na cestě", lastTask || "");
          }
          if (t < 1) requestAnimationFrame(frame);
          else resolve();
        }
        requestAnimationFrame(frame);
      });
    }
    return true;
  }
  function routeBetween(fromLatLon, toLatLon) {
    // WorldRoads.getRoute accepts [lat, lon] locations and converts them
    // internally to the road graph's [lon, lat] coordinate order.
    // Swapping here as well would reverse both endpoints and break dispatch.
    return window.WorldRoads.getRoute(fromLatLon, toLatLon);
  }
  function candidatesFor(basePoint, electricalState, cargoParts) {
    const candidates = [];
    const eligible = [];
    let jobsNeedingParts = 0;
    for (const settlement of electricalState.settlements || []) {
      const transformer = settlement.transformer;
      if (!transformer || transformer.repairClass === "functional" ||
          Number(transformer.conditionPercent) >= 75) continue;
      const coordinates = settlement.coordinates;
      if (!Array.isArray(coordinates) || coordinates.length < 2) continue;
      const repairClass = ["minor", "medium", "major"].includes(transformer.repairClass)
        ? transformer.repairClass
        : Number(transformer.repairSeconds) >= 180 ? "major"
          : Number(transformer.repairSeconds) >= 60 ? "medium" : "minor";
      const parts = Number.isFinite(Number(transformer.spareParts))
        ? Math.max(0, Math.floor(Number(transformer.spareParts)))
        : repairClass === "major" ? 3 : repairClass === "medium" ? 1 : 0;
      if (claimedByOther("transformer", "felicia", settlement.id)) continue;
      if (cargoParts < parts) { jobsNeedingParts++; continue; }
      eligible.push({
        settlement, transformer, repairClass, parts,
        seconds: repairClass === "major" ? 180 : repairClass === "medium" ? 60 : 10,
        cost: REPAIR_COSTS[repairClass],
        label: REPAIR_LABELS[repairClass]
      });
    }
    // Route only the nearest few by direct distance. Routing to every
    // faulty transformer (snap scan + Dijkstra each) froze the phone at
    // startup on a large territory.
    const directM = c => {
      const a = basePoint, b = c.settlement.coordinates;
      const dLat = (b[0] - a[0]) * 110540;
      const dLon = (b[1] - a[1]) * 111320 * Math.cos(a[0] * Math.PI / 180);
      return Math.hypot(dLat, dLon);
    };
    // Spread out like the road/scrap vehicles: the 10 km same-kind penalty
    // must apply BEFORE taking the nearest few, otherwise every car routes
    // to the same nearest cluster and the penalty only reorders it.
    eligible.sort((a, b) => (directM(a) + territoryPenalty("transformer", "felicia", [a.settlement.coordinates[1], a.settlement.coordinates[0]])) -
      (directM(b) + territoryPenalty("transformer", "felicia", [b.settlement.coordinates[1], b.settlement.coordinates[0]])));
    for (const candidate of eligible.slice(0, 12)) {
      const route = routeBetween(basePoint, candidate.settlement.coordinates);
      if (!route || !Number.isFinite(route.distanceM)) continue;
      candidates.push({ ...candidate, route });
    }
    candidates.sort((a, b) => (a.route.distanceM + territoryPenalty("transformer", "felicia", [a.settlement.coordinates[1], a.settlement.coordinates[0]])) - (b.route.distanceM + territoryPenalty("transformer", "felicia", [b.settlement.coordinates[1], b.settlement.coordinates[0]])));
    candidates.jobsNeedingParts = jobsNeedingParts;
    return candidates;
  }
  function loadCargoAtBase(base, requiredParts) {
    // Re-read both records immediately before transfer; never trust a stale
    // service-cycle snapshot when another game system may have changed them.
    const currentBase = readBase();
    const vehicle = getVehicle(currentBase);
    if (!vehicle) return 0;
    const warehouse = readWarehouse();
    const carried = Math.max(0, Math.min(CARGO_CAPACITY, Math.floor(Number(vehicle.cargoParts) || 0)));
    const free = CARGO_CAPACITY - carried;
    const needed = free; // always fill the trunk at base, whatever the next job needs
    const available = Math.max(0, Math.floor(Number(warehouse.transformerParts) || 0));
    const loaded = Math.min(free, available, needed);
    if (loaded <= 0) return carried;

    const previousCargo = carried;
    const previousStock = available;
    vehicle.cargoParts = carried + loaded;
    warehouse.transformerParts = available - loaded;

    // Persist the cargo first. If the warehouse write fails, roll the cargo
    // back so parts can never disappear between the two localStorage records.
    localStorage.setItem(BASE_KEY, JSON.stringify(currentBase));
    try {
      localStorage.setItem(WAREHOUSE_KEY, JSON.stringify(warehouse));
      const savedBase = readBase();
      const savedVehicle = getVehicle(savedBase);
      const savedWarehouse = readWarehouse();
      if (!savedVehicle || Number(savedVehicle.cargoParts) !== previousCargo + loaded ||
          Number(savedWarehouse.transformerParts) !== previousStock - loaded) {
        throw new Error("Přesun součástek se nepodařilo bezpečně ověřit.");
      }
      return Math.max(0, Math.min(CARGO_CAPACITY, Math.floor(Number(savedVehicle.cargoParts) || 0)));
    } catch (error) {
      const rollbackBase = readBase();
      const rollbackVehicle = getVehicle(rollbackBase);
      if (rollbackVehicle) {
        rollbackVehicle.cargoParts = previousCargo;
        try { localStorage.setItem(BASE_KEY, JSON.stringify(rollbackBase)); } catch (_) {}
      }
      // Restore stock only when the attempted write actually changed it.
      const currentWarehouse = readWarehouse();
      if (Number(currentWarehouse.transformerParts) !== previousStock) {
        currentWarehouse.transformerParts = previousStock;
        try { localStorage.setItem(WAREHOUSE_KEY, JSON.stringify(currentWarehouse)); } catch (_) {}
      }
      throw error;
    }
  }
  function updateWarehouseDisplay() {
    const stock = readWarehouse();
    const stockNode = document.getElementById("electricianWarehouseStock");
    if (!stockNode) return;
    const kg = value => Number(value || 0).toLocaleString("cs-CZ", { maximumFractionDigits: 1 });
    stockNode.innerHTML =
      '<div>🧲 Železný šrot: <b>' + kg(stock.ironScrapKg) + ' kg</b></div>' +
      '<div>🔌 Elektrošrot: <b>' + kg(stock.electricalScrapKg) + ' kg</b></div>' +
      '<div style="height:1px;background:#d8dee5;margin:6px 0"></div>' +
      '<div>⚡ Součástky pro opravu transformátorů: <b>' + kg(stock.transformerParts) + ' ks</b></div>' +
      '<div>🛠️ Součástky pro opravu elektrického vedení: <b>' + kg(stock.powerLineParts) + ' ks</b></div>';
  }
  async function returnHome(basePoint, fromPoint, completedTask) {
    const route = routeBetween(fromPoint, basePoint);
    if (!route) {
      show("čeká na cestu zpět", "Silniční síť zatím neobsahuje průjezdnou trasu k základně.");
      return false;
    }
    phase = "returning"; targetId = null; targetName = null; repairEndsAt = 0;
    show("vrací se na základnu", (completedTask ? completedTask + " " : "Oprava dokončena. ") + "Felicia jede zpět do areálu.");
    await animate(route);
    position = null; phase = "parked";
    renderVehicle([basePoint[1], basePoint[0]]);
    show("zaparkovaná na základně", (completedTask ? completedTask + " " : "") + "Čeká na další porouchanou trafostanici.");
    return true;
  }
  async function serviceCycle() {
    if (busy || !window.WorldRoads || !window.WorldElectricalNetwork) return;
    const base = readBase();
    if (!base || !Array.isArray(base.coordinates) || base.coordinates.length < 2) return;
    const vehicle = getVehicle(base);
    if (!vehicle) return;
    busy = true;
    const basePoint = base.coordinates.slice(0, 2).map(Number);
    try {
      const currentVehicle = getVehicle(readBase());
      let cargoParts = Math.max(0, Math.min(CARGO_CAPACITY,
        Math.floor(Number(currentVehicle && currentVehicle.cargoParts) || 0)));
      const currentPoint = position ? position.slice() : basePoint.slice();
      if (phase === "repairing" && targetId != null) {
        const stNow = window.WorldElectricalNetwork.getState();
        const tgt = stNow && (stNow.settlements || []).find(item => item.id === targetId);
        const remainMs = Math.max(0, (repairEndsAt || 0) - Date.now());
        if (tgt && tgt.transformer && tgt.transformer.repairClass !== "functional") {
          claimJob("transformer", "felicia", [tgt.coordinates[1], tgt.coordinates[0]], tgt.id);
          show("opravuje trafo", tgt.name + " · pokračuje po obnovení stránky · zbývá " +
            Math.ceil(remainMs / 1000) + " s · kufr " + cargoParts + "/" + CARGO_CAPACITY + ".");
          if (remainMs > 0) await new Promise(resolve => setTimeout(resolve, remainMs));
          const res = await window.WorldElectricalNetwork.repairTransformer(tgt.id);
          if (res && res.success) {
            const b2 = readBase(); const v2 = getVehicle(b2);
            if (v2) {
              v2.cargoParts = Math.max(0, Number(v2.cargoParts) - (repairParts || 0));
              v2.lastRepairAt = Date.now(); v2.lastRepairCost = repairCost || 0;
              localStorage.setItem(BASE_KEY, JSON.stringify(b2));
            }
            if (repairCost && typeof window.spendWorldWallet === "function") window.spendWorldWallet(repairCost);
            updateWarehouseDisplay();
          }
        }
        phase = "waiting"; targetId = null; targetName = null; repairEndsAt = 0;
        phase = "waiting"; targetId = null; targetName = null; repairEndsAt = 0;
      show("oprava dokončena", "Cíl: trafostanice " + (tgt ? tgt.name : targetName || "") +
          " · Felicia pokračuje z tohoto místa k další opravě.");
        return;
      }
      const state = window.WorldElectricalNetwork.getState();
      if (!state || !Array.isArray(state.settlements) || !state.settlements.length) {
        updateWarehouseDisplay();
        show("čeká", "Čekám na načtení trafostanic a elektrické sítě · kufr " + cargoParts + "/" + CARGO_CAPACITY + ".");
        return;
      }
      if (!position) cargoParts = loadCargoAtBase(base, 1);
      const candidates = candidatesFor(currentPoint, state, cargoParts);
      if (!candidates.length) {
        updateWarehouseDisplay();
        if (position && candidates.jobsNeedingParts > 0) {
          show("vrací se na základnu", "Součástky v kufru (" + cargoParts + "/" + CARGO_CAPACITY +
            " ks) nestačí na další opravy, Felicia jede doplnit zásobu.");
          await returnHome(basePoint, position);
        } else if (position) {
          phase = "waiting";
          show("čeká v terénu", "Žádná trafostanice teď nečeká na opravu. Felicia zůstává na místě, kufr " +
            cargoParts + "/" + CARGO_CAPACITY + " ks.");
        } else {
          renderVehicle([basePoint[1], basePoint[0]]);
          show("zaparkovaná na základně",
            cargoParts < 1
              ? "Kufr je prázdný. Ve skladu nejsou další součástky pro trafo."
              : "V dostupné silniční síti není žádná trafostanice čekající na opravu. Kufr " + cargoParts + "/" + CARGO_CAPACITY + ".");
        }
        return;
      }

      const job = (phase === "travelling" && targetId != null &&
        candidates.find(c => c.settlement.id === targetId)) || candidates[0];
      const target = job.settlement;
      updateWarehouseDisplay();
      if (cargoParts < job.parts) {
        show("čeká na součástky", "Pro opravu " + target.name + " chybí " +
          (job.parts - cargoParts) + " ks. Součástky zůstávají ve skladu.");
        return;
      }
      const balance = typeof window.getWorldWalletBalance === "function" ? Number(window.getWorldWalletBalance()) : 0;
      if (balance < job.cost || typeof window.spendWorldWallet !== "function") {
        show("čeká na finance", target.name + " · " + job.label + " oprava stojí " + job.cost.toLocaleString("cs-CZ") + " Kč. Kufr " + cargoParts + "/" + CARGO_CAPACITY + ".");
        return;
      }
      phase = "travelling"; targetId = target.id; targetName = target.name;
      targetPoint = target.coordinates.slice(0, 2).map(Number); repairParts = job.parts; repairCost = job.cost;
      show("na cestě", "Jede k trafostanici " + target.name + " · " +
        (job.route.distanceM / 1000).toFixed(2) + " km · kufr " + cargoParts + "/" + CARGO_CAPACITY + ".");
      claimJob("transformer", "felicia", [target.coordinates[1], target.coordinates[0]], target.id);
      if (!await animate(job.route)) throw new Error("Trasa k trafostanici není průjezdná.");
      position = target.coordinates.slice(0, 2).map(Number);

      const latestBase = readBase();
      const latestVehicle = getVehicle(latestBase);
      if (!latestVehicle || Number(latestVehicle.cargoParts) < job.parts) {
        show("čeká na součástky", "V kufru není dost součástek pro tuto opravu (potřeba " + job.parts + " ks). Felicia se vrací na základnu.");
        await returnHome(basePoint, position);
        return;
      }
      const latestState = window.WorldElectricalNetwork.getState();
      const latestTarget = (latestState.settlements || []).find(item => item.id === target.id);
      if (!latestTarget || !latestTarget.transformer || latestTarget.transformer.repairClass === "functional") {
        show("oprava není potřeba", "Stav trafostanice se mezitím změnil. Součástka zůstává v kufru, Felicia pokračuje k další opravě.");
        return;
      }

      phase = "repairing"; repairEndsAt = Date.now() + job.seconds * 1000;
      show("opravuje trafo", target.name + " · " + job.label + " oprava · " +
        job.seconds + " s · cena " + job.cost.toLocaleString("cs-CZ") +
        " Kč · spotřeba " + job.parts + " ks · kufr " + Number(latestVehicle.cargoParts) + "/" + CARGO_CAPACITY + ".");
      await new Promise(resolve => setTimeout(resolve, job.seconds * 1000));

      const result = await window.WorldElectricalNetwork.repairTransformer(target.id);
      if (!result || !result.success) {
        show("oprava se nezdařila", "Stav transformátoru se změnil. Součástky zůstaly v kufru, Felicia pokračuje k další opravě.");
        return;
      }
      if (!window.spendWorldWallet(job.cost)) {
        console.warn("Felicia: oprava proběhla, ale platbu se nepodařilo strhnout.");
      }
      latestVehicle.cargoParts = Math.max(0, Number(latestVehicle.cargoParts) - job.parts);
      latestVehicle.lastRepairCost = job.cost;
      latestVehicle.lastRepairAt = Date.now();
      localStorage.setItem(BASE_KEY, JSON.stringify(latestBase));
      updateWarehouseDisplay();
      show("oprava dokončena", "Cíl: trafostanice " + target.name + " · " + job.label +
        " oprava hotová · " + job.cost.toLocaleString("cs-CZ") + " Kč · spotřebováno " +
        job.parts + " ks. Felicia pokračuje z tohoto místa k další opravě.");
      // Keep the car at the repaired transformer. The next poll starts from
      // this position and selects the nearest remaining job, returning home
      // only when the current load is exhausted or no reachable jobs remain.
    } catch (error) {
      console.warn("ELEKTRIKÁŘSKÁ FELICIA:", error);
      show("čeká", "Výjezd se nepodařilo dokončit: " + (error.message || "neznámá chyba"));
      // Stay in the field on error; the next poll retries from here.
    } finally {
      busy = false;
    }
  }
  function init() {
    const base = readBase();
    const owned = base && Array.isArray(base.vehicles) &&
      base.vehicles.some(vehicle => vehicle && vehicle.type === "transformer-felicia" && vehicle.purchased === true);
    if (owned && Array.isArray(base.coordinates)) {
      if (!restored) {
        restored = true;
        const vehicle = getVehicle(base);
        const sv = vehicle && vehicle.savedState;
        if (sv && Array.isArray(sv.position) && sv.position.length >= 2 &&
            Number.isFinite(Number(sv.position[0])) && Number.isFinite(Number(sv.position[1]))) {
          position = [Number(sv.position[0]), Number(sv.position[1])];
          phase = sv.phase || "waiting";
          targetId = sv.targetId != null ? sv.targetId : null;
          targetName = sv.targetName || null;
          targetPoint = Array.isArray(sv.targetPoint) ? sv.targetPoint.slice(0, 2).map(Number) : null;
          repairEndsAt = Number(sv.repairEndsAt) || 0;
          repairParts = Number(sv.repairParts) || 0;
          repairCost = Number(sv.repairCost) || 0;
          if (targetId != null && targetPoint) claimJob("transformer", "felicia", [targetPoint[1], targetPoint[0]], targetId);
          renderVehicle([position[1], position[0]]);
          show(vehicle.status || "v terénu", vehicle.currentTask || "Felicia obnovena na místě po refreshi.");
        }
      }
      if (!position) {
        renderVehicle([base.coordinates[1], base.coordinates[0]]);
        show("zaparkovaná na základně", "Zakoupená Felicia je připravena k automatickému servisu trafostanic.");
      }
      if (!timer) {
        timer = setInterval(serviceCycle, POLL_MS);
        setTimeout(serviceCycle, 7000); // staggered startup
      }
    } else {
      if (marker && typeof map !== "undefined") { map.removeLayer(marker); marker = null; }
      if (timer) { clearInterval(timer); timer = null; }
    }
  }
  window.WorldElectricianFelicia = {
    run: serviceCycle,
    getStatus: () => ({ busy, position: position && position.slice() })
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init, { once: true });
  else init();
  setInterval(() => {
    const base = readBase();
    const owned = base && Array.isArray(base.vehicles) &&
      base.vehicles.some(vehicle => vehicle && vehicle.type === "transformer-felicia" && vehicle.purchased === true);
    if (owned && !timer) init();
    else if (!owned && timer) init();
  }, 5000);
})();
