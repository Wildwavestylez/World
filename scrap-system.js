/* WORLD SCRAP SCATTER + ELECTRICIAN SCRAP COLLECTION. No additional Overpass calls. */
(() => {
"use strict";
const DB="world-scrap-cache", STORE="piles", markers=new Map(), records=new Map();
const DEFAULT_CAPACITY_KG=55, CYCLE_MS=30000, WAREHOUSE_KEY="worldElectricianWarehouseState";
let dbPromise=null,mapRef=null,busy=false,vehicleMarkers=new Map(),vehicleTimer=null;
const activeVehicleCycles=new Set(),reservedPiles=new Set();
function openDb(){if(dbPromise)return dbPromise;dbPromise=new Promise((resolve,reject)=>{const r=indexedDB.open(DB,1);r.onupgradeneeded=()=>{if(!r.result.objectStoreNames.contains(STORE))r.result.createObjectStore(STORE,{keyPath:"id"});};r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});return dbPromise;}
async function readAll(){const db=await openDb();return new Promise((resolve,reject)=>{const r=db.transaction(STORE,"readonly").objectStore(STORE).getAll();r.onsuccess=()=>resolve(r.result||[]);r.onerror=()=>reject(r.error);});}
async function save(items){if(!items.length)return;const db=await openDb();return new Promise((resolve,reject)=>{const tx=db.transaction(STORE,"readwrite");items.forEach(x=>tx.objectStore(STORE).put(x));tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);});}
function hash(s){let h=2166136261;for(let i=0;i<s.length;i++)h=Math.imul(h^s.charCodeAt(i),16777619);return h>>>0;}
function rnd(s){return hash(s)%1000000/1000000;}
function dist(a,b){const r=x=>x*Math.PI/180,p1=r(a[1]),p2=r(b[1]),dp=r(b[1]-a[1]),dl=r(b[0]-a[0]),h=Math.sin(dp/2)**2+Math.cos(p1)*Math.cos(p2)*Math.sin(dl/2)**2;return 6371008.8*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h));}
function offset(p,b,m){return[p[0]+Math.sin(b)*m/(111320*Math.max(.2,Math.cos(p[1]*Math.PI/180))),p[1]+Math.cos(b)*m/110540];}
function inside(p){return Array.isArray(polygonPoints)&&isPointInPolygon([p[1],p[0]],polygonPoints);}
function occupied(p,min=14){let hit=false;mapRef.eachLayer(l=>{if(hit||!(l instanceof L.Marker))return;const q=l.getLatLng();if(dist(p,[q.lng,q.lat])<min)hit=true;});return hit;}
function near(p,items,r,get){return items.some(x=>{const q=get(x);return q&&dist(p,q)<r;});}
function pile(id,type,p,kg,source){return{id,type,coordinates:p,kilograms:kg,source,status:"available",createdAt:Date.now(),version:1};}
function roadPoint(seg,id){const c=seg.coordinates;if(!c||c.length<2)return null;const a=c[0],b=c[c.length-1],m=[(a[0]+b[0])/2,(a[1]+b[1])/2],bearing=Math.atan2(b[1]-a[1],(b[0]-a[0])*Math.cos(m[1]*Math.PI/180)),side=rnd(id+":side")<.5?-1:1;return offset(m,bearing+side*Math.PI/2,10+rnd(id+":offset")*14);}
function icon(type){const e=type==="electrical";return L.divIcon({className:"world-scrap-marker",html:'<div style="width:29px;height:25px;border:2px solid #fff;border-radius:8px;background:'+(e?"#d9e8f4":"#b9a58b")+';box-shadow:0 2px 6px #0007;display:flex;align-items:center;justify-content:center;font-size:17px">'+(e?"🔌":"🗑️")+'</div>',iconSize:[33,29],iconAnchor:[16,23]});}
function render(x){if(!mapRef||markers.has(x.id)||x.status!=="available"||!inside(x.coordinates))return;const e=x.type==="electrical",label=e?"Elektrošrot":"Železný šrot",m=L.marker([x.coordinates[1],x.coordinates[0]],{icon:icon(x.type),title:"Hromada "+label.toLowerCase(),zIndexOffset:180}).bindPopup('<b>🗑️ '+label+'</b><br>Zbývá: <b>'+x.kilograms+' kg</b><br><small>Čeká na svoz sběrnou Multikárou</small>');m.addTo(mapRef);markers.set(x.id,m);}
function updatePileMarker(x){const m=markers.get(x.id);if(!m)return;if(x.status!=="available"||x.kilograms<=0){mapRef.removeLayer(m);markers.delete(x.id);}else m.setPopupContent('<b>🗑️ '+(x.type==="electrical"?"Elektrošrot":"Železný šrot")+'</b><br>Zbývá: <b>'+x.kilograms+' kg</b><br><small>Čeká na další průjezd</small>');}
function generateRoads(segments,settlements,existing){const out=[];for(const seg of segments){const id="roadside:"+seg.id;const c=seg.coordinates;if(!c||!c.length)continue;const mid=c[Math.floor(c.length/2)],nearTown=near(mid,settlements,650,x=>[x.lon,x.lat]),electricalChance=nearTown?.32:.18;if(existing.has(id)){const saved=existing.get(id);if(saved.source==="roadside"&&saved.status==="available"&&saved.type==="iron"&&rnd(id+":kind")<electricalChance){saved.type="electrical";saved.kilograms=Math.max(Number(saved.kilograms)||0,8+Math.floor(rnd(id+":kg")*16));saved.updatedAt=Date.now();out.push(saved);}continue;}if(rnd(id+":spawn")>=(nearTown?.17:.075))continue;const p=roadPoint(seg,id);if(!p||!inside(p)||occupied(p,18)||near(p,[...existing.values()],16,x=>x.coordinates))continue;const e=rnd(id+":kind")<electricalChance,kg=e?8+Math.floor(rnd(id+":kg")*16):10+Math.floor(rnd(id+":kg")*41);const x=pile(id,e?"electrical":"iron",p,kg,"roadside");out.push(x);existing.set(id,x);}return out;}
function generateTransformers(transformers,existing){const out=[];for(const t of transformers){const c=t.coordinates;if(!Array.isArray(c)||c.length<2)continue;for(let i=0;i<2;i++){const id="transformer:"+t.id+":iron:"+i;if(existing.has(id))continue;const angle=rnd(id+":angle")*Math.PI*2,m=31+i*14,p=[c[1]+Math.cos(angle)*m/110540,c[0]+Math.sin(angle)*m/(111320*Math.max(.2,Math.cos(c[1]*Math.PI/180)))];if(!inside(p)||occupied(p,25)||near(p,[...existing.values()],12,x=>x.coordinates))continue;const x=pile(id,"iron",p,10+Math.floor(rnd(id+":kg")*21),"transformer");out.push(x);existing.set(id,x);}
const id="transformer:"+t.id+":electrical";if(!existing.has(id)&&rnd(id+":spawn")<.65){const a=rnd(id+":angle")*Math.PI*2,p=[c[1]+Math.cos(a)*58/110540,c[0]+Math.sin(a)*58/(111320*Math.max(.2,Math.cos(c[1]*Math.PI/180)))];if(inside(p)&&!occupied(p,25)&&!near(p,[...existing.values()],12,x=>x.coordinates)){const x=pile(id,"electrical",p,8+Math.floor(rnd(id+":kg")*19),"transformer");out.push(x);existing.set(id,x);}}}return out;}
async function refresh(){if(busy||!mapRef||!window.WorldRoads||!window.WorldSettlements)return;busy=true;try{const segs=window.WorldRoads.getSegments(),sett=window.WorldSettlements.getSettlements(),traf=window.WorldSettlements.getTransformers(),existing=new Map(records),added=generateRoads(segs,sett,existing);added.push(...generateTransformers(traf,existing));if(added.length){await save(added);added.forEach(x=>records.set(x.id,x));}records.forEach(render);}catch(e){console.warn("WORLD SCRAP:",e);}finally{busy=false;}}
function baseState(){try{return JSON.parse(localStorage.getItem("worldElectricianBaseState")||"null");}catch(_){return null;}}
function scrapVehicles(){const b=baseState();return b&&Array.isArray(b.vehicles)?b.vehicles.filter(v=>v&&((v.type==="scrap-multicar")||(v.type==="scrap-small-tractor")||(v.type==="scrap-large-tractor"))):[];}
function hasVehicle(){return scrapVehicles().length>0;}
function vehicleCapacity(v){const saved=Number(v.cargoCapacityKg);if(Number.isFinite(saved)&&saved>0)return saved;if(v.type==="scrap-large-tractor")return 350;if(v.type==="scrap-small-tractor")return 150;return DEFAULT_CAPACITY_KG;}
function vehicleEmoji(v){return v.type==="scrap-large-tractor"?"🚜":v.type==="scrap-small-tractor"?"🚜":"🚚";}
function status(text){const n=document.getElementById("scrapCollectionStatus");if(n)n.textContent=text;}
function vehiclePopupHtml(vehicle){const trip=readTrip(vehicle),load=trip&&trip.load||{iron:0,electrical:0},total=(Number(load.iron)||0)+(Number(load.electrical)||0),capacity=vehicleCapacity(vehicle),phase=trip&&trip.phase==="returning"?"Na základnu":trip&&trip.phase==="loading"?"Pro šrot":"Na základně",target=trip&&trip.targetName?"<br>Cíl: <b>"+trip.targetName+"</b>":"",focus=vehicle.scrapFocus||"all",action=trip&&trip.phase!=="returning"?'<button type="button" onclick="window.WorldScrap.sendHome(\''+vehicle.id+'\')" style="margin-top:9px;padding:8px 11px;border:0;border-radius:7px;background:#1769aa;color:#fff;font-weight:700">🏠 Poslat na základnu</button>':"<small>Čeká na další svozový cyklus.</small>",selector='<label style="display:block;margin-top:10px;font-size:12px;font-weight:700">Zaměření svozu</label><select aria-label="Zaměření svozu" onchange="window.WorldScrap.setVehicleFocus(\''+vehicle.id+'\',this.value)" style="width:100%;margin-top:4px;padding:8px;border:1px solid #cbd5df;border-radius:7px;background:#fff"><option value="all"'+(focus==="all"?" selected":"")+' >Všechen šrot</option><option value="iron"'+(focus==="iron"?" selected":"")+' >Pouze železný šrot</option><option value="electrical"'+(focus==="electrical"?" selected":"")+' >Pouze elektrošrot</option></select>';return "<div style='min-width:190px'><b>"+vehicleEmoji(vehicle)+" "+vehicle.name+"</b><br>Stav: <b>"+phase+"</b>"+target+"<br>Naloženo: <b>"+total.toFixed(1)+" / "+capacity+" kg</b><br>🔩 Železný šrot: "+(Number(load.iron)||0).toFixed(1)+" kg<br>🔌 Elektrošrot: "+(Number(load.electrical)||0).toFixed(1)+" kg"+(trip&&trip.returnRequested?"<br><small>⏳ Návrat byl vyžádán…</small>":"")+"<br>"+selector+"<br>"+action+"</div>";}
function renderVehicle(point,vehicle){const id=vehicle&&vehicle.id||"scrap-multicar";const ico=L.divIcon({className:"scrap-collection-vehicle",html:'<div style="position:relative;font-size:29px;line-height:32px;text-shadow:0 1px 3px #fff,1px 1px 3px #fff">'+vehicleEmoji(vehicle)+'<span style="position:absolute;right:-7px;top:-7px;font-size:13px;background:#fff;border-radius:50%;line-height:16px;width:16px;height:16px;text-align:center;text-shadow:none">♻️</span></div>',iconSize:[42,40],iconAnchor:[21,20]});let marker=vehicleMarkers.get(id);if(!marker){marker=L.marker([point[1],point[0]],{icon:ico,interactive:true,zIndexOffset:1100}).addTo(mapRef);marker.bindPopup(()=>vehiclePopupHtml(vehicle),{closeButton:true,autoPan:true});vehicleMarkers.set(id,marker);}else{marker.setLatLng([point[1],point[0]]);}}
function tripKey(vehicle){return "worldScrapTrip:"+vehicle.id;}
function readTrip(vehicle){try{return JSON.parse(localStorage.getItem(tripKey(vehicle))||"null");}catch(_){return null;}}
function saveTrip(vehicle,trip){localStorage.setItem(tripKey(vehicle),JSON.stringify(trip));const marker=vehicleMarkers.get(vehicle.id);if(marker&&marker.isPopupOpen())marker.setPopupContent(vehiclePopupHtml(vehicle));}
function clearTrip(vehicle){localStorage.removeItem(tripKey(vehicle));}
async function animate(route,vehicle,trip){const coords=route&&route.coordinates;if(!coords||coords.length<2)return true;let lastSave=0;for(let i=1;i<coords.length;i++){const a=coords[i-1],b=coords[i],fromKey=route.keys?.[i-1],toKey=route.keys?.[i];const speedProfile=vehicle.type==="scrap-small-tractor"?"smalltractor":vehicle.type==="scrap-large-tractor"?"largetractor":"multicar";let speed=window.WorldRoads.getVehicleSpeed(speedProfile,fromKey,toKey);if(!Number.isFinite(speed)||speed<=0)speed=(speedProfile==="smalltractor"?20:speedProfile==="largetractor"?20:12)/3.6;const duration=Math.max(180,dist(a,b)/speed*1000),start=performance.now();const completed=await new Promise(resolve=>{function frame(now){const t=Math.min(1,(now-start)/duration),point=[a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t];renderVehicle(point,vehicle);trip.position=point;if(now-lastSave>=1000){saveTrip(vehicle,trip);lastSave=now;}if(trip.returnRequested){saveTrip(vehicle,trip);resolve(false);return;}if(t<1)requestAnimationFrame(frame);else{trip.position=[b[0],b[1]];saveTrip(vehicle,trip);resolve(true);}}requestAnimationFrame(frame);});if(!completed)return false;}return true;}
function warehouseDeposit(load,tripId){let w;try{w=JSON.parse(localStorage.getItem(WAREHOUSE_KEY)||"null")||{};}catch(_){w={};}w=Object.assign({version:1,ironScrapKg:0,electricalScrapKg:0,transformerParts:0,powerLineParts:0},w);w.ironScrapKg=Number(w.ironScrapKg)||0;w.electricalScrapKg=Number(w.electricalScrapKg)||0;w.scrapDeliveredTrips=Array.isArray(w.scrapDeliveredTrips)?w.scrapDeliveredTrips:[];if(tripId&&w.scrapDeliveredTrips.includes(tripId))return false;w.ironScrapKg+=Number(load.iron)||0;w.electricalScrapKg+=Number(load.electrical)||0;if(tripId){w.scrapDeliveredTrips.push(tripId);if(w.scrapDeliveredTrips.length>100)w.scrapDeliveredTrips=w.scrapDeliveredTrips.slice(-100);}localStorage.setItem(WAREHOUSE_KEY,JSON.stringify(w));return true;}
function nearestPile(from,excluded,focus){let best=null;for(const x of records.values()){if(x.status!=="available"||x.kilograms<=0||excluded.has(x.id)||reservedPiles.has(x.id))continue;if(focus==="iron"&&x.type!=="iron")continue;if(focus==="electrical"&&x.type!=="electrical")continue;const route=window.WorldRoads.getRoute([from[1],from[0]],[x.coordinates[1],x.coordinates[0]]);if(route&&(!best||route.distanceM<best.route.distanceM))best={pile:x,route};}return best;}
async function collectWithVehicle(vehicle,base){
const capacity=vehicleCapacity(vehicle);let trip=readTrip(vehicle);
const deployedState=baseState();const deployedVehicle=deployedState&&deployedState.vehicles&&deployedState.vehicles.find(v=>v.id===vehicle.id);if(deployedVehicle){deployedVehicle.status="deployed";localStorage.setItem("worldElectricianBaseState",JSON.stringify(deployedState));}
try{
if(trip){
trip.load=trip.load||{iron:0,electrical:0};trip.position=Array.isArray(trip.position)?trip.position:[base.coordinates[1],base.coordinates[0]];
const home=window.WorldRoads.getRoute([trip.position[1],trip.position[0]],base.coordinates);
if(!home){status(vehicle.name+": náklad je bezpečně uložen ve vozidle; cesta zpět zatím není dostupná.");return;}
trip.phase="returning";trip.targetName="Základna";saveTrip(vehicle,trip);status(vehicle.name+" pokračuje s uloženým nákladem zpět na základnu…");
await animate(home,vehicle,trip);warehouseDeposit(trip.load,trip.tripId);const delivered={...trip.load};clearTrip(vehicle);
status(vehicle.name+" doručil uložený náklad: "+delivered.iron.toFixed(1)+" kg železného a "+delivered.electrical.toFixed(1)+" kg elektrošrotu.");trip=null;
}
let load={iron:0,electrical:0},total=0,position=[base.coordinates[1],base.coordinates[0]],excluded=new Set();
while(total<capacity){
const job=nearestPile(position,excluded,vehicle.scrapFocus||"all");if(!job)break;
excluded.add(job.pile.id);
trip={version:1,tripId:vehicle.id+":"+Date.now(),load:{...load},total,position:[...position],phase:"loading",targetId:job.pile.id,targetName:job.pile.type==="electrical"?"Hromada elektrošrotu":"Hromada železného šrotu",startedAt:Date.now()};
saveTrip(vehicle,trip);
status(vehicle.name+" jede pro "+(job.pile.type==="electrical"?"elektrošrot":"železný šrot")+" · "+total.toFixed(1)+"/"+capacity+" kg");
reservedPiles.add(job.pile.id);let reached=false;try{reached=await animate(job.route,vehicle,trip);}finally{reservedPiles.delete(job.pile.id);}position=Array.isArray(trip.position)?trip.position:position;if(!reached||trip.returnRequested){trip.phase="returning";trip.targetName="Základna";trip.returnRequested=false;saveTrip(vehicle,trip);const urgentHome=window.WorldRoads.getRoute([position[1],position[0]],base.coordinates);if(urgentHome){status(vehicle.name+" se vrací na základnu na žádost hráče…");const arrived=await animate(urgentHome,vehicle,trip);if(arrived){if(total>0)warehouseDeposit(load,trip.tripId);clearTrip(vehicle);status(vehicle.name+(total>0?" vysypal předčasný náklad na základně.":" se vrátil na základnu bez nákladu."));}else saveTrip(vehicle,trip);}else{trip.returnRequested=true;saveTrip(vehicle,trip);status(vehicle.name+": návratová cesta není dostupná, náklad zůstává uložen.");}return;}
position=job.route.coordinates[job.route.coordinates.length-1];
const current=records.get(job.pile.id);if(!current||current.status!=="available")continue;
const amount=Math.min(current.kilograms,capacity-total);
current.kilograms=Math.max(0,Number((current.kilograms-amount).toFixed(2)));
if(current.type==="electrical")load.electrical+=amount;else load.iron+=amount;
total+=amount;if(current.kilograms<=0)current.status="collected";current.updatedAt=Date.now();await save([current]);updatePileMarker(current);
trip.load={...load};trip.total=total;trip.position=[...position];saveTrip(vehicle,trip);
}
if(total>0){
trip=trip||{version:1,tripId:vehicle.id+":"+Date.now(),load:{...load},total,position:[...position],startedAt:Date.now()};
trip.load={...load};trip.total=total;trip.position=[...position];saveTrip(vehicle,trip);
const home=window.WorldRoads.getRoute([position[1],position[0]],base.coordinates);
if(!home){status(vehicle.name+": náklad je bezpečně uložen ve vozidle; cesta zpět zatím není dostupná.");return;}
trip.phase="returning";trip.targetName="Základna";trip.returnRequested=false;saveTrip(vehicle,trip);status(vehicle.name+" veze "+total.toFixed(1)+" kg šrotu a vrací se…");await animate(home,vehicle,trip);warehouseDeposit(load,trip.tripId);clearTrip(vehicle);
status(vehicle.name+" dokončil svoz: "+load.iron.toFixed(1)+" kg železného a "+load.electrical.toFixed(1)+" kg elektrošrotu.");
}else status(vehicle.name+" je připraven. V dosahu zatím není šrot odpovídající zaměření.");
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
if(activeVehicleCycles.has(vehicle.id))continue;
const latest=baseState();if(!latest||!Array.isArray(latest.coordinates))break;
const current=latest.vehicles.find(v=>v.id===vehicle.id);if(!current)continue;
activeVehicleCycles.add(vehicle.id);
collectWithVehicle(current,latest).catch(e=>{console.warn("WORLD SCRAP COLLECTION:",vehicle.name,e);status(vehicle.name+" nedokončil svoz; uložený náklad zůstává zachovaný.");}).finally(()=>activeVehicleCycles.delete(vehicle.id));
}
}
function refreshVehicleMarkers(){const b=baseState();if(!mapRef||!b||!Array.isArray(b.coordinates)||b.coordinates.length<2)return false;for(const v of scrapVehicles()){const trip=readTrip(v),point=trip&&Array.isArray(trip.position)?trip.position:[b.coordinates[1],b.coordinates[0]];renderVehicle(point,v);}return true;}
function startCollection(){if(vehicleTimer)clearInterval(vehicleTimer);const b=baseState();if(!hasVehicle()||!b||!Array.isArray(b.coordinates)||b.coordinates.length<2)return;refreshVehicleMarkers();vehicleTimer=setInterval(collectionCycle,CYCLE_MS);collectionCycle();}
async function init(){mapRef=map;const b=baseState();if(hasVehicle()&&b&&Array.isArray(b.coordinates)&&b.coordinates.length>=2)scrapVehicles().forEach(v=>renderVehicle([b.coordinates[1],b.coordinates[0]],v));try{(await readAll()).forEach(x=>records.set(x.id,x));}catch(e){console.warn("WORLD SCRAP cache:",e);}try{await refresh();}catch(e){console.warn("WORLD SCRAP refresh:",e);}startCollection();}
window.WorldScrap={refresh,getPiles:()=>Array.from(records.values()).map(x=>({...x})),refreshVehicles:refreshVehicleMarkers,runCollection:collectionCycle,sendHome:(id)=>{const v=scrapVehicles().find(x=>x.id===id);if(!v)return false;const trip=readTrip(v);if(!trip)return false;trip.returnRequested=true;trip.phase="returning";trip.targetName="Základna";saveTrip(v,trip);const marker=vehicleMarkers.get(id);if(marker&&marker.getPopup())marker.setPopupContent(vehiclePopupHtml(v));status(v.name+" dostal pokyn k návratu na základnu.");return true;},setVehicleFocus:(id,focus)=>{const b=baseState();const v=b&&b.vehicles&&b.vehicles.find(x=>x.id===id);if(!v||!["all","iron","electrical"].includes(focus))return false;v.scrapFocus=focus;localStorage.setItem("worldElectricianBaseState",JSON.stringify(b));const marker=vehicleMarkers.get(id);if(marker&&marker.getPopup())marker.setPopupContent(vehiclePopupHtml(v));return true;}};
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",init,{once:true});else init();
setInterval(refresh,10000);
setInterval(()=>{if(!vehicleTimer&&hasVehicle())startCollection();else if(vehicleTimer)refreshVehicleMarkers();},5000);
})();