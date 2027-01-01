/* WORLD SCRAP SCATTER + ELECTRICIAN SCRAP COLLECTION. No additional Overpass calls. */
(() => {
"use strict";
const DB="world-scrap-cache", STORE="piles", markers=new Map(), records=new Map();
const DEFAULT_CAPACITY_KG=55, CYCLE_MS=5000, WAREHOUSE_KEY="worldElectricianWarehouseState";
let dbPromise=null,mapRef=null,vehicleMarkers=new Map(),vehicleTimer=null,cullTimer=null;
function inViewport(x){if(!mapRef||typeof mapRef.getBounds!=="function")return true;try{return mapRef.getBounds().pad(0.35).contains([x.coordinates[1],x.coordinates[0]]);}catch(_){return true;}}
function cullPiles(){if(!mapRef)return;const bounds=mapRef.getBounds&&mapRef.getBounds().pad(0.35);if(!bounds)return;for(const[id,m]of markers){const x=records.get(id);if(!x)continue;const show=x.status==="available"&&bounds.contains([x.coordinates[1],x.coordinates[0]]);if(show&&!mapRef.hasLayer(m))m.addTo(mapRef);else if(!show&&mapRef.hasLayer(m))mapRef.removeLayer(m);}for(const id of Array.from(unrenderedPileIds)){const x=records.get(id);if(x&&inViewport(x))render(x);}}
function scheduleCull(){if(cullTimer)clearTimeout(cullTimer);cullTimer=setTimeout(cullPiles,120);}
const unrenderedPileIds=new Set();
let lastTerritoryBoundary=null,lastTransformerVersion=null,generationQueue=Promise.resolve();
const activeVehicleCycles=new Set(),reservedPiles=new Set(),reservedPilePoints=new Map();
function openDb(){if(dbPromise)return dbPromise;dbPromise=new Promise((resolve,reject)=>{const r=indexedDB.open(DB,1);r.onupgradeneeded=()=>{if(!r.result.objectStoreNames.contains(STORE))r.result.createObjectStore(STORE,{keyPath:"id"});};r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});return dbPromise;}
async function readAll(){const db=await openDb();return new Promise((resolve,reject)=>{const r=db.transaction(STORE,"readonly").objectStore(STORE).getAll();r.onsuccess=()=>resolve(r.result||[]);r.onerror=()=>reject(r.error);});}
async function save(items){if(!items.length)return;const db=await openDb();return new Promise((resolve,reject)=>{const tx=db.transaction(STORE,"readwrite");items.forEach(x=>tx.objectStore(STORE).put(x));tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);});}
async function removePileRecord(id){const item=records.get(id);if(item){item.status="collected";item.kilograms=0;item.updatedAt=Date.now();await save([item]);}const marker=markers.get(id);if(marker&&mapRef)mapRef.removeLayer(marker);markers.delete(id);}
function hash(s){let h=2166136261;for(let i=0;i<s.length;i++)h=Math.imul(h^s.charCodeAt(i),16777619);return h>>>0;}
function rnd(s){return hash(s)%1000000/1000000;}
function dist(a,b){const r=x=>x*Math.PI/180,p1=r(a[1]),p2=r(b[1]),dp=r(b[1]-a[1]),dl=r(b[0]-a[0]),h=Math.sin(dp/2)**2+Math.cos(p1)*Math.cos(p2)*Math.sin(dl/2)**2;return 6371008.8*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h));}
function offset(p,b,m){return[p[0]+Math.sin(b)*m/(111320*Math.max(.2,Math.cos(p[1]*Math.PI/180))),p[1]+Math.cos(b)*m/110540];}
function inside(p){try{return Array.isArray(polygonPoints)&&polygonPoints.length>=3&&typeof isPointInPolygon==="function"&&isPointInPolygon([p[1],p[0]],polygonPoints);}catch(_){return false;}}
function occupied(p,min=14){let hit=false;mapRef.eachLayer(l=>{if(hit||!(l instanceof L.Marker))return;const q=l.getLatLng();if(dist(p,[q.lng,q.lat])<min)hit=true;});return hit;}
function near(p,items,r,get){return items.some(x=>{const q=get(x);return q&&dist(p,q)<r;});}
function nearExistingPile(p,r){const latCell=Math.floor(p[1]/PILE_CELL_DEG),lonCell=Math.floor(p[0]/PILE_CELL_DEG);for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){const cell=pileGrid.get((latCell+dy)+":"+(lonCell+dx));if(cell&&cell.some(x=>dist(p,x.coordinates)<r))return true;}return false;}
function pile(id,type,p,kg,source){return{id,type,coordinates:p,kilograms:kg,source,status:"available",createdAt:Date.now(),version:1};}
function roadPoint(seg,id){const c=seg.coordinates;if(!c||c.length<2)return null;const a=c[0],b=c[c.length-1],m=[(a[0]+b[0])/2,(a[1]+b[1])/2],bearing=Math.atan2(b[1]-a[1],(b[0]-a[0])*Math.cos(m[1]*Math.PI/180)),side=rnd(id+":side")<.5?-1:1;return offset(m,bearing+side*Math.PI/2,10+rnd(id+":offset")*14);}
function icon(type){const e=type==="electrical";return L.divIcon({className:"world-scrap-marker",html:'<div style="width:29px;height:25px;border:2px solid #fff;border-radius:8px;background:'+(e?"#d9e8f4":"#b9a58b")+';box-shadow:0 2px 6px #0007;display:flex;align-items:center;justify-content:center;font-size:17px">'+(e?"🔌":"🗑️")+'</div>',iconSize:[33,29],iconAnchor:[16,23]});}
function render(x){if(!mapRef||markers.has(x.id)||x.status!=="available"||!Array.isArray(x.coordinates)||x.coordinates.length<2||!x.coordinates.every(Number.isFinite))return;const e=x.type==="electrical",label=e?"Elektrošrot":"Železný šrot",safeId=String(x.id).replace(/'/g,"\'"),m=L.marker([x.coordinates[1],x.coordinates[0]],{icon:icon(x.type),title:"Hromada "+label.toLowerCase(),zIndexOffset:180}).bindPopup('<b>🗑️ '+label+'</b><br>Zbývá: <b>'+x.kilograms+' kg</b><br><small>Čeká na svoz</small><br><button type="button" onclick="window.WorldScrap.forcePile(\''+safeId+'\')" style="margin-top:7px;padding:8px 10px;border:0;border-radius:7px;background:#a65b16;color:#fff;font-weight:700">🚜 Vynutit příjezd traktoru</button>');if(inViewport(x))m.addTo(mapRef);markers.set(x.id,m);unrenderedPileIds.delete(x.id);}
function updatePileMarker(x){const m=markers.get(x.id);if(!m)return;if(x.status!=="available"||x.kilograms<=0){mapRef.removeLayer(m);markers.delete(x.id);}else m.setPopupContent('<b>🗑️ '+(x.type==="electrical"?"Elektrošrot":"Železný šrot")+'</b><br>Zbývá: <b>'+x.kilograms+' kg</b><br><small>Čeká na další průjezd</small>');}
function generateRoads(segments,settlements,existing,oldBoundary){const out=[],settlementGrid=new Map();for(const settlement of settlements||[]){const key=Math.floor(settlement.lat/.01)+":"+Math.floor(settlement.lon/.01);if(!settlementGrid.has(key))settlementGrid.set(key,[]);settlementGrid.get(key).push(settlement);}const nearTownAt=mid=>{const latCell=Math.floor(mid[1]/.01),lonCell=Math.floor(mid[0]/.01);for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){const cell=settlementGrid.get((latCell+dy)+":"+(lonCell+dx));if(cell&&near(mid,cell,650,x=>[x.lon,x.lat]))return true;}return false;};for(const seg of segments){const id="roadside:"+seg.id;if(existing.has(id))continue;const c=seg.coordinates;if(!c||c.length<2)continue;const mid=c[Math.floor(c.length/2)],nearTown=nearTownAt(mid),electricalChance=nearTown ? .32 : .18;if(rnd(id+":spawn")>=(nearTown ? .17 : .075))continue;const p=roadPoint(seg,id);if(!p||!inside(p)||(oldBoundary&&isPointInPolygon([p[1],p[0]],oldBoundary))||occupied(p,18)||nearExistingPile(p,16))continue;const e=rnd(id+":kind")<electricalChance,kg=e?8+Math.floor(rnd(id+":kg")*16):10+Math.floor(rnd(id+":kg")*41);const x=pile(id,e?"electrical":"iron",p,kg,"roadside");out.push(x);existing.set(id,x);}return out;}
// Settlement scrap spawns around the settlement icon, not the transformer
// marker (a completed transformer disappears from the map). Legacy pile IDs
// are kept so existing saves do not spawn a second set of piles.
function generateSettlements(transformers,settlements,existing,oldBoundary){const out=[],byId=new Map((settlements||[]).map(x=>[String(x.id),x]));for(const t of transformers){const settlement=byId.get(String(t.settlementId||t.id));if(!settlement||!Number.isFinite(Number(settlement.lat))||!Number.isFinite(Number(settlement.lon)))continue;const c=[Number(settlement.lat),Number(settlement.lon)];for(let i=0;i<2;i++){const id="transformer:"+t.id+":iron:"+i;if(existing.has(id))continue;const angle=rnd(id+":angle")*Math.PI*2,m=31+i*14,p=[c[1]+Math.cos(angle)*m/110540,c[0]+Math.sin(angle)*m/(111320*Math.max(.2,Math.cos(c[0]*Math.PI/180)))];if(!inside(p)||(oldBoundary&&isPointInPolygon([p[1],p[0]],oldBoundary))||occupied(p,25)||nearExistingPile(p,12))continue;const x=pile(id,"iron",p,10+Math.floor(rnd(id+":kg")*21),"settlement");out.push(x);existing.set(id,x);}
const id="transformer:"+t.id+":electrical";if(!existing.has(id)&&rnd(id+":spawn")<.65){const a=rnd(id+":angle")*Math.PI*2,p=[c[1]+Math.cos(a)*58/110540,c[0]+Math.sin(a)*58/(111320*Math.max(.2,Math.cos(c[0]*Math.PI/180)))];if(inside(p)&&!(oldBoundary&&isPointInPolygon([p[1],p[0]],oldBoundary))&&!occupied(p,25)&&!nearExistingPile(p,12)){const x=pile(id,"electrical",p,8+Math.floor(rnd(id+":kg")*19),"settlement");out.push(x);existing.set(id,x);}}}return out;}
async function refresh(){if(!mapRef)return;try{let n=0;for(const id of Array.from(unrenderedPileIds)){const x=records.get(id);if(x)render(x);else unrenderedPileIds.delete(id);if(++n%80===0)await new Promise(r=>setTimeout(r,0));}}catch(e){console.warn("WORLD SCRAP:",e);}}
async function generateDelta(oldBoundary,segments){if(!mapRef||!window.WorldSettlements)return;const sett=window.WorldSettlements.getSettlements();let transformers=[];if(typeof window.WorldSettlements.getTransformersSince==="function"){const delta=window.WorldSettlements.getTransformersSince(lastTransformerVersion||0);transformers=delta.items;lastTransformerVersion=delta.version;}const added=generateRoads(segments||[],sett,records,oldBoundary);added.push(...generateSettlements(transformers,sett,records,oldBoundary));if(added.length){await save(added);added.forEach(x=>{indexPile(x);unrenderedPileIds.add(x.id);});added.forEach(render);}if(Array.isArray(polygonPoints))lastTerritoryBoundary=polygonPoints.map(p=>p.slice());}
function queueGeneration(oldBoundary,segments){generationQueue=generationQueue.then(()=>generateDelta(oldBoundary,segments)).catch(e=>console.warn("WORLD SCRAP delta:",e));return generationQueue;}
function generateForNewTerritory(oldBoundary,activatedSegments){if(!Array.isArray(oldBoundary)||oldBoundary.length<3)return Promise.resolve();return queueGeneration(oldBoundary,activatedSegments||[]);}
function generateForActivatedSegments(segments){if(!Array.isArray(segments)||!segments.length)return Promise.resolve();return queueGeneration(lastTerritoryBoundary,segments);}
function baseState(){try{return JSON.parse(localStorage.getItem("worldElectricianBaseState")||"null");}catch(_){return null;}}
function scrapVehicles(){const b=baseState();return b&&Array.isArray(b.vehicles)?b.vehicles.filter(v=>v&&((v.type==="scrap-multicar")||(v.type==="scrap-small-tractor")||(v.type==="scrap-large-tractor"))):[];}
function hasVehicle(){return scrapVehicles().length>0;}
function vehicleCapacity(v){const saved=Number(v.cargoCapacityKg);if(Number.isFinite(saved)&&saved>0)return saved;if(v.type==="scrap-large-tractor")return 350;if(v.type==="scrap-small-tractor")return 150;return DEFAULT_CAPACITY_KG;}
function vehicleEmoji(v){return v.type==="scrap-large-tractor"?"🚜":v.type==="scrap-small-tractor"?"🚜":"🚚";}
function status(text){const n=document.getElementById("scrapCollectionStatus");if(n)n.textContent=text;}
function escapePopupText(value){return String(value??"").replace(/[&<>"']/g,char=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[char]));}
// Resolve the area once when a pile becomes the vehicle's target.
// Uses already-loaded local settlement/transformer data; no network request or animation-frame work.
function pileAreaLabel(pile){
if(pile.source==="transformer"||pile.source==="settlement"){
const match=String(pile.id).match(/^transformer:(.+):(iron:\d+|electrical)$/);
const transformerId=match?match[1]:null;
if(transformerId&&window.WorldSettlements&&typeof window.WorldSettlements.getTransformers==="function"){
const transformer=window.WorldSettlements.getTransformers().find(x=>String(x.id)===transformerId);
if(transformer){
const settlements=window.WorldSettlements.getSettlements();
const settlement=settlements.find(x=>String(x.id)===String(transformer.settlementId));
return settlement?"u obce · "+settlement.name:"u obce";
}
}
}
if(window.WorldSettlements&&typeof window.WorldSettlements.getSettlements==="function"){
const settlements=window.WorldSettlements.getSettlements();
let nearest=null,nearestDistance=Infinity;
for(const settlement of settlements){
const coords=[Number(settlement.lon),Number(settlement.lat)];
if(!coords.every(Number.isFinite))continue;
const distance=dist([pile.coordinates[0],pile.coordinates[1]],coords);
if(distance<nearestDistance){nearestDistance=distance;nearest=settlement;}
}
if(nearest&&nearestDistance<=5000)return "poblíž "+nearest.name;
}
return "v okolí";
}
function pileTargetName(pile){return (pile.type==="electrical"?"Hromada elektrošrotu":"Hromada železného šrotu")+" · "+pileAreaLabel(pile);}
function vehiclePopupHtml(vehicle){const trip=readTrip(vehicle),load=trip&&trip.load||{iron:0,electrical:0},total=(Number(load.iron)||0)+(Number(load.electrical)||0),capacity=vehicleCapacity(vehicle),phase=trip&&trip.phase==="returning"?"Na základnu":trip&&trip.phase==="loading"?"Pro šrot":"Na základně",target=trip&&trip.targetName?"<br>Cíl: <b>"+escapePopupText(trip.targetName)+"</b>":"",focus=vehicle.scrapFocus||"all",action=trip&&trip.phase!=="returning"?'<button type="button" onclick="window.WorldScrap.sendHome(\''+vehicle.id+'\')" style="margin-top:9px;padding:8px 11px;border:0;border-radius:7px;background:#1769aa;color:#fff;font-weight:700">🏠 Poslat na základnu</button>':"<small>Čeká na další svozový cyklus.</small>",selector='<label style="display:block;margin-top:10px;font-size:12px;font-weight:700">Zaměření svozu</label><select aria-label="Zaměření svozu" onchange="window.WorldScrap.setVehicleFocus(\''+vehicle.id+'\',this.value)" style="width:100%;margin-top:4px;padding:8px;border:1px solid #cbd5df;border-radius:7px;background:#fff"><option value="all"'+(focus==="all"?" selected":"")+' >Všechen šrot</option><option value="iron"'+(focus==="iron"?" selected":"")+' >Pouze železný šrot</option><option value="electrical"'+(focus==="electrical"?" selected":"")+' >Pouze elektrošrot</option></select>';return "<div style='min-width:190px'><b>"+vehicleEmoji(vehicle)+" "+vehicle.name+"</b><br>Stav: <b>"+phase+"</b>"+target+"<br>Naloženo: <b>"+total.toFixed(1)+" / "+capacity+" kg</b><br>🔩 Železný šrot: "+(Number(load.iron)||0).toFixed(1)+" kg<br>🔌 Elektrošrot: "+(Number(load.electrical)||0).toFixed(1)+" kg"+(trip&&trip.returnRequested?"<br><small>⏳ Návrat byl vyžádán…</small>":"")+"<br>"+selector+"<br>"+'<button type="button" onclick="window.WorldScrap.forceDispatch(\''+vehicle.id+'\')" style="margin-top:8px;padding:8px 11px;border:0;border-radius:7px;background:#a65b16;color:#fff;font-weight:700">🚜 Vynutit výjezd do terénu</button>'+"<br>"+action+"</div>";}
function renderVehicle(point,vehicle){const id=vehicle&&vehicle.id||"scrap-multicar";const ico=L.divIcon({className:"scrap-collection-vehicle",html:'<div style="position:relative;font-size:29px;line-height:32px;text-shadow:0 1px 3px #fff,1px 1px 3px #fff">'+vehicleEmoji(vehicle)+'<span style="position:absolute;right:-7px;top:-7px;font-size:13px;background:#fff;border-radius:50%;line-height:16px;width:16px;height:16px;text-align:center;text-shadow:none">♻️</span></div>',iconSize:[42,40],iconAnchor:[21,20]});let marker=vehicleMarkers.get(id);if(!marker){marker=L.marker([point[1],point[0]],{icon:ico,interactive:true,zIndexOffset:1100}).addTo(mapRef);marker.bindPopup(()=>vehiclePopupHtml(vehicle),{closeButton:true,autoPan:true});vehicleMarkers.set(id,marker);}else{marker.setLatLng([point[1],point[0]]);}}
function tripKey(vehicle){return "worldScrapTrip:"+vehicle.id;}
function readTrip(vehicle){try{return JSON.parse(localStorage.getItem(tripKey(vehicle))||"null");}catch(_){return null;}}
function saveTrip(vehicle,trip){localStorage.setItem(tripKey(vehicle),JSON.stringify(trip));const marker=vehicleMarkers.get(vehicle.id);if(marker&&marker.isPopupOpen())marker.setPopupContent(vehiclePopupHtml(vehicle));}
function clearTrip(vehicle){localStorage.removeItem(tripKey(vehicle));}
// Tractors use the same mixed road/off-road routing as electrician vehicles.
// WorldRoads.getRoute adds a terrain connector from the real start to the
// nearest road graph node, follows the road graph, then connects from the
// nearest road node to the exact destination. No straight-line fallback:
// if no road route exists, the trip waits rather than cutting across terrain.
function scrapRoute(from,to){
return window.WorldRoads&&window.WorldRoads.getRoute(from,to)||null;
}
async function animate(route,vehicle,trip){const coords=route&&route.coordinates;if(!coords||coords.length<2)return false;let lastSave=0;for(let i=1;i<coords.length;i++){const a=coords[i-1],b=coords[i],fromKey=route.keys?.[i-1],toKey=route.keys?.[i];const speedProfile=vehicle.type==="scrap-small-tractor"?"smalltractor":vehicle.type==="scrap-large-tractor"?"largetractor":"multicar";let speed=window.WorldRoads.getVehicleSpeed(speedProfile,fromKey,toKey);if(!Number.isFinite(speed)||speed<=0)speed=(speedProfile==="smalltractor"?20:speedProfile==="largetractor"?20:12)/3.6;const duration=Math.max(180,dist(a,b)/speed*1000),start=performance.now();const completed=await new Promise(resolve=>{function frame(now){const t=Math.min(1,(now-start)/duration),point=[a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t];renderVehicle(point,vehicle);trip.position=point;if(now-lastSave>=1000){saveTrip(vehicle,trip);lastSave=now;}if(trip.returnRequested){saveTrip(vehicle,trip);resolve(false);return;}if(t<1)requestAnimationFrame(frame);else{trip.position=[b[0],b[1]];saveTrip(vehicle,trip);resolve(true);}}requestAnimationFrame(frame);});if(!completed)return false;}return true;}
function warehouseDeposit(load,tripId){let w;try{w=JSON.parse(localStorage.getItem(WAREHOUSE_KEY)||"null")||{};}catch(_){w={};}w=Object.assign({version:1,ironScrapKg:0,electricalScrapKg:0,transformerParts:0,powerLineParts:0},w);w.ironScrapKg=Number(w.ironScrapKg)||0;w.electricalScrapKg=Number(w.electricalScrapKg)||0;w.scrapDeliveredTrips=Array.isArray(w.scrapDeliveredTrips)?w.scrapDeliveredTrips:[];if(tripId&&w.scrapDeliveredTrips.includes(tripId))return false;w.ironScrapKg+=Number(load.iron)||0;w.electricalScrapKg+=Number(load.electrical)||0;if(tripId){w.scrapDeliveredTrips.push(tripId);if(w.scrapDeliveredTrips.length>100)w.scrapDeliveredTrips=w.scrapDeliveredTrips.slice(-100);}localStorage.setItem(WAREHOUSE_KEY,JSON.stringify(w));return true;}
// Spatial pile index: ~1 km cells at Central European latitudes. Rebuilt once on cache load;
// newly generated piles are inserted as they arrive. Vehicle target searches visit nearby cells only.
const PILE_CELL_DEG=.01, PILE_ROUTE_BATCH=1, PILE_CANDIDATES=12;
const pileGrid=new Map(),forcedPileTargets=new Map(),forceWakeRequested=new Set(),vehicleWaitReasons=new Map();
function pileCell(coords){return Math.floor(coords[1]/PILE_CELL_DEG)+":"+Math.floor(coords[0]/PILE_CELL_DEG);}
function indexPile(x){if(!x||!Array.isArray(x.coordinates)||x.coordinates.length<2)return;const key=pileCell(x.coordinates);let cell=pileGrid.get(key);if(!cell){cell=[];pileGrid.set(key,cell);}if(!cell.some(p=>p.id===x.id))cell.push(x);}
function rebuildPileIndex(){pileGrid.clear();for(const x of records.values())indexPile(x);}
function nearbyPileCandidates(origin,excluded,focus,rings,attempted){
const latCell=Math.floor(origin[1]/PILE_CELL_DEG),lonCell=Math.floor(origin[0]/PILE_CELL_DEG),found=new Map();
for(let ring=0;ring<=rings;ring++){
for(let dy=-ring;dy<=ring;dy++)for(let dx=-ring;dx<=ring;dx++){
if(ring&&Math.max(Math.abs(dx),Math.abs(dy))!==ring)continue;
const cell=pileGrid.get((latCell+dy)+":"+(lonCell+dx));if(!cell)continue;
for(const x of cell){
if(found.has(x.id)||attempted.has(x.id)||x.status!=="available"||x.kilograms<=0||excluded.has(x.id)||reservedPiles.has(x.id))continue;
if(focus==="iron"&&x.type!=="iron")continue;if(focus==="electrical"&&x.type!=="electrical")continue;
found.set(x.id,{pile:x,direct:dist(origin,[x.coordinates[0],x.coordinates[1]])});
}
}
}
return Array.from(found.values()).map(x=>({...x,score:x.direct+([...reservedPilePoints.values()].some(pt=>dist([x.pile.coordinates[0],x.pile.coordinates[1]],pt)<10000)?25000:0)})).sort((a,b)=>a.score-b.score).slice(0,PILE_CANDIDATES);
}
async function nearestPile(from,excluded,focus,vehicleId){
const origin=[from[1],from[0]],attempted=new Set();
const forcedId=forcedPileTargets.get(vehicleId),forced=forcedId&&records.get(forcedId);
if(forced&&forced.status==="available"&&forced.kilograms>0&&!excluded.has(forcedId)&&!reservedPiles.has(forcedId)&&(!focus||focus==="all"||forced.type===focus)){
const forcedRoute=scrapRoute(origin,[forced.coordinates[1],forced.coordinates[0]]);
if(forcedRoute&&Array.isArray(forcedRoute.coordinates)&&forcedRoute.coordinates.length>=2&&Number.isFinite(forcedRoute.distanceM)){reservedPiles.add(forced.id);reservedPilePoints.set(forced.id,[forced.coordinates[0],forced.coordinates[1]]);return{pile:forced,route:forcedRoute};}
}
// Candidates are already sorted by direct distance. Route them in that
// order and take the first reachable pile instead of routing every
// candidate to find the theoretically shortest road route: routing is
// the expensive part on a phone, and doing it for all candidates for
// every tractor at once starved later vehicles of CPU so they appeared
// parked at the base. Reserve the pile here, before returning, so the
// next vehicle's search cannot pick the same pile.
for(const rings of [2,4,8,16,32,48,64]){
// nearbyPileCandidates expects [lon, lat] (same order as pile.coordinates
// and pileCell), while origin here is [lat, lon] for WorldRoads.getRoute.
// Passing origin unchanged swapped the grid cells, so no pile near the
// vehicle was ever found and scrap tractors stayed parked at the base.
const candidates=nearbyPileCandidates([origin[1],origin[0]],excluded,focus,rings,attempted);if(!candidates.length)continue;
for(let i=0;i<candidates.length;i++){
const x=candidates[i].pile;attempted.add(x.id);const route=scrapRoute(origin,[x.coordinates[1],x.coordinates[0]]);
if(route&&Array.isArray(route.coordinates)&&route.coordinates.length>=2&&Number.isFinite(route.distanceM)){reservedPiles.add(x.id);reservedPilePoints.set(x.id,[x.coordinates[0],x.coordinates[1]]);return{pile:x,route};}
if((i+1)%PILE_ROUTE_BATCH===0)await new Promise(resolve=>setTimeout(resolve,0));
}
}
const all=Array.from(records.values()).filter(x=>x.status==="available"&&x.kilograms>0&&(!focus||focus==="all"||x.type===focus));
const free=all.filter(x=>!reservedPiles.has(x.id));
vehicleWaitReasons.set(vehicleId,!all.length?"Žádná dostupná hromada odpovídající zaměření svozu.":!free.length?"Všechny vhodné hromady jsou právě rezervované jinými traktory.":"Hromady existují, ale nepodařilo se najít průjezdnou trasu.");
return null;
}
// Serialize pile searches across vehicles: one tractor routes at a time,
// reserves its pile, and only then does the next tractor search. Running
// all searches concurrently saturated the phone CPU and later vehicles
// sat at the base while earlier ones monopolized routing.
let pileSearchQueue=Promise.resolve();
function queuedNearestPile(from,excluded,focus,vehicleId){
const run=()=>nearestPile(from,excluded,focus,vehicleId);
const result=pileSearchQueue.then(run,run);
pileSearchQueue=result.catch(()=>{});
return result;
}
async function collectWithVehicle(vehicle,base){
const capacity=vehicleCapacity(vehicle);let trip=readTrip(vehicle);
const deployedState=baseState();const deployedVehicle=deployedState&&deployedState.vehicles&&deployedState.vehicles.find(v=>v.id===vehicle.id);if(deployedVehicle){deployedVehicle.status="deployed";localStorage.setItem("worldElectricianBaseState",JSON.stringify(deployedState));}
try{
let load={iron:0,electrical:0},total=0,position=[base.coordinates[1],base.coordinates[0]],excluded=new Set();
if(trip){
// Version 1 trips can retain old distant targets from before local collection.
// Keep cargo and saved position, but discard that stale target on migration.
if(Number(trip.version)<2){trip.targetId=null;trip.targetName=null;trip.version=2;saveTrip(vehicle,trip);}
trip.load=trip.load||{iron:0,electrical:0};load={iron:Number(trip.load.iron)||0,electrical:Number(trip.load.electrical)||0};total=Number(trip.total)||load.iron+load.electrical;position=Array.isArray(trip.position)?trip.position:[base.coordinates[1],base.coordinates[0]];
if(trip.phase==="returning"||trip.returnRequested){trip.phase="returning";trip.returnRequested=false;
const home=scrapRoute([position[1],position[0]],base.coordinates);
if(!home){status(vehicle.name+": uložený náklad zůstává ve vozidle; návratová cesta zatím není dostupná.");return;}
trip.targetName="Základna";saveTrip(vehicle,trip);status(vehicle.name+" pokračuje v uloženém návratu na základnu…");
const arrived=await animate(home,vehicle,trip);if(!arrived||trip.returnRequested){saveTrip(vehicle,trip);return;}
warehouseDeposit(load,trip.tripId);clearTrip(vehicle);status(vehicle.name+" doručil uložený náklad: "+load.iron.toFixed(1)+" kg železného a "+load.electrical.toFixed(1)+" kg elektrošrotu.");trip=null;load={iron:0,electrical:0};total=0;position=[base.coordinates[1],base.coordinates[0]];
}else{
status(vehicle.name+" pokračuje ve svozu z uložené pozice · "+total.toFixed(1)+"/"+capacity+" kg.");
if(trip.targetId){const target=records.get(trip.targetId);if(target&&target.status==="available"&&target.kilograms>0){trip.targetName=pileTargetName(target);saveTrip(vehicle,trip);const route=scrapRoute([position[1],position[0]],[target.coordinates[1],target.coordinates[0]]);if(route){reservedPiles.add(target.id);reservedPilePoints.set(target.id,[target.coordinates[0],target.coordinates[1]]);let reached=false;try{reached=await animate(route,vehicle,trip);}finally{(reservedPiles.delete(target.id),reservedPilePoints.delete(target.id));}position=Array.isArray(trip.position)?trip.position:position;if(!reached||trip.returnRequested){trip.phase="loading";saveTrip(vehicle,trip);return;}trip.position=route.coordinates[route.coordinates.length-1];trip.targetId=null;saveTrip(vehicle,trip);}}}
}
}
while(total<capacity){
const job=await queuedNearestPile(position,excluded,vehicle.scrapFocus||"all",vehicle.id);if(!job)break;
if(forcedPileTargets.get(vehicle.id)===job.pile.id)forcedPileTargets.delete(vehicle.id);
excluded.add(job.pile.id);
trip={version:2,tripId:vehicle.id+":"+Date.now(),load:{...load},total,position:[...position],phase:"loading",targetId:job.pile.id,targetName:pileTargetName(job.pile),startedAt:Date.now()};
saveTrip(vehicle,trip);
status(vehicle.name+" jede pro "+(job.pile.type==="electrical"?"elektrošrot":"železný šrot")+" · "+total.toFixed(1)+"/"+capacity+" kg");
reservedPiles.add(job.pile.id);reservedPilePoints.set(job.pile.id,[job.pile.coordinates[0],job.pile.coordinates[1]]);let reached=false;try{reached=await animate(job.route,vehicle,trip);}finally{(reservedPiles.delete(job.pile.id),reservedPilePoints.delete(job.pile.id));}position=Array.isArray(trip.position)?trip.position:position;if(!reached||trip.returnRequested){trip.phase="returning";trip.targetName="Základna";trip.returnRequested=false;saveTrip(vehicle,trip);const urgentHome=scrapRoute([position[1],position[0]],base.coordinates);if(urgentHome){status(vehicle.name+" se vrací na základnu na žádost hráče…");const arrived=await animate(urgentHome,vehicle,trip);if(arrived){if(total>0)warehouseDeposit(load,trip.tripId);clearTrip(vehicle);status(vehicle.name+(total>0?" vysypal předčasný náklad na základně.":" se vrátil na základnu bez nákladu."));}else saveTrip(vehicle,trip);}else{trip.returnRequested=true;saveTrip(vehicle,trip);status(vehicle.name+": návratová cesta není dostupná, náklad zůstává uložen.");}return;}
position=job.route.coordinates[job.route.coordinates.length-1];
const current=records.get(job.pile.id);if(!current||current.status!=="available")continue;
const amount=Math.min(current.kilograms,capacity-total);
current.kilograms=Math.max(0,Number((current.kilograms-amount).toFixed(2)));
if(current.type==="electrical")load.electrical+=amount;else load.iron+=amount;
total+=amount;if(current.kilograms<=0){current.status="collected";current.updatedAt=Date.now();await removePileRecord(current.id);}else{current.updatedAt=Date.now();await save([current]);updatePileMarker(current);}
trip.load={...load};trip.total=total;trip.position=[...position];saveTrip(vehicle,trip);
}
if(total>0){
trip=trip||{version:1,tripId:vehicle.id+":"+Date.now(),load:{...load},total,position:[...position],startedAt:Date.now()};
trip.load={...load};trip.total=total;trip.position=[...position];saveTrip(vehicle,trip);
const home=scrapRoute([position[1],position[0]],base.coordinates);
if(!home){status(vehicle.name+": náklad je bezpečně uložen ve vozidle; cesta zpět zatím není dostupná.");return;}
trip.phase="returning";trip.targetName="Základna";trip.returnRequested=false;saveTrip(vehicle,trip);status(vehicle.name+" veze "+total.toFixed(1)+" kg šrotu a vrací se…");await animate(home,vehicle,trip);warehouseDeposit(load,trip.tripId);clearTrip(vehicle);
status(vehicle.name+" dokončil svoz: "+load.iron.toFixed(1)+" kg železného a "+load.electrical.toFixed(1)+" kg elektrošrotu.");
}else {const reason=vehicleWaitReasons.get(vehicle.id)||"Nenašel dostupný cíl.";status(vehicle.name+" stojí u základny: "+reason+" Automaticky zkusí znovu za "+(CYCLE_MS/1000)+" s.");}
}finally{
const pending=readTrip(vehicle);
const latestState=baseState();const latestVehicle=latestState&&latestState.vehicles&&latestState.vehicles.find(v=>v.id===vehicle.id);if(latestVehicle){latestVehicle.status=pending?"deployed":"parked";localStorage.setItem("worldElectricianBaseState",JSON.stringify(latestState));}
renderVehicle(pending&&Array.isArray(pending.position)?pending.position:[base.coordinates[1],base.coordinates[0]],vehicle);
}
}
async function collectionCycle(){
if(!mapRef||!window.WorldRoads||!hasVehicle())return;
const base=baseState();if(!base||!Array.isArray(base.coordinates))return;
for(const vehicle of scrapVehicles()){
if(activeVehicleCycles.has(vehicle.id)){if(forceWakeRequested.has(vehicle.id)){const trip=readTrip(vehicle);if(trip){trip.returnRequested=false;trip.phase="loading";trip.targetId=null;trip.targetName=null;saveTrip(vehicle,trip);} }continue;}
const latest=baseState();if(!latest||!Array.isArray(latest.coordinates))break;
const current=latest.vehicles.find(v=>v.id===vehicle.id);if(!current)continue;
activeVehicleCycles.add(vehicle.id);forceWakeRequested.delete(vehicle.id);
collectWithVehicle(current,latest).catch(e=>{console.warn("WORLD SCRAP COLLECTION:",vehicle.name,e);status(vehicle.name+" nedokončil svoz; uložený náklad zůstává zachovaný.");}).finally(()=>activeVehicleCycles.delete(vehicle.id));
}
}
function refreshVehicleMarkers(){const b=baseState();if(!mapRef||!b||!Array.isArray(b.coordinates)||b.coordinates.length<2)return false;for(const v of scrapVehicles()){const trip=readTrip(v),point=trip&&Array.isArray(trip.position)?trip.position:[b.coordinates[1],b.coordinates[0]];renderVehicle(point,v);}return true;}
function installForceWakeButton(){const statusNode=document.getElementById("scrapCollectionStatus");if(!statusNode||document.getElementById("scrapForceWakeButton"))return;const button=document.createElement("button");button.id="scrapForceWakeButton";button.type="button";button.textContent="🚜 Vynutit svoz – probudit traktory";button.style.cssText="width:100%;margin-top:8px;padding:10px;border:0;border-radius:8px;background:#a65b16;color:#fff;font-weight:700";button.onclick=()=>{for(const v of scrapVehicles()){forceWakeRequested.add(v.id);const trip=readTrip(v);if(trip){trip.returnRequested=false;trip.phase="loading";trip.targetId=null;trip.targetName=null;saveTrip(v,trip);}}status("Vynucený svoz: odemykám čekající traktory a spouštím cyklus…");collectionCycle();};statusNode.insertAdjacentElement("afterend",button);}
function startCollection(){installForceWakeButton();if(vehicleTimer)clearInterval(vehicleTimer);const b=baseState();if(!hasVehicle()||!b||!Array.isArray(b.coordinates)||b.coordinates.length<2)return;refreshVehicleMarkers();vehicleTimer=setInterval(collectionCycle,CYCLE_MS);setTimeout(collectionCycle,6000);}
async function init(){mapRef=map;if(mapRef&&mapRef.on)mapRef.on("moveend zoomend",scheduleCull);const b=baseState();if(hasVehicle()&&b&&Array.isArray(b.coordinates)&&b.coordinates.length>=2)scrapVehicles().forEach(v=>renderVehicle([b.coordinates[1],b.coordinates[0]],v));try{(await readAll()).forEach(x=>{records.set(x.id,x);if(x.status==="available")unrenderedPileIds.add(x.id);});rebuildPileIndex();}catch(e){console.warn("WORLD SCRAP cache:",e);}if(Array.isArray(polygonPoints))lastTerritoryBoundary=polygonPoints.map(p=>p.slice());if(window.WorldSettlements&&typeof window.WorldSettlements.getTransformersSince==="function")lastTransformerVersion=window.WorldSettlements.getTransformersSince(0).version;try{await refresh();}catch(e){console.warn("WORLD SCRAP refresh:",e);}startCollection();let attempts=0;const retry=setInterval(async()=>{attempts++;if(window.WorldRoads&&window.WorldSettlements){await refresh();clearInterval(retry);}else if(attempts>=60)clearInterval(retry);},2000);}
window.WorldScrap={refresh,onTerritoryExpanded:generateForNewTerritory,onSegmentsActivated:generateForActivatedSegments,
forceDispatch:(id)=>{const vehicle=scrapVehicles().find(x=>x.id===id);if(!vehicle)return false;forceWakeRequested.add(id);const trip=readTrip(vehicle);if(trip){trip.returnRequested=false;trip.phase="loading";trip.targetId=null;trip.targetName=null;saveTrip(vehicle,trip);}status(vehicle.name+": vynucený výjezd, odemykám čekající cyklus a hledám šrot…");collectionCycle();return true;},
forcePile:(pileId)=>{const pile=records.get(pileId);if(!pile||pile.status!=="available"||pile.kilograms<=0)return false;const fleet=scrapVehicles(),vehicle=fleet.find(v=>!readTrip(v))||fleet[0];if(!vehicle)return false;forcedPileTargets.set(vehicle.id,pileId);status(vehicle.name+": hráč vynutil příjezd k "+pileTargetName(pile)+".");collectionCycle();return true;},onNewRoadWays:()=>{},getPiles:()=>Array.from(records.values()).map(x=>({...x})),refreshVehicles:refreshVehicleMarkers,runCollection:collectionCycle,sendHome:(id)=>{const v=scrapVehicles().find(x=>x.id===id);if(!v)return false;const trip=readTrip(v);if(!trip)return false;trip.returnRequested=true;trip.phase="returning";trip.targetName="Základna";saveTrip(v,trip);const marker=vehicleMarkers.get(id);if(marker&&marker.getPopup())marker.setPopupContent(vehiclePopupHtml(v));status(v.name+" dostal pokyn k návratu na základnu.");return true;},setVehicleFocus:(id,focus)=>{const b=baseState();const v=b&&b.vehicles&&b.vehicles.find(x=>x.id===id);if(!v||!["all","iron","electrical"].includes(focus))return false;v.scrapFocus=focus;localStorage.setItem("worldElectricianBaseState",JSON.stringify(b));const marker=vehicleMarkers.get(id);if(marker&&marker.getPopup())marker.setPopupContent(vehiclePopupHtml(v));return true;}};
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",init,{once:true});else init();
// Pile generation is event-driven by road-data/territory updates, not a 10-second full-map scan.
setInterval(()=>{if(!vehicleTimer&&hasVehicle())startCollection();else if(vehicleTimer)refreshVehicleMarkers();},5000);
})();