/**
 * Smart Drive AI — Navigation Drive View
 * Faz 3 — sürüş odaklı gerçek zamanlı navigasyon.
 */
import L from 'leaflet';
import { searchAddress } from '../maps/forward-geocode.js';
import { getDrivingRoute } from '../maps/route-service.js';
import { onPosition, getLastPosition } from '../core/gps-tracker.js';
import { getSpeedLimitNear } from '../maps/speed-limit-service.js';
import { getCachedCameras, onCamerasUpdate } from '../maps/speed-camera-service.js';
import { getLivePidValue, onLiveDataChange } from '../core/vehicle-live-data-store.js';
import { estimateLitersPerHour, estimateLitersPer100Km } from '../fuel/instant-consumption.js';
import { onViewChange } from '../core/view-router.js';
import { openGoogleMapsNavigation } from '../core/app-launcher.js';
import { getFavoriteLocation, setFavoriteLocation } from '../maps/favorites-store.js';

const S={map:null,vehicleMarker:null,routeLine:null,destMarker:null,favoriteMarker:null,cameraMarkers:[],posOff:null,liveOff:null,viewOff:null,camOff:null,follow:true,navigationActive:false,fullscreen:false,dest:null,lastPos:null,speedLimit:null,heading:0,lastZoom:null,zoomAt:0,speedLimitAt:0,routeCoords:[],routeCum:[],routeTotal:0,routeProgressIndex:0,routeSteps:[],stepIndex:0,deviationSince:0,rerouteBusy:false,searchTimer:null,searchSeq:0,ttsAt:0,docClick:null,resizeHandler:null,pendingFavorite:null,manualBearing:0,manualRotate:false};
const el=id=>document.getElementById(id); const set=(id,v)=>{const n=el(id);if(n)n.textContent=v??''};
const show=(id,v)=>{const n=el(id);if(n)n.style.display=v}; const msg=v=>set('ndv-msg',v);

function ensureLayout(){const view=document.querySelector('[data-view="navigation-drive"]');if(!view)return null;if(view.querySelector('#ndv-root'))return view;view.innerHTML=`<div id="ndv-root"><div id="ndv-search-row"><div id="ndv-search-box"><span>⌕</span><input id="ndv-input" type="search" placeholder="Nereye gidiyorsun?" autocomplete="off"><button id="ndv-clear-search" type="button">×</button></div><button id="ndv-search-btn" class="ndv-btn">Ara</button></div><div id="ndv-suggestions"></div><div id="ndv-map-wrap"><div id="ndv-map"></div><div id="ndv-loading"><div class="ndv-spinner"></div><b>Harita hazırlanıyor</b><span>Konum alınıyor…</span></div><div id="ndv-top-info"><div id="ndv-speed-card"><strong id="ndv-speed-val">0</strong><span>km/sa</span></div><div id="ndv-limit-badge"><span id="ndv-limit-val">--</span></div></div><div id="ndv-heading-badge">N</div><div id="ndv-camera-badge">● Radar</div><button id="ndv-follow-btn">◎</button><button id="ndv-fullscreen-exit">×</button><div id="ndv-turn-card"><div id="ndv-turn-arrow">↑</div><div class="ndv-turn-text"><strong id="ndv-turn-distance">--</strong><span id="ndv-turn-instruction">Navigasyon hazır</span><small id="ndv-turn-road"></small></div></div></div><div id="ndv-stats"><div class="ndv-stat"><span>HIZ</span><strong id="ndv-stat-speed">0</strong><small>km/sa</small></div><div class="ndv-stat"><span>LİMİT</span><strong id="ndv-stat-limit">--</strong><small>km/sa</small></div><div class="ndv-stat"><span>TÜKETİM</span><strong id="ndv-stat-cons">--</strong><small>L/100</small></div><div class="ndv-stat"><span>MESAFE</span><strong id="ndv-stat-dist">--</strong><small>km</small></div><div class="ndv-stat"><span>VARIŞ</span><strong id="ndv-stat-eta">--</strong><small>ETA</small></div></div><div id="ndv-shortcuts"><button data-dest="locate">⌖<span>Konumum</span></button><button data-dest="home">⌂<span>Ev</span></button><button data-dest="work">▣<span>İş</span></button></div><div id="ndv-set-favorites"><button data-set-favorite="home">⌂ Evi Ayarla</button><button data-set-favorite="work">▣ İşi Ayarla</button></div><div id="ndv-summary"><div class="ndv-summary-main"><b>➤</b><div><strong id="ndv-sum-label">--</strong><small>Hedef</small></div></div><div><strong id="ndv-sum-dist">--</strong><small>Mesafe</small></div><div><strong id="ndv-sum-dur">--</strong><small>Süre</small></div></div><div id="ndv-action-row"><button id="ndv-start-btn">➤ Başlat</button><button id="ndv-google-btn">Google Haritalar</button><button id="ndv-cancel-btn">İptal</button></div><p id="ndv-msg">Navigasyon hazır.</p></div>`;return view}

function injectCss(){if(el('ndv-style'))return;const s=document.createElement('style');s.id='ndv-style';s.textContent=`
[data-view="navigation-drive"]{width:100%!important;height:100%!important;min-width:0!important;min-height:0!important;display:flex!important;overflow:hidden!important;box-sizing:border-box!important;background:var(--sda-bg-base,#0f1218);color:var(--sda-text-primary,#fff)}
#ndv-root{width:100%;height:100%;min-width:0;min-height:0;display:flex;flex-direction:column;box-sizing:border-box;padding:8px;gap:7px;overflow:hidden}#ndv-search-row{display:flex;gap:7px;flex:0 0 auto}#ndv-search-box{position:relative;display:flex;align-items:center;flex:1;min-width:0;height:44px;border:1px solid var(--sda-hairline,rgba(255,255,255,.12));border-radius:14px;background:var(--sda-bg-elevated,#191e27);overflow:hidden}#ndv-search-box>span{margin-left:12px;font-size:21px;opacity:.7}#ndv-input{width:100%;height:100%;padding:0 38px 0 9px;border:0;outline:0;background:transparent;color:inherit;font-size:14px}#ndv-clear-search{position:absolute;right:4px;border:0;background:none;color:#8992a3;font-size:20px}.ndv-btn{height:44px;padding:0 14px;border:0;border-radius:14px;background:#16a34a;color:#fff;font-weight:800}#ndv-suggestions{display:none;max-height:220px;overflow:auto;flex:0 0 auto;border:1px solid var(--sda-hairline,rgba(255,255,255,.12));border-radius:13px;background:var(--sda-bg-elevated,#191e27);z-index:5000;box-shadow:0 12px 30px #0005}#ndv-suggestions button{display:block;width:100%;padding:12px;text-align:left;border:0;border-bottom:1px solid var(--sda-hairline,rgba(255,255,255,.08));background:none;color:inherit;font-size:13px}
#ndv-map-wrap{position:relative;flex:1 1 0;min-width:0;min-height:0;overflow:hidden;border-radius:18px;border:1px solid var(--sda-hairline,rgba(255,255,255,.12));background:#d8dde4}#ndv-map{position:absolute!important;inset:0!important;width:100%!important;height:100%!important;transform-origin:50% 50%;transition:transform 0.15s linear}#ndv-map .leaflet-tile-pane,#ndv-map .leaflet-overlay-pane,#ndv-map .leaflet-shadow-pane,#ndv-map .leaflet-marker-pane,#ndv-map .leaflet-tooltip-pane,#ndv-map .leaflet-popup-pane{transform-origin:50% 50%;will-change:transform}#ndv-loading{position:absolute;inset:0;z-index:1000;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:7px;background:#080c12dd;color:#fff}#ndv-loading.hidden{display:none}.ndv-spinner{width:28px;height:28px;border:3px solid #ffffff30;border-top-color:#22c55e;border-radius:50%;animation:ndvspin .8s linear infinite}@keyframes ndvspin{to{transform:rotate(360deg)}}
#ndv-top-info{position:absolute;top:10px;left:50px;z-index:900;display:flex;gap:8px;pointer-events:none}#ndv-speed-card{width:62px;height:62px;border-radius:50%;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#0e1118eb;border:3px solid #ffffff40}#ndv-speed-card strong{font-size:21px;color:#fff}#ndv-speed-card span{font-size:8px;color:#bbb}#ndv-limit-badge{width:46px;height:46px;border-radius:50%;background:#fff;border:4px solid #e02020;display:flex;align-items:center;justify-content:center}#ndv-limit-val{color:#111;font-weight:900}#ndv-heading-badge{position:absolute;right:62px;top:14px;z-index:900;width:34px;height:34px;border-radius:50%;background:#fff;color:#dc2626;display:flex;align-items:center;justify-content:center;font-weight:900;box-shadow:0 2px 8px #0004}#ndv-camera-badge{display:none;position:absolute;right:10px;bottom:66px;z-index:900;background:#dc2626e8;color:#fff;padding:7px 11px;border-radius:10px;font-size:12px;font-weight:800}
#ndv-follow-btn{position:absolute;right:10px;bottom:10px;z-index:1000;width:46px;height:46px;border:0;border-radius:50%;background:#0e1118eb;color:#fff;font-size:22px}#ndv-follow-btn.active{outline:3px solid #22c55e}#ndv-fullscreen-exit{display:none;position:absolute;right:10px;top:58px;z-index:1200;width:42px;height:42px;border:0;border-radius:50%;background:#0e1118dd;color:#fff;font-size:24px}#ndv-turn-card{display:none;position:absolute;left:10px;right:10px;top:10px;z-index:950;min-width:0;align-items:center;gap:12px;padding:10px 13px;border-radius:15px;background:#0e1118f2;color:#fff;box-shadow:0 4px 18px #0006}#ndv-turn-arrow{width:48px;height:48px;flex:0 0 48px;border-radius:13px;display:flex;align-items:center;justify-content:center;background:#22c55e;color:#fff;font-size:31px;font-weight:900;line-height:1}#ndv-turn-text{min-width:0}.ndv-turn-text strong,.ndv-turn-text span,.ndv-turn-text small{display:block}.ndv-turn-text strong{font-size:20px;line-height:1.05}.ndv-turn-text span{font-size:13px;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.ndv-turn-text small{font-size:10px;color:#aeb6c5;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#ndv-stats{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:5px;flex:0 0 auto}.ndv-stat{min-width:0;padding:8px 3px;text-align:center;border:1px solid var(--sda-hairline,rgba(255,255,255,.1));border-radius:11px;background:var(--sda-bg-elevated,#191e27);overflow:hidden}.ndv-stat span,.ndv-stat small{display:block;font-size:7px;color:var(--sda-text-muted,#8992a3)}.ndv-stat strong{display:block;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}#ndv-shortcuts,#ndv-set-favorites{display:flex;gap:7px;flex:0 0 auto}#ndv-shortcuts button{flex:1;padding:9px 4px;border:1px solid var(--sda-hairline,rgba(255,255,255,.1));border-radius:11px;background:var(--sda-bg-elevated,#191e27);color:inherit;font-size:11px;font-weight:700}#ndv-shortcuts button span{display:block}#ndv-set-favorites button{flex:1;padding:8px 6px;border:1px solid var(--sda-hairline,rgba(255,255,255,.1));border-radius:11px;background:var(--sda-bg-elevated,#191e27);color:var(--sda-text-muted,#aab1be);font-size:10px;font-weight:700}#ndv-summary{display:none;align-items:center;gap:10px;min-width:0;flex:0 0 auto;padding:9px 10px;border:1px solid var(--sda-hairline,rgba(255,255,255,.1));border-radius:13px;background:var(--sda-bg-elevated,#191e27)}.ndv-summary-main{display:flex;align-items:center;gap:8px;flex:1;min-width:0}.ndv-summary-main>div{min-width:0}.ndv-summary-main strong{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}.ndv-summary-main small,#ndv-summary>div:not(.ndv-summary-main) small{display:block;font-size:8px;color:#8992a3}#ndv-summary>div:not(.ndv-summary-main){flex:0 0 auto;text-align:right;min-width:58px}#ndv-summary>div:not(.ndv-summary-main) strong{font-size:12px;white-space:nowrap}#ndv-action-row{display:none;gap:7px;flex:0 0 auto}#ndv-start-btn{flex:1;padding:12px;border:0;border-radius:13px;background:#16a34a;color:#fff;font-size:14px;font-weight:900}#ndv-google-btn{padding:12px 12px;border:0;border-radius:13px;background:#1a73e8;color:#fff;font-size:13px;font-weight:800}#ndv-cancel-btn{padding:12px 14px;border:0;border-radius:13px;background:#ff5a5f22;color:#ff5a5f;font-weight:800}#ndv-msg{margin:0;text-align:center;font-size:10px;color:#8992a3}
#ndv-root.ndv-fullscreen{position:fixed;inset:0;z-index:99999;width:100vw!important;height:100dvh!important;padding:0!important;gap:0!important;background:#10141b}#ndv-root.ndv-fullscreen #ndv-search-row,#ndv-root.ndv-fullscreen #ndv-suggestions,#ndv-root.ndv-fullscreen #ndv-stats,#ndv-root.ndv-fullscreen #ndv-shortcuts,#ndv-root.ndv-fullscreen #ndv-set-favorites,#ndv-root.ndv-fullscreen #ndv-summary,#ndv-root.ndv-fullscreen #ndv-action-row,#ndv-root.ndv-fullscreen #ndv-msg{display:none!important}#ndv-root.ndv-fullscreen #ndv-map-wrap{border:0;border-radius:0}#ndv-root.ndv-fullscreen #ndv-fullscreen-exit{display:block}#ndv-root.ndv-fullscreen #ndv-turn-card{top:max(10px,env(safe-area-inset-top))}#ndv-root.ndv-fullscreen #ndv-top-info{top:max(10px,env(safe-area-inset-top));left:50px}
@media(orientation:landscape){#ndv-root:not(.ndv-fullscreen){display:grid;grid-template-columns:minmax(0,1fr) 230px;grid-auto-rows:min-content;align-content:start;column-gap:8px;row-gap:6px;padding:6px;overflow-y:auto}#ndv-root:not(.ndv-fullscreen)>*{grid-column:2;min-width:0}#ndv-root:not(.ndv-fullscreen)>#ndv-map-wrap{grid-column:1;grid-row:1/12;height:100%;min-height:0}#ndv-root:not(.ndv-fullscreen) #ndv-stats{grid-template-columns:repeat(3,minmax(0,1fr))}#ndv-root:not(.ndv-fullscreen) .ndv-stat{padding:5px 2px}#ndv-root:not(.ndv-fullscreen) #ndv-set-favorites{display:none}#ndv-root:not(.ndv-fullscreen) #ndv-search-box,.ndv-btn{height:38px}}
@media(max-width:380px){#ndv-turn-card{left:6px;right:6px}.ndv-turn-text strong{font-size:18px}.ndv-turn-text span{font-size:11px}#ndv-speed-card{width:56px;height:56px}}
`;document.head.appendChild(s)}

function initMap(lat,lon){if(S.map)return;const c=el('ndv-map');if(!c)return;S.map=L.map(c,{center:[lat,lon],zoom:17,zoomControl:true,attributionControl:true,preferCanvas:true});L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:20,attribution:'© OpenStreetMap'}).addTo(S.map);S.vehicleMarker=L.marker([lat,lon],{icon:vehicleIcon(0),zIndexOffset:1000}).addTo(S.map);S.map.on('dragstart',()=>{if(S.navigationActive){S.follow=false;el('ndv-follow-btn')?.classList.remove('active')}});S.map.on('click',async e=>{if(!S.pendingFavorite)return;const id=S.pendingFavorite,label=id==='home'?'Ev':'İş';S.pendingFavorite=null;S.follow=false;if(S.favoriteMarker)S.map.removeLayer(S.favoriteMarker);S.favoriteMarker=L.marker(e.latlng).addTo(S.map).bindPopup(`${label} olarak kaydedildi`).openPopup();try{await setFavoriteLocation({id,label,lat:e.latlng.lat,lon:e.latlng.lng});msg(`${label} konumu haritada seçtiğiniz noktaya kaydedildi.`)}catch{msg(`${label} konumu kaydedilemedi.`)}});[0,100,300,700].forEach(t=>setTimeout(()=>S.map?.invalidateSize(true),t));el('ndv-loading')?.classList.add('hidden');
  attachRotateGesture(c);
  patchDragging(S.map);
}

/**
 * Leaflet dragging'i devre dışı bırakıp kendi tek-parmak pan handler'ımızı
 * kurarız. Delta'yı haritanın mevcut açısına göre ters döndürünce parmak
 * hangi yönde giderse harita o yöne gider.
 */
function patchDragging(map){
  if(!map)return;
  // Leaflet'in kendi sürükleme sistemini kapat
  map.dragging.disable();

  const container=map.getContainer();
  let panStart=null; // {x,y} — tek parmak dokunma başlangıcı

  container.addEventListener('touchstart',e=>{
    // İki parmak: döndürme gesture'ı — pan'ı başlatma
    if(e.touches.length!==1){panStart=null;return;}
    panStart={x:e.touches[0].clientX, y:e.touches[0].clientY};
  },{passive:true});

  container.addEventListener('touchmove',e=>{
    if(e.touches.length!==1||!panStart)return;
    const cx=e.touches[0].clientX, cy=e.touches[0].clientY;
    let dx=cx-panStart.x, dy=cy-panStart.y;
    panStart={x:cx,y:cy};

    // Haritanın mevcut açısına göre delta'yı ters döndür
    const bearing=(S.manualBearing??S.heading??0)*Math.PI/180;
    const cos=Math.cos(bearing), sin=Math.sin(bearing);
    const rdx= dx*cos + dy*sin;
    const rdy=-dx*sin + dy*cos;

    // Leaflet koordinat sistemine çevir: piksel → coğrafi kaydırma
    map.panBy([-rdx,-rdy],{animate:false,noMoveStart:true});
  },{passive:true});

  container.addEventListener('touchend',()=>{panStart=null;},{passive:true});
  container.addEventListener('touchcancel',()=>{panStart=null;},{passive:true});
}

function attachRotateGesture(mapEl){
  // İki parmak arasındaki açıyı radyan cinsinden döndür
  function touchAngleRad(t){
    return Math.atan2(t[1].clientY-t[0].clientY, t[1].clientX-t[0].clientX);
  }
  // İki açı arasındaki en kısa farkı [-180,+180] aralığında döndür
  function angleDiffDeg(a,b){
    let d=((b-a)*180/Math.PI+540)%360-180;
    return d;
  }

  let prevAngleRad=null, rotating=false;

  mapEl.addEventListener('touchstart',e=>{
    if(e.touches.length===2){
      prevAngleRad=touchAngleRad(e.touches);
      rotating=true;
      e.preventDefault();
    } else {
      rotating=false; prevAngleRad=null;
    }
  },{passive:false});

  mapEl.addEventListener('touchmove',e=>{
    if(!rotating||e.touches.length!==2)return;
    e.preventDefault();
    const curAngleRad=touchAngleRad(e.touches);
    // Adım adım delta — 180° atlama sorunu olmaz
    const stepDeg=angleDiffDeg(prevAngleRad, curAngleRad);
    prevAngleRad=curAngleRad;
    // Hassasiyet: 1:1 oranı doğal, azaltmaya gerek yok
    S.manualBearing=((S.manualBearing??0)+stepDeg+360)%360;
    S.manualRotate=true;
    applyMapRotation(-S.manualBearing);
    set('ndv-heading-badge',`${Math.round(S.manualBearing)}°`);
  },{passive:false});

  mapEl.addEventListener('touchend',e=>{
    if(e.touches.length<2){rotating=false; prevAngleRad=null;}
  });
}

function applyMapRotation(deg){
  const mapEl=el('ndv-map');
  if(mapEl){mapEl.style.transform=`rotate(${deg}deg)`;mapEl.style.transformOrigin='50% 50%';}
}
function vehicleIcon(h){return L.divIcon({className:'',html:`<div style="width:0;height:0;border-left:10px solid transparent;border-right:10px solid transparent;border-bottom:28px solid #ff7a18;transform:rotate(${h}deg);filter:drop-shadow(0 2px 4px #0008)"></div>`,iconSize:[20,28],iconAnchor:[10,14]})}
function hav(a,b){const R=6371,dLat=(b.lat-a.lat)*Math.PI/180,dLon=(b.lon-a.lon)*Math.PI/180,la=a.lat*Math.PI/180,lb=b.lat*Math.PI/180,x=Math.sin(dLat/2)**2+Math.cos(la)*Math.cos(lb)*Math.sin(dLon/2)**2;return R*2*Math.atan2(Math.sqrt(x),Math.sqrt(1-x))}
function smoothHeading(next){
  let d=((next-S.heading+540)%360)-180;
  S.heading=(S.heading+d*.28+360)%360;
  return S.heading;
}

// Rota üzerinde mevcut konumdan bir sonraki noktaya bearing hesapla
function routeBearing(posLat,posLon){
  if(!S.routeCoords.length)return null;
  const idx=S.routeProgressIndex||0;
  // Birkaç nokta ilerisine bak (anlık titremeleri önler)
  const lookahead=Math.min(idx+8, S.routeCoords.length-1);
  const target=S.routeCoords[lookahead];
  if(!target)return null;
  const dLat=(target[0]-posLat)*Math.PI/180;
  const dLon=(target[1]-posLon)*Math.PI/180;
  const lat1=posLat*Math.PI/180, lat2=target[0]*Math.PI/180;
  const x=Math.sin(dLon)*Math.cos(lat2);
  const y=Math.cos(lat1)*Math.sin(lat2)-Math.sin(lat1)*Math.cos(lat2)*Math.cos(dLon);
  return(Math.atan2(x,y)*180/Math.PI+360)%360;
}
function nearestRoute(lat,lon){if(!S.routeCoords.length)return null;let best=S.routeProgressIndex||0,bestD=Infinity,start=Math.max(0,best-15),end=Math.min(S.routeCoords.length-1,best+100);for(let i=start;i<=end;i++){const c=S.routeCoords[i],d=hav({lat,lon},{lat:c[0],lon:c[1]});if(d<bestD){bestD=d;best=i}}S.routeProgressIndex=best;return {index:best,distance:bestD}}
function formatDist(km){return km<1?`${Math.max(0,Math.round(km*1000))} m`:`${km.toFixed(km<10?1:0)} km`}
function updateCamera(lat,lon,speed){if(!S.map||!S.navigationActive||!S.follow)return;const step=S.routeSteps[S.stepIndex];const d=step?.distanceToTurnKm??999;let z=d<.12?19:d<.3?18:d<.8?17:speed>80?15.5:16.5;z=Math.max(14.5,Math.min(19,z));if(Math.abs(z-(S.lastZoom??z))>.25||Date.now()-S.zoomAt>3500){S.map.setZoom(z,{animate:true});S.lastZoom=z;S.zoomAt=Date.now()}S.map.panTo([lat,lon],{animate:true,duration:.35});// Navigasyon aktifken araç yönüne göre döndür; elle döndürme devre dışı
  S.manualRotate=false;S.manualBearing=S.heading;
  const deg=-S.heading;
  applyMapRotation(deg);
  set('ndv-heading-badge',`${Math.round(S.heading)}°`)}
function resetMapBearing(){
  S.manualBearing=0;S.manualRotate=false;
  applyMapRotation(0);
  set('ndv-heading-badge','N');
}
function updateRouteProgress(pos){const n=nearestRoute(pos.latitude,pos.longitude);if(!n)return;const remain=Math.max(0,S.routeTotal-S.routeCum[n.index]);set('ndv-stat-dist',formatDist(remain));const kmh=Math.max(5,pos.speedKmh||0);const eta=new Date(Date.now()+remain/kmh*60*60*1000);set('ndv-stat-eta',`${String(eta.getHours()).padStart(2,'0')}:${String(eta.getMinutes()).padStart(2,'0')}`);for(let i=S.stepIndex;i<S.routeSteps.length;i++){const st=S.routeSteps[i],d=Math.max(0,S.routeCum[Math.min(n.index,S.routeCum.length-1)]),stepEnd=st.routeEndKm??d+st.distanceKm;if(stepEnd-d<.02){S.stepIndex=i+1;continue}st.distanceToTurnKm=Math.max(0,stepEnd-d);break}const st=S.routeSteps[S.stepIndex];if(st){set('ndv-turn-distance',formatDist(st.distanceToTurnKm??0));set('ndv-turn-instruction',st.instruction||'İlerleyin');set('ndv-turn-road',st.name||'');set('ndv-turn-arrow',turnArrow(st.maneuver));show('ndv-turn-card','flex')}else if(remain<.03)finishNavigation()}
function turnArrow(m){const s=String(m||'').toLowerCase();if(s.includes('left')||s.includes('sol'))return'↰';if(s.includes('right')||s.includes('sağ'))return'↱';if(s.includes('uturn')||s.includes('geri'))return'↶';if(s.includes('roundabout')||s.includes('dönel'))return'↻';return'↑'}
function speakNav(text){if(!text||Date.now()-S.ttsAt<6500)return;S.ttsAt=Date.now();import('../voice/tts.js').then(m=>m.speak?.(text)).catch(()=>{})}
function onPositionUpdate(pos){S.lastPos=pos;if(!S.map)initMap(pos.latitude,pos.longitude);const spd=Math.round(pos.speedKmh||0);set('ndv-speed-val',spd);set('ndv-stat-speed',spd);let h=Number(pos.headingDeg);
  if(!Number.isFinite(h)||(pos.speedKmh||0)<3) h=S.heading; // dur/yavaş: mevcut koru
  else {
    h=smoothHeading(h);
    // Navigasyon aktifse rota bearing'iyle blend et (GPS sinyal kaymasına karşı)
    if(S.navigationActive && S.routeCoords.length){
      const rb=routeBearing(pos.latitude,pos.longitude);
      if(rb!==null){
        // Hız arttıkça GPS heading'e güven artar, yavaşta rotaya güven
        const gpsWeight=Math.min(1,Math.max(0,((pos.speedKmh||0)-5)/40));
        const routeWeight=1-gpsWeight;
        // Açı ortalaması (wrap-around güvenli)
        const diff=((rb-h+540)%360)-180;
        h=(h+diff*routeWeight*0.4+360)%360;
        S.heading=h;
      }
    }
  }S.vehicleMarker?.setLatLng([pos.latitude,pos.longitude]);S.vehicleMarker?.setIcon(vehicleIcon(S.navigationActive?0:h));if(S.navigationActive){updateRouteProgress(pos);updateCamera(pos.latitude,pos.longitude,spd);const nr=nearestRoute(pos.latitude,pos.longitude);if(nr&&nr.distance>.06){if(!S.deviationSince)S.deviationSince=Date.now();if(Date.now()-S.deviationSince>2500&&!S.rerouteBusy)reroute()}else S.deviationSince=0}else if(S.follow&&!S.pendingFavorite){S.map?.panTo([pos.latitude,pos.longitude],{animate:true,duration:.35});if(!S.manualRotate)applyMapRotation(0);}getSpeedLimit(pos.latitude,pos.longitude);checkCameras()}
async function getSpeedLimit(lat,lon){
  if(Date.now()-(S.speedLimitAt||0)<15000)return;
  S.speedLimitAt=Date.now();
  try{
    // 8 saniyelik timeout — Overpass yavaşsa bekleme
    const timer=new Promise((_,rej)=>setTimeout(()=>rej(new Error('timeout')),8000));
    S.speedLimit=await Promise.race([getSpeedLimitNear(lat,lon),timer]);
    const v=S.speedLimit!=null?String(S.speedLimit):'--';
    set('ndv-limit-val',v);set('ndv-stat-limit',v);
  }catch(e){
    // Timeout veya hata: mevcut limiti koru, sadece log
    if(e?.message!=='timeout')S.speedLimit=null;
  }
}
function checkCameras(){show('ndv-camera-badge',getCachedCameras().length?'block':'none')}
function buildRouteData(best){S.routeCoords=best.coordinates||[];S.routeCum=[];let total=0;S.routeCum.push(0);for(let i=1;i<S.routeCoords.length;i++){total+=hav({lat:S.routeCoords[i-1][0],lon:S.routeCoords[i-1][1]},{lat:S.routeCoords[i][0],lon:S.routeCoords[i][1]});S.routeCum.push(total)}S.routeTotal=best.distanceKm??total;S.routeProgressIndex=0;S.stepIndex=0;S.deviationSince=0;S.routeSteps=(best.steps||[]).map(st=>({...st,distanceKm:Number(st.distanceKm)||0}));let c=0;S.routeSteps.forEach(st=>{c+=st.distanceKm;st.routeEndKm=c;st.distanceToTurnKm=c})}
async function routeTo(dest){const from=S.lastPos||getLastPosition();if(!from){msg('Konum henüz alınamadı.');return}S.pendingFavorite=null;msg('Rota hesaplanıyor…');try{const routes=await getDrivingRoute({lat:from.latitude,lon:from.longitude},{lat:dest.lat,lon:dest.lon},{destinationLabel:dest.label});if(!routes?.length){msg('Rota bulunamadı.');return}const best=routes[0];S.routeLine&&S.map?.removeLayer(S.routeLine);S.destMarker&&S.map?.removeLayer(S.destMarker);S.routeLine=L.polyline(best.coordinates,{color:'#2388ff',weight:6,opacity:.9}).addTo(S.map);S.destMarker=L.marker([dest.lat,dest.lon]).addTo(S.map);S.dest=dest;buildRouteData(best);set('ndv-sum-label',dest.label);set('ndv-sum-dist',formatDist(best.distanceKm));set('ndv-sum-dur',`~${Math.round(best.durationMinutes)} dk`);show('ndv-summary','flex');show('ndv-action-row','flex');show('ndv-shortcuts','none');show('ndv-set-favorites','none');S.map.fitBounds(S.routeLine.getBounds(),{padding:[50,50]});msg(`${dest.label} · ${formatDist(best.distanceKm)}`)}catch(e){msg(`Rota hatası: ${e?.message||'bilinmeyen hata'}`)}}
async function reroute(){if(!S.dest||S.rerouteBusy)return;S.rerouteBusy=true;msg('Rotadan çıktınız. Yeni rota hesaplanıyor…');try{await routeTo(S.dest);if(S.navigationActive)enterFullscreen()}finally{S.rerouteBusy=false}}
function startNavigation(){if(!S.dest)return;S.navigationActive=true;S.follow=true;S.pendingFavorite=null;S.routeProgressIndex=0;S.stepIndex=0;S.deviationSince=0;el('ndv-follow-btn')?.classList.add('active');enterFullscreen();S.map?.invalidateSize(true);if(S.lastPos)updateCamera(S.lastPos.latitude,S.lastPos.longitude,S.lastPos.speedKmh||0);msg('Navigasyon başladı. İyi yolculuklar!');const st=S.routeSteps[0];if(st)speakNav(`Navigasyon başladı. ${st.instruction||'İlerleyin'}.`)}
function finishNavigation(){S.navigationActive=false;S.follow=false;S.deviationSince=0;show('ndv-turn-card','none');exitFullscreen();resetMapBearing();msg('Hedefinize ulaştınız.');speakNav('Hedefinize ulaştınız.');if(S.dest)alert(`Hedefinize ulaştınız\n${S.dest.label}`)}
function cancelRoute(){S.navigationActive=false;S.follow=true;S.pendingFavorite=null;S.routeLine&&S.map?.removeLayer(S.routeLine);S.destMarker&&S.map?.removeLayer(S.destMarker);S.routeLine=null;S.destMarker=null;S.dest=null;S.routeCoords=[];S.routeSteps=[];S.routeCum=[];S.routeTotal=0;S.routeProgressIndex=0;S.stepIndex=0;S.deviationSince=0;S.rerouteBusy=false;S.lastZoom=null;exitFullscreen();resetMapBearing();show('ndv-summary','none');show('ndv-action-row','none');show('ndv-shortcuts','flex');show('ndv-set-favorites','flex');show('ndv-turn-card','none');const input=el('ndv-input');if(input)input.value='';set('ndv-stat-dist','--');set('ndv-stat-eta','--');el('ndv-follow-btn')?.classList.add('active');msg('Rota iptal edildi.')}
function enterFullscreen(){
  const root=el('ndv-root');if(!root)return;
  root.classList.add('ndv-fullscreen');
  S.fullscreen=true;
  // Birden fazla invalidateSize: CSS geçişi + fullscreen layout yerleşimi için
  [50,150,350,600].forEach(t=>setTimeout(()=>{
    try{S.map?.invalidateSize(true)}catch{}
  },t));
  // requestFullscreen opsiyonel — reddetse de harita çalışmalı
  try{document.documentElement.requestFullscreen?.().catch(()=>{})}catch{}
}
function exitFullscreen(){el('ndv-root')?.classList.remove('ndv-fullscreen');S.fullscreen=false;try{if(document.fullscreenElement)document.exitFullscreen?.().catch(()=>{})}catch{}setTimeout(()=>S.map?.invalidateSize(true),80)}
async function search(q){const seq=++S.searchSeq;if(!q||q.length<2){show('ndv-suggestions','none');return}clearTimeout(S.searchTimer);S.searchTimer=setTimeout(async()=>{try{const r=await searchAddress(q,5);if(seq!==S.searchSeq)return;const box=el('ndv-suggestions');if(!box)return;if(!r.length){show('ndv-suggestions','none');return}box.innerHTML=r.map((x,i)=>`<button data-i="${i}">${String(x.label||'').split(',').slice(0,3).join(', ')}</button>`).join('');show('ndv-suggestions','block');box.querySelectorAll('button').forEach(b=>b.onclick=async()=>{const x=r[Number(b.dataset.i)];el('ndv-input').value=x.label||'';show('ndv-suggestions','none');await routeTo({lat:x.lat,lon:x.lon,label:String(x.label||'').split(',').slice(0,3).join(', ')})})}catch{}} ,350)}
async function favorite(id){try{const f=getFavoriteLocation(id);if(f)await routeTo({lat:f.lat,lon:f.lon??f.lng,label:f.label??(id==='home'?'Ev':'İş')});else msg(`${id==='home'?'Ev':'İş'} konumu ayarlanmadı.`)}catch{msg('Favori konuma gidilemedi.')}}
function startFavoritePicker(id){if(!S.map){msg('Harita henüz hazır değil.');return}const label=id==='home'?'Ev':'İş';S.pendingFavorite=id;S.follow=false;el('ndv-follow-btn')?.classList.remove('active');msg(`${label} için haritada kaydetmek istediğiniz noktaya dokunun.`)}

