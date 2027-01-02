/* ELECTRICIAN POWER-LINE TRUCK: automatic service for overhead electrical lines. */
(() => {
  "use strict";

  const BASE_KEY = "worldElectricianBaseState";
  const WAREHOUSE_KEY = "worldElectricianWarehouseState";
  const states = new Map();
  const stateFor = id => { if (!states.has(id)) states.set(id, { busy:false, marker:null, position:null, timer:null, phase:null, targetId:null, targetName:null, targetPoint:null, repairEndsAt:0, repairParts:0, repairCost:0, lastStatus:'', lastTask:'', lastPersistAt:0, restored:false }); return states.get(id); };
  const POLL_MS = 7000;
  const CARGO_CAPACITY = 10;
  const PARKED_VISUAL_OFFSET = 0.00012;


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
      ? base.vehicles.find(item => item && item.type === "powerline-truck" && item.id === id && item.purchased === true) || null
      : null;
  }
  function saveVehicle(status, task, id) {
    const base = readBase();
    if (!base || !Array.isArray(base.vehicles)) return;
    const vehicle = base.vehicles.find(item => item && item.type === "powerline-truck" && item.id === id);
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
      "<b>🚛 Servisní auto – opravy elektrického vedení</b><br>" +
      "Stav: " + escapeHtml(status) + "<br>" +
      "Součástky v nákladu: <b>" + cargoCount(id) + "/" + CARGO_CAPACITY + " ks</b><br>" +
      escapeHtml(task || "")
    );
  }
  function show(status, task, id) {
    const a = document.getElementById("electricianPowerLineTruckStatus");
    const b = document.getElementById("electricianPowerLineTruckTask");
    if (a) a.textContent = "🚛 Servisní auto vedení: " + status;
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
      className: "electrician-powerline-truck-marker",
      html: '<div style="font-size:30px;line-height:34px;text-shadow:0 1px 3px #fff,1px 1px 3px #fff">🚛⚡</div>',
      iconSize: [44, 38], iconAnchor: [22, 19]
    });
    if (!state.marker) {
      state.marker = L.marker([displayPoint[1], displayPoint[0]], {
        icon, interactive: true, zIndexOffset: 1160, title: "Servisní auto elektrického vedení"
      });
      state.marker.bindPopup("<b>🚛 Servisní auto – opravy elektrického vedení</b>");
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
      let speed = window.WorldRoads.getVehicleSpeed("liaz", fromKey, toKey);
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
  function faultPoint(edge) {
    if (edge.fault && Number.isFinite(Number(edge.fault.lat)) && Number.isFinite(Number(edge.fault.lon))) {
      return [Number(edge.fault.lat), Number(edge.fault.lon)];
    }
    if (edge.from && edge.to) return [
      (Number(edge.from.lat) + Number(edge.to.lat)) / 2,
      (Number(edge.from.lon) + Number(edge.to.lon)) / 2
    ];
    return null;
  }
  function candidatesFor(basePoint, jobs, cargoParts, myId) {
    const candidates = [];
    const eligible = [];
    let jobsNeedingParts = 0;
    for (const edge of jobs || []) {
      const parts = Math.max(0, Math.floor(Number(edge.lineSpareParts) || 0));
      const seconds = Math.max(0, Number(edge.lineRepairSeconds) || 0);
      const point = faultPoint(edge);
      if (!edge.lineFaultType || !point || !seconds) continue;
      if (claimedByOther("powerline", myId, edge.id)) continue;
      if (parts > cargoParts) { jobsNeedingParts++; continue; }
      eligible.push({ edge, point, parts, seconds });
    }
    // Route only the nearest few faults by direct distance (see Felicia).
    const directM = c => {
      const dLat = (c.point[0] - basePoint[0]) * 110540;
      const dLon = (c.point[1] - basePoint[1]) * 111320 * Math.cos(basePoint[0] * Math.PI / 180);
      return Math.hypot(dLat, dLon);
    };
    // Spread out like the road/scrap vehicles: the 10 km same-kind penalty
    // must apply BEFORE taking the nearest few, otherwise every car routes
    // to the same nearest cluster and the penalty only reorders it.
    eligible.sort((a, b) => (directM(a) + territoryPenalty("powerline", myId, [a.point[1], a.point[0]])) -
      (directM(b) + territoryPenalty("powerline", myId, [b.point[1], b.point[0]])));
    for (const candidate of eligible.slice(0, 12)) {
      const route = routeBetween(basePoint, candidate.point);
      if (!route || !Number.isFinite(route.distanceM)) continue;
      candidates.push({ ...candidate, route });
    }
    candidates.sort((a, b) => (a.route.distanceM + territoryPenalty("powerline", myId, [a.point[1], a.point[0]])) - (b.route.distanceM + territoryPenalty("powerline", myId, [b.point[1], b.point[0]])));
    candidates.jobsNeedingParts = jobsNeedingParts;
    return candidates;
  }
  function loadCargoAtBase(base, id) {
    const vehicle = getVehicle(base, id);
    if (!vehicle) return 0;
    const warehouse = readWarehouse();
    const carried = Math.max(0, Math.min(CARGO_CAPACITY, Math.floor(Number(vehicle.cargoParts) || 0)));
    const available = Math.max(0, Math.floor(Number(warehouse.powerLineParts) || 0));
    const loaded = Math.min(CARGO_CAPACITY - carried, available);
    if (loaded > 0) {
      vehicle.cargoParts = carried + loaded;
      warehouse.powerLineParts = available - loaded;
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
    show("zaparkované na základně", (completedTask ? completedTask + " " : "") + "Čeká na další poruchu elektrického vedení.", id);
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
        const tgt = window.WorldElectricalNetwork.getPowerLineRepairJobs().find(item => item.id === state.targetId);
        const remainMs = Math.max(0, (state.repairEndsAt || 0) - Date.now());
        if (tgt) {
          const pt = faultPoint(tgt);
          if (pt) claimJob("powerline", id, [pt[1], pt[0]], tgt.id);
          show("opravuje vedení", "Pokračuje po obnovení stránky · zbývá " +
            Math.ceil(remainMs / 1000) + " s · kufr " + cargoParts + "/" + CARGO_CAPACITY + ".", id);
          if (remainMs > 0) await new Promise(resolve => setTimeout(resolve, remainMs));
          const res = await window.WorldElectricalNetwork.repairPowerLine(tgt.id, id);
          if (res && res.success) {
            const b2 = readBase(); const v2 = getVehicle(b2, id);
            if (v2) {
              v2.cargoParts = Math.max(0, Number(v2.cargoParts) - (state.repairParts || 0));
              v2.lastRepairAt = Date.now();
              localStorage.setItem(BASE_KEY, JSON.stringify(b2));
            }
            updateWarehouseDisplay();
          }
        }
        state.phase = "waiting"; state.targetId = null; state.targetName = null; state.repairEndsAt = 0;
        show("oprava dokončena", "Auto pokračuje z tohoto místa k další poruše.", id);
        return;
      }
      const jobs = window.WorldElectricalNetwork.getPowerLineRepairJobs();
      if (!state.position) cargoParts = loadCargoAtBase(base, id);
      const candidates = candidatesFor(currentPoint, jobs, cargoParts, id);
      if (!candidates.length) {
        updateWarehouseDisplay();
        if (state.position && candidates.jobsNeedingParts > 0) {
          show("vrací se na základnu", "Součástky v kufru (" + cargoParts + "/" + CARGO_CAPACITY +
            " ks) nestačí na další opravy, auto jede doplnit zásobu.", id);
          await returnHome(basePoint, state.position, undefined, id);
        } else if (state.position) {
          state.phase = "waiting";
          show("čeká v terénu", "Žádná porucha vedení teď nečeká na opravu. Auto zůstává na místě, kufr " +
            cargoParts + "/" + CARGO_CAPACITY + " ks.", id);
        } else {
          renderVehicle([basePoint[1], basePoint[0]], true, id);
          show("zaparkované na základně", cargoParts < 1
            ? "Kufr je prázdný. Ve skladu nejsou součástky pro opravu vedení."
            : "Žádná dostupná porucha vedení nevyžaduje opravu s aktuální zásobou. Kufr " + cargoParts + "/" + CARGO_CAPACITY + ".", id);
        }
        return;
      }

      const job = (state.phase === "travelling" && state.targetId != null &&
        candidates.find(c => c.edge.id === state.targetId)) || candidates[0];
      const target = job.edge;
      if (cargoParts < job.parts) {
        show("čeká na součástky", "Pro opravu úseku " +
          [target.fromName, target.toName].filter(Boolean).join(" → ") +
          " chybí " + (job.parts - cargoParts) + " ks. Součástky zůstávají ve skladu.", id);
        return;
      }

      state.phase = "travelling"; state.targetId = target.id;
      state.targetName = [target.fromName, target.toName].filter(Boolean).join(" → ");
      state.targetPoint = job.point.slice(); state.repairParts = job.parts; state.repairCost = 0;
      show("na cestě", ([target.fromName,target.toName].filter(Boolean).join(" → ")||"Úsek vedení") + " · " + target.lineFaultLabel + " · " + (job.route.distanceM / 1000).toFixed(2) +
        " km · kufr " + cargoParts + "/" + CARGO_CAPACITY + ".", id);
      claimJob("powerline", id, [job.point[1], job.point[0]], target.id);
      if (!await animate(job.route, id)) throw new Error("Trasa k poruše vedení není průjezdná.");
      state.position = job.point.slice();

      const latestBase = readBase();
      const latestVehicle = getVehicle(latestBase, id);
      if (!latestVehicle || Number(latestVehicle.cargoParts) < job.parts) {
        show("čeká na součástky", "V kufru není dost součástek. Servisní auto se vrací na základnu.", id);
        await returnHome(basePoint, state.position, undefined, id);
        return;
      }
      const latestJob = window.WorldElectricalNetwork.getPowerLineRepairJobs()
        .find(item => item.id === target.id);
      if (!latestJob) {
        show("oprava není potřeba", "Porucha už byla mezitím odstraněna. Součástky zůstávají v kufru, auto pokračuje k další poruše.", id);
        return;
      }
      state.phase = "repairing"; state.repairEndsAt = Date.now() + job.seconds * 1000;
      show("opravuje vedení", ([target.fromName,target.toName].filter(Boolean).join(" → ")||"Úsek vedení") + " · " + target.lineFaultLabel + " · " + job.seconds + " s · spotřeba " +
        job.parts + " ks · kufr " + latestVehicle.cargoParts + "/" + CARGO_CAPACITY + ".", id);
      await new Promise(resolve => setTimeout(resolve, job.seconds * 1000));
      const result = await window.WorldElectricalNetwork.repairPowerLine(target.id, id);
      if (!result || !result.success) {
        show("oprava se nezdařila", "Stav vedení se změnil. Součástky zůstaly v kufru, auto pokračuje k další poruše.", id);
        return;
      }
      latestVehicle.cargoParts = Math.max(0, Number(latestVehicle.cargoParts) - job.parts);
      latestVehicle.lastRepairAt = Date.now();
      latestVehicle.lastRepairFault = target.lineFaultType;
      localStorage.setItem(BASE_KEY, JSON.stringify(latestBase));
      updateWarehouseDisplay();
      const sectionName = [target.fromName, target.toName].filter(Boolean).join(" → ");
      state.phase = "waiting"; state.targetId = null; state.targetName = null; state.repairEndsAt = 0;
      show("oprava dokončena", (sectionName ? "Úsek: " + sectionName + " · " : "") +
        target.lineFaultLabel + " · spotřebováno " + job.parts +
        " ks. Auto pokračuje z tohoto místa k další poruše.", id);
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
    const owned = base && Array.isArray(base.vehicles) ? base.vehicles.filter(v => v && v.type === "powerline-truck" && v.purchased === true) : [];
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
          if (st.targetId != null && st.targetPoint) claimJob("powerline", id, [st.targetPoint[1], st.targetPoint[0]], st.targetId);
          renderVehicle([st.position[1], st.position[0]], false, id);
          show(v.status || "v terénu", (v.currentTask || "Auto obnoveno na místě po refreshi."), id);
        }
      }
      if (!st.busy && !st.position) {
        renderVehicle([base.coordinates[1], base.coordinates[0]], true, id);
        show("zaparkované na základně", "Servisní auto je připravené. Kapacita 10 součástek pro elektrické vedení.", id);
      }
      if (!st.timer) { st.timer = setInterval(() => serviceCycle(id), POLL_MS); setTimeout(() => serviceCycle(id), 9000 + Math.random() * 2000); }
    });
  }
  window.WorldElectricianPowerLineTruck = {
    run: () => Array.from(states.keys()).forEach(id => serviceCycle(id)),
    refresh: init,
    getStatus: () => Array.from(states.entries()).map(([id, st]) => ({ id, busy: st.busy, position: st.position && st.position.slice(), capacity: CARGO_CAPACITY }))
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init, { once: true });
  else init();
  setInterval(() => {
    const base = readBase();
    const owned = base && Array.isArray(base.vehicles) &&
      base.vehicles.some(vehicle => vehicle && vehicle.type === "powerline-truck" && vehicle.purchased === true);
    if (owned || states.size) init();
  }, 5000);
})();
