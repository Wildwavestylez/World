/* ELECTRICIAN CADDY SERVICE: automatic service for overhead electrical lines. */
(() => {
  "use strict";

  const BASE_KEY = "worldElectricianBaseState";
  const WAREHOUSE_KEY = "worldElectricianWarehouseState";
  const states = new Map();
  const stateFor = id => { if (!states.has(id)) states.set(id, { busy:false, marker:null, position:null, timer:null, phase:null, targetId:null, targetName:null, targetPoint:null, repairEndsAt:0, repairParts:0, repairCost:0, lastStatus:'', lastTask:'', lastPersistAt:0, restored:false }); return states.get(id); };
  const POLL_MS = 7000;
  const CARGO_CAPACITY = 25;
  const PARKED_VISUAL_OFFSET = 0.00012;
  const REPAIR_COSTS = { minor: 300, medium: 600, major: 1000 };
  const REPAIR_LABELS = { minor: "malá", medium: "střední", major: "velká" };


  const readJson = key => {
    try { return JSON.parse(localStorage.getItem(key) || "null"); }
    catch (_) { return null; }
  };
  const readBase = () => readJson(BASE_KEY);
  const readWarehouse = () => Object.assign({
    version: 1, ironScrapKg: 0, electricalScrapKg: 0,
    transformerParts: 0, powerLineParts: 0
  }, readJson(WAREHOUSE_KEY) || {});
  function getVehicle(base, id) {
    return base && Array.isArray(base.vehicles)
      ? base.vehicles.find(item => item && (item.type === "caddy-transformer-service" || item.type === "caddy-powerline-service") && item.id === id && item.purchased === true) || null
      : null;
  }
  function saveVehicle(status, task, id) {
    const base = readBase();
    if (!base || !Array.isArray(base.vehicles)) return;
    const vehicle = base.vehicles.find(item => item && (item.type === "caddy-transformer-service" || item.type === "caddy-powerline-service") && item.id === id);
    if (!vehicle) return;
    const carried = Math.max(0, Math.min(CARGO_CAPACITY, Math.floor(Number(vehicle.cargoParts) || 0)));
    vehicle.cargoParts = carried;
    vehicle.status = status;
    vehicle.currentTask = task || "";
    vehicle.updatedAt = Date.now();
    const st = stateFor(id);
    st.lastStatus = status; st.lastTask = task || "";
    // Persist where the car is and what it is doing, so a refresh restores
    // it in the field (like tractors/finishers) instead of at the base.
    vehicle.savedState = {
      position: st.position ? st.position.slice(0, 2) : null,
      phase: st.phase, targetId: st.targetId, targetName: st.targetName,
      targetPoint: st.targetPoint ? st.targetPoint.slice(0, 2) : null,
      repairEndsAt: st.repairEndsAt || 0, repairParts: st.repairParts || 0,
      repairCost: st.repairCost || 0, cargoParts: vehicle.cargoParts,
      savedAt: Date.now()
    };
    localStorage.setItem(BASE_KEY, JSON.stringify(base));
  }
  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, ch => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[ch]));
  }
  function cargoCount(id) {
    const vehicle = getVehicle(readBase(), id);
    return Math.max(0, Math.min(CARGO_CAPACITY, Math.floor(Number(vehicle && vehicle.cargoParts) || 0)));
  }
  function updateMarkerPopup(status, task, id) {
    const state = stateFor(id);
    if (!state.marker) return;
    state.marker.setPopupContent(
      "<b>🚛 Caddy – servis trafostanic</b><br>" +
      "Stav: " + escapeHtml(status) + "<br>" +
      "Součástky v nákladu: <b>" + cargoCount(id) + "/" + CARGO_CAPACITY + " ks</b><br>" +
      escapeHtml(task || "")
    );
  }
  function show(status, task, id) {
    const a = document.getElementById("electricianCaddyStatus");
    const b = document.getElementById("electricianCaddyTask");
    if (a) a.textContent = "🚐 Caddy servis trafostanic: " + status;
    if (b) b.textContent = (task || "") + " · Součástky v nákladu: " + cargoCount(id) + "/" + CARGO_CAPACITY + " ks.";
    saveVehicle(status, task, id);
    updateMarkerPopup(status, task, id);
  }
  function renderVehicle(point, parked = false, id) {
    const state = stateFor(id);
    const displayPoint = parked
      ? [point[0] + PARKED_VISUAL_OFFSET, point[1] + PARKED_VISUAL_OFFSET]
      : point;
    const icon = L.divIcon({
      className: "electrician-caddy-powerline-service-marker",
      html: '<div style="font-size:30px;line-height:34px;text-shadow:0 1px 3px #fff,1px 1px 3px #fff">🚐⚡</div>',
      iconSize: [44, 38], iconAnchor: [22, 19]
    });
    if (!state.marker) {
      state.marker = L.marker([displayPoint[1], displayPoint[0]], {
        icon, interactive: true, zIndexOffset: 1160, title: "Caddy – servis trafostanic"
      });
      state.marker.bindPopup("<b>🚛 Caddy – servis trafostanic</b>");
    } else state.marker.setLatLng([displayPoint[1], displayPoint[0]]);
    // Attach defensively after map initialization and reattach if another
    // map layer refresh detached the live vehicle marker.
    if (typeof map !== "undefined" && map && !map.hasLayer(state.marker)) state.marker.addTo(map);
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
  async function animate(route, id) {
    const coords = route && route.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) return false;
    for (let i = 1; i < coords.length; i++) {
      const from = coords[i - 1], to = coords[i];
      const fromKey = route.keys && route.keys[i - 1], toKey = route.keys && route.keys[i];
      let speed = window.WorldRoads.getVehicleSpeed("caddy", fromKey, toKey);
      if (!Number.isFinite(speed) || speed <= 0) speed = 12 / 3.6;
      const duration = Math.max(180, distance(from, to) / speed * 1000);
      const started = performance.now();
      await new Promise(resolve => {
        function frame(now) {
          const t = Math.min(1, (now - started) / duration);
          const lon = from[0] + (to[0] - from[0]) * t;
          const lat = from[1] + (to[1] - from[1]) * t;
          renderVehicle([lon, lat], false, id);
          const st = stateFor(id);
          st.position = [lat, lon];
          if (Date.now() - st.lastPersistAt > 2000) {
            st.lastPersistAt = Date.now();
            saveVehicle(st.lastStatus || "na cestě", st.lastTask || "", id);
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
    // WorldRoads.getRoute accepts [lat, lon] locations, as used by Felicia.
    return window.WorldRoads.getRoute(fromLatLon, toLatLon);
  }
  function candidatesFor(basePoint, electricalState, cargoParts, myId) {
    const candidates = [];
    const eligible = [];
    let jobsNeedingParts = 0;
    for (const settlement of electricalState.settlements || []) {
      const transformer = settlement.transformer;
      if (!transformer || transformer.repairClass === "functional" || Number(transformer.conditionPercent) >= 75) continue;
      const coordinates = settlement.coordinates;
      if (!Array.isArray(coordinates) || coordinates.length < 2) continue;
      const repairClass = ["minor", "medium", "major"].includes(transformer.repairClass) ? transformer.repairClass
        : Number(transformer.repairSeconds) >= 180 ? "major" : Number(transformer.repairSeconds) >= 60 ? "medium" : "minor";
      const parts = Number.isFinite(Number(transformer.spareParts)) ? Math.max(0, Math.floor(Number(transformer.spareParts)))
        : repairClass === "major" ? 3 : repairClass === "medium" ? 1 : 0;
      if (claimedByOther("transformer", myId, settlement.id)) continue;
      if (cargoParts < parts) { jobsNeedingParts++; continue; }
      eligible.push({ settlement, transformer, repairClass, parts,
        seconds: repairClass === "major" ? 180 : repairClass === "medium" ? 60 : 10,
        cost: REPAIR_COSTS[repairClass], label: REPAIR_LABELS[repairClass] });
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
    eligible.sort((a, b) => (directM(a) + territoryPenalty("transformer", myId, [a.settlement.coordinates[1], a.settlement.coordinates[0]])) -
      (directM(b) + territoryPenalty("transformer", myId, [b.settlement.coordinates[1], b.settlement.coordinates[0]])));
    for (const candidate of eligible.slice(0, 12)) {
      const route = routeBetween(basePoint, candidate.settlement.coordinates);
      if (!route || !Number.isFinite(route.distanceM)) continue;
      candidates.push({ ...candidate, route });
    }
    candidates.sort((a, b) => (a.route.distanceM + territoryPenalty("transformer", myId, [a.settlement.coordinates[1], a.settlement.coordinates[0]])) - (b.route.distanceM + territoryPenalty("transformer", myId, [b.settlement.coordinates[1], b.settlement.coordinates[0]])));
    candidates.jobsNeedingParts = jobsNeedingParts;
    return candidates;
  }
  function loadCargoAtBase(base, id) {
    const vehicle = getVehicle(base, id);
    if (!vehicle) return 0;
    const warehouse = readWarehouse();
    const carried = Math.max(0, Math.min(CARGO_CAPACITY, Math.floor(Number(vehicle.cargoParts) || 0)));
    const available = Math.max(0, Math.floor(Number(warehouse.transformerParts) || 0));
    const loaded = Math.min(CARGO_CAPACITY - carried, available);
    if (loaded > 0) {
      vehicle.cargoParts = carried + loaded;
      warehouse.transformerParts = available - loaded;
      localStorage.setItem(WAREHOUSE_KEY, JSON.stringify(warehouse));
      localStorage.setItem(BASE_KEY, JSON.stringify(base));
    }
    return Math.max(0, Math.min(CARGO_CAPACITY, Math.floor(Number(vehicle.cargoParts) || 0)));
  }
  function updateWarehouseDisplay() {
    const stock = readWarehouse();
    const node = document.getElementById("electricianWarehouseStock");
    if (!node) return;
    const fmt = value => Number(value || 0).toLocaleString("cs-CZ", { maximumFractionDigits: 1 });
    node.innerHTML =
      '<div>🧲 Železný šrot: <b>' + fmt(stock.ironScrapKg) + ' kg</b></div>' +
      '<div>🔌 Elektrošrot: <b>' + fmt(stock.electricalScrapKg) + ' kg</b></div>' +
      '<div style="height:1px;background:#d8dee5;margin:6px 0"></div>' +
      '<div>⚡ Součástky pro opravu transformátorů: <b>' + fmt(stock.transformerParts) + ' ks</b></div>' +
      '<div>🛠️ Součástky pro opravu elektrického vedení: <b>' + fmt(stock.powerLineParts) + ' ks</b></div>';
  }
  async function returnHome(basePoint, fromPoint, completedTask, id) {
    const state = stateFor(id);
    const route = routeBetween(fromPoint, basePoint);
    if (!route) {
      show("čeká na cestu zpět", "Silniční síť zatím neobsahuje průjezdnou trasu k základně.", id);
      return false;
    }
    state.phase = "returning"; state.targetId = null; state.targetName = null; state.repairEndsAt = 0;
    show("vrací se na základnu", (completedTask ? completedTask + " " : "Oprava dokončena. ") + "Servisní auto jede zpět do areálu.", id);
    await animate(route, id);
    state.position = null; state.phase = "parked";
    renderVehicle([basePoint[1], basePoint[0]], true, id);
    show("zaparkované na základně", (completedTask ? completedTask + " " : "") + "Čeká na další porouchanou trafostanici.", id);
    return true;
  }
  async function serviceCycle(id) {
    const state = stateFor(id);
    if (state.busy || !window.WorldRoads || !window.WorldElectricalNetwork) return;
    const base = readBase();
    if (!base || !Array.isArray(base.coordinates) || base.coordinates.length < 2) return;
    const vehicle = getVehicle(base, id);
    if (!vehicle) return;
    state.busy = true;
    const basePoint = base.coordinates.slice(0, 2).map(Number);
    try {
      const currentBase = readBase();
      const currentVehicle = getVehicle(currentBase, id);
      let cargoParts = Math.max(0, Math.min(CARGO_CAPACITY,
        Math.floor(Number(currentVehicle && currentVehicle.cargoParts) || 0)));
      const currentPoint = state.position ? state.position.slice() : basePoint.slice();
      if (state.phase === "repairing" && state.targetId != null) {
        // Refresh during a repair: finish the same job, waiting only the
        // time that was left when the page was closed.
        const stNow = window.WorldElectricalNetwork.getState();
        const tgt = stNow && (stNow.settlements || []).find(item => item.id === state.targetId);
        const remainMs = Math.max(0, (state.repairEndsAt || 0) - Date.now());
        if (tgt && tgt.transformer && tgt.transformer.repairClass !== "functional") {
          claimJob("transformer", id, [tgt.coordinates[1], tgt.coordinates[0]], tgt.id);
          show("opravuje trafo", tgt.name + " · pokračuje po obnovení stránky · zbývá " +
            Math.ceil(remainMs / 1000) + " s · kufr " + cargoParts + "/" + CARGO_CAPACITY + ".", id);
          if (remainMs > 0) await new Promise(resolve => setTimeout(resolve, remainMs));
          const res = await window.WorldElectricalNetwork.repairTransformer(tgt.id);
          if (res && res.success) {
            const b2 = readBase(); const v2 = getVehicle(b2, id);
            if (v2) {
              v2.cargoParts = Math.max(0, Number(v2.cargoParts) - (state.repairParts || 0));
              v2.lastRepairAt = Date.now(); v2.lastRepairCost = state.repairCost || 0;
              localStorage.setItem(BASE_KEY, JSON.stringify(b2));
            }
            if (state.repairCost && typeof window.spendWorldWallet === "function") window.spendWorldWallet(state.repairCost);
            updateWarehouseDisplay();
          }
        }
        state.phase = "waiting"; state.targetId = null; state.targetName = null; state.repairEndsAt = 0;
        state.phase = "waiting"; state.targetId = null; state.targetName = null; state.repairEndsAt = 0;
      show("oprava dokončena", "Cíl: trafostanice " + (tgt ? tgt.name : state.targetName || "") +
          " · auto pokračuje z tohoto místa k další opravě.", id);
        return;
      }
      const electricalState = window.WorldElectricalNetwork.getState();
      if (!electricalState || !Array.isArray(electricalState.settlements) || !electricalState.settlements.length) {
        show("čeká", "Čekám na načtení trafostanic a elektrické sítě.", id); return;
      }
      if (!state.position) cargoParts = loadCargoAtBase(base, id);
      const candidates = candidatesFor(currentPoint, electricalState, cargoParts, id);
      if (!candidates.length) {
        updateWarehouseDisplay();
        if (state.position && candidates.jobsNeedingParts > 0) {
          show("vrací se na základnu", "Součástky v kufru (" + cargoParts + "/" + CARGO_CAPACITY +
            " ks) nestačí na další opravy, auto jede doplnit zásobu.", id);
          await returnHome(basePoint, state.position, undefined, id);
        } else if (state.position) {
          state.phase = "waiting";
          show("čeká v terénu", "Žádná trafostanice teď nečeká na opravu. Auto zůstává na místě, kufr " +
            cargoParts + "/" + CARGO_CAPACITY + " ks.", id);
        } else {
          renderVehicle([basePoint[1], basePoint[0]], true, id);
          show("zaparkované na základně", cargoParts < 1
            ? "Kufr je prázdný. Ve skladu nejsou součástky pro trafo."
            : "Žádná dostupná trafostanice nevyžaduje opravu s aktuální zásobou. Kufr " + cargoParts + "/" + CARGO_CAPACITY + ".", id);
        }
        return;
      }

      const job = (state.phase === "travelling" && state.targetId != null &&
        candidates.find(c => c.settlement.id === state.targetId)) || candidates[0];
      const target = job.settlement;
      if (cargoParts < job.parts) {
        show("čeká na součástky", "Pro opravu trafostanice " + target.name +
          " chybí " + (job.parts - cargoParts) + " ks. Součástky zůstávají ve skladu.", id);
        return;
      }

      const balance = typeof window.getWorldWalletBalance === "function" ? Number(window.getWorldWalletBalance()) : 0;
      if (balance < job.cost || typeof window.spendWorldWallet !== "function") {
        show("čeká na finance", target.name + " · " + job.label + " oprava stojí " + job.cost.toLocaleString("cs-CZ") + " Kč.", id); return;
      }
      state.phase = "travelling"; state.targetId = target.id; state.targetName = target.name;
      state.targetPoint = target.coordinates.slice(0, 2).map(Number); state.repairParts = job.parts; state.repairCost = job.cost;
      show("na cestě", "Jede k trafostanici " + target.name + " · " + job.label + " oprava · " + (job.route.distanceM / 1000).toFixed(2) +
        " km · kufr " + cargoParts + "/" + CARGO_CAPACITY + ".", id);
      claimJob("transformer", id, [target.coordinates[1], target.coordinates[0]], target.id);
      if (!await animate(job.route, id)) throw new Error("Trasa k trafostanici není průjezdná.");
      state.position = target.coordinates.slice(0, 2).map(Number);

      const latestBase = readBase();
      const latestVehicle = getVehicle(latestBase, id);
      if (!latestVehicle || Number(latestVehicle.cargoParts) < job.parts) {
        show("čeká na součástky", "V kufru není dost součástek. Servisní auto se vrací na základnu.", id);
        await returnHome(basePoint, state.position, undefined, id);
        return;
      }
      const latestState = window.WorldElectricalNetwork.getState();
      const latestTarget = (latestState.settlements || []).find(item => item.id === target.id);
      if (!latestTarget || !latestTarget.transformer || latestTarget.transformer.repairClass === "functional") {
        show("oprava není potřeba", "Stav trafostanice se mezitím změnil. Součástky zůstávají v kufru, auto pokračuje k další opravě.", id);
        return;
      }
      state.phase = "repairing"; state.repairEndsAt = Date.now() + job.seconds * 1000;
      show("opravuje trafo", target.name + " · " + job.label + " oprava · " + job.seconds + " s · cena " + job.cost.toLocaleString("cs-CZ") + " Kč · spotřeba " +
        job.parts + " ks · kufr " + latestVehicle.cargoParts + "/" + CARGO_CAPACITY + ".", id);
      await new Promise(resolve => setTimeout(resolve, job.seconds * 1000));
      const result = await window.WorldElectricalNetwork.repairTransformer(target.id);
      if (!result || !result.success) {
        show("oprava se nezdařila", "Stav transformátoru se změnil. Součástky zůstaly v kufru, auto pokračuje k další opravě.", id);
        return;
      }
      latestVehicle.cargoParts = Math.max(0, Number(latestVehicle.cargoParts) - job.parts);
      latestVehicle.lastRepairAt = Date.now();
      if (!window.spendWorldWallet(job.cost)) console.warn("Caddy: oprava proběhla, ale platbu se nepodařilo strhnout.");
      latestVehicle.lastRepairCost = job.cost;
      localStorage.setItem(BASE_KEY, JSON.stringify(latestBase));
      updateWarehouseDisplay();
      show("oprava dokončena", "Cíl: trafostanice " + target.name + " · " + job.label +
        " oprava hotová · " + job.cost.toLocaleString("cs-CZ") + " Kč · spotřebováno " + job.parts +
        " ks. Caddy pokračuje z tohoto místa k další opravě.", id);
      // Stay at the repaired section; next poll selects the nearest remaining
      // repair job. Return home only when stock must be replenished or no jobs remain.
    } catch (error) {
      console.warn("SERVISNÍ AUTO ELEKTRICKÉHO VEDENÍ:", error);
      show("čeká", "Výjezd se nepodařilo dokončit: " + (error.message || "neznámá chyba"), id);
      // Stay in the field on error; the next poll retries from here.
    } finally {
      state.busy = false;
    }
  }
  function init() {
    const base = readBase();
    const owned = base && Array.isArray(base.vehicles) ? base.vehicles.filter(v => v && (v.type === "caddy-transformer-service" || v.type === "caddy-powerline-service") && v.purchased === true) : [];
    const active = new Set(owned.map(v => v.id));
    for (const [id, st] of states) if (!active.has(id)) {
      if (st.timer) clearInterval(st.timer);
      if (st.marker && typeof map !== "undefined" && map.hasLayer(st.marker)) map.removeLayer(st.marker);
      states.delete(id);
    }
    owned.forEach(v => {
      const id = v.id, st = stateFor(id);
      if (!Array.isArray(base.coordinates)) return;
      if (!st.restored) {
        st.restored = true;
        const sv = v.savedState;
        if (sv && Array.isArray(sv.position) && sv.position.length >= 2 &&
            Number.isFinite(Number(sv.position[0])) && Number.isFinite(Number(sv.position[1]))) {
          st.position = [Number(sv.position[0]), Number(sv.position[1])];
          st.phase = sv.phase || "waiting";
          st.targetId = sv.targetId != null ? sv.targetId : null;
          st.targetName = sv.targetName || null;
          st.targetPoint = Array.isArray(sv.targetPoint) ? sv.targetPoint.slice(0, 2).map(Number) : null;
          st.repairEndsAt = Number(sv.repairEndsAt) || 0;
          st.repairParts = Number(sv.repairParts) || 0;
          st.repairCost = Number(sv.repairCost) || 0;
          if (st.targetId != null && st.targetPoint) claimJob("transformer", id, [st.targetPoint[1], st.targetPoint[0]], st.targetId);
          renderVehicle([st.position[1], st.position[0]], false, id);
          show(v.status || "v terénu", (v.currentTask || "Auto obnoveno na místě po refreshi."), id);
        }
      }
      if (!st.busy && !st.position) {
        renderVehicle([base.coordinates[1], base.coordinates[0]], true, id);
        show("zaparkované na základně", "Servisní auto je připravené. Kapacita 25 součástek pro trafostanice.", id);
      }
      if (!st.timer) { st.timer = setInterval(() => serviceCycle(id), POLL_MS); setTimeout(() => serviceCycle(id), 13000 + Math.random() * 2000); }
    });
  }
  window.WorldElectricianCaddy = {
    run: () => Array.from(states.keys()).forEach(id => serviceCycle(id)),
    refresh: init,
    getStatus: () => Array.from(states.entries()).map(([id, st]) => ({ id, busy: st.busy, position: st.position && st.position.slice(), capacity: CARGO_CAPACITY }))
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init, { once: true });
  else init();
  setInterval(() => {
    const base = readBase();
    const owned = base && Array.isArray(base.vehicles) &&
      base.vehicles.some(vehicle => vehicle && (vehicle.type === "caddy-transformer-service" || vehicle.type === "caddy-powerline-service") && vehicle.purchased === true);
    if (owned || states.size) init();
  }, 5000);
})();