export async function initNavigationDriveView(){injectCss();const view=ensureLayout();if(!view)return;S.posOff?.();S.posOff=onPosition(onPositionUpdate);S.liveOff?.();S.liveOff=onLiveDataChange(()=>{const maf=getLivePidValue('10'),spd=getLivePidValue('0D');if(maf){const l=estimateLitersPerHour(maf.value),v=spd?.value??S.lastPos?.speedKmh??0,c=estimateLitersPer100Km(l,v);set('ndv-stat-cons',c==null?l.toFixed(1):c.toFixed(1))}});S.viewOff?.();S.viewOff=onViewChange(v=>{if(v==='navigation-drive')requestAnimationFrame(()=>S.map?.invalidateSize(true))});const last=getLastPosition();if(last){initMap(last.latitude,last.longitude);onPositionUpdate(last)}else setTimeout(()=>{if(!S.map){initMap(39,35);msg('GPS konumu bekleniyor…')}},2000);
el('ndv-input')?.addEventListener('input',e=>search(e.target.value.trim()));el('ndv-search-btn')?.addEventListener('click',()=>{const q=el('ndv-input')?.value.trim();if(q)search(q)});el('ndv-input')?.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();const q=e.target.value.trim();if(q)search(q)}});el('ndv-clear-search')?.addEventListener('click',()=>{el('ndv-input').value='';S.searchSeq++;show('ndv-suggestions','none')});el('ndv-follow-btn')?.addEventListener('click',()=>{S.pendingFavorite=null;S.follow=true;S.manualRotate=false;el('ndv-follow-btn').classList.add('active');if(S.lastPos)S.map?.setView([S.lastPos.latitude,S.lastPos.longitude],18,{animate:true});if(!S.navigationActive)resetMapBearing();});el('ndv-start-btn')?.addEventListener('click',startNavigation);el('ndv-google-btn')?.addEventListener('click',async()=>{if(!S.dest)return;const ok=await openGoogleMapsNavigation(S.dest.lat,S.dest.lon);if(!ok)msg('Google Haritalar açılamadı.')});el('ndv-cancel-btn')?.addEventListener('click',cancelRoute);el('ndv-fullscreen-exit')?.addEventListener('click',exitFullscreen);view.querySelectorAll('#ndv-shortcuts [data-dest]').forEach(b=>b.addEventListener('click',()=>b.dataset.dest==='locate'?el('ndv-follow-btn')?.click():favorite(b.dataset.dest)));view.querySelectorAll('#ndv-set-favorites [data-set-favorite]').forEach(b=>b.addEventListener('click',()=>startFavoritePicker(b.dataset.setFavorite)));S.camOff?.();S.camOff=onCamerasUpdate(()=>checkCameras());if(S.docClick)document.removeEventListener('click',S.docClick);S.docClick=e=>{if(!e.target.closest('#ndv-suggestions')&&!e.target.closest('#ndv-search-box'))show('ndv-suggestions','none')};document.addEventListener('click',S.docClick,{passive:true});if(S.resizeHandler)window.removeEventListener('resize',S.resizeHandler);S.resizeHandler=()=>S.map?.invalidateSize(true);window.addEventListener('resize',S.resizeHandler);el('ndv-follow-btn')?.classList.add('active')}
export function destroyNavigationDriveView(){S.posOff?.();S.liveOff?.();S.viewOff?.();S.camOff?.();if(S.docClick)document.removeEventListener('click',S.docClick);if(S.resizeHandler)window.removeEventListener('resize',S.resizeHandler);S.docClick=null;S.resizeHandler=null;clearTimeout(S.searchTimer);S.map?.remove();S.map=null;S.vehicleMarker=null;S.routeLine=null;S.destMarker=null;S.favoriteMarker=null;S.cameraMarkers=[];S.navigationActive=false;S.fullscreen=false;S.dest=null;S.pendingFavorite=null;S.routeCoords=[];S.routeSteps=[];S.routeCum=[];S.routeTotal=0;S.routeProgressIndex=0;S.stepIndex=0;S.deviationSince=0;resetMapBearing();exitFullscreen()}
