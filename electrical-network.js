/* WORLD ELECTRICAL NETWORK: schematické herní propojení obcí; žádné další Overpass dotazy. */
(() => {
  "use strict";
  const DB = "world-electrical-network", STORE = "connections";
  const edges = new Map(), lines = new Map(), faults = new Map();
  let dbPromise = null, mapRef = null, queue = Promise.resolve();
  function db() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE, {keyPath:"id"}); };
      r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error);
    }); return dbPromise;
  }
  async function all() { const d = await db(); return new Promise((resolve,reject) => { const r=d.transaction(STORE).objectStore(STORE).getAll(); r.onsuccess=()=>resolve(r.result||[]); r.onerror=()=>reject(r.error); }); }
  async function put(x) { const d=await db(); return new Promise((resolve,reject)=>{ const t=d.transaction(STORE,"readwrite"); t.objectStore(STORE).put(x); t.oncomplete=resolve; t.onerror=()=>reject(t.error); }); }
  function km(a,b) { const rad=x=>x*Math.PI/180, p1=rad(a.lat),p2=rad(b.lat),dp=rad(b.lat-a.lat),dl=rad(b.lon-a.lon); const h=Math.sin(dp/2)**2+Math.cos(p1)*Math.cos(p2)*Math.sin(dl/2)**2; return 6371*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h)); }
  function roll(id) { let h=2166136261; for(let i=0;i<id.length;i++){h^=id.charCodeAt(i);h=Math.imul(h,16777619);} return (h>>>0)/4294967296; }
  function makeEdge(parent, child) { const id="v1:"+parent.id+"=>"+child.id, broken=roll(id)<0.08; return {id,fromId:parent.id,toId:child.id,fromName:parent.name,toName:child.name,from:{lat:parent.transformerCoordinates[0],lon:parent.transformerCoordinates[1]},to:{lat:child.transformerCoordinates[0],lon:child.transformerCoordinates[1]},lengthKm:Number(km({lat:parent.transformerCoordinates[0],lon:parent.transformerCoordinates[1]},{lat:child.transformerCoordinates[0],lon:child.transformerCoordinates[1]}).toFixed(3)),status:broken?"fault":"working",fault:broken?{lat:(parent.transformerCoordinates[0]+child.transformerCoordinates[0])/2,lon:(parent.transformerCoordinates[1]+child.transformerCoordinates[1])/2,status:"unrepaired"}:null,generated:true,createdAt:Date.now()}; }
  function safe(x) { return String(x||"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c])); }
  function draw(edge, byId) {
    if(!mapRef) return; const a=byId.get(edge.fromId), b=byId.get(edge.toId); if(!a||!b) return;
    if(!lines.has(edge.id)){ const broken=edge.status==="fault"; const from=edge.from||{lat:a.transformerCoordinates[0],lon:a.transformerCoordinates[1]}; const to=edge.to||{lat:b.transformerCoordinates[0],lon:b.transformerCoordinates[1]}; const line=L.polyline([[from.lat,from.lon],[to.lat,to.lon]],{color:broken?"#c43b35":"#d6ad2d",weight:3,opacity:.9,dashArray:broken?"7 7":"5 5"});
      line.bindPopup("<b>⚡ Herní elektrické propojení</b><br>"+safe(a.name)+" – "+safe(b.name)+"<br><b>Délka:</b> "+edge.lengthKm.toLocaleString("cs-CZ")+" km<br><b>Stav:</b> "+(broken?"🔴 Porucha":"🟢 Funkční")+"<br><small>Schematická herní trasa, nikoli skutečné vedení OSM.</small>"); line.addTo(mapRef); lines.set(edge.id,line); }
    if(edge.fault && edge.fault.status!=="repaired" && !faults.has(edge.id)){ const icon=L.divIcon({className:"world-power-fault",html:'<div style="width:27px;height:27px;border:2px solid white;border-radius:50%;background:#b83232;display:flex;align-items:center;justify-content:center">⚠️</div>',iconSize:[31,31],iconAnchor:[15,15]}); const marker=L.marker([edge.fault.lat,edge.fault.lon],{icon,title:"Porucha elektrického vedení",zIndexOffset:700}).bindPopup("<b>⚠️ Porucha elektrického vedení</b><br>"+safe(edge.fromName)+" – "+safe(edge.toName)+"<br>Čeká na elektrikáře<br><small>Herně generovaná porucha.</small>"); marker.addTo(mapRef); faults.set(edge.id,marker); }
  }
  async function syncNow(items,map){ if(map)mapRef=map; if(!mapRef||!Array.isArray(items)||!items.length)return; if(!edges.size)(await all()).forEach(x=>edges.set(x.id,x));
    const sorted=items.slice().sort((a,b)=>(Number(a.discoveredAt)||0)-(Number(b.discoveredAt)||0)||a.id.localeCompare(b.id)); const seen=new Set();
    for(const item of sorted){ const connected=Array.from(edges.values()).some(e=>e.fromId===item.id||e.toId===item.id); if(connected){seen.add(item.id);continue;} const candidates=sorted.filter(x=>x.id!==item.id&&seen.has(x.id)); if(candidates.length){candidates.sort((x,y)=>km(item,x)-km(item,y)); const edge=makeEdge(candidates[0],item); edges.set(edge.id,edge); await put(edge);} seen.add(item.id); }
    const byId=new Map(sorted.map(x=>[x.id,x]));
    // Migrate old links to transformer positions without changing their IDs or repair state.
    for(const edge of edges.values()){
      const a=byId.get(edge.fromId), b=byId.get(edge.toId);
      if(!a||!b)continue;
      const from={lat:a.transformerCoordinates[0],lon:a.transformerCoordinates[1]};
      const to={lat:b.transformerCoordinates[0],lon:b.transformerCoordinates[1]};
      const changed=!edge.from||!edge.to||Math.abs(edge.from.lat-from.lat)>1e-10||Math.abs(edge.from.lon-from.lon)>1e-10||Math.abs(edge.to.lat-to.lat)>1e-10||Math.abs(edge.to.lon-to.lon)>1e-10;
      if(changed){
        edge.from=from; edge.to=to;
        edge.lengthKm=Number(km(from,to).toFixed(3));
        if(edge.fault){edge.fault.lat=(from.lat+to.lat)/2;edge.fault.lon=(from.lon+to.lon)/2;}
        await put(edge);
      }
    }
    for(const edge of edges.values())draw(edge,byId);
    let node=document.getElementById("electricalNetworkStatus");
    if(!node){node=document.createElement("div");node.id="electricalNetworkStatus";node.style.cssText="margin-top:4px;font-size:12px;color:#536273";const info=document.getElementById("info");if(info)info.appendChild(node);}
    const n=Array.from(edges.values()).filter(x=>x.status==="fault").length;
    node.textContent="Elektřina: "+edges.size.toLocaleString("cs-CZ")+" propojení trafostanic · poruchy: "+n.toLocaleString("cs-CZ");
  }
  window.WorldElectricalNetwork={sync(items,map){queue=queue.then(()=>syncNow(items,map)).catch(e=>console.warn("WORLD ELECTRICAL NETWORK:",e));},getState(){return {connections:Array.from(edges.values()),faultCount:Array.from(edges.values()).filter(x=>x.status==="fault").length};}};
})();