/* ELECTRICIAN FELICIA: automatic transformer service vehicle. */
(() => {
  "use strict";

  const BASE_KEY = "worldElectricianBaseState";
  const WAREHOUSE_KEY = "worldElectricianWarehouseState";
  const VEHICLE_ID = "electrician-felicia-1";
  const POLL_MS = 7000;
  let busy = false;
  let marker = null;
  let position = null;
  let timer = null;

  const readJson = (key) => {
    try { return JSON.parse(localStorage.getItem(key) || "null"); }
    catch (_) { return null; }
  };
  const readBase = () => readJson(BASE_KEY);
  const readWarehouse = () => Object.assign({
    version: 1, ironScrapKg: 0, electricalScrapKg: 0,
    transformerParts: 0, powerLineParts: 0
  }, readJson(WAREHOUSE_KEY) || {});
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
    vehicle.status = status;
    vehicle.currentTask = task || "";
    vehicle.updatedAt = Date.now();
    localStorage.setItem(BASE_KEY, JSON.stringify(base));
  }
  function show(status, task) {
    const a = document.getElementById("electricianFeliciaStatus");
    const b = document.getElementById("electricianFeliciaTask");
    if (a) a.textContent = "🚗 Felicia: " + status;
    if (b) b.textContent = task || "";
    saveVehicle(status, task);
  }
  function renderVehicle(point) {
    const icon = L.divIcon({
      className: "electrician-felicia-marker",
      html: '<div style="font-size:29px;line-height:32px;text-shadow:0 1px 3px #fff,1px 1px 3px #fff">🚗⚡</div>',
      iconSize: [42, 36], iconAnchor: [21, 18]
    });
    if (!marker) marker = L.marker([point[1], point[0]], {
      icon, interactive: false, zIndexOffset: 1150, title: "Škoda Felicia – servis trafostanic"
    }).addTo(map);
    else marker.setLatLng([point[1], point[0]]);
  }
  function distance(a, b) {
    const rad = x => x * Math.PI / 180;
    const p1 = rad(a[1]), p2 = rad(b[1]);
    const dp = rad(b[1] - a[1]), dl = rad(b[0] - a[0]);
    const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 6371008.8 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  }
  async function animate(route) {
    const coords = route && route.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) return false;
    for (let i = 1; i < coords.length; i++) {
      const from = coords[i - 1], to = coords[i];
      const fromKey = route.keys && route.keys[i - 1];
      const toKey = route.keys && route.keys[i];
      let speed = window.WorldRoads.getVehicleSpeed("multicar", fromKey, toKey);
      if (!Number.isFinite(speed) || speed <= 0) speed = 12 / 3.6;
      const duration = Math.max(180, distance(from, to) / speed * 1000);
      const started = performance.now();
      await new Promise(resolve => {
        function frame(now) {
          const t = Math.min(1, (now - started) / duration);
          renderVehicle([
            from[0] + (to[0] - from[0]) * t,
            from[1] + (to[1] - from[1]) * t
          ]);
          if (t < 1) requestAnimationFrame(frame);
          else resolve();
        }
        requestAnimationFrame(frame);
      });
    }
    return true;
  }
  function routeBetween(fromLatLon, toLatLon) {
    return window.WorldRoads.getRoute(
      [fromLatLon[1], fromLatLon[0]],
      [toLatLon[1], toLatLon[0]]
    );
  }
  function candidatesFor(basePoint, electricalState, warehouse) {
    const candidates = [];
    let blockedByParts = false;
    for (const settlement of electricalState.settlements || []) {
      const transformer = settlement.transformer;
      if (!transformer || transformer.repairClass === "functional" ||
          Number(transformer.conditionPercent) >= 75) continue;
      const parts = Math.max(0, Number(transformer.spareParts) || 0);
      if ((Number(warehouse.transformerParts) || 0) < parts) {
        blockedByParts = true;
        continue;
      }
      const coordinates = settlement.coordinates;
      if (!Array.isArray(coordinates) || coordinates.length < 2) continue;
      const route = routeBetween(basePoint, coordinates);
      if (!route || !Number.isFinite(route.distanceM)) continue;
      candidates.push({ settlement, transformer, route, parts });
    }
    candidates.sort((a, b) => a.route.distanceM - b.route.distanceM);
    return { candidates, blockedByParts };
  }
  async function returnHome(basePoint, fromPoint) {
    const route = routeBetween(fromPoint, basePoint);
    if (!route) {
      show("čeká na cestu zpět", "Silniční síť zatím neobsahuje průjezdnou trasu k základně.");
      return false;
    }
    show("vrací se na základnu", "Oprava dokončena. Felicia jede zpět do areálu.");
    await animate(route);
    position = null;
    renderVehicle([basePoint[1], basePoint[0]]);
    show("zaparkovaná na základně", "Čeká na další porouchanou trafostanici.");
    return true;
  }
  async function serviceCycle() {
    if (busy || !window.WorldRoads || !window.WorldElectricalNetwork) return;
    const base = readBase();
    if (!base || !Array.isArray(base.coordinates) || base.coordinates.length < 2) return;
    busy = true;
    const basePoint = base.coordinates.slice(0, 2).map(Number);
    try {
      const state = window.WorldElectricalNetwork.getState();
      if (!state || !Array.isArray(state.settlements) || !state.settlements.length) {
        show("čeká", "Čekám na načtení trafostanic a elektrické sítě.");
        return;
      }
      const warehouse = readWarehouse();
      const { candidates, blockedByParts } = candidatesFor(basePoint, state, warehouse);
      if (!candidates.length) {
        if (position) await returnHome(basePoint, position);
        else {
          renderVehicle([basePoint[1], basePoint[0]]);
          show("zaparkovaná na základně",
            blockedByParts
              ? "Porucha je nalezená, ale ve skladu chybí součástky pro trafo."
              : "V dostupné silniční síti není žádná trafostanice čekající na opravu.");
        }
        return;
      }

      const job = candidates[0];
      const target = job.settlement;
      show("na cestě", "Jede k trafostanici " + target.name + " · " +
        (job.route.distanceM / 1000).toFixed(2) + " km.");
      if (!await animate(job.route)) throw new Error("Trasa k trafostanici není průjezdná.");
      position = target.coordinates.slice(0, 2).map(Number);

      const latestWarehouse = readWarehouse();
      if ((Number(latestWarehouse.transformerParts) || 0) < job.parts) {
        show("čeká na součástky", "Zásoba součástek se mezitím změnila. Felicia se vrací na základnu.");
        await returnHome(basePoint, position);
        return;
      }
      latestWarehouse.transformerParts =
        Math.max(0, Number(latestWarehouse.transformerParts) - job.parts);
      localStorage.setItem(WAREHOUSE_KEY, JSON.stringify(latestWarehouse));

      const seconds = Math.max(0, Number(job.transformer.repairSeconds) || 0);
      show("opravuje trafo", target.name + " · " + job.parts +
        " ks součástek · práce přibližně " + seconds + " s.");
      if (seconds) await new Promise(resolve => setTimeout(resolve, seconds * 1000));

      const result = await window.WorldElectricalNetwork.repairTransformer(target.id);
      if (!result || !result.success) {
        latestWarehouse.transformerParts += job.parts;
        localStorage.setItem(WAREHOUSE_KEY, JSON.stringify(latestWarehouse));
        show("oprava se nezdařila", "Stav transformátoru se změnil. Součástky byly vráceny do skladu.");
        await returnHome(basePoint, position);
        return;
      }
      const stock = readWarehouse();
      const stockNode = document.getElementById("electricianWarehouseStock");
      if (stockNode) {
        const kg = value => Number(value || 0).toLocaleString("cs-CZ", { maximumFractionDigits: 1 });
        stockNode.innerHTML =
          '<div>🧲 Železný šrot: <b>' + kg(stock.ironScrapKg) + ' kg</b></div>' +
          '<div>🔌 Elektrošrot: <b>' + kg(stock.electricalScrapKg) + ' kg</b></div>' +
          '<div style="height:1px;background:#d8dee5;margin:6px 0"></div>' +
          '<div>⚡ Součástky pro opravu transformátorů: <b>' + kg(stock.transformerParts) + ' ks</b></div>' +
          '<div>🛠️ Součástky pro opravu elektrického vedení: <b>' + kg(stock.powerLineParts) + ' ks</b></div>';
      }
      show("oprava dokončena", target.name + " · stav transformátoru 100 % · spotřebováno " + job.parts + " ks.");
      await returnHome(basePoint, position);
    } catch (error) {
      console.warn("ELEKTRIKÁŘSKÁ FELICIA:", error);
      show("čeká", "Výjezd se nepodařilo dokončit: " + (error.message || "neznámá chyba"));
      if (position) {
        try { await returnHome(basePoint, position); } catch (_) {}
      }
    } finally {
      busy = false;
    }
  }
  function init() {
    const base = readBase();
    const owned = base && Array.isArray(base.vehicles) &&
      base.vehicles.some(vehicle => vehicle && vehicle.type === "transformer-felicia" && vehicle.purchased === true);
    if (owned && Array.isArray(base.coordinates)) {
      renderVehicle([base.coordinates[1], base.coordinates[0]]);
      show("zaparkovaná na základně", "Zakoupená Felicia je připravena k automatickému servisu trafostanic.");
      if (!timer) {
        timer = setInterval(serviceCycle, POLL_MS);
        serviceCycle();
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
