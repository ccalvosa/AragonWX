/* ==========================================================
   Estaciones de Aragón — mapa en directo
   HTML/CSS/JS sin frameworks + Leaflet (+ Plotly bajo demanda).
   Los datos vienen de la rama «data» del repositorio (los publica
   cada 10 minutos el workflow update-data) y el histórico diario
   de history/AAAA-MM.json en main.
   ========================================================== */
"use strict";

const REPO = "ccalvosa/AragonWX";
const QS = new URLSearchParams(location.search);
const LOCAL = QS.get("data") === "local" || ["localhost", "127.0.0.1", ""].includes(location.hostname);
const DATA_URL = LOCAL ? "out/" : `https://raw.githubusercontent.com/${REPO}/data/`;
const HIST_URL = LOCAL ? "history/" : `https://raw.githubusercontent.com/${REPO}/main/history/`;
const REFRESH_MS = 5 * 60 * 1000;
const PLOTLY_SRC = "https://cdn.plot.ly/plotly-2.32.0.min.js";

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (v, d = 1) => (v == null || Number.isNaN(v) ? "–" : Number(v).toLocaleString("es-ES", { minimumFractionDigits: d, maximumFractionDigits: d }));
const norm = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

/* ---------------------------------------------------------- estado */
const PREF_KEY = "aragonwx-prefs";
const S = {
  mode: "now", v: "ta", hv: "x_max", flt: {}, official: false, doubtful: false, cluster: true,
  netsOff: new Set(), base: "auto", layers: { prov: true, avisos: true }, sat: "geo",
  sel: null, side: null, anim: null, ftab: "obs", wide: false, onlyAr: true, avisosAr: false, interpHide: false, rtab: "day",
  hidden: new Set(),   // estaciones ocultadas con Supr (solo hasta recargar la página)
};
try {
  const p = JSON.parse(localStorage.getItem(PREF_KEY) || "{}");
  for (const k of ["v", "hv", "official", "doubtful", "cluster", "base", "sat", "ftab", "wide", "onlyAr", "avisosAr", "interpHide", "rtab", "ctlHidden", "folds", "compare", "novar"]) if (p[k] != null) S[k] = p[k];
  if (p.netsOff) S.netsOff = new Set(p.netsOff);
  if (p.layers) S.layers = { ...S.layers, ...p.layers, radar: false, sat: false, li: false, interp: false, arome: false };
} catch {}
if (!VARS[S.v]) S.v = "ta";
/* Comparar: el segundo mapa es esta misma web en un iframe con ?pane=2&mode=…&v=…&hv=…&ar=…&c=lat,lon,zoom.
   Arranca como copia del primero, con el panel plegado, y no toca las preferencias guardadas. */
const PANE = new URLSearchParams(location.search);
const EMBED = PANE.get("pane") === "2";
if (EMBED) {
  if (VARS[PANE.get("v")]) S.v = PANE.get("v");
  if (HVARS[PANE.get("hv")]) S.hv = PANE.get("hv");
  if (PANE.has("ar")) S.onlyAr = PANE.get("ar") === "1";
  S.ctlHidden = true;
  document.body.classList.add("embed", "compare");
}
function savePrefs() {
  if (EMBED) return;
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify({
      v: S.v, hv: S.hv, official: S.official, doubtful: S.doubtful, cluster: S.cluster,
      netsOff: [...S.netsOff], base: S.base, ftab: S.ftab, wide: S.wide, onlyAr: S.onlyAr, avisosAr: S.avisosAr, interpHide: S.interpHide, rtab: S.rtab, ctlHidden: S.ctlHidden, folds: S.folds || {}, compare: !!S.compare, novar: !!S.novar, layers: { prov: S.layers.prov, cams: S.layers.cams, manual: S.layers.manual, cynp: S.layers.cynp, refugios: S.layers.refugios, avisos: S.layers.avisos }, sat: S.sat,
    }));
  } catch {}
}

/* INTERP_ONLY: estaciones de redes con datos que no se enseñan (SOURCES[…].hidden, p. ej. Clima y Nieve Pirineos).
   No están en STATIONS ni en BYID (ni marcadores, ni fichas, ni búsqueda, ni listas): solo entran en el krigeado. */
let INTERP_ONLY = [];
let NOW = null, STATIONS = [], BYID = new Map(), HYDRO = null, OBS10 = null, CAMS = null, RINGS = null, PROV = null;
let INTERP = null;   // último krigeado dibujado {mod, pts, es, def} (para exportarlo)
// contorno de España (IGN, sin Ceuta, Melilla ni Gibraltar) en dos piezas: {pen: península y Baleares, ic: Canarias}
let ES_RINGS = null, ES_RINGS_P = null;
function loadSpain() {
  return ES_RINGS_P ||= getJSON("assets/espana.geojson?v=2", { cache: "default" }).then(g => {
    ES_RINGS = { pen: [], ic: [] };
    for (const f of g.features) for (const poly of f.geometry.coordinates) ES_RINGS[poly[0][0][1] < 30 ? "ic" : "pen"].push(poly[0]);
    return ES_RINGS;
  }).catch(e => { ES_RINGS_P = null; throw e; });
}
// límites provinciales de toda España (líneas), para la capa del mapa y la imagen exportada
let PROV_ES = null, PROV_ES_P = null, provEsLayer = null;
function loadProvEs() {
  return PROV_ES_P ||= getJSON("assets/provincias_es.geojson?v=1", { cache: "default" }).then(g => (PROV_ES = g))
    .catch(e => { PROV_ES_P = null; throw e; });
}
/* límites con un halo de contraste debajo (claro en tema claro, oscuro en tema oscuro) para que se vean
   sobre el mapa base, la interpolación, el radar o el satélite; se recolorean al cambiar de tema */
function provGeo(g, w) {
  const halo = L.geoJSON(g, { pane: "prov", interactive: false, style: () => ({ color: cssVar("--prov-halo") || "#fff", weight: w + 2.6, fill: false, opacity: 0.75 }) });
  const line = L.geoJSON(g, { pane: "prov", interactive: false, style: () => ({ color: cssVar("--prov") || "#333", weight: w, fill: false, opacity: 0.95 }) });
  const grp = L.layerGroup([halo, line]);
  grp.restyle = () => { halo.resetStyle(); line.resetStyle(); };
  return grp;
}
matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => setTimeout(() => { provLayer?.restyle(); provEsLayer?.restyle(); }, 50));
new MutationObserver(() => { provLayer?.restyle(); provEsLayer?.restyle(); }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
/* capa de límites provinciales: los de Aragón en «Aragón» y los de toda España en «España» */
function syncProv() {
  provLayer && map.removeLayer(provLayer);
  provEsLayer && map.removeLayer(provEsLayer);
  if (!S.layers.prov) return;
  if (S.onlyAr) { provLayer?.addTo(map); return; }
  loadProvEs().then(g => {
    if (!S.layers.prov || S.onlyAr) return;
    provEsLayer ||= provGeo(g, 1.2);
    provLayer && map.removeLayer(provLayer);
    provEsLayer.addTo(map);
  }).catch(e => { console.warn("provincias de España", e); provLayer?.addTo(map); });
}
let HIST = { months: new Map(), result: null };
let OBS10_TS = 0, OBS10_P = null;
async function ensureObs10() {
  if (OBS10 && Date.now() - OBS10_TS < 9 * 60e3) return OBS10;
  OBS10_P ||= getJSON(DATA_URL + "obs10.json" + bust()).then(d => { OBS10 = d; OBS10_TS = Date.now(); return d; })
    .catch(e => { console.warn(e); return OBS10; }).finally(() => { OBS10_P = null; });
  return OBS10_P;
}

/* ---------------------------------------------------------- tema */
function isDark() {
  const t = document.documentElement.dataset.theme;
  if (t) return t === "dark";
  return matchMedia("(prefers-color-scheme: dark)").matches;
}
const cssVar = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();

$("#theme-toggle").addEventListener("click", () => {
  const next = isDark() ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("theme", next); } catch {}
  onTheme();
  sendPeer({ t: "theme", v: next });
});
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", onTheme);
function onTheme() { setBase(S.base); if (S.side === "station" && S.sel) openStation(S.sel, false); }

/* ---------------------------------------------------------- mapa */
const map = L.map("map", { zoomControl: false, minZoom: 5, maxZoom: 17, zoomSnap: 0.25, worldCopyJump: false })
  .setView([41.45, -0.85], 8);
L.control.zoom({ position: "bottomright" }).addTo(map);
L.control.scale({ position: "bottomright", imperial: false }).addTo(map);
for (const [name, z] of [["sat", 300], ["interp", 350], ["radar", 420], ["labels", 450], ["prov", 460]]) {
  map.createPane(name);
  map.getPane(name).style.zIndex = z;
  map.getPane(name).style.pointerEvents = "none";
}

const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/";
const ATTR_E = 'Mapas &copy; <a href="https://www.esri.com">Esri</a>, HERE, Garmin, &copy; OpenStreetMap';
const esri = (svc, o = {}) => L.tileLayer(ESRI + svc + "/MapServer/tile/{z}/{y}/{x}", { maxNativeZoom: 16, maxZoom: 17, ...o });
const BASES = {
  light: () => [esri("Canvas/World_Light_Gray_Base", { attribution: ATTR_E }),
                esri("Elevation/World_Hillshade", { opacity: 0.18, maxNativeZoom: 15 }),
                esri("Canvas/World_Light_Gray_Reference", { pane: "labels" })],
  dark: () => [esri("Canvas/World_Dark_Gray_Base", { attribution: ATTR_E }),
               esri("Elevation/World_Hillshade", { opacity: 0.12, maxNativeZoom: 15, className: "hs-dark" }),
               esri("Canvas/World_Dark_Gray_Reference", { pane: "labels" })],
  sat: () => [esri("World_Imagery", { attribution: "Esri, Maxar, Earthstar Geographics", maxNativeZoom: 17 }),
              esri("Reference/World_Boundaries_and_Places", { pane: "labels" })],
  topo: () => [esri("World_Topo_Map", { attribution: ATTR_E })],
};
let baseLayers = [];
function setBase(b) {
  S.base = b;
  const kind = b === "auto" ? (isDark() ? "dark" : "light") : b;
  baseLayers.forEach(l => map.removeLayer(l));
  baseLayers = BASES[kind]();
  baseLayers.forEach(l => l.addTo(map));
  document.body.dataset.base = kind;
  $$("#base-seg button").forEach(x => x.classList.toggle("on", x.dataset.base === b));
}

/* ---------------------------------------------------------- utilidades de datos */
async function getJSON(url, { cache = "no-cache" } = {}) {
  const r = await fetch(url, { cache });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}
const bust = () => `?t=${Math.floor(Date.now() / 60000)}`;

function ago(ts) {
  if (!ts) return "";
  const m = Math.round((Date.now() / 1000 - ts) / 60);
  if (m < 1) return "ahora mismo";
  if (m < 60) return `hace ${m} min`;
  const h = Math.floor(m / 60);
  return h < 24 ? `hace ${h} h ${m % 60 ? (m % 60) + " min" : ""}` : `hace ${Math.floor(h / 24)} d`;
}
const hhmm = ts => new Date(ts * 1000).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
const ddmm = d => new Date(d + "T12:00:00").toLocaleDateString("es-ES", { day: "numeric", month: "short" });

function toast(msg, ms = 3500) {
  const t = $("#toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms);
}

/* ---------------------------------------------------------- carga */
async function loadNow(first) {
  try {
    const doc = await getJSON(DATA_URL + "now.json" + bust());
    NOW = doc;
    const all = doc.rows.map(r => Object.fromEntries(doc.cols.map((c, i) => [c, r[i]])));
    for (const s of all) { s.base = s.name; s.name = stationLabel(s); }   // «Nombre (RED, 1234 m)»
    DUP = new Map();   // estaciones repetidas en varias redes: id -> [grupo, puesto] (dupes.py)
    (doc.dup || []).forEach((g, gi) => g.forEach((id, r) => DUP.set(id, [gi, r, g])));
    STATIONS = all.filter(s => !SOURCES[s.src]?.hidden);
    INTERP_ONLY = all.filter(s => SOURCES[s.src]?.hidden);
    BYID = new Map(STATIONS.map(s => [s.id, s]));
    applyRainRaw();
    applyNormals();
    $("#updated").innerHTML = `<span class="lp-long">Datos de las </span>${hhmm(doc.ts)}`;
    $("#live-pill").classList.toggle("stale", Date.now() / 1000 - doc.ts > 40 * 60);
    $("#live-pill").title = `Generado ${new Date(doc.ts * 1000).toLocaleString("es-ES")} (${ago(doc.ts)})`;
    renderStats();
    buildNets();   // recuentos al día en cada recarga
  } catch (e) {
    console.error(e);
    toast("No se han podido cargar los datos. Se reintentará en unos minutos.");
  }
  try { HYDRO = await getJSON(DATA_URL + "hydro.json" + bust()); } catch (e) { console.warn(e); }
  OBS10_TS = 0;   // la serie de 24 h de AEMET (toda España, ~1 MB) se pide solo cuando hace falta
  render();
  if (typeof Avisos !== "undefined") Avisos.refresh();
  if (typeof Rarity !== "undefined") Rarity.pill();
  if (S.side === "station" && S.sel) openStation(S.sel, false);
  if (S.side === "rank") openRanking();
}

/* ---------- normales diarias de AEMET (assets/normals.json, scripts/make_normals.py) */
let NORMALS = null;
function normalAt(c, doy) {
  let v = c[0];
  for (let k = 1; k <= 3; k++) { const w = 2 * Math.PI * k * doy / 365.25; v += c[2 * k - 1] * Math.cos(w) + c[2 * k] * Math.sin(w); }
  return Math.round(v * 10) / 10;
}
/* máxima y mínima normales de hoy y anomalías (xa, na) en las estaciones de AEMET que tienen normal */
function applyNormals() {
  if (!STATIONS || !NOW) return;
  // no oficiales: normal de hoy calculada por el bucle (normales de AEMET interpoladas con el relieve y,
  // si la estación tiene histórico suficiente, corregidas con él; xq/nq: «c» corregida, «i» solo interpolada)
  for (const s of STATIONS) {
    if (s.src === "AEMET") continue;
    s.xa = s.xn != null && s.tx != null ? Math.round((s.tx - s.xn) * 10) / 10 : null;
    s.na = s.nn != null && s.tn != null ? Math.round((s.tn - s.nn) * 10) / 10 : null;
  }
  if (!NORMALS) return;
  const day = NOW.day || new Date().toISOString().slice(0, 10);
  const doy = Math.round((Date.parse(day) - Date.parse(day.slice(0, 4) + "-01-01")) / 864e5);
  for (const s of STATIONS) {
    const n = s.src === "AEMET" && NORMALS.stations[s.id];
    if (!n) continue;
    if (n.x) { s.xn = normalAt(n.x, doy); s.xnp = n.xp; s.xa = s.tx != null ? Math.round((s.tx - s.xn) * 10) / 10 : null; }
    if (n.n) { s.nn = normalAt(n.n, doy); s.nnp = n.np; s.na = s.tn != null ? Math.round((s.tn - s.nn) * 10) / 10 : null; }
  }
}
/* «0,6° más de lo normal (11,0)»; la normal es la de AEMET o, en el resto de redes, una estimada («≈») con su explicación */
function normTxt(s, k) {
  const v = s[k + "n"], a = s[k + "a"];
  const say = (n, why) => {
    const ref = why ? `<span title="${why}">${n}</span>` : n;
    if (a == null) return `lo normal: ${ref}`;
    return a === 0 ? `<b>igual</b> que lo normal (${ref})` : `<b>${fmt(Math.abs(a))}° ${a > 0 ? "más" : "menos"}</b> de lo normal (${ref})`;
  };
  if (s.src === "AEMET") return say(fmt(v), "");
  const q = s[k + "q"], why = q === "c"
    ? "Normal estimada: normales de AEMET interpoladas con el relieve y corregidas con el histórico de esta estación (su desfase habitual)"
    : "Normal estimada solo con las normales de AEMET interpoladas con el relieve (sin histórico suficiente para corregirla): menos fiable, error típico de 1 °C y más en valles con inversión";
  return say(`≈ ${fmt(Math.round(v * 10) / 10 + 0)}${q === "c" ? "" : ", poco fiable"}`, why);
}
const signed = (v, d = 1) => (v == null ? "–" : (v > 0 ? "+" : v < 0 ? "−" : "") + fmt(Math.abs(v), d));

async function loadStatic() {
  getJSON("assets/normals.json", { cache: "default" }).then(d => { NORMALS = d; applyNormals(); render(); if (typeof Rarity !== "undefined") Rarity.pill(); }).catch(e => console.warn("normales", e));
  PROV = await getJSON("assets/provincias.geojson", { cache: "default" });
  RINGS = [];
  for (const f of PROV.features) {
    const g = f.geometry;
    for (const poly of (g.type === "MultiPolygon" ? g.coordinates : [g.coordinates])) RINGS.push(poly[0]);
  }
  if (NOW) { buildNets(); renderStats(); }   // con el polígono ya se sabe qué estaciones son de Aragón
  provLayer = provGeo(PROV, 1.5);
  syncProv();
}
let provLayer = null;

/* ---------------------------------------------------------- controles */
function buildControls() {
  // variables agrupadas
  const groups = {};
  for (const [k, v] of Object.entries(VARS)) (groups[v.group] ||= []).push([k, v]);
  $("#var-groups").innerHTML = Object.entries(groups).map(([g, items]) => `
    <div class="var-group"><span class="var-g">${g}</span>
      <div class="chips-row">${items.map(([k, v]) => `<button class="chip var-chip" data-v="${k}" title="${esc(v.label)}">${v.short}</button>`).join("")}</div>
    </div>`).join("") + `<div class="var-group"><span class="var-g">Mapa limpio</span><div class="chips-row">
      <button class="chip var-chip" data-v="none" title="Sin estaciones ni interpolación: para ver bien los avisos, el radar, el satélite o el modelo">Ninguna variable</button></div></div>`
      + `<button class="link-btn small anim-btn" id="anim-btn" hidden>▶ Animar las últimas 24 h de AEMET</button>`;
  $("#var-groups").addEventListener("click", e => {
    const b = e.target.closest(".var-chip");
    if (b) setVar(b.dataset.v);
  });
  $("#anim-btn").addEventListener("click", () => (S.anim === "obs10" ? stopTimebar() : startObs10Anim()));

  $$("#mode-seg button").forEach(b => b.addEventListener("click", () => setMode(b.dataset.mode)));
  // filtro por valor: mínimo y/o máximo que pone el usuario, uno por variable (no se guarda entre visitas)
  let fltT = 0;
  const readFlt = () => {
    const p = id => { const t = $(id).value.trim().replace(",", ".").replace("−", "-"); return t === "" || !Number.isFinite(+t) ? null : +t; };
    const lo = p("#flt-min"), hi = p("#flt-max"), k = fltKey();
    if (lo == null && hi == null) delete S.flt[k]; else S.flt[k] = [lo, hi];
    $("#flt-clear").hidden = !S.flt[k];
    clearTimeout(fltT);
    fltT = setTimeout(() => { render(); if (S.side === "rank") openRanking(); }, 250);
  };
  $("#flt-min").addEventListener("input", readFlt);
  $("#flt-max").addEventListener("input", readFlt);
  $("#flt-clear").addEventListener("click", () => { $("#flt-min").value = $("#flt-max").value = ""; readFlt(); });
  $("#only-official").checked = S.official;
  $("#only-official").addEventListener("change", e => { S.official = e.target.checked; savePrefs(); render(); });
  $("#show-doubtful").checked = S.doubtful;
  $("#show-doubtful").addEventListener("change", e => { S.doubtful = e.target.checked; savePrefs(); render(); });
  $("#interp-hide").checked = S.interpHide;
  $("#interp-hide").addEventListener("change", e => setInterpHide(e.target.checked));
  $("#avisos-ar").checked = S.avisosAr;
  $("#avisos-ar").addEventListener("change", e => { S.avisosAr = e.target.checked; savePrefs(); if (typeof Avisos !== "undefined") Avisos.draw(); });
  // Aragón / España: fuera de «Aragón» se ven también las estaciones, los avisos y el krigeado del resto de España
  const syncRegion = () => {
    $$("#region-seg button, #pb-region button").forEach(b => { const on = (b.dataset.r === "ar") === S.onlyAr; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); });
    $("#avisos-ar").disabled = S.onlyAr;
    $("#avisos-ar").closest("label").classList.toggle("off", S.onlyAr);
  };
  syncRegion();
  $$("#region-seg button, #pb-region button").forEach(b => b.addEventListener("click", () => {
    const only = b.dataset.r === "ar";
    if (only === S.onlyAr) return;
    S.onlyAr = only;
    syncRegion(); savePrefs(); render(); syncProv(); buildNets(); renderStats();
    if (typeof Avisos !== "undefined") Avisos.draw();
    if (typeof Rarity !== "undefined") Rarity.pill();
    if (typeof Arome !== "undefined") Arome.redraw();   // AROME: solo Aragón en la vista «Aragón»
    map.flyToBounds(ZONES[only ? "Aragón" : "España (AEMET)"], { duration: 0.8 });
  }));
  $("#cluster").checked = S.cluster;
  $("#cluster").addEventListener("change", e => { S.cluster = e.target.checked; savePrefs(); render(); });
  $("#nets-all").addEventListener("click", () => {
    S.netsOff = S.netsOff.size ? new Set() : new Set(Object.keys(SOURCES).filter(k => k !== "AEMET" && k !== "SAIH"));
    savePrefs(); buildNets(); render();
  });

  for (const [id, key] of [["lyr-interp", "interp"], ["lyr-radar", "radar"], ["lyr-sat", "sat"], ["lyr-li", "li"], ["lyr-arome", "arome"], ["lyr-avisos", "avisos"],
                           ["lyr-cams", "cams"], ["lyr-manual", "manual"], ["lyr-cynp", "cynp"], ["lyr-refugios", "refugios"], ["lyr-prov", "prov"]]) {
    const el = $("#" + id);
    el.checked = !!S.layers[key];
    el.addEventListener("change", () => { S.layers[key] = el.checked; savePrefs(); toggleLayer(key); });
  }
  initToolMenus();
  $$("#base-seg button").forEach(b => b.addEventListener("click", () => { setBase(b.dataset.base); savePrefs(); }));

  // histórico
  const today = new Date(), iso = d => d.toISOString().slice(0, 10);
  const y = new Date(today); y.setDate(y.getDate() - 1);
  $("#h-start").value = iso(new Date(today.getFullYear(), today.getMonth(), 1));
  $("#h-end").value = iso(y);
  $("#h-var").value = S.hv;
  $("#h-var").addEventListener("change", e => { S.hv = e.target.value; savePrefs(); updateFilterOptions(); runHistory(); });
  for (const id of ["h-start", "h-end", "h-incomplete"]) $("#" + id).addEventListener("change", runHistory);
  $("#h-quick").addEventListener("click", e => {
    const q = e.target.dataset.q; if (!q) return;
    const t = new Date(), yd = new Date(t); yd.setDate(t.getDate() - 1);
    let a = yd, b = yd;
    if (q === "7") { a = new Date(yd); a.setDate(yd.getDate() - 6); }
    if (q === "month") a = new Date(t.getFullYear(), t.getMonth(), 1);
    if (q === "prevmonth") { a = new Date(t.getFullYear(), t.getMonth() - 1, 1); b = new Date(t.getFullYear(), t.getMonth(), 0); }
    if (q === "year") a = new Date(t.getFullYear(), 0, 1);
    if (q === "lastyear") { a = new Date(t.getFullYear() - 1, 0, 1); b = new Date(t.getFullYear() - 1, 11, 31); }
    const loc = d => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    $("#h-start").value = loc(a); $("#h-end").value = loc(b);
    runHistory();
  });

  $("#btn-rank").addEventListener("click", () => (S.side === "rank" ? closeSide() : openRanking()));
  $("#btn-sum").addEventListener("click", () => (S.side === "summary" ? closeSide() : Summary.open()));
  $("#side-close").addEventListener("click", closeSide);
  const togglePanel = () => {
    if (isMobile()) return Mobile.panel();
    S.ctlHidden = !S.ctlHidden;
    syncPanel();
    savePrefs();
  };
  const syncPanel = () => {
    document.body.classList.toggle("controls-hidden", !!S.ctlHidden);
    const t = $("#dock-tab"), lbl = S.ctlHidden ? "Mostrar el panel de controles" : "Ocultar el panel de controles";
    t.title = lbl + "  ( P )"; t.setAttribute("aria-label", lbl); t.setAttribute("aria-expanded", String(!S.ctlHidden));
  };
  syncPanel();
  $("#dock-tab").addEventListener("click", togglePanel);
  // Chrome/Brave: a veces la zona con scroll del panel se queda con el tamaño antiguo; se fuerza a recolocarla
  const relayoutDock = () => $$(".dock-scroll").forEach(el => {
    const top = el.scrollTop; el.style.display = "none"; void el.offsetHeight; el.style.display = ""; el.scrollTop = top;
  });
  $("#controls").addEventListener("transitionend", e => { if (e.target.id === "controls" && e.propertyName === "transform") relayoutDock(); });
  let relayoutT; addEventListener("resize", () => { clearTimeout(relayoutT); relayoutT = setTimeout(relayoutDock, 200); });
  $("#btn-panel").addEventListener("click", togglePanel);
  document.addEventListener("keydown", (e) => {
    if ((e.key !== "p" && e.key !== "P") || e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable) return;
    e.preventDefault(); togglePanel();
  });
  Mobile.init(togglePanel);
  $("#btn-locate").addEventListener("click", () => {
    if (!navigator.geolocation) return toast("Tu navegador no permite la geolocalización.");
    navigator.geolocation.getCurrentPosition(p => map.flyTo([p.coords.latitude, p.coords.longitude], 11),
      () => toast("No se ha podido obtener tu ubicación."));
  });
  updateVarUI();
}

/* estaciones de la vista actual (Aragón o toda España) para los recuentos */
const inView = s => s.st !== "na" && (!S.onlyAr || inAragon(s));
const viewName = () => (S.onlyAr ? "en Aragón" : "en España");

function buildNets() {
  const counts = {};
  for (const s of STATIONS) if (inView(s)) {
    const c = (counts[s.src] ||= { n: 0, ok: 0 });
    c.n++; if (s.st === "ok") c.ok++;
  }
  $("#nets").innerHTML = Object.entries(SOURCES).filter(([k]) => counts[k]).map(([k, s]) => `
    <label class="net ${S.netsOff.has(k) ? "" : "on"}" style="--c:${s.color}" title="${counts[k].ok} de ${counts[k].n} con datos ahora ${viewName()}">
      <input type="checkbox" value="${k}" ${S.netsOff.has(k) ? "" : "checked"}>
      <span class="net-name">${s.name}</span><span class="net-n">${counts[k].ok}</span>
    </label>`).join("");
  $$("#nets input").forEach(i => i.addEventListener("change", () => {
    i.checked ? S.netsOff.delete(i.value) : S.netsOff.add(i.value);
    i.closest(".net").classList.toggle("on", i.checked);
    savePrefs(); render();
  }));
}

function renderStats() {
  if (!NOW) return;
  let ok = 0, n = 0;
  for (const s of STATIONS) if (inView(s)) { n++; if (s.st === "ok") ok++; }
  $("#stats").innerHTML = `<b>${ok}</b> de ${n} estaciones con datos ${viewName()} · ${ago(NOW.ts)}<br>
    <a href="https://github.com/${REPO}" target="_blank" rel="noopener">Código y datos</a> ·
    Radar <a href="https://www.eumetnet.eu/observations/opera/" target="_blank" rel="noopener">EUMETNET OPERA</a> (AEMET) ·
    Satélite <a href="https://view.eumetsat.int" target="_blank" rel="noopener">EUMETSAT</a><br>
    <a href="acerca.html">Acerca de</a> · <a href="estado.html">Estado del sistema</a> · <button class="link-btn small" id="btn-editor">Editar la red</button> · <button class="link-btn small" id="btn-tour">Visita guiada</button>`;
  $("#btn-editor").addEventListener("click", () => Editor.open());
  $("#btn-tour").addEventListener("click", () => Tour.start());
}

function setMode(m) {
  S.mode = m;
  $$("#mode-seg button").forEach(b => b.classList.toggle("on", b.dataset.mode === m));
  $("#ctl-vars").hidden = m !== "now";
  $("#ctl-hist").hidden = m !== "hist";
  if (S.anim === "obs10") stopTimebar();
  updateFilterOptions();
  if (m === "hist") runHistory(); else render();
  if (typeof Editor !== "undefined") Editor.varChanged?.();
}

/* sin variable (S.novar): ni estaciones ni interpolación en «Ahora»; se guarda la variable de antes */
const noVar = () => !!S.novar && S.mode !== "hist";
function setVar(v) {
  S.novar = v === "none";
  if (!S.novar) S.v = v;
  document.body.classList.toggle("novar", noVar());
  if (S.anim === "obs10") stopTimebar();
  savePrefs(); updateVarUI(); render();
  if (typeof Editor !== "undefined") Editor.varChanged?.();
  if (S.side === "rank") openRanking();
}

function updateVarUI() {
  $$(".var-chip").forEach(b => b.classList.toggle("on", S.novar ? b.dataset.v === "none" : b.dataset.v === S.v));
  document.body.classList.toggle("novar", noVar());
  $("#anim-btn").hidden = !!S.novar || !["ta", "hr", "gust", "p1"].includes(S.v);
  updateFilterOptions();
  syncPaneBar();
}

function currentDef() {
  return S.mode === "hist" ? HVARS[S.hv] : VARS[S.v];
}

const fltKey = () => (S.mode === "hist" ? "h:" + S.hv : S.v);
function updateFilterOptions() {
  const d = currentDef(), f = d.hydro ? null : S.flt[fltKey()];
  $("#flt-min").value = f?.[0] ?? "";
  $("#flt-max").value = f?.[1] ?? "";
  $("#flt-min").disabled = $("#flt-max").disabled = !!d.hydro;
  $("#flt-unit").textContent = d.hydro ? "" : d.unit || "";
  $("#flt-clear").hidden = !f;
  syncPaneBar();
}

function passFilter(v) {
  const f = S.flt[fltKey()];
  if (!f || v == null) return true;
  return (f[0] == null || v >= f[0]) && (f[1] == null || v <= f[1]);
}

/* ---------------------------------------------------------- capas de estaciones */
let stationsLayer = null, hydroLayer = null, manualLayer = null, cynpLayer = null, refLayer = null, camsLayer = null, interpLayer = null;
let markersById = new Map();

function makeCluster(scaleKey, cls = "") {
  return L.markerClusterGroup({
    // reglas de la web anterior: agrupar etiquetas a menos de 20 px hasta el zoom 15
    maxClusterRadius: 20, disableClusteringAtZoom: 15, showCoverageOnHover: false,
    spiderfyOnMaxZoom: false, chunkedLoading: true, animate: false,
    iconCreateFunction: cl => {
      const vals = cl.getAllChildMarkers().map(m => m.options.v).filter(v => v != null).sort((a, b) => a - b);
      const mid = vals.length >> 1;
      const med = vals.length ? (vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2) : null;
      const c = colorFor(scaleKey, med), d = cl.getAllChildMarkers()[0]?.options.dec ?? 1;
      const dd = meanDir(cl.getAllChildMarkers().filter(m => m.options.dir != null).map(m => [m.options.dir, m.options.v]));
      return L.divIcon({ className: "vm-wrap" + (cls ? " " + cls : ""), iconSize: null,
        html: `<span class="vm cl" title="Mediana de ${cl.getChildCount()} estaciones${dd != null ? ` · viento del ${dirName(dd)}` : ""}" style="background:${c};color:${inkFor(c)}">${dirArrow(dd)}${scaleKey === "anom" || scaleKey === "err" ? signed(med, d) : fmt(med, d)}</span>` });
    },
  });
}

function valueOf(s, v) {
  if (s.st !== "ok") return null;
  return s[v];
}

function stationVisible(s, def, val) {
  if (s.st === "na" || S.netsOff.has(s.src) || S.hidden.has(s.id)) return false;
  if (S.onlyAr && !inAragon(s)) return false;
  if (S.official && !SOURCES[s.src]?.official) return false;
  if (val == null) return false;
  // deficientes: fuera salvo «Mostrar datos de calidad dudosa»; las de strictQ (viento medio), siempre fuera
  // (solo vuelven con «Sin control de calidad»)
  if (qFlag(s.q, def.q) === "D" && (def.strictQ ? !(S.rainRaw && S.mode !== "hist") : !S.doubtful && !(S.rainRaw && tempVar()))) return false;
  return passFilter(val);
}

/* ---------- estaciones ocultadas a mano (Supr) */
function hideStation(id, keepSide = false) {
  const s = BYID.get(id);
  S.hidden.add(id);
  if (!keepSide) closeSide();
  render(); updateHiddenInfo();
  if (typeof Rarity !== "undefined") Rarity.pill();
  toast(`«${s?.name || id}» oculta hasta que recargues la página. Puedes volver a mostrarla en Filtro.`);
}
function updateHiddenInfo() {
  const el = $("#hidden-info");
  if (!S.hidden.size) { el.hidden = true; return; }
  el.hidden = false;
  el.innerHTML = `${S.hidden.size} ${S.hidden.size === 1 ? "estación oculta" : "estaciones ocultas"} a mano · <button class="link-btn small" id="unhide">volver a mostrar</button>`;
  $("#unhide").addEventListener("click", () => { S.hidden.clear(); render(); updateHiddenInfo(); if (typeof Rarity !== "undefined") Rarity.pill(); });
}

/* ocultar desde las listas (ranking y resumen): clic derecho (o pulsación larga) en la fila, o la × */
const HIDE_TD = `<td class="hide-td"><button class="row-hide" title="Ocultar esta estación (también con clic derecho en la fila)" aria-label="Ocultar">×</button></td>`;
function bindRowHide(reopen) {
  $$("#side-body tr[data-id]").forEach(tr => {
    if (tr.dataset.kind || !BYID.has(tr.dataset.id)) return;
    const hide = e => { e.preventDefault(); e.stopPropagation(); hideStation(tr.dataset.id, true); reopen(); };
    tr.addEventListener("contextmenu", hide);
    tr.querySelector(".row-hide")?.addEventListener("click", hide);
  });
}

/* ---------- ¿está la estación dentro de Aragón? (polígono provincial) */
function inAragon(s) {
  if (s._ar != null) return s._ar;
  if (s.prov) return (s._ar = true);   // las del CSV traen provincia
  if (!RINGS) return true;
  let inside = false;
  for (const ring of RINGS) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if ((yi > s.lat) !== (yj > s.lat) && s.lon < (xj - xi) * (s.lat - yi) / (yj - yi) + xi) inside = !inside;
    }
  }
  return (s._ar = inside);
}

/* Estaciones repetidas (la misma en varias redes, ver scraper/aragonwx/dupes.py): de cada grupo
   se queda solo la primera en orden de preferencia de las que hay en la lista. `key` saca la
   estación de cada elemento. Así se enseña una y el krigeado usa una. */
var DUP = new Map();   // var: loadNow puede ejecutarse antes de llegar aquí
function dedupe(list, key = x => x) {
  if (!DUP.size) return list;
  const best = new Map();
  for (const it of list) {
    const d = DUP.get(key(it).id);
    if (d && (!best.has(d[0]) || d[1] < best.get(d[0]))) best.set(d[0], d[1]);
  }
  return list.filter(it => { const d = DUP.get(key(it).id); return !d || best.get(d[0]) === d[1]; });
}
const dupOthers = s => (DUP.get(s.id)?.[2] || []).filter(id => id !== s.id).map(id => BYID.get(id)).filter(Boolean);

function visibleStations() {
  const def = currentDef();
  const out = [];
  if (S.mode === "hist") {
    const res = HIST.result || {};
    for (const s of STATIONS) {
      const r = res[s.id];
      if (r && stationVisible({ ...s, st: "ok" }, def, r.v)) out.push([s, r.v, r]);
    }
  } else if (!def.hydro) {
    for (const s of STATIONS) {
      const v = valueOf(s, S.v);
      if (stationVisible(s, def, v)) out.push([s, v]);
    }
  }
  const kept = dedupe(out, x => x[0]);
  QC_DUP = new Set();
  if (S.mode !== "hist" && tempVar()) {
    const k = new Set(kept.map(x => x[0].id));
    for (const [s] of out) if (!k.has(s.id)) QC_DUP.add(s.id);
    if (S.rainRaw) return out;
  }
  return kept;
}
var QC_DUP = new Set();   // repetidas que el control de calidad quita en la variable de temperatura actual

/* estaciones de redes ocultas que pasan los mismos filtros (región, calidad, rango…): solo para el krigeado */
function interpOnlyStations() {
  const def = currentDef(), out = [];
  if (def.hydro) return out;
  for (const s of INTERP_ONLY) {
    if (S.mode === "hist") {
      const r = HIST.result?.[s.id];
      if (r && stationVisible({ ...s, st: "ok" }, def, r.v)) out.push([s, r.v, r]);
    } else {
      const v = valueOf(s, S.v);
      if (stationVisible(s, def, v)) out.push([s, v]);
    }
  }
  return out;
}

function render() {
  if (!NOW) return;
  document.body.classList.toggle("novar", noVar());
  const def = currentDef();
  if (S.anim === "obs10") { renderLegend(def); showObs10Frame(TB.i); return; }
  stationsLayer && map.removeLayer(stationsLayer);
  hydroLayer && map.removeLayer(hydroLayer);
  stationsLayer = hydroLayer = null;
  markersById = new Map();
  if (noVar()) {   // mapa limpio: solo las capas (avisos, radar, satélite, modelo…)
    interpLayer && map.removeLayer(interpLayer); interpLayer = null; INTERP = null;
    if (S.anim === "arome") Arome.legend(); else if (typeof Mos !== "undefined" && Mos.active()) Mos.legend(); else $("#legend").innerHTML = "";
    if (S.layers.manual) toggleLayer("manual");
    if (S.layers.cynp) toggleLayer("cynp");
    if (S.layers.refugios) toggleLayer("refugios");
    return;
  }
  if (def.hydro) {
    renderHydro(def);
  } else {
    stationsLayer = S.cluster ? makeCluster(def.scale) : L.layerGroup();
    const ms = [], editDrag = S.mode !== "hist" && typeof Editor !== "undefined" && Editor.on;
    for (const [s, v, extra] of visibleStations()) {
      const c = colorFor(def.scale, v);
      const cls = ["vm", SOURCES[s.src]?.official ? "official" : "", qFlag(s.q, def.q) === "C" ? "checked" : "",
                   qFlag(s.q, def.q) === "D" ? "doubtful" : "", extra && extra.gaps ? "gappy" : "",
                   (S.v === "xa" && s.xq === "i") || (S.v === "na" && s.nq === "i") || (S.rainRaw && qcHidden(s)) ? "rough" : ""].join(" ");   // anomalía solo con la normal interpolada
      // dirección del viento (de dónde viene); no en las de calidad de viento deficiente
      const dd = def.dir && S.mode !== "hist" && qFlag(s.q, 3) !== "D" ? s[def.dir] ?? null : null;
      const arrow = dirArrow(dd);
      const m = L.marker([s.lat, s.lon], {
        v, dec: def.dec, dir: dd, keyboard: false, riseOnHover: true, draggable: editDrag,   // modo edición: se mueven arrastrando
        zIndexOffset: SOURCES[s.src]?.official ? 1000 : 0,   // AEMET, SAIH y SIAR por encima si se tocan
        icon: L.divIcon({ className: "vm-wrap", iconSize: null, html: `<span class="${cls}" style="background:${c};color:${inkFor(c)}">${arrow}${def.signed ? signed(v, def.dec) : fmt(v, def.dec)}</span>` }),
      });
      m.on("click", () => openStation(s.id));
      if (editDrag) {
        m.on("dragstart", () => m.closeTooltip());
        m.on("dragend", () => Editor.dragged(s, m.getLatLng(), () => m.setLatLng([s.lat, s.lon])));
      }
      m.bindTooltip(`${esc(s.name)}${dd != null ? ` · del ${dirName(dd)} (${Math.round(dd)}°)` : ""}`, { direction: "top", offset: [0, -8], opacity: 0.95 });
      ms.push(m); markersById.set(s.id, m);
    }
    if (S.cluster) stationsLayer.addLayers(ms); else ms.forEach(m => stationsLayer.addLayer(m));
    stationsLayer.addTo(map);
  }
  if (S.anim === "arome") Arome.legend(); else renderLegend(def);
  if (S.layers.interp) drawInterp();
  if (S.layers.manual) toggleLayer("manual");
  if (S.layers.cynp) toggleLayer("cynp");
  if (S.layers.refugios) toggleLayer("refugios");
  if (S.side === "rank") openRanking();
}

/* ---------- ríos y embalses */
// aforos con caudal poco fiable que no se pintan (como en la web anterior)
const BAD_FLOW = new Set(["A312"]);   // Bailín (Sabiñánigo)
const RES_COLORS = [[80, "#1864ab"], [60, "#4dabf7"], [40, "#fab005"], [20, "#f08c00"], [-1, "#c92a2a"]];
const resColor = p => (p == null ? "#8a8f98" : RES_COLORS.find(([t]) => p >= t)[1]);
const arrow = tr => (tr === 1 ? "↑" : tr === -1 ? "↓" : tr === 0 ? "→" : "");

function gaugeLevel(g, rec) {
  const h = rec?.h;
  const y = parseFloat(g.warn_yellow), o = parseFloat(g.warn_orange), r = parseFloat(g.warn_red);
  if (h == null) return ["sin dato", "#8a8f98"];
  if (!Number.isNaN(r) && h >= r) return ["Aviso rojo", "#c92a2a"];
  if (!Number.isNaN(o) && h >= o) return ["Aviso naranja", "#f76707"];
  if (!Number.isNaN(y) && h >= y) return ["Aviso amarillo", "#f2c500"];
  return ["Normal", "#2f9e44"];
}

function renderHydro(def) {
  if (!HYDRO) return;
  hydroLayer = L.layerGroup();
  if (def.hydro === "gauges") {
    for (const g of HYDRO.meta.gauges) {
      if (BAD_FLOW.has(g.id)) continue;
      const rec = HYDRO.gauges[g.id];
      if (!rec || rec.q == null && rec.h == null) continue;
      const [lvl, c] = gaugeLevel(g, rec);
      const txt = rec.q != null ? fmt(rec.q, rec.q >= 100 ? 0 : 1) : `${fmt(rec.h, 2)} m`;
      const html = `<span class="vm hydro ${rec.stale ? "stale" : ""}" style="background:${c};color:${inkFor(c)}">${txt}<i>${arrow(rec.tr)}</i></span>`;
      const m = L.marker([+g.lat, +g.lon], { keyboard: false, riseOnHover: true, icon: L.divIcon({ className: "vm-wrap", iconSize: null, html }) });
      m.bindTooltip(`${esc(g.name)} · ${lvl}`, { direction: "top", offset: [0, -8] });
      m.on("click", () => openHydro("gauges", g.id));
      hydroLayer.addLayer(m);
    }
  } else {
    for (const r of HYDRO.meta.reservoirs) {
      const rec = HYDRO.reservoirs[r.id];
      if (!rec) continue;
      const cap = parseFloat(r.capacity_hm3) || 10;
      const c = resColor(rec.pct);
      const rad = Math.max(7, Math.min(30, Math.sqrt(cap) * 1.6));
      L.circleMarker([+r.lat, +r.lon], { radius: rad, color: c, weight: 2, fillColor: c, fillOpacity: 0.18, interactive: false }).addTo(hydroLayer);
      const html = `<span class="vm hydro" style="background:${c};color:${inkFor(c)}">${fmt(rec.pct, 0)}%<i>${arrow(rec.tr)}</i></span>`;
      const m = L.marker([+r.lat, +r.lon], { keyboard: false, riseOnHover: true, icon: L.divIcon({ className: "vm-wrap", iconSize: null, html }) });
      m.bindTooltip(`${esc(r.name)} · ${fmt(rec.vol, 1)} de ${fmt(cap, 1)} hm³`, { direction: "top", offset: [0, -8] });
      m.on("click", () => openHydro("reservoirs", r.id));
      hydroLayer.addLayer(m);
    }
  }
  hydroLayer.addTo(map);
}

/* ---------------------------------------------------------- leyenda */
function renderLegend(def) {
  renderLegendBody(def);
  exportLink();
}
/* bajo la leyenda: interpolación sí/no, ocultar las estaciones, ocultar la imagen (interpolación,
   radar, satélite o AROME, para ver solo las estaciones) y «Exportar imagen» */
function imageOn() { return !!(S.layers.interp || S.layers.radar || S.layers.sat || S.layers.li || S.layers.arome); }
/* «ocultar las estaciones» de lo que se está viendo (cada capa recuerda el suyo) */
function hideBox() {
  return S.layers.radar ? "#radar-hide" : S.layers.arome ? "#arome-hide" : (S.layers.sat || S.layers.li) ? "#sat-hide" : null;
}
/* control de calidad de la lluvia y de las rachas desactivado (para comparar; no se recuerda): vuelven
   los valores que ocultó el bucle (columnas «rqv» de la lluvia: pluviómetros muertos, saltos, muy altos o
   secos frente a vecinas y radar…; «gqv» de la racha: imposibles o muy por encima de sus vecinas) y en la
   interpolación no se quitan los pluviómetros en la nieve */
function applyRainRaw() {
  for (const s of STATIONS || []) {
    for (const o of [s.rqv, s.gqv, s.hqv, s.tqv, s.sqv]) if (o) for (const [k, v] of Object.entries(o)) s[k] = S.rainRaw ? v : null;
  }
}
/* temperatura: el control de calidad quita las repetidas (la misma en varias redes), las marcadas como
   deficientes, los días con cortes (máxima y mínima) y la temperatura congelada (columna «tqv») */
const TEMP_KEY = { ta: "ta", tx: "tx", tn: "tn", xa: "tx", na: "tn" };
function tempVar() { return S.mode !== "hist" && TEMP_KEY[S.v] != null; }
/* por qué el control de calidad quita la estación en la variable actual (null: no la quita) */
function qcReason(s) {
  if (s.rqv?.[S.v] != null) return `lluvia: ${s.rq}`;
  if (s.gqv?.[S.v] != null) return `racha: ${s.gq}`;
  if (s.hqv?.[S.v] != null) return s.hq;
  if (s.sqv?.[S.v] != null) return s.sq;   // estación parada o valor fijo durante días
  if (currentDef().strictQ && S.mode !== "hist" && qFlag(s.q, currentDef().q) === "D") return "calidad de viento deficiente (valores que se apartan de sus vecinas)";
  if (!tempVar()) return null;
  const k = TEMP_KEY[S.v], why = [];
  if (s.tqv?.[k] != null) why.push(/congelada/.test(s.gap || "") ? "temperatura congelada (el mismo valor durante horas mientras sus vecinas cambian)"
    : /vecinas|sin datos hoy/.test(s.gap || "") ? s.gap
    : `día con cortes de datos (${s.gap || "interrupción"}): ${k === "tx" ? "la máxima" : "la mínima"} puede no ser la real`);
  if (qFlag(s.q, currentDef().q) === "D" && !S.doubtful) why.push("marcada como calidad deficiente (valores que se apartan de sus vecinas)");
  if (QC_DUP.has(s.id)) {
    const o = dupOthers(s).find(x => !QC_DUP.has(x.id));
    why.push(`repetida: es la misma estación que ${o ? o.name : "otra de otra red"}, que es la que se enseña`);
  }
  return why.length ? why.join("; ") : null;
}
const qcHidden = s => qcReason(s) != null;
function rainVar(def) { return S.mode !== "hist" && !def.hydro && (["pr", "p1", "p24", "gust", "ws", "hr"].includes(S.v) || tempVar()); }
function rainRawCount() {
  if (!tempVar()) return (STATIONS || []).filter(qcHidden).length;
  // temperatura: las que salen sin control y no con él (repetidas incluidas)
  const k = TEMP_KEY[S.v], def = currentDef();
  const has = s => s[S.v] != null || (s.tqv?.[k] != null && (k === S.v || (S.v === "xa" ? s.xn : s.nn) != null));
  return (STATIONS || []).filter(s => s.st === "ok" && has(s) && !S.netsOff.has(s.src) && !S.hidden.has(s.id)
    && (!S.onlyAr || inAragon(s)) && (!S.official || SOURCES[s.src]?.official)
    && (s.tqv?.[k] != null || (qFlag(s.q, def.q) === "D" && !S.doubtful) || QC_DUP.has(s.id))).length;
}
function stationsHidden() { const b = hideBox(); return b ? $(b).checked : !!S.interpHide; }
function exportLink() {
  if (!$("#lg-ctl")) {
    const box = document.createElement("div");
    box.id = "lg-ctl"; box.className = "lg-ctl";
    box.innerHTML = `<button class="chip" data-k="interp" title="Interpolar las estaciones (krigeado)">Interpolación</button>
      <button class="chip" data-k="st" title="Quitar los números de las estaciones y dejar solo la imagen">Ocultar estaciones</button>
      <button class="chip" data-k="img" title="Quitar la imagen (interpolación, radar, satélite o modelo) y ver solo las estaciones">Ocultar imagen</button>
      <button class="chip" data-k="rqc" title="Ver la temperatura, la lluvia, la racha o la humedad sin el control de calidad automático: vuelven los valores ocultados (lluvia: pluviómetros muertos, saltos de golpe, muy altos o secos frente a sus vecinas y el radar; racha: imposibles o muy por encima de sus vecinas; viento, racha y humedad: valores fijos durante 48 h o estación parada; humedad: 0-3 % o muy por debajo de sus vecinas; temperatura: repetidas, marcadas como deficientes, días con cortes y temperatura congelada) con borde rayado; al tocar una se ve por qué se oculta, y la interpolación no quita los pluviómetros en la nieve. Para comparar; no se recuerda al recargar">Sin control de calidad</button>
      <button class="link-btn small lg-export" id="lg-export" title="Descargar el mapa que se ve (recortado y con su leyenda) como imagen">⤓ Exportar imagen</button>`;
    box.addEventListener("click", e => {
      const k = e.target.closest("[data-k]")?.dataset.k;
      if (k === "interp") setLayer("interp", !S.layers.interp);
      else if (k === "st") {
        const b = hideBox();
        if (b) { $(b).checked = !$(b).checked; $(b).dispatchEvent(new Event("change")); applyHide(); }
        else setInterpHide(!S.interpHide);
      } else if (k === "img") { document.body.classList.toggle("hide-img"); syncLegendCtl(); }
      else if (k === "rqc") {
        S.rainRaw = !S.rainRaw; applyRainRaw(); applyNormals(); render();
        toast(S.rainRaw ? "Sin control de calidad: los valores que se ocultaban salen con borde rayado." : "Control de calidad activado de nuevo.");
      }
      else if (e.target.id === "lg-export") S.side === "export" ? closeSide() : MapExport.open();
    });
    $("#legend").appendChild(box);
  }
  syncLegendCtl();
}
function syncLegendCtl() {
  const box = $("#lg-ctl");
  if (!box) return;
  const def = currentDef(), img = imageOn();
  if (!img) document.body.classList.remove("hide-img");
  const ib = $('[data-k="interp"]', box), sb = $('[data-k="st"]', box), gb = $('[data-k="img"]', box);
  ib.hidden = !!def.hydro || S.anim === "arome" || (typeof Mos !== "undefined" && Mos.active());
  ib.classList.toggle("on", !!S.layers.interp);
  sb.hidden = gb.hidden = !img || !!def.hydro;
  sb.classList.toggle("on", stationsHidden());
  gb.classList.toggle("on", document.body.classList.contains("hide-img"));
  const qb = $('[data-k="rqc"]', box);
  if (qb) {
    const n = rainVar(def) ? rainRawCount() : 0;
    qb.hidden = !rainVar(def) || (!n && !S.rainRaw) || (typeof Mos !== "undefined" && Mos.active());
    qb.classList.toggle("on", !!S.rainRaw);
    qb.textContent = `Sin control de calidad${n ? ` (${n})` : ""}`;
  }
}
function renderLegendBody(def) {
  const el = $("#legend");
  if (def.hydro === "gauges") {
    el.innerHTML = `<div class="lg-title">Caudal (m³/s) · color según el nivel</div><div class="lg-cats">${
      [["#2f9e44", "Normal"], ["#f2c500", "Amarillo"], ["#f76707", "Naranja"], ["#c92a2a", "Rojo"]]
        .map(([c, t]) => `<span><i style="background:${c}"></i>${t}</span>`).join("")}<span>↑↓ tendencia 3 h</span></div>`;
    return;
  }
  if (def.hydro === "reservoirs") {
    el.innerHTML = `<div class="lg-title">Reserva (%) · tamaño según capacidad</div><div class="lg-cats">${
      [["#c92a2a", "< 20"], ["#f08c00", "20–40"], ["#fab005", "40–60"], ["#4dabf7", "60–80"], ["#1864ab", "≥ 80"]]
        .map(([c, t]) => `<span><i style="background:${c}"></i>${t}</span>`).join("")}<span>↑↓ en 24 h</span></div>`;
    return;
  }
  const sc = SCALES[legendScale(def)];
  const stops = sc.stops.slice().reverse();
  if (def.continuous) {   // degradado sin saltos: cada umbral en una posición equiespaciada
    const n = stops.length - 1;
    const grad = stops.map(([, c], i) => `${c} ${(100 * i / n).toFixed(2)}%`).join(", ");
    const every = Math.ceil(stops.length / 10);
    const ticks = stops.map(([t], i) => (n - i) % every ? "" :
      `<span style="left:${(100 * i / n).toFixed(2)}%">${String(t).replace(".", ",")}</span>`).join("");
    el.innerHTML = `<div class="lg-title">${esc(def.label)} <small>${def.unit}</small></div>
      <div class="lg-bar lg-grad" style="background:linear-gradient(to right, ${grad})"></div><div class="lg-ticks abs">${ticks}</div>`;
    return;
  }
  const cells = [`<span class="lg-c" style="background:${sc.below}"></span>`].concat(stops.map(([t, c]) => `<span class="lg-c" style="background:${c}" title="> ${t}"></span>`));
  const every = Math.ceil(stops.length / 11);
  const labels = [`<span></span>`].concat(stops.map(([t], i) => `<span>${(stops.length - 1 - i) % every ? "" : String(t).replace(".", ",")}</span>`));
  el.innerHTML = `<div class="lg-title">${esc(def.label)} <small>${def.unit}</small></div>
    <div class="lg-bar">${cells.join("")}</div><div class="lg-ticks">${labels.join("")}</div>`;
}
const legendScale = def => def.scale;

/* ---------------------------------------------------------- histórico */
async function loadMonth(mon) {
  if (HIST.months.has(mon)) return HIST.months.get(mon);
  const p = getJSON(HIST_URL + mon + ".json" + (mon >= new Date().toISOString().slice(0, 7) ? bust() : ""), { cache: "default" })
    .catch(() => null);
  HIST.months.set(mon, p);
  return p;
}

function monthsBetween(a, b) {
  const out = [];
  let [y, m] = a.split("-").map(Number);
  const [yb, mb] = b.split("-").map(Number);
  while (y < yb || (y === yb && m <= mb)) { out.push(`${y}-${String(m).padStart(2, "0")}`); m++; if (m > 12) { m = 1; y++; } }
  return out;
}

function dayList(a, b) {
  const out = [];
  for (let t = Date.parse(a + "T12:00:00Z"); t <= Date.parse(b + "T12:00:00Z"); t += 864e5) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

async function runHistory() {
  const a = $("#h-start").value, b = $("#h-end").value;
  if (!a || !b || a > b) { $("#h-status").textContent = "Elige un período válido."; return; }
  const def = HVARS[S.hv];
  const token = (runHistory.token = (runHistory.token || 0) + 1);
  $("#h-status").textContent = "Cargando…";
  const days = dayList(a, b), pos = new Map(days.map((d, k) => [d, k])), nDays = days.length;
  const value = (cols, k) => def.f === "m"
    ? (cols.x?.[k] != null && cols.n?.[k] != null ? (cols.x[k] + cols.n[k]) / 2 : null)
    : cols[def.f]?.[k] ?? null;
  // redes de aficionados y SAIH: history/AAAA-MM.json de este repositorio
  const docs = (await Promise.all(monthsBetween(a, b).map(loadMonth))).filter(Boolean);
  const series = new Map();
  for (const doc of docs) {
    doc.days.forEach((d, k) => {
      const i = pos.get(d);
      if (i == null) return;
      for (const [id, cols] of Object.entries(doc.data)) {
        if (BYID.get(id)?.src === "AEMET") continue;   // AEMET sale de aemet-explorer
        const v = value(cols, k);
        if (v == null) continue;
        if (!series.has(id)) series.set(id, new Array(nDays).fill(null));
        series.get(id)[i] = v;
      }
    });
  }
  // AEMET: series oficiales de aemet-explorer
  try {
    const ae = await AemetHist.range(days, (k, n, full) => {
      if (full && token === runHistory.token) $("#h-status").textContent = `Cargando las series de AEMET… ${k}/${n}`;
    });
    for (const [id, cols] of ae) series.set(id, days.map((_, k) => value(cols, k)));
  } catch (e) { console.warn("AEMET histórico", e); }
  if (token !== runHistory.token) return;   // se ha pedido otro período mientras tanto

  const res = {};
  const allowGaps = $("#h-incomplete").checked;
  for (const [id, vals] of series) {
    const ok = vals.filter(v => v != null);
    if (!ok.length) continue;
    const cover = ok.length / nDays;
    if (!allowGaps && cover < 0.9) continue;
    let v;
    switch (def.agg) {
      case "max": v = Math.max(...ok); break;
      case "min": v = Math.min(...ok); break;
      case "mean": v = ok.reduce((t, x) => t + x, 0) / ok.length; break;
      case "sum": v = ok.reduce((t, x) => t + x, 0); break;
      case "count": v = ok.filter(x => x >= def.th).length; break;
      case "below": v = ok.filter(x => x < def.th).length; break;
    }
    res[id] = { v: Math.round(v * 10) / 10, n: ok.length, gaps: cover < 0.999 };
  }
  HIST.result = res;
  HIST.range = [a, b, nDays];
  if (def.f === "p" && def.agg === "sum") def.scale = nDays > 100 ? "precYear" : nDays > 10 ? "precMonth" : "prec";
  const n = Object.keys(res).filter(id => BYID.has(id)).length;   // sin las redes ocultas (solo krigeado)
  $("#h-status").textContent = n
    ? `${n} estaciones · ${nDays} días${allowGaps ? "" : " (solo con ≥ 90 % de días)"}. AEMET: series oficiales de aemet-explorer; Wunderground desde 2024; el resto, desde que se cierra cada día aquí.`
    : "No hay histórico para ese período.";
  render();
}

/* ---------------------------------------------------------- interpolación */
/* zonas del krigeado: Aragón (con su franja exterior) o España en dos piezas independientes,
   península y Baleares por un lado y Canarias por otro (cada una con su terreno y su recorte) */
// provincias de fuera con estaciones en la lista (Deza): se ven en «Aragón», pero no entran en su
// krigeado, ni en el resumen, ni en la clasificación (en «España» sí cuentan)
const OUTSIDE = new Set(["S"]);
const INTERP_PARTS = {
  ar: [{ key: "ar", dem: "", box: [[39.84, -2.18], [42.94, 0.78]], rings: () => RINGS, take: s => s.ar && !OUTSIDE.has(s.prov) }],
  es: [{ key: "pen", dem: "es", box: [[35.9, -9.4], [43.9, 4.4]], rings: () => ES_RINGS.pen, take: s => s.lat > 34.5 && s.lon > -10 },
       { key: "ic", dem: "ic", box: [[27.55, -18.25], [29.5, -13.3]], rings: () => ES_RINGS.ic, optional: true,
         take: s => s.lat > 27.4 && s.lat < 29.7 && s.lon > -18.5 && s.lon < -13.2 }],
};
/* anomalías: las no oficiales pesan menos en la interpolación (error de medida propio, como las rachas):
   corregidas con su histórico, 1 vez la meseta; solo con la normal interpolada, 3 */
function anomErr(s) {
  if (S.mode === "hist" || (S.v !== "xa" && S.v !== "na") || s.src === "AEMET") return 0;
  return (S.v === "xa" ? s.xq : s.nq) === "c" ? 1 : 3;
}
/* «polos del frío» de Ibericam (https://ibericam.com/polos-del-frio/): estaciones puestas a propósito
   en hondonadas, dolinas y parajes muy fríos. Miden bien, pero no representan lo de alrededor: en la
   temperatura y sus anomalías pesan algo menos (error propio de media meseta en el krigeado y 2/3 del
   peso en el perfil con la altitud) */
const COLD_SPOTS = new Set(["IB_ABAB", "IB_ALFAM", "IB_AGUILAR", "IB_VENTANAS", "IB_LASDEH", "IB_JARQUE", "IB_JAV",
  "IB_LINARES", "IB_MONT", "IB_MOTORR", "IB_HOYALTA", "IB_LANAVA", "IB_COLLA", "IB_PRADO", "IB_VALDESQ", "IB_VILLARDOL"]);
const COLD_ERR = 0.5;
/* rachas: estaciones urbanas de aficionados (sin mástil, entre edificios: miden bastante de menos). Urbana:
   dentro del área urbana de Zaragoza, o con ≥ URB_NB estaciones de aficionados a ≤ URB_KM (un casco urbano).
   No cuentan las oficiales ni Holfuy (anemómetros en mástil, sitios expuestos). En kriging.js pesan mucho menos. */
const ZGZ_URB = [41.585, 41.725, -1.03, -0.80], URB_KM = 1.5, URB_NB = 5;
function urbanWind(s) {
  if (s._urb !== undefined) return s._urb;
  if (SOURCES[s.src]?.official || s.src === "HOLFUY" || s.lat == null) return (s._urb = false);
  const [a, b, c, d] = ZGZ_URB;
  if (s.lat >= a && s.lat <= b && s.lon >= c && s.lon <= d) return (s._urb = true);
  const kx = 111.32 * Math.cos(s.lat * Math.PI / 180), mine = DUP.get(s.id)?.[0];
  const seen = new Set();   // la misma estación en varias redes cuenta una vez (y la propia, ninguna)
  for (const o of STATIONS) {
    if (o === s || SOURCES[o.src]?.official || o.lat == null || Math.abs(o.lat - s.lat) > 0.02) continue;
    const g = DUP.get(o.id)?.[0];
    if (g != null && g === mine) continue;
    if (Math.hypot((o.lat - s.lat) * 110.57, (o.lon - s.lon) * kx) <= URB_KM) seen.add(g != null ? "g" + g : o.id);
    if (seen.size >= URB_NB) break;
  }
  return (s._urb = seen.size >= URB_NB);
}
function stationErr(s, def) {
  const cold = COLD_SPOTS.has(s.id) && (def.scale === "temp" || def.scale === "anom") ? COLD_ERR : 0;
  return anomErr(s) + cold;
}
function drawInterp() {
  interpLayer && map.removeLayer(interpLayer);
  interpLayer = null;
  INTERP = null;
  if (noVar()) return;
  interpNote("");
  const def = currentDef();
  applyHide();
  if (def.nointerp && S.layers.interp && S.mode !== "hist") interpNote("Sin interpolación: muy pocas estaciones miden el espesor de nieve.");
  if (!S.layers.interp || def.hydro || (def.nointerp && S.mode !== "hist") || !RINGS) return;   // el panel de exportar sigue: exporta lo que se vea
  const es = !S.onlyAr, zone = INTERP_PARTS[es ? "es" : "ar"];
  const vis = visibleStations().concat(interpOnlyStations());
  // la interpolación nunca aprende de datos de calidad deficiente (aunque se vean con «Mostrar datos de
  // calidad dudosa» o «Sin control de calidad»)
  const groups = zone.map(z => vis.filter(([s]) => z.take(s) && qFlag(s.q, def.q) !== "D").map(([s, v]) => ({ lat: s.lat, lon: s.lon, alt: s.alt, v, s, off: !!SOURCES[s.src]?.official, err: stationErr(s, def), urb: def.scale === "wind" && urbanWind(s),
    dir: def.dir && S.mode !== "hist" && qFlag(s.q, 3) !== "D" ? (s[def.dir] ?? s.wd ?? null) : null })));
  const kind = def.scale === "temp" ? "temp" : def.scale?.startsWith("prec") ? "prec" : def.scale === "wind" ? "wind" : def.scale === "hum" ? "hum" : "days";
  const token = (drawInterp.n = (drawInterp.n || 0) + 1);
  // temperatura y rachas: se espera al modelo del terreno (una sola descarga); si falla, krigeado sin altitud
  // lluvia en directo: fuera los pluviómetros que han estado en la nieve (ver snowGauges)
  let snowOut = [];
  const dems = zone.map(() => null);
  const live = kind === "prec" && S.mode !== "hist";
  const ready = Promise.all([
    es ? loadSpain() : null,
    ...(kind === "temp" || kind === "wind" || live ? zone.map((z, i) => Interp.loadDEM(z.dem).then(d => { dems[i] = d; }).catch(e => console.warn("DEM", z.dem, e))) : []),
    live ? snowGauges(groups.flat(), S.v).then(o => { snowOut = S.rainRaw ? [] : o.out; }).catch(e => console.warn("cota de nieve", e)) : null,
  ]);
  ready.then(() => setTimeout(() => {
    if (token !== drawInterp.n) return;   // ya se pidió otro dibujo
    const t0 = performance.now();
    const parts = [];
    zone.forEach((z, i) => {
      const used = snowOut.length ? groups[i].filter(p => !snowOut.includes(p)) : groups[i];
      const rings = z.rings(), mod = rings?.length ? Interp.fit(used, { scale: def.scale, kind, dem: kind === "prec" ? null : dems[i], box: z.box }) : null;
      // península: de cerca, con la resolución de Aragón (ver Interp.refiner)
      const refine = z.key === "pen" && mod?.grid ? Interp.refiner(used, { scale: def.scale, kind }, z.box) : null;
      if (mod) parts.push({ key: z.key, mod, pts: used, rings, box: z.box, refine });
      else if (!z.optional) parts.length = 0;
    });
    if (!parts.length || parts[0].key === "ic") return toast("No hay estaciones suficientes para interpolar.");
    const mod = parts[0].mod;
    INTERP = { parts, es, def, n: parts.reduce((a, p) => a + p.mod.n, 0) };
    interpLayer && map.removeLayer(interpLayer);
    const dec = def.scale === "wind" || def.scale === "hum" ? 0 : 1;
    interpLayer = L.layerGroup(parts.map(p => new Interp.Layer(p.mod, p.rings, { opacity: 0.62, unit: def.unit, dec, bbox: p.box, refine: p.refine }))).addTo(map);
    interpNote(mod.trend ? `Krigeado con altitud: ${mod.note}${parts[1]?.mod.trend ? ` · Canarias: ${parts[1].mod.note}` : ""}`
      : [snowOut.length ? `Krigeado sin ${snowOut.length} ${snowOut.length === 1 ? "pluviómetro" : "pluviómetros"} en la nieve (por encima de la cota de AROME y por debajo de sus vecinas)` : ""].filter(Boolean).join(". "),
      snowOut.map(p => `${p.s.name}${SOURCES[p.s.src]?.hidden ? "" : `: ${fmt(p.v, 1)} mm`}`).join("\n"));
    exportLink();
    applyHide();
    if (S.side === "export") MapExport.open();   // panel abierto: vista previa con los datos nuevos
    console.info(`krigeado: ${parts.map(p => `${p.key} ${p.mod.n} puntos`).join(", ")} en ${Math.round(performance.now() - t0)} ms${mod.trend ? " · " + mod.note : ""}`);
  }, 30)).catch(e => { console.warn("krigeado", e); toast("No se pudo cargar el contorno de España para interpolar."); });
}
/* nota bajo la leyenda (gradiente con la altitud ajustado) */
function interpNote(txt, title = "") {
  let el = $("#lg-interp");
  if (!txt) { el?.remove(); return; }
  if (!el) { el = document.createElement("div"); el.id = "lg-interp"; el.className = "lg-note"; $("#legend").insertBefore(el, $("#lg-ctl")); }
  el.textContent = txt;
  el.title = title;
}

/* Pluviómetros en la nieve. Los de aficionado no son calefactados: con nieve marcan poco o nada
   (y más tarde, al fundirse, lluvia que no toca), y el krigeado pinta «huevos fritos» en el Pirineo.
   Una estación se deja fuera si en el periodo de la lluvia ha estado en la nieve —por encima de la
   cota de nieve más baja de AROME en ese punto (con 100 m de margen) o a 1 °C o menos ahora— y además
   ha recogido menos de la mitad que sus vecinas (≤ 30 km) que no estaban en la nieve, o, si no hay
   al menos 2 de esas, que el 75 % de todas sus vecinas. Las que recogen como sus vecinas (calefactadas,
   o lluvia de verdad) se quedan.
   Los calefactados (AEMET, Clima y Nieve Pirineos, SAIH) no se quitan nunca y, si ha podido nevar en
   algún pluviómetro, pesan mucho más en la interpolación: las demás llevan un error de medida propio
   (SNOW_ERR veces la meseta las que estaban en la nieve, 1 el resto).
   Devuelve {out: las que se quitan, field: cota de nieve más baja de AROME en el periodo (trama)}. */
const HEATED = new Set(["AEMET", "CYNP", "SAIH"]), SNOW_ERR = 4;
async function snowGauges(pts, v) {
  const now = Date.now(), H = 3600e3;
  const t0 = v === "p1" ? now - H : v === "p24" ? now - 24 * H
    : new Date(new Date().toLocaleDateString("en-CA", { timeZone: "Europe/Madrid" }) + "T00:00:00").getTime();
  const [cota, field] = await Promise.all([Arome.cotaMin(pts, t0, now), Arome.cotaField(t0, now).catch(() => null)]);
  if (!cota) return { out: [], field };
  const snowy = pts.map((p, i) => (cota[i] != null && p.alt != null && p.alt >= cota[i] - 100) || (p.s.ta != null && p.s.ta <= 1));
  if (!snowy.some(Boolean)) return { out: [], field };
  pts.forEach((p, i) => { p.err = HEATED.has(p.s.src) ? 0 : snowy[i] ? SNOW_ERR : 1; });
  const KX = 111.32 * Math.cos(41.4 * Math.PI / 180), KY = 110.57;
  const med = a => { const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const q75 = a => { const s = a.slice().sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(0.75 * s.length))]; };
  const out = [];
  pts.forEach((p, i) => {
    if (!snowy[i] || HEATED.has(p.s.src)) return;
    const warm = [], all = [];
    pts.forEach((q, j) => {
      if (i === j || Math.hypot((p.lon - q.lon) * KX, (p.lat - q.lat) * KY) > 30) return;
      all.push(q.v);
      if (!snowy[j]) warm.push(q.v);
    });
    const ref = warm.length >= 2 ? med(warm) : all.length >= 3 ? q75(all) : null;
    if (ref != null && ref >= 1 && p.v < 0.5 * ref) out.push(p);
  });
  return { out, field };
}

/* ---------------------------------------------------------- capas extra */
let satLayer = null, liLayer = null;

async function toggleLayer(key) {
  await toggleLayerInner(key);
  syncTools();
}

async function toggleLayerInner(key) {
  const on = S.layers[key];
  if (key === "prov") { syncProv(); return; }
  if (key === "interp") { drawInterp(); return; }
  if (key === "arome") { on ? Arome.start() : Arome.stop(); return; }
  if (key === "avisos") { if (typeof Avisos !== "undefined") Avisos.refresh(); return; }
  if (on && ["radar", "sat", "li"].includes(key) && S.layers.arome) { S.layers.arome = false; $("#lyr-arome").checked = false; Arome.stop(); }
  if (key === "cams") {
    if (!on) { camsLayer && map.removeLayer(camsLayer); return; }
    if (!CAMS) { try { CAMS = await getJSON(DATA_URL + "webcams.json" + bust()); } catch { return toast("No se han podido cargar las webcams."); } }
    camsLayer ||= L.layerGroup(CAMS.cams.map(c => L.marker([c.lat, c.lon], {
      icon: L.divIcon({ className: "cam-icon " + (c.src === "DGT" ? "dgt" : ""), html: "<span></span>", iconSize: [18, 14] }), keyboard: false,
    }).bindPopup(() => camPopup(c), { maxWidth: 360, minWidth: 260 })));
    camsLayer.addTo(map);
    return;
  }
  if (key === "manual") {
    manualLayer && map.removeLayer(manualLayer);
    if (!on) return;
    manualLayer = L.layerGroup(STATIONS.filter(s => s.src === "AEMET" && s.st === "na").map(s =>
      L.circleMarker([s.lat, s.lon], { radius: 3.5, weight: 1, color: "#5f3dc4", fillColor: "#9775fa", fillOpacity: 0.85 })
        .bindTooltip(`${esc(s.name)} · AEMET ${esc((s.notes || "").toLowerCase())} (${s.id})`)));
    manualLayer.addTo(map);
    return;
  }
  if (key === "cynp") {   // Clima y Nieve Pirineos: solo la situación (y solo en modo edición); el clic abre su página
    cynpLayer && map.removeLayer(cynpLayer); cynpLayer = null;
    if (!on || !(typeof Editor !== "undefined" && Editor.on)) return;
    cynpLayer = L.layerGroup(INTERP_ONLY.filter(s => s.src === "CYNP" && s.st !== "na").map(s =>
      L.circleMarker([s.lat, s.lon], { radius: 4, weight: 1, color: "#0b7285", fillColor: "#3bc9db", fillOpacity: 0.9 })
        .bindTooltip(`${esc(s.name)}${s.alt != null ? ` (${s.alt} m)` : ""} · Clima y Nieve Pirineos`)
        .on("click", () => s.link && window.open(s.link, "_blank", "noopener"))));
    cynpLayer.addTo(map);
    return;
  }
  if (key === "refugios") {   // refugios con parte diario: el clic abre su ficha (último parte y serie diaria)
    refLayer && map.removeLayer(refLayer);
    if (!on) return;
    refLayer = L.layerGroup(STATIONS.filter(s => s.src === "REFUGIO" && s.st !== "na").map(s =>
      L.circleMarker([s.lat, s.lon], { radius: 5, weight: 1.5, color: "#2b8a3e", fillColor: s.st === "ok" ? "#94d82d" : "#ced4da", fillOpacity: 0.95 })
        .bindTooltip(`${esc(s.name)}${s.alt != null ? ` (${s.alt} m)` : ""}${s.st === "ok" && s.t ? ` · parte del ${new Date(s.t * 1000).toLocaleDateString("es-ES", { day: "numeric", month: "numeric" })}` : " · sin parte reciente"}`)
        .on("click", () => openStation(s.id))));
    refLayer.addTo(map);
    return;
  }
  if (key === "radar") {
    if (!on) { Radar.stop(); refreshTimebar(); return; }
    try { await Radar.start(); }
    catch { S.layers.radar = false; $("#lyr-radar").checked = false; return toast("El radar no está disponible ahora."); }
    refreshTimebar(true);
    return;
  }
  if (key === "sat" || key === "li") {
    if (key === "sat" && !on) { satLayer && map.removeLayer(satLayer); satLayer = null; }
    if (key === "li" && !on) { liLayer && map.removeLayer(liLayer); liLayer = null; }
    SatPre.reset();
    refreshTimebar(true);
  }
}

function camPopup(c) {
  const img = c.img ? `<a href="${esc(c.link)}" target="_blank" rel="noopener"><img class="cam-img" src="${esc(c.link)}?t=${Date.now()}" alt="Imagen de la cámara" loading="lazy"></a>` : "";
  return `<div class="cam-pop"><b>${esc(c.name)}</b>${c.src === "DGT" ? ` <span class="tag">DGT</span>` : ""}
    ${c.notes ? `<div class="muted">${esc(c.notes)}</div>` : ""}${img}
    <a class="btn-link" href="${esc(c.link)}" target="_blank" rel="noopener">${c.img ? "Abrir imagen" : "Ver la cámara"} ↗</a></div>`;
}


/* ---------- menús de la barra superior: radar, satélite y modelos */
function applyHide() {
  document.body.classList.toggle("hide-stations",
    !!((S.layers.arome && $("#arome-hide").checked) || (S.layers.radar && $("#radar-hide").checked)
       || ((S.layers.sat || S.layers.li) && $("#sat-hide").checked)
       || (S.layers.interp && S.interpHide && !currentDef().hydro)));
  syncLegendCtl();
}
/* ocultar los números de las estaciones dejando solo la interpolación */
function setInterpHide(on) {
  S.interpHide = on; savePrefs();
  $("#interp-hide").checked = on;
  applyHide();
}
function setLayer(key, on) {
  if (!!S.layers[key] === on) return Promise.resolve();
  $("#lyr-" + key).checked = on;
  S.layers[key] = on; savePrefs();
  return toggleLayer(key);
}
const CHOOSE = {
  radar: async v => {
    if (v === "off") return setLayer("radar", false);
    Radar.setMode(v);
    if (S.layers.radar) refreshTimebar(true); else await setLayer("radar", true);
  },
  sat: async v => {
    if (v === "off") return setLayer("sat", false);
    const changed = S.sat !== v;
    S.sat = v; savePrefs();
    if (!S.layers.sat) return setLayer("sat", true);
    if (changed) { SatPre.reset(); satLayer && map.removeLayer(satLayer); satLayer = null; await toggleLayer("sat"); }
  },
  model: async v => {
    if (v === "off") return setLayer("arome", false);
    if (!S.layers.arome) await setLayer("arome", true);
    if (S.layers.arome) Arome.setVar(v);
  },
};
function closeMenus() {
  $$(".tool-menu").forEach(m => (m.hidden = true));
  $$(".map-tools [data-menu]").forEach(b => b.setAttribute("aria-expanded", "false"));
}
/* botones de radar, satélite y modelos: un clic enciende con la última opción usada (radar en baja
   resolución, satélite GeoColor y modelo temperatura la primera vez) y abre su menú; otro clic apaga.
   La flecha ▾ solo abre o cierra el menú. */
const LAST_KEY = { radar: "aragonwx-radar-last", model: "aragonwx-model-last" };
function lastOpt(kind) {
  if (kind === "sat") return SATNAME[S.sat] ? S.sat : "geo";
  try { return localStorage.getItem(LAST_KEY[kind]) || (kind === "radar" ? "zl" : "t2m"); } catch { return kind === "radar" ? "zl" : "t2m"; }
}
function rememberOpt(kind, v) {
  if (v === "off" || !LAST_KEY[kind]) return;
  try { localStorage.setItem(LAST_KEY[kind], v); } catch {}
}
const TOOL_KIND = { "btn-radar": "radar", "btn-sat": "sat", "btn-model": "model" };
const toolOn = k => (k === "radar" ? !!S.layers.radar : k === "sat" ? !!(S.layers.sat || S.layers.li) : !!S.layers.arome);
function initToolMenus() {
  $$(".map-tools [data-menu]").forEach(b => b.addEventListener("click", async e => {
    e.stopPropagation();
    const kind = TOOL_KIND[b.id];
    if (isMobile()) { Mobile.closePanel(); if (S.side) closeSide(); }
    // en la barra inferior del móvil no hay flecha: encendido, el botón abre o cierra su menú (que tiene «Apagado»)
    const tab = isMobile() && !document.body.classList.contains("compare") && toolOn(kind);
    if (kind && !tab && !e.target.closest(".caret")) {
      const m = $("#" + b.dataset.menu);
      closeMenus();
      if (toolOn(kind)) {   // encendido: se apaga
        await CHOOSE[kind]("off");
        if (kind === "sat" && S.layers.li) await setLayer("li", false);
      } else {
        await CHOOSE[kind](lastOpt(kind));
        m.hidden = false; b.setAttribute("aria-expanded", "true");   // menú abierto para cambiar de opción
      }
      syncTools();
      return;
    }
    const m = $("#" + b.dataset.menu), open = m.hidden;
    closeMenus();
    m.hidden = !open;
    b.setAttribute("aria-expanded", String(open));
  }));
  $$(".tool-menu").forEach(m => m.addEventListener("click", e => e.stopPropagation()));
  document.addEventListener("click", closeMenus);
  document.addEventListener("keydown", e => { if (e.key === "Escape") closeMenus(); });
  for (const [box, kind] of [["#radar-opts", "radar"], ["#radar-acc", "radar"], ["#sat-opts", "sat"], ["#model-opts", "model"]]) {
    $$(box + " button").forEach(b => b.addEventListener("click", async () => { rememberOpt(kind, b.dataset.v); await CHOOSE[kind](b.dataset.v); syncTools(); }));
  }
  $("#radar-hide").addEventListener("change", applyHide);
  $("#sat-hide").addEventListener("change", applyHide);
  $$("#sat-win button").forEach(b => b.addEventListener("click", () => {
    satWin = +b.dataset.w;
    try { localStorage.setItem(SAT_WIN_KEY, String(satWin)); } catch {}
    if ((S.layers.sat || S.layers.li) && !S.layers.radar) refreshTimebar(true);
    syncTools();
  }));
  $("#radar-anim").addEventListener("click", () => AnimExport.open("radar"));
  $("#sat-anim").addEventListener("click", () => AnimExport.open("sat"));
  $$("#radar-win button").forEach(b => b.addEventListener("click", () => {
    Radar.setWin(+b.dataset.w);
    if (S.layers.radar) refreshTimebar(true);
    syncTools();
  }));
  syncTools();
}
const SATNAME = { ir: "Infrarrojo", vis: "Visible", geo: "GeoColor" };
const MODELNAME = { pr1: "lluvia 1 h", pacc: "acumulada", gust: "racha", wind: "viento", t2m: "temperatura", snow: "nieve", cota: "cota de nieve", tx: "máxima del día", tn: "mínima del día", gx: "racha máxima del día" };
function syncTools() {
  if (!$("#btn-radar")) return;
  const rm = S.layers.radar ? Radar.mode() : "off", sm = S.layers.sat ? S.sat : "off", am = S.layers.arome ? Arome.current() : "off";
  const mark = (box, v) => $$(box + " button").forEach(b => b.classList.toggle("on", b.dataset.v === v));
  mark("#radar-opts", rm); mark("#radar-acc", rm);
  const rw = typeof Radar === "undefined" ? 3 : Radar.win();   // syncTools corre antes de cargar radar.js
  $$("#radar-win button").forEach(b => b.classList.toggle("on", +b.dataset.w === rw));
  $$("#sat-win button").forEach(b => b.classList.toggle("on", +b.dataset.w === satWin));
  $("#radar-winbox").hidden = rm.startsWith("a"); mark("#sat-opts", sm); mark("#model-opts", am);
  const state = (btn, on, txt) => { $(btn).classList.toggle("on", on); $(btn + " .tool-state").textContent = txt; };
  state("#btn-radar", rm !== "off", ({ zh: "alta resolución", zl: "baja resolución", v: "velocidad" }[rm] || (rm.startsWith("a") ? `lluvia ${rm.slice(1)} h` : "")));
  state("#btn-sat", sm !== "off" || !!S.layers.li, [sm !== "off" && SATNAME[sm].toLowerCase(), S.layers.li && "rayos"].filter(Boolean).join(" + "));
  state("#btn-model", am !== "off", am !== "off" ? Arome.modelShort() + " · " + MODELNAME[am] : "");
  applyHide();
}

/* ---------- barra de tiempo: radar, satélite, rayos y animación AEMET */
const SAT_LAYERS = { ir: "mtg_fd:ir105_hrfi", vis: "mtg_fd:vis06_hrfi", geo: "mtg_fd:rgb_geocolour" };
const EUM_WMS = "https://view.eumetsat.int/geoserver/ows";
let TB = { frames: [], i: 0, timer: null };

/* animación del satélite: últimas 1-24 h (recordado en este navegador); cada 10 min hasta 6 h y cada
   30 min en 12 y 24 h (para no pedir cientos de imágenes); EUMETSAT va con ~20 min de retraso */
const SAT_WIN_KEY = "aragonwx-sat-win";
let satWin = 3;
try { satWin = [1, 3, 6, 12, 24].includes(+localStorage.getItem(SAT_WIN_KEY)) ? +localStorage.getItem(SAT_WIN_KEY) : 3; } catch {}
function satTimes() {
  const step = (satWin > 6 ? 30 : 10) * 60e3, last = Math.floor((Date.now() - 20 * 60e3) / step) * step;
  const n = Math.round(satWin * 3600e3 / step) + 1;
  return Array.from({ length: n }, (_, k) => last - (n - 1 - k) * step);
}

/* animación del satélite y los rayos: al reproducir se precarga una imagen por momento, del tamaño de la
   vista (GetMap de EUMETSAT, 6 a la vez), y se enseña como imagen sobre el mapa; con las teselas WMS, al
   cambiar de hora rápido no daba tiempo a cargarlas y no se veía nada. La animación espera a que esté la
   siguiente. Al mover el mapa se vuelve a las teselas (y, si está en marcha, se precarga la vista nueva). */
const SatPre = (() => {
  let key = "", imgs = new Map(), token = 0, todo = 0, total = 0, jobs = [], ji = 0, running = 0;
  const ov = { sat: null, li: null };
  const kinds = () => [S.layers.sat && "sat", S.layers.li && "li"].filter(Boolean);
  const tOf = t => { const c = Math.min(t, Date.now() - 20 * 60e3); return c - (c % 600e3); };
  const viewKey = () => { const z = map.getSize(); return [S.sat, kinds().join(), map.getBounds().toBBoxString(), z.x, z.y].join("|"); };
  let bounds = null;
  function url(k, t) {
    const crs = map.options.crs, b = map.getBounds(), sw = crs.project(b.getSouthWest()), ne = crs.project(b.getNorthEast()), z = map.getSize();
    const W = Math.min(1600, Math.round(z.x * Math.min(2, window.devicePixelRatio || 1))), H = Math.round(W * z.y / z.x);
    return `${EUM_WMS}?service=WMS&request=GetMap&version=1.3.0&layers=${k === "sat" ? SAT_LAYERS[S.sat] : "mtg_fd:li_afa"}&styles=`
      + `&format=${k === "sat" ? "image/jpeg" : "image/png"}&transparent=true&crs=EPSG:3857&bbox=${sw.x},${sw.y},${ne.x},${ne.y}`
      + `&width=${W}&height=${H}&time=${new Date(tOf(t)).toISOString().slice(0, 19)}Z`;
  }
  function hide() { for (const k in ov) if (ov[k]) { map.removeLayer(ov[k]); ov[k] = null; } }
  function reset() { token++; imgs = new Map(); key = ""; todo = total = 0; jobs = []; ji = 0; running = 0; hide(); }
  /* precarga lo que falte de esos momentos (si la vista ha cambiado, empieza de cero) */
  function load(frames) {
    if (!kinds().length) return;
    const k = viewKey();
    if (k !== key) { reset(); key = k; bounds = map.getBounds(); }
    for (const f of frames) for (const kk of kinds()) {
      const id = kk + tOf(f.t);
      if (!imgs.has(id)) { imgs.set(id, null); jobs.push([id, url(kk, f.t)]); todo++; total++; }
    }
    const my = token;
    const next = () => {
      if (my !== token || ji >= jobs.length) { running--; return; }
      const [id, u] = jobs[ji++], im = new Image();
      im.crossOrigin = "anonymous";
      im.onload = im.onerror = e => { if (my !== token) return; imgs.set(id, e.type === "load" ? im : false); todo--; next(); };
      im.src = u;
    };
    while (running < 6 && ji < jobs.length) { running++; next(); }
  }
  /* ¿se puede pasar a ese momento? (sus imágenes ya han llegado, o han fallado) */
  const ready = t => key === viewKey() && kinds().every(kk => imgs.get(kk + tOf(t)) != null);
  /* enseña ese momento con las imágenes precargadas; false si no están (entonces van las teselas) */
  function show(t) {
    if (!key || key !== viewKey() || !kinds().every(kk => imgs.get(kk + tOf(t)))) { hide(); return false; }
    for (const kk of kinds()) {
      const src = imgs.get(kk + tOf(t)).src;
      if (!ov[kk]) ov[kk] = L.imageOverlay(src, bounds, { pane: kk === "sat" ? "sat" : "radar", opacity: 0.9, interactive: false, crossOrigin: "anonymous" }).addTo(map);
      else ov[kk].setUrl(src);
    }
    for (const kk of ["sat", "li"]) if (!kinds().includes(kk) && ov[kk]) { map.removeLayer(ov[kk]); ov[kk] = null; }
    return true;
  }
  const progress = () => (todo > 0 ? `Cargando imágenes ${total - todo}/${total}…` : "");
  return { load, ready, show, reset, hide, progress, active: () => !!key };
})();

function refreshTimebar(goLast) {
  if (S.anim === "obs10" || S.anim === "arome") return;
  const radarOn = S.layers.radar && Radar.ready(), satOn = S.layers.sat || S.layers.li;
  if (!radarOn && !satOn) { stopTimebar(); return; }
  let frames;
  if (radarOn) frames = Radar.frames();
  else frames = satTimes().map(t => ({ t }));
  TB.frames = frames;
  S.anim = "layers";
  const r = $("#tb-range");
  r.max = frames.length - 1;
  if (goLast || TB.i >= frames.length) TB.i = frames.length - 1;
  r.value = TB.i;
  $("#timebar").hidden = false;
  $("#tb-what").textContent = $("#tb-what").dataset.base = [radarOn && ("Radar · " + Radar.MODES[Radar.mode()].label.toLowerCase()), S.layers.sat && "Satélite", S.layers.li && "Rayos"].filter(Boolean).join(" · ");
  showFrame(TB.i);
}

function showFrame(i) {
  TB.i = +i;
  if (S.anim === "obs10") return showObs10Frame(TB.i);
  if (S.anim === "arome") return Arome.show(TB.i);
  const f = TB.frames[TB.i];
  if (!f) return;
  const long = TB.frames.at(-1).t - TB.frames[0].t > 6 * 3600e3;   // ventanas largas: con el día
  $("#tb-label").textContent = new Date(f.t).toLocaleString("es-ES", long ? { weekday: "short", hour: "2-digit", minute: "2-digit" } : { hour: "2-digit", minute: "2-digit" }) + (f.nowcast ? " (previsión)" : "");
  if (S.layers.radar && f.rf) Radar.show(f.rf);
  const satT = new Date(Math.min(f.t, Date.now() - 20 * 60e3) - (Math.min(f.t, Date.now() - 20 * 60e3) % 600e3)).toISOString().slice(0, 19) + "Z";
  // con las imágenes precargadas (animación), las teselas se quedan quietas y transparentes
  const pre = (S.layers.sat || S.layers.li) && SatPre.show(f.t);
  if (satLayer) satLayer.setOpacity(pre ? 0 : 0.9);
  if (liLayer) liLayer.setOpacity(pre ? 0 : 0.9);
  if (pre) return;
  if (S.layers.sat) {
    if (!satLayer) satLayer = L.tileLayer.wms(EUM_WMS, { layers: SAT_LAYERS[S.sat], format: "image/jpeg", transparent: false, version: "1.3.0", pane: "sat", opacity: 0.9, attribution: "EUMETSAT", time: satT }).addTo(map);
    else satLayer.setParams({ time: satT });
  }
  if (S.layers.li) {
    if (!liLayer) liLayer = L.tileLayer.wms(EUM_WMS, { layers: "mtg_fd:li_afa", format: "image/png", transparent: true, version: "1.3.0", pane: "radar", opacity: 0.9, attribution: "EUMETSAT", time: satT }).addTo(map);
    else liLayer.setParams({ time: satT });
  }
}

function stopTimebar() {
  clearInterval(TB.timer); TB.timer = null;
  SatPre.reset();
  $("#tb-play").textContent = "▶";
  if (S.anim === "obs10") { S.anim = null; $("#anim-btn").textContent = "▶ Animar las últimas 24 h de AEMET"; render(); refreshTimebar(true); return; }
  S.anim = null;
  $("#timebar").hidden = true;
}

map.on("moveend", () => {
  if (S.anim === "obs10") showObs10Frame(TB.i);
  if (S.anim === "layers" && SatPre.active() && !TB.timer) showFrame(TB.i);   // parada: vuelve a las teselas de la vista nueva
  if (S.side === "rank") openRanking();
});
$("#tb-range").addEventListener("input", e => { clearInterval(TB.timer); TB.timer = null; $("#tb-play").textContent = "▶"; showFrame(e.target.value); });
/* velocidad de la animación (×1 … ×4; se recuerda en este navegador) */
const TB_SPEEDS = [1, 2, 3, 4], TB_SPEED_KEY = "aragonwx-tb-speed";
let tbSpeed = 1;
try { tbSpeed = TB_SPEEDS.includes(+localStorage.getItem(TB_SPEED_KEY)) ? +localStorage.getItem(TB_SPEED_KEY) : 1; } catch {}
function tbSpeedLabel() { $("#tb-speed").textContent = "×" + String(tbSpeed).replace(".", ","); }
function tbPlay() {
  clearInterval(TB.timer);
  $("#tb-play").textContent = "⏸";
  const base = S.anim === "obs10" ? 350 : S.anim === "arome" ? 650 : Math.max(150, Math.min(700, 12600 / TB.frames.length));   // radar: ~13 s la vuelta si hay muchas
  const sat = () => S.anim === "layers" && (S.layers.sat || S.layers.li);
  if (sat()) SatPre.load(TB.frames);
  TB.timer = setInterval(() => {
    const n = TB.frames.length, j = (TB.i + 1) % n;
    if (sat()) {
      SatPre.load(TB.frames);   // si se ha movido el mapa, precarga la vista nueva
      const msg = SatPre.progress();
      $("#tb-what").textContent = msg || $("#tb-what").dataset.base || "";
      if (!SatPre.ready(TB.frames[j].t)) return;   // espera a que llegue la siguiente imagen
    }
    TB.i = j;
    $("#tb-range").value = TB.i;
    showFrame(TB.i);
  }, Math.max(40, base / tbSpeed));
}
$("#tb-play").addEventListener("click", () => {
  if (TB.timer) { clearInterval(TB.timer); TB.timer = null; $("#tb-play").textContent = "▶"; return; }
  tbPlay();
});
tbSpeedLabel();
$("#tb-speed").addEventListener("click", e => {   // clic: más rápido; Mayús+clic o clic derecho: más lento
  const i = TB_SPEEDS.indexOf(tbSpeed), slower = e.shiftKey;
  tbSpeed = TB_SPEEDS[(i + (slower ? TB_SPEEDS.length - 1 : 1)) % TB_SPEEDS.length];
  try { localStorage.setItem(TB_SPEED_KEY, tbSpeed); } catch {}
  tbSpeedLabel();
  if (TB.timer) tbPlay();
});
$("#tb-speed").addEventListener("contextmenu", e => {
  e.preventDefault();
  const i = TB_SPEEDS.indexOf(tbSpeed);
  tbSpeed = TB_SPEEDS[Math.max(0, i - 1)];
  try { localStorage.setItem(TB_SPEED_KEY, tbSpeed); } catch {}
  tbSpeedLabel();
  if (TB.timer) tbPlay();
});

/* animación de las observaciones diezminutales de AEMET */
async function startObs10Anim() {
  if (S.layers.arome) { S.layers.arome = false; $("#lyr-arome").checked = false; Arome.stop(); }
  $("#anim-btn").textContent = "Cargando…";
  await ensureObs10();
  $("#anim-btn").textContent = "▶ Animar las últimas 24 h de AEMET";
  if (!OBS10) return toast("Las observaciones de AEMET aún no están disponibles.");
  const t0 = Date.parse(OBS10.t0);
  TB.frames = Array.from({ length: OBS10.n }, (_, k) => ({ t: t0 + k * OBS10.step * 1000, k }));
  S.anim = "obs10";
  $("#anim-btn").textContent = "■ Parar la animación";
  const r = $("#tb-range");
  r.max = TB.frames.length - 1; r.value = TB.i = TB.frames.length - 1;
  $("#timebar").hidden = false;
  $("#tb-what").textContent = "AEMET · cada 10 min";
  showObs10Frame(TB.i);
}

function obs10Value(d, v, k) {
  if (v === "ta") return d.ta?.[k];
  if (v === "hr") return d.hr?.[k];
  if (v === "gust") return d.vmax?.[k] != null ? Math.round(d.vmax[k] * 3.6) : null;
  if (v === "p1") {
    const a = d.p10 || []; let s = 0, any = false;
    for (let j = Math.max(0, k - 5); j <= k; j++) if (a[j] != null) { s += a[j]; any = true; }
    return any ? Math.round(s * 10) / 10 : null;
  }
  return null;
}

function showObs10Frame(k) {
  const def = VARS[S.v];
  const f = TB.frames[k];
  $("#tb-label").textContent = new Date(f.t).toLocaleString("es-ES", { weekday: "short", hour: "2-digit", minute: "2-digit" });
  stationsLayer && map.removeLayer(stationsLayer);
  stationsLayer = L.layerGroup();
  const view = map.getBounds().pad(0.15);
  for (const [id, d] of Object.entries(OBS10.data)) {
    const m = OBS10.meta[id]; if (!m || !view.contains([m[1], m[2]]) || S.hidden.has(id)) continue;
    if (S.onlyAr && !inAragon(BYID.get(id) || { lat: m[1], lon: m[2] })) continue;
    const v = obs10Value(d, S.v, k);
    if (v == null || !passFilter(v)) continue;
    const c = colorFor(def.scale, v);
    const mk = L.marker([m[1], m[2]], { keyboard: false, icon: L.divIcon({ className: "vm-wrap", iconSize: null, html: `<span class="vm official" style="background:${c};color:${inkFor(c)}">${fmt(v, def.dec)}</span>` }) });
    mk.on("click", () => openStation(id));
    mk.bindTooltip(esc(BYID.get(id)?.name || m[0]), { direction: "top", offset: [0, -8] });
    stationsLayer.addLayer(mk);
  }
  stationsLayer.addTo(map);
}

/* ---------------------------------------------------------- móvil */
/* Barra inferior con los botones, hojas que suben desde abajo (de una en una) y buscador a todo el ancho.
   Al comparar (dos mapas) la pantalla es pequeña y se mantiene la disposición compacta de siempre. */
const isMobile = () => innerWidth <= 820;
const Mobile = (() => {
  const body = document.body;
  let moving = false;
  map.on("movestart", () => (moving = true)).on("moveend", () => (moving = false));
  const syncBtn = () => {
    const on = body.classList.contains("controls-open");
    $("#btn-vars").classList.toggle("on", on);
    $("#btn-vars").setAttribute("aria-expanded", String(on));
  };
  function closePanel() { body.classList.remove("controls-open"); syncBtn(); }
  function panel() {
    const open = !body.classList.contains("controls-open");
    if (open) { closeMenus(); if (S.side) closeSide(); }
    body.classList.toggle("controls-open", open);
    syncBtn();
  }
  function search(open) {
    body.classList.toggle("search-open", open);
    $("#btn-search").setAttribute("aria-expanded", String(open));
    if (open) $("#search").focus(); else { $("#search").value = ""; $("#search-results").hidden = true; }
  }
  /* la estación elegida no se queda debajo de su ficha */
  function reveal(lat, lon) {
    if (!isMobile()) return;
    const go = () => {
      if (!S.side || $("#side").hidden) return;
      const free = $("#side").getBoundingClientRect().top - $("#map").getBoundingClientRect().top;
      const p = map.latLngToContainerPoint([lat, lon]);
      if (free > 90 && (p.y > free - 30 || p.y < 50)) map.panBy([0, p.y - free / 2 - 15]);
    };
    if (moving) map.once("moveend", go); else setTimeout(go, 60);   // si el mapa vuela hacia ella, se coloca al llegar
  }
  /* deslizar hacia abajo desde la parte alta de una hoja la cierra */
  function swipe(el, close) {
    let y0 = null, x0 = 0;
    el.addEventListener("touchstart", e => {
      const t = e.touches[0];
      y0 = e.touches.length === 1 && t.clientY - el.getBoundingClientRect().top < 64 && $(".dock-scroll", el).scrollTop <= 0 ? t.clientY : null;
      x0 = t.clientX;
    }, { passive: true });
    el.addEventListener("touchend", e => {
      if (y0 == null || !isMobile()) return;
      const t = e.changedTouches[0], dy = t.clientY - y0;
      if (dy > 60 && dy > 2 * Math.abs(t.clientX - x0)) close();
      y0 = null;
    }, { passive: true });
  }
  function init(toggle) {
    $("#btn-vars").addEventListener("click", toggle);
    $("#btn-search").addEventListener("click", () => search(true));
    // en «click» y no antes: si se quitara al tocar, el mismo toque caería en la lupa que hay debajo
    $("#search-close").addEventListener("mousedown", e => e.preventDefault());
    $("#search-close").addEventListener("click", () => { search(false); $("#search").blur(); });
    $("#search").addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== $("#search")) search(false); }, 200));
    $("#m-compare").addEventListener("click", () => { closePanel(); $("#btn-compare").click(); });
    $("#m-theme").addEventListener("click", () => $("#theme-toggle").click());
    // al elegir variable se cierra el panel para ver el mapa; tocar el mapa también lo cierra
    $("#var-groups").addEventListener("click", e => { if (isMobile() && e.target.closest("button")) closePanel(); });
    $("#map").addEventListener("pointerdown", () => { if (isMobile()) closePanel(); });
    swipe($("#controls"), closePanel);
    swipe($("#side"), closeSide);
    // la leyenda y la barra de tiempo cambian de alto: lo que va encima se coloca con estas medidas
    const ro = new ResizeObserver(() => {
      body.style.setProperty("--lg-h", $("#legend").offsetHeight + "px");
      body.style.setProperty("--tb-h", ($("#timebar").offsetHeight ? $("#timebar").offsetHeight + 6 : 0) + "px");
    });
    ro.observe($("#legend")); ro.observe($("#timebar"));
  }
  return { init, panel, closePanel, reveal };
})();

/* ---------------------------------------------------------- panel lateral */
function openSide(kind, html) {
  if (isMobile()) { Mobile.closePanel(); closeMenus(); }
  S.side = kind;
  document.body.classList.toggle("side-wide", S.wide && (kind === "station" || kind === "point"));
  $("#side-body").innerHTML = html;
  $("#side").hidden = false;
  document.body.classList.add("side-open");
  $("#btn-rank").classList.toggle("on", kind === "rank");
  $("#btn-sum").classList.toggle("on", kind === "summary");
}
function closeSide() {
  S.side = null; S.sel = null;
  document.body.classList.remove("side-wide");
  $("#side").hidden = true;
  document.body.classList.remove("side-open");
  $("#btn-rank").classList.remove("on");
  $("#btn-sum").classList.remove("on");
  selMarker && map.removeLayer(selMarker);
  if (location.hash.includes("/")) history.replaceState(null, "", location.pathname + location.search);
}
let selMarker = null;

function tile(label, val, unit, color, sub) {
  return `<div class="tile" style="--c:${color || "var(--muted)"}"><span class="tl">${label}</span>
    <span class="tv num">${val}<small>${val === "–" ? "" : unit}</small></span>${sub ? `<span class="ts">${sub}</span>` : ""}</div>`;
}

const QTXT = { C: ["Contrastada", "ok"], D: ["Dudosa", "bad"] };

function openStation(id, fly = true) {
  const s = BYID.get(id);
  const o10 = OBS10?.data?.[id];
  if (!s && !o10) return;
  S.sel = id;
  const st = s || { id, src: "AEMET", name: OBS10.meta[id][0], lat: OBS10.meta[id][1], lon: OBS10.meta[id][2], alt: OBS10.meta[id][3], st: "ok", q: "----" };
  selMarker && map.removeLayer(selMarker);
  selMarker = L.circleMarker([st.lat, st.lon], { radius: 16, color: cssVar("--accent") || "#e8590c", weight: 3, fill: false, interactive: false }).addTo(map);
  if (fly && map.getZoom() < 10) map.flyTo([st.lat, st.lon], 10, { duration: 0.6 });
  history.replaceState(null, "", `#${S.v}/${encodeURIComponent(id)}`);

  const src = SOURCES[st.src] || { name: st.src };
  const q = st.q || "----";
  const qbadge = (k, i) => QTXT[q[i]] ? `<span class="badge ${QTXT[q[i]][1]}">${k}: ${QTXT[q[i]][0]}</span>` : "";
  const ok = st.st === "ok";
  const tiles = [
    tile("Actual", fmt(st.ta), "°C", st.ta != null && colorFor("temp", st.ta), st.t ? hhmm(st.t) : ""),
    tile("Máxima", fmt(st.tx), "°C", st.tx != null && colorFor("temp", st.tx), [st.tx != null && st.xt ? `a las ${hhmm(st.xt)}` : "", st.xn != null ? normTxt(st, "x") : ""].filter(Boolean).join("<br>")),
    tile("Mínima", fmt(st.tn), "°C", st.tn != null && colorFor("temp", st.tn), [st.tn != null && st.nt ? `a las ${hhmm(st.nt)}` : "", st.nn != null ? normTxt(st, "n") : ""].filter(Boolean).join("<br>")),
    tile("Lluvia hoy", fmt(st.pr), "mm", st.pr != null && colorFor("prec", st.pr)),
    tile("Última hora", fmt(st.p1), "mm", st.p1 != null && colorFor("prec1h", st.p1)),
    tile("24 horas", fmt(st.p24), "mm", st.p24 != null && colorFor("prec", st.p24)),
    tile("Racha máx.", fmt(st.gust, 0), "km/h", st.gust != null && colorFor("wind", st.gust), st.gust != null ? [st.gd != null && qFlag(st.q, 3) !== "D" ? `del ${dirName(st.gd)}` : "", st.gt ? `a las ${hhmm(st.gt)}` : ""].filter(Boolean).join(" · ") : ""),
    tile("Viento", fmt(st.ws, 0), "km/h", st.ws != null && colorFor("wind", st.ws), [st.wd != null && st.ws && qFlag(st.q, 3) !== "D" ? `del ${dirName(st.wd)}` : "", st.wg != null ? `racha ${fmt(st.wg, 0)}` : ""].filter(Boolean).join(" · ")),
    tile("Humedad", fmt(st.hr, 0), "%", st.hr != null && colorFor("hum", st.hr)),
    st.snow != null ? tile("Nieve", fmt(st.snow, 0), "cm", colorFor("snowDepth", st.snow)) : "",
  ].join("");
  const isRef = st.src === "REFUGIO";
  const status = isRef ? (st.t ? `Último parte: ${new Date(st.t * 1000).toLocaleDateString("es-ES")} (de las 10 h del día anterior a las 10 h)` : "Sin partes recientes")
    : st.st === "ok" ? `Último dato ${ago(st.t)}` : st.st === "off" ? `<b class="bad-txt">Sin datos recientes</b>${st.t ? ` (último ${ago(st.t)})` : ""}` : "Esta red no se descarga ahora mismo";
  const html = `
    <div class="eyebrow"><span class="src-dot" style="--c:${src.color || "#888"}"></span>${esc(src.name)}${st.prov ? ` · ${({ H: "Huesca", Z: "Zaragoza", T: "Teruel", S: "Soria" })[st.prov] || ""}` : ""}</div>
    <h2 class="st-name">${esc(st.name)}</h2>
    <div class="st-meta">${st.alt != null ? `<span class="tag"${st.ae ? ' title="Estimada con el modelo digital del terreno"' : ""}>${st.ae ? "≈ " : ""}${Math.round(st.alt)} m</span>` : ""}<span class="tag mono">${esc(st.id)}</span>${st.n0 ? `<span class="tag" title="Nombre en la red">${esc(st.n0)}</span>` : ""}
      ${st.model ? `<span class="tag">${esc(st.model)}</span>` : ""}</div>
    <p class="st-status">${status}</p>
    ${qcReason(st) ? `<p class="qc-why"><b>${S.rainRaw ? "El control de calidad la oculta" : "Oculta por el control de calidad"}</b> en ${esc(currentDef().label.toLowerCase())}: ${esc(qcReason(st))}.${S.rainRaw ? "" : " Se puede ver con «Sin control de calidad» en la leyenda."}</p>` : ""}
    ${dupOthers(st).length ? `<p class="hint">Es la misma estación que ${dupOthers(st).map(o => `<button class="link-btn small" data-goto="${esc(o.id)}">${esc(o.name)}</button>`).join(", ")}
      (coinciden la máxima, la mínima y la lluvia día a día): en el mapa y en la interpolación solo se usa una.</p>` : ""}
    ${isRef ? `<div id="ref-box"></div>` : ok ? `<div class="tiles">${tiles}</div>` : ""}
    ${ok && !isRef && st.pj?.length ? `<p class="hint rain-when" title="Cuándo ha ido subiendo hoy la lluvia de esta estación (lecturas cada ~10 min; lo que sube de golpe sin que llueva en las vecinas se oculta)"><b>Cuándo ha sumado lluvia hoy:</b> ${st.pj.map(([t, mm]) => `${hhmm(t)} <span class="${mm >= 1 ? "bad-txt" : ""}">+${fmt(mm)}</span>`).join(" · ")}</p>` : ""}
    <div class="badges">${qbadge("Máx", 0)}${qbadge("Mín", 1)}${qbadge("Lluvia", 2)}${qbadge("Viento", 3)}
      ${st.rq ? `<span class="badge warn" title="Lluvia oculta por el control automático: ${esc(st.rq)}">${S.rainRaw && st.rqv ? "Lluvia que se oculta" : "Lluvia oculta"}</span>` : ""}
      ${st.gq ? `<span class="badge warn" title="Racha oculta por el control automático: ${esc(st.gq)}">${S.rainRaw && st.gqv ? "Racha que se oculta" : "Racha oculta"}</span>` : ""}
      ${st.sq ? `<span class="badge warn" title="Datos ocultos por el control automático: ${esc(st.sq)}">${S.rainRaw && st.sqv ? "Datos que se ocultan" : "Datos ocultos"}</span>` : ""}
      ${st.hq ? `<span class="badge warn" title="Humedad oculta por el control automático: ${esc(st.hq)}">${S.rainRaw && st.hqv ? "Humedad que se oculta" : "Humedad oculta"}</span>` : ""}
      ${st.gap ? `<span class="badge warn" title="La estación ha tenido hoy alguna interrupción (${esc(st.gap)}): los datos del día afectados —máxima y mínima si se cortó el termómetro; también lluvia y racha si se cortó la estación— no estarían completos y no se muestran">Día incompleto</span>` : ""}
      ${st.tzs ? `<span class="badge warn" title="El contador de lluvia de esta estación se reinicia a otra hora; la lluvia de hoy se calcula sumando incrementos">Lluvia recalculada</span>` : ""}</div>
    ${st.qc?.length ? `<div class="qc-box" id="qc-box"></div>` : ""}
    ${st.notes && !/^tag=/.test(st.notes) ? `<p class="note">${esc(st.notes.replace(/\s*tag=\S+/, ""))}</p>` : ""}
    ${forecastTabsHTML(true)}
    <div class="chart-block" id="tab-obs"><div class="chart-title" id="chart-title"></div><div class="plot" id="plot-a"></div><div class="plot plot-sm" id="plot-b"></div></div>
    ${forecastBodyHTML(st.alt != null)}
    ${ok && !isRef && typeof Rarity !== "undefined" ? Rarity.stationHTML(st) : ""}
    <div id="rec-box"></div>
    <div class="side-actions">
      ${st.link ? `<a class="btn" href="${esc(st.link)}" target="_blank" rel="noopener">Ver en ${esc(src.name)} ↗</a>` : ""}
      <button class="btn ghost" id="btn-share">Copiar enlace</button>
      <button class="btn ghost" id="btn-hide" title="Ocultar esta estación del mapa hasta recargar la página (tecla Supr)">Ocultar <kbd>Supr</kbd></button>
    </div>`;
  openSide("station", html);
  $("#side-body").scrollTop = 0;
  Mobile.reveal(st.lat, st.lon);
  $$("#side-body [data-goto]").forEach(b => b.addEventListener("click", () => openStation(b.dataset.goto)));
  $("#btn-share").addEventListener("click", () => {
    navigator.clipboard?.writeText(location.href).then(() => toast("Enlace copiado."));
  });
  $("#btn-hide").addEventListener("click", () => hideStation(id));
  if (st.qc?.length) showQC(id);
  if (isRef) showRefugio(id);
  showRecords(st);
  setupForecast({ lat: st.lat, lon: st.lon, alt: st.alt, id, st });
  if (st.src === "AEMET") {
    $("#chart-title").textContent = "Cargando las últimas 24 horas…";
    ensureObs10().then(o => { if (S.sel !== id) return; const d = o?.data?.[id]; d ? plotObs10(id, d) : plotDaily(id); });
  } else plotDaily(id);
  if (typeof Editor !== "undefined" && Editor.on) Editor.stationForm(st);
}

/* ---------- partes de los refugios (out/refugios.json, de scraper/aragonwx/sources/refugios.py)
   El parte con fecha D cubre de las 10 h de D-1 a las 10 h de D; en el histórico se apunta a D-1. */
let REFS = null, REFS_TS = 0;
async function showRefugio(id) {
  if (!REFS || Date.now() - REFS_TS > 600e3) { REFS = await getJSON(DATA_URL + "refugios.json" + bust()).catch(() => REFS); REFS_TS = Date.now(); }
  const box = $("#ref-box"), ps = REFS?.partes?.[id];
  if (!box || S.sel !== id) return;
  if (!ps?.length) { box.innerHTML = `<p class="muted small">No hay partes de los últimos días.</p>`; return; }
  const d = s => { const [y, m, dd] = s.split("-"); return `${+dd}/${+m}`; };
  const c = (v, scale, dec = 1) => v == null ? "–" : `<span class="tag" style="background:${colorFor(scale, v)};color:${inkFor(colorFor(scale, v))}">${fmt(v, dec)}</span>`;
  // día natural al que se ha asignado cada extremo (refugios.py); «–»: el extremo de ese día está en otro parte
  const used = (v, day, bad) => v == null || !("ax" in (ps[0] || {})) ? "" : bad
    ? ` <span class="muted small" title="No se usa: la máxima es menor que la mínima (parte mal escrito)">✕</span>`
    : day
    ? ` <span class="muted small" title="Se usa como valor del ${d(day)}">→ ${d(day)}</span>`
    : ` <span class="muted small" title="No se usa: según la temperatura horaria de referencia, el extremo de ese día cae en otro parte">✕</span>`;
  box.innerHTML = `<table class="rank-table ref-table"><thead><tr><th>Parte</th><th>Máx.</th><th>Mín.</th><th>Precip.</th><th>Nieve</th></tr></thead><tbody>
    ${ps.map(p => `<tr title="De las 10 h del ${d(new Date(Date.parse(p.d) - 864e5).toISOString().slice(0, 10))} a las 10 h del ${d(p.d)}${p.met ? " · " + esc(p.met) : ""}">
      <td>${d(p.d)}</td><td>${c(p.tx, "temp")}${used(p.tx, p.ax, p.bad)}</td><td>${c(p.tn, "temp")}${used(p.tn, p.an, p.bad)}</td>
      <td>${c(p.pr, "prec")}${p.forma ? ` <span class="muted small">${esc(p.forma.toLowerCase())}</span>` : ""}</td>
      <td>${p.nieve != null ? `${fmt(p.nieve, 0)} cm` : "–"}</td></tr>`).join("")}</tbody></table>
    <p class="muted small">Parte manual del refugio: cada fecha recoge lo ocurrido desde las 10 h del día anterior. La flecha indica el día natural al que se asigna la máxima o la mínima, según la hora a la que ocurrió (temperatura horaria de referencia en el refugio); ✕, que ese día tiene su extremo en otro parte. La precipitación se apunta al día anterior, como en la red manual de AEMET.</p>`;
}

/* ---------- récords de la estación */
let RECS = null, RECS_TS = 0;
async function loadRecords() {
  if (!RECS || Date.now() - RECS_TS > 3600e3) { RECS = await getJSON(DATA_URL + "records.json" + bust()).catch(() => RECS); RECS_TS = Date.now(); }
  return RECS;
}
const RECDEF = [
  ["x_hi", "Máx. más alta", "°C", "temp", "tx", 1], ["x_lo", "Máx. más baja", "°C", "temp", "tx", -1],
  ["n_hi", "Mín. más alta", "°C", "temp", "tn", 1], ["n_lo", "Mín. más baja", "°C", "temp", "tn", -1],
  ["p_hi", "Lluvia en un día", "mm", "prec", "pr", 1], ["w_hi", "Racha máxima", "km/h", "wind", "gust", 1],
];
async function showRecords(st) {
  const id = st.id;
  let all = null;
  if (st.src === "AEMET") all = await AemetHist.records(id).catch(() => null);
  else all = (await loadRecords())?.stations?.[id];
  const box = $("#rec-box");
  if (!all || !box || S.sel !== id) return;
  if (!all.abs) all = { abs: all };   // formato antiguo (solo absolutos)
  const official = st.src === "AEMET";
  const dfmt = (d, y = true) => new Date(d + "T12:00:00").toLocaleDateString("es-ES", y ? { day: "numeric", month: "short", year: "numeric" } : { day: "numeric", month: "long" });
  const now = new Date();
  const monthName = now.toLocaleDateString("es-ES", { month: "long" });
  // con menos de un año de datos no son récords: se enseñan como extremos, sin pestañas ni «¡Récord hoy!»
  const young = !official && all.abs?.from && (now - new Date(all.abs.from + "T12:00:00")) / 864e5 < 365;
  const TABS = young ? [["abs", ""]] : [["day", "Diarios"], ["mon", "Mensuales"], ["abs", "Absolutos"]].filter(([k]) => all[k]);
  if (!TABS.length) return;
  if (!young && !TABS.some(([k]) => k === S.rtab)) S.rtab = TABS[TABS.length - 1][0];
  const draw = () => {
    const sc = young ? "abs" : S.rtab, r = all[sc];
    const today = st.st === "ok";
    const tiles = RECDEF.filter(([k]) => r[k]).map(([k, label, unit, scale, live, dir]) => {
      const [v, d] = r[k], cur = today ? st[live] : null;
      // «¡Récord hoy!» solo donde el valor del día ya no puede deshacerse: la máxima solo sube,
      // la mínima solo baja, y lluvia y racha solo crecen (máxima más baja o mínima más alta no)
      const beat = !young && cur != null && ["x_hi", "n_lo", "p_hi", "w_hi"].includes(k) && (dir > 0 ? cur > v : cur < v);
      return `<div class="tile rec ${beat ? "beat" : ""}" style="--c:${colorFor(scale, v)}"><span class="tl">${label}</span>
        <span class="tv num">${fmt(v, unit === "km/h" ? 0 : 1)}<small>${unit}</small></span>
        <span class="ts">${beat ? `<b class="rec-new">¡Récord hoy! ${fmt(cur, unit === "km/h" ? 0 : 1)} ${unit}</b>` : sc === "day" ? d.slice(0, 4) : dfmt(d)}</span></div>`;
    }).join("");
    const what = sc === "day" ? `de un ${dfmt(now.toISOString().slice(0, 10), false)} · ${r.n} ${r.n === 1 ? "año" : "años"} con datos`
      : sc === "mon" ? `de ${monthName} · ${r.n.toLocaleString("es-ES")} días` : `desde el ${dfmt(r.from)} · ${r.n.toLocaleString("es-ES")} días`;
    box.innerHTML = `<div class="rec-head"><h3 class="block-title">${young ? "Extremos registrados" : "Récords"}</h3>
        ${young ? "" : `<div class="seg seg-sm" id="rec-tabs">${TABS.map(([k, l]) => `<button data-k="${k}" class="${k === sc ? "on" : ""}">${l}</button>`).join("")}</div>`}</div>
      <p class="r-meta rec-what">${what}${official ? " · serie oficial de AEMET" : " · según los datos de la estación"}</p>
      <div class="tiles rec-tiles">${tiles || `<p class="st-status">Sin datos.</p>`}</div>`;
    $$("#rec-tabs button").forEach(btn => btn.addEventListener("click", () => { S.rtab = btn.dataset.k; savePrefs(); draw(); }));
  };
  draw();
}

/* ---------- avisos del control de calidad automático */
let QC = null, QC_TS = 0;
async function loadQC() {
  if (!QC || Date.now() - QC_TS > 9 * 60e3) { QC = await getJSON(DATA_URL + "qc.json" + bust()).catch(() => QC); QC_TS = Date.now(); }
  return QC;
}
async function showQC(id) {
  const q = await loadQC(), box = $("#qc-box");
  const e = q?.stations?.[id];
  if (!box || !e || S.sel !== id) return;
  box.innerHTML = e.flags.map(f => `<span class="qc-flag" title="${f.daily ? esc(f.meta) : `Detectado en ${f.today} pasadas hoy · ${f.days} días esta semana`}">⚠ ${esc(f.msg)}</span>`).join("");
}

/* ---------- previsión (Open-Meteo) */
const FDAYS = [[3, "3 días"], [7, "7 días"], [15, "15 días"]];
const FDEF = { det: 3, ens: 15 };
let FC = null;   // {lat, lon, alt, id, st, det, ens, days}

function forecastTabsHTML(withObs) {
  return `<div class="tabs-row">
    <div class="seg seg-sm" id="ftabs">${withObs ? `<button data-t="obs">Observado</button>` : ""}<button data-t="det">Previsión</button><button data-t="ens">Conjunto ENS</button></div>
    <button class="icon-btn sm" id="btn-wide" title="Ampliar o reducir el panel" aria-label="Ampliar el panel"><svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M9.5 2H14v4.5M6.5 14H2V9.5M14 2L9 7M2 14l5-5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg></button></div>`;
}

function forecastBodyHTML(corrected) {
  return `<div id="tab-fc" hidden>
    <div class="fc-head"><div class="seg seg-sm" id="fdays"></div><span class="hint" id="fc-status"></span></div>
    <div id="fc-plot" class="fc-plot"></div><div id="fc-table"></div><div id="fc-verif"></div>
    <p class="credit">Previsión de <a href="https://open-meteo.com" target="_blank" rel="noopener">Open-Meteo</a> (CC BY 4.0):
      AROME France HD 1,3 km de Météo-France e IFS y ENS de ECMWF, interpolados al punto${corrected ? " y corregidos a la altitud de la estación" : ""}.
      Arrastra para moverte en el tiempo y usa la rueda para acercar.</p></div>`;
}

function setupForecast(ctx) {
  FC = { ...ctx, days: { ...FDEF } };
  const tabs = $$("#ftabs button");
  let tab = S.ftab;
  if (!tabs.some(b => b.dataset.t === tab)) tab = "det";
  tabs.forEach(b => b.addEventListener("click", () => { S.ftab = b.dataset.t; savePrefs(); showTab(b.dataset.t); }));
  $("#btn-wide").addEventListener("click", () => {
    S.wide = !S.wide; savePrefs();
    document.body.classList.toggle("side-wide", S.wide);
    setTimeout(() => $$("#side .js-plotly-plot").forEach(p => window.Plotly?.Plots.resize(p)), 240);
  });
  showTab(tab);
}

function showTab(t) {
  $$("#ftabs button").forEach(b => b.classList.toggle("on", b.dataset.t === t));
  const obs = $("#tab-obs");
  if (obs) obs.hidden = t !== "obs";
  $("#tab-fc").hidden = t === "obs";
  if (t === "obs") {
    setTimeout(() => ["plot-a", "plot-b"].forEach(i => { const p = document.getElementById(i); if (p?.data) window.Plotly?.Plots.resize(p); }), 30);
    return;
  }
  $("#fdays").innerHTML = FDAYS.map(([d, l]) => `<button data-d="${d}" class="${FC.days[t] === d ? "on" : ""}">${l}</button>`).join("");
  $$("#fdays button").forEach(b => b.addEventListener("click", () => {
    FC.days[t] = +b.dataset.d;
    $$("#fdays button").forEach(x => x.classList.toggle("on", x === b));
    const el = $("#fc-plot"), nowMs = Date.now();
    if (el.data) Plotly.relayout(el, { "xaxis.range": [Forecast.madrid(nowMs - (FC.days[t] <= 3 ? 12 : 18) * 3600e3), Forecast.madrid(nowMs + FC.days[t] * 86400e3)] });
  }));
  drawForecast(t);
}

async function drawForecast(t) {
  const ctx = FC, el = $("#fc-plot");
  $("#fc-status").textContent = t === "ens" ? "Cargando los 51 miembros del ENS…" : "Cargando AROME e IFS…";
  $("#fc-table").innerHTML = "";
  if ($("#fc-verif")) $("#fc-verif").innerHTML = "";
  try {
    await plotly();
    const obsP = ctx.st?.src === "AEMET" ? ensureObs10() : Promise.resolve(null);
    const detP = (ctx.det ||= Forecast.deterministic(ctx.lat, ctx.lon, ctx.alt));
    const ensP = t === "ens" ? (ctx.ens ||= Forecast.ensemble(ctx.lat, ctx.lon, ctx.alt)) : null;
    const [o10, det, ens] = await Promise.all([obsP, detP, ensP]);
    if (FC !== ctx || !el.isConnected || $("#tab-fc").hidden) return;
    const obs = Forecast.obsFrom(o10, ctx.id, ctx.st);
    if (ctx.onElevation && det.elevation != null) ctx.onElevation(det.elevation);
    if (t === "ens") Forecast.drawEnsemble(el, $("#fc-table"), ens, obs, ctx.days.ens, det.daily);
    else Forecast.drawDeterministic(el, det, obs, ctx.days.det);
    $("#fc-status").textContent = "";
    if (t === "det" && ctx.st?.id) drawVerification(ctx);
  } catch (e) {
    console.warn(e);
    if (FC === ctx) $("#fc-status").textContent = `No se ha podido cargar la previsión (${e.message || e}). Inténtalo de nuevo en un rato.`;
  }
}

/* ---------- verificación: cómo ha acertado la previsión en esta estación */
const VERIF_DAYS = 14;
/* máxima, mínima y lluvia observadas en `days` ({x, n, p} alineados) o null */
async function obsDaily(st, days) {
  if (st.src === "AEMET") {
    const m = await AemetHist.range(days).catch(() => null);
    if (m?.get(st.id)) return m.get(st.id);
  }
  const months = [...new Set(days.map(d => d.slice(0, 7)))];
  const docs = await Promise.all(months.map(loadMonth));
  const o = { x: [], n: [], p: [] };
  let any = false;
  days.forEach((d, k) => {
    const doc = docs[months.indexOf(d.slice(0, 7))], i = doc?.days?.indexOf(d) ?? -1, s = doc?.data?.[st.id];
    for (const f of ["x", "n", "p"]) { o[f][k] = i >= 0 && s?.[f] ? s[f][i] ?? null : null; if (o[f][k] != null) any = true; }
  });
  return any ? o : null;
}

async function drawVerification(ctx) {
  const box = $("#fc-verif");
  if (!box) return;
  box.innerHTML = `<p class="hint">Calculando cómo ha acertado la previsión aquí…</p>`;
  const today = NOW?.day || new Date().toISOString().slice(0, 10);
  const end = new Date(Date.parse(today + "T12:00:00Z") - 864e5).toISOString().slice(0, 10);
  const days = dayList(new Date(Date.parse(end + "T12:00:00Z") - (VERIF_DAYS - 1) * 864e5).toISOString().slice(0, 10), end);
  let fc, obs;
  try { [fc, obs] = await Promise.all([Forecast.previous(ctx.lat, ctx.lon, ctx.alt), obsDaily(ctx.st, days)]); }
  catch (e) { if (FC === ctx) box.innerHTML = ""; console.warn("verificación", e); return; }
  if (FC !== ctx || !box.isConnected) return;
  if (!obs) { box.innerHTML = `<p class="hint">No hay observaciones diarias guardadas de esta estación para comparar con la previsión.</p>`; return; }
  const q = ctx.st.q || "";
  const rows = [["x", "Máxima", 0], ["n", "Mínima", 1]].map(([f, label, qi]) => {
    if (q[qi] === "D") return "";
    const cells = ["arome", "ifs"].map(m => {
      const d = days.map((day, k) => [fc[m]?.[day]?.[f], obs[f][k]]).filter(([a, b]) => a != null && b != null).map(([a, b]) => a - b);
      if (d.length < 5) return `<td class="muted">—</td>`;
      const bias = d.reduce((s, v) => s + v, 0) / d.length, mae = d.reduce((s, v) => s + Math.abs(v), 0) / d.length;
      return `<td><b class="${Math.abs(bias) >= 2 ? "vf-bad" : Math.abs(bias) >= 1 ? "vf-mid" : "vf-ok"}">${signed(Math.round(bias * 10) / 10)} °C</b>
        <small>error ${fmt(mae)} °C · ${d.length} días</small></td>`;
    });
    return `<tr><th>${label}</th>${cells.join("")}</tr>`;
  });
  let rain = "";
  if (q[2] !== "D") {
    const ok = days.map((day, k) => obs.p[k]).filter(v => v != null);
    const cells = ["arome", "ifs"].map(m => {
      const pairs = days.map((day, k) => [fc[m]?.[day]?.p, obs.p[k]]).filter(([a, b]) => a != null && b != null);
      if (pairs.length < 5) return `<td class="muted">—</td>`;
      const hits = pairs.filter(([a, b]) => (a >= 1) === (b >= 1)).length, tot = pairs.reduce((s, [a]) => s + a, 0);
      return `<td><b>${hits} de ${pairs.length}</b> <small>días bien (llueve ≥ 1 mm o no) · ${fmt(tot)} mm en total</small></td>`;
    });
    if (ok.length >= 5) rain = `<tr><th>Lluvia <small>observada: ${fmt(ok.reduce((s, v) => s + v, 0))} mm</small></th>${cells.join("")}</tr>`;
  }
  if (!rows.join("") && !rain) { box.innerHTML = ""; return; }
  box.innerHTML = `<h3 class="block-title">Cómo ha acertado aquí <small>últimos ${VERIF_DAYS} días · previsión emitida el día anterior</small></h3>
    <table class="verif-t"><thead><tr><th></th><th>AROME 1,3 km</th><th>IFS (ECMWF)</th></tr></thead><tbody>${rows.join("")}${rain}</tbody></table>
    <p class="hint">Sesgo: con + el modelo se pasa y con − se queda corto; el error es la diferencia media sin signo. El modelo da valores
      horarios y la estación mide de continuo, así que en los extremos suele quedarse algo corto; en sitios con mucho relieve,
      un sesgo fijo indica sobre todo que el punto del modelo no representa bien la estación.</p>`;
}

/* ---------- cualquier punto del mapa */
function nearestStations(lat, lon, n = 4) {
  const k = Math.cos(lat * Math.PI / 180);
  return dedupe(STATIONS.filter(s => s.st === "ok"))
    .map(s => [s, Math.hypot((s.lat - lat) * 111.2, (s.lon - lon) * 111.2 * k)])
    .sort((a, b) => a[1] - b[1]).slice(0, n);
}

function openPoint(lat, lon) {
  S.sel = null;
  selMarker && map.removeLayer(selMarker);
  selMarker = L.marker([lat, lon], { interactive: false, keyboard: false,
    icon: L.divIcon({ className: "pin-icon", html: "<span></span>", iconSize: [22, 22], iconAnchor: [11, 21] }) }).addTo(map);
  history.replaceState(null, "", `#${S.v}/@${lat.toFixed(4)},${lon.toFixed(4)}`);
  const vkey = VARS[S.v] && !VARS[S.v].hydro ? S.v : "ta", def = VARS[vkey];
  const near = nearestStations(lat, lon).map(([s, d]) => {
    const v = s[vkey], c = v != null ? colorFor(def.scale, v) : "var(--card-2)";
    return `<li data-id="${esc(s.id)}"><div><span class="r-name">${esc(s.name)}</span>
      <span class="r-meta">${SOURCES[s.src]?.name || s.src} · ${fmt(d, d < 10 ? 1 : 0)} km</span></div>
      <span class="rv-pill" style="background:${c};color:${v != null ? inkFor(c) : "var(--muted)"}">${fmt(v, def.dec)}</span></li>`;
  }).join("");
  const deg = (v, p, n) => `${fmt(Math.abs(v), 3)}° ${v >= 0 ? p : n}`;
  openSide("point", `
    <div class="eyebrow"><span class="src-dot" style="--c:var(--accent)"></span>Punto del mapa</div>
    <h2 class="st-name">${deg(lat, "N", "S")} · ${deg(lon, "E", "O")}</h2>
    <div class="st-meta"><span class="tag" id="pt-elev">altitud…</span></div>
    <h3 class="block-title">Estaciones más cercanas · ${esc(def.label.toLowerCase())}</h3>
    <ul class="near-list">${near}</ul>
    ${forecastTabsHTML(false)}
    ${forecastBodyHTML(false)}
    <div class="side-actions"><button class="btn ghost" id="btn-share">Copiar enlace</button>${typeof Editor !== "undefined" ? Editor.pointButton(lat, lon) : ""}</div>`);
  $$(".near-list li").forEach(li => li.addEventListener("click", () => {
    const s = BYID.get(li.dataset.id);
    map.flyTo([s.lat, s.lon], Math.max(map.getZoom(), 11));
    openStation(s.id, false);
  }));
  $("#btn-share").addEventListener("click", () => navigator.clipboard?.writeText(location.href).then(() => toast("Enlace copiado.")));
  if (typeof Editor !== "undefined") Editor.bindPoint(lat, lon);
  setupForecast({ lat, lon, alt: null, id: null, st: null,
    onElevation: e => { const el = $("#pt-elev"); if (el) el.textContent = `${Math.round(e)} m`; } });
}

// Altitud de un punto: primero la del MDT de Copernicus a 90 m (Open-Meteo); si no responde,
// la del MDT de la web (≈ 250 m).
async function pointAlt(lat, lng) {
  try {
    const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 4000);
    const d = await (await fetch(`https://api.open-meteo.com/v1/elevation?latitude=${lat.toFixed(5)}&longitude=${lng.toFixed(5)}`, { signal: ctl.signal })).json();
    clearTimeout(to);
    if (Number.isFinite(d.elevation?.[0])) return { alt: d.elevation[0], src: "MDT de Copernicus (90 m)" };
  } catch {}
  const v = typeof Interp !== "undefined" ? await Interp.altAt(lat, lng).catch(() => null) : null;
  return v != null ? { alt: v, src: "MDT de la web (≈ 250 m), aproximada" } : { alt: null, src: "" };
}

// Clic izquierdo: no abre el panel directamente (se dispararía sin querer al mover el mapa),
// sino un globo con la altitud, las coordenadas y «Ver la previsión aquí».
// Se ignoran los clics justo después de moverlo.
let lastMove = 0;
map.on("movestart move moveend zoomstart zoomend", () => (lastMove = Date.now()));
map.on("click", async e => {
  if (typeof Editor !== "undefined" && Editor.pick(e.latlng)) return;
  if (S.anim === "obs10" || Date.now() - lastMove < 400) return;
  const { lat, lng } = e.latlng;
  const deg = (v, p, n) => `${fmt(Math.abs(v), 3)}° ${v >= 0 ? p : n}`;
  const id = "pt-alt-" + Date.now();   // cada globo el suyo: si se abre otro antes de la respuesta, no se mezclan
  L.popup({ className: "pt-pop", closeButton: true, autoPan: false, offset: [0, -2] })
    .setLatLng(e.latlng)
    .setContent(`<div class="pt-pop-body"><b id="${id}">Altitud…</b>
      <span class="muted small">${deg(lat, "N", "S")} · ${deg(lng, "E", "O")}</span>
      <button class="btn sm" id="pt-go">Ver la previsión aquí</button></div>`)
    .openOn(map);
  $("#pt-go")?.addEventListener("click", () => {
    map.closePopup();
    openPoint(lat, lng);
    if (innerWidth < 820) document.body.classList.remove("controls-open");
  });
  const { alt, src } = await pointAlt(lat, lng);
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = alt == null ? "Altitud no disponible" : `Altitud: ${alt < 0.5 && alt > -0.5 ? 0 : Math.round(alt)} m`;
  if (src) el.title = src;
});

// Clic derecho (o pulsación larga en el móvil): medir distancias. Cada clic derecho añade un punto
// al trayecto; los puntos se pueden arrastrar y, con un clic sobre ellos, quitar.
// Esc o «Borrar» terminan la medición.
const Measure = (() => {
  let pts = [], line = null, box = null;
  map.createPane("measure").style.zIndex = 640;   // por encima de las estaciones, para que se vea
  const layer = L.layerGroup().addTo(map);
  const km = m => m < 1000 ? `${Math.round(m)} m` : `${fmt(m / 1000, m < 10000 ? 2 : 1)} km`;
  const dist = (a, b) => map.distance(a.getLatLng(), b.getLatLng());
  function clear() {
    layer.clearLayers(); pts = []; line = null;
    box?.remove(); box = null;
  }
  function draw() {
    if (!pts.length) return clear();
    const ll = pts.map(p => p.getLatLng());
    if (!line) line = L.polyline(ll, { pane: "measure", color: "#e8590c", weight: 3, dashArray: "6 5", interactive: false }).addTo(layer);
    else line.setLatLngs(ll);
    let acc = 0;
    pts.forEach((p, i) => {
      if (i) acc += dist(pts[i - 1], p);
      if (!i) p.unbindTooltip();
      else if (p.getTooltip()) p.setTooltipContent(km(acc));
      else p.bindTooltip(km(acc), { permanent: true, direction: "right", offset: [8, 0], className: "ms-tip" });
    });
    if (!box) {
      box = L.DomUtil.create("div", "ms-box", map.getContainer());
      L.DomEvent.disableClickPropagation(box);
      box.addEventListener("click", e => {
        const b = e.target.closest("[data-ms]");
        if (!b) return;
        if (b.dataset.ms === "undo") { layer.removeLayer(pts.pop()); draw(); }
        else clear();
      });
    }
    const n = pts.length - 1;
    box.innerHTML = n
      ? `<b>${km(acc)}</b><span class="muted small">${n === 1 ? "en línea recta" : `trayecto de ${n} tramos`}</span>`
      : `<b>Medir distancia</b><span class="muted small">Clic derecho (pulsación larga) en otro punto</span>`;
    box.innerHTML += `<span class="ms-btns"><button class="btn sm" data-ms="undo">Deshacer</button><button class="btn sm" data-ms="clear">Borrar</button></span>`;
  }
  function add(latlng) {
    const m = L.marker(latlng, {
      pane: "measure", draggable: true, keyboard: false,
      icon: L.divIcon({ className: "ms-pt", iconSize: [12, 12], iconAnchor: [6, 6] }),
    }).addTo(layer);
    m.on("drag", draw);
    m.on("click", ev => { L.DomEvent.stop(ev); layer.removeLayer(m); pts = pts.filter(p => p !== m); draw(); });
    m.on("contextmenu", ev => L.DomEvent.stop(ev));
    pts.push(m); draw();
  }
  // Se ignoran los clics derechos al mover el mapa (en el móvil, una pulsación larga al arrastrar)
  // y los que caen casi encima del punto anterior (la pulsación larga a veces llega dos veces).
  map.on("contextmenu", e => {
    if (Date.now() - lastMove < 500) return;
    const last = pts[pts.length - 1];
    if (last && map.latLngToContainerPoint(last.getLatLng()).distanceTo(e.containerPoint) < 12) return;
    map.closePopup(); add(e.latlng);
  });
  document.addEventListener("keydown", e => { if (e.key === "Escape" && pts.length) clear(); });
  return { clear };
})();

/* ---------- gráficos (Plotly bajo demanda) */
let plotlyP = null;
function plotly() {
  if (window.Plotly) return Promise.resolve(window.Plotly);
  return (plotlyP ||= new Promise((res, rej) => {
    const sc = document.createElement("script");
    sc.src = PLOTLY_SRC; sc.onload = () => { Forecast.registerLocale(); res(window.Plotly); }; sc.onerror = rej;
    document.head.appendChild(sc);
  }));
}

function baseLayout(extra = {}) {
  const fg = cssVar("--fg"), muted = cssVar("--muted"), grid = cssVar("--grid");
  return {
    margin: { l: 38, r: 10, t: 8, b: 28 }, paper_bgcolor: "rgba(0,0,0,0)", plot_bgcolor: "rgba(0,0,0,0)",
    font: { family: cssVar("--font"), size: 11, color: fg }, showlegend: true,
    legend: { orientation: "h", y: -0.18, font: { size: 10, color: muted } },
    xaxis: { gridcolor: grid, linecolor: grid, tickfont: { color: muted }, type: "date", tickformat: "%H:%M", fixedrange: true },
    yaxis: { gridcolor: grid, zerolinecolor: grid, tickfont: { color: muted }, fixedrange: true },
    dragmode: false, hovermode: "x unified", hoverlabel: { bgcolor: cssVar("--card"), bordercolor: cssVar("--border"), font: { color: fg } },
    ...extra,
  };
}
const PCONF = { displayModeBar: false, responsive: true, locale: "es", scrollZoom: false, doubleClick: false };   // sin zoom: la ficha se desplaza

async function plotObs10(id, d) {
  const P = await plotly().catch(() => null);
  if (!P || S.sel !== id) return;
  $("#chart-title").textContent = "Últimas 24 horas · AEMET cada 10 minutos";
  const t0 = Date.parse(OBS10.t0), h0 = Date.parse(OBS10.h0);
  const x10 = Array.from({ length: OBS10.n }, (_, k) => new Date(t0 + k * OBS10.step * 1000));
  const xh = Array.from({ length: OBS10.nh }, (_, k) => new Date(h0 + k * 3600e3));
  const tmax = cssVar("--tmax"), tmin = cssVar("--tmin"), prec = cssVar("--prec");
  const tr = [
    { x: xh, y: d.tamax, name: "Máx. horaria", mode: "markers", marker: { color: tmax, size: 5, symbol: "triangle-up" }, hovertemplate: "%{y:.1f} °C" },
    { x: xh, y: d.tamin, name: "Mín. horaria", mode: "markers", marker: { color: tmin, size: 5, symbol: "triangle-down" }, hovertemplate: "%{y:.1f} °C" },
    { x: x10, y: d.ta, name: "Temperatura", mode: "lines", line: { color: cssVar("--fg"), width: 2 }, connectgaps: false, hovertemplate: "%{y:.1f} °C" },
  ];
  if (d.p10) tr.push({ x: x10, y: d.p10, name: "Lluvia 10 min", type: "bar", marker: { color: prec }, yaxis: "y2", hovertemplate: "%{y:.1f} mm" });
  P.newPlot("plot-a", tr, baseLayout({ yaxis: { ...baseLayout().yaxis, title: { text: "°C", font: { size: 10 } } },
    yaxis2: { overlaying: "y", side: "right", showgrid: false, rangemode: "tozero", tickfont: { color: prec }, title: { text: "mm", font: { size: 10, color: prec } } },
    margin: { l: 38, r: 34, t: 8, b: 28 }, bargap: 0 }), PCONF);
  const w = [];
  if (d.vv) w.push({ x: x10, y: d.vv.map(v => v == null ? null : v * 3.6), name: "Viento medio", mode: "lines", line: { color: cssVar("--accent"), width: 1.6 }, hovertemplate: "%{y:.0f} km/h" });
  if (d.vmax) w.push({ x: x10, y: d.vmax.map(v => v == null ? null : v * 3.6), name: "Racha", mode: "markers", marker: { color: cssVar("--dtr"), size: 4 }, hovertemplate: "%{y:.0f} km/h" });
  if (d.hr) w.push({ x: x10, y: d.hr, name: "Humedad", mode: "lines", line: { color: tmin, width: 1, dash: "dot" }, yaxis: "y2", hovertemplate: "%{y:.0f} %" });
  if (w.length) P.newPlot("plot-b", w, baseLayout({ yaxis: { ...baseLayout().yaxis, title: { text: "km/h", font: { size: 10 } }, rangemode: "tozero" },
    yaxis2: { overlaying: "y", side: "right", showgrid: false, range: [0, 100], tickfont: { color: tmin } }, margin: { l: 38, r: 34, t: 4, b: 28 } }), PCONF);
}

async function plotDaily(id) {
  const now = new Date(), mons = [];
  for (let k = 1; k >= 0; k--) { const d = new Date(now.getFullYear(), now.getMonth() - k, 1); mons.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`); }
  const days = [], x = [], n = [], p = [];
  if (BYID.get(id)?.src === "AEMET") {   // AEMET: de aemet-explorer
    const dl = dayList(new Date(Date.now() - 45 * 864e5).toISOString().slice(0, 10), new Date(Date.now() - 864e5).toISOString().slice(0, 10));
    const c = (await AemetHist.range(dl).catch(() => new Map())).get(id);
    if (c) dl.forEach((d, k) => { days.push(d); x.push(c.x[k]); n.push(c.n[k]); p.push(c.p[k]); });
  } else {
    const docs = (await Promise.all(mons.map(loadMonth))).filter(Boolean);
    for (const doc of docs) {
      const c = doc.data[id]; if (!c) continue;
      doc.days.forEach((d, k) => { days.push(d); x.push(c.x?.[k] ?? null); n.push(c.n?.[k] ?? null); p.push(c.p?.[k] ?? null); });
    }
  }
  const s = BYID.get(id);
  const today = NOW?.day;
  if (s && s.st === "ok" && today && !days.includes(today)) { days.push(today); x.push(s.tx ?? null); n.push(s.tn ?? null); p.push(s.pr ?? null); }
  const keep = days.map((d, k) => x[k] != null || n[k] != null || p[k] != null);
  const first = keep.indexOf(true);
  if (first < 0) { $("#chart-title").textContent = "Aún no hay histórico diario de esta estación."; return; }
  const sl = a => a.slice(Math.max(first, a.length - 45));
  const P = await plotly().catch(() => null);
  if (!P || S.sel !== id) return;
  $("#chart-title").textContent = "Últimos días · máxima, mínima y lluvia diarias";
  const xd = sl(days);
  P.newPlot("plot-a", [
    { x: xd, y: sl(x), name: "Máxima", mode: "lines+markers", line: { color: cssVar("--tmax"), width: 1.8 }, marker: { size: 4 }, hovertemplate: "%{y:.1f} °C" },
    { x: xd, y: sl(n), name: "Mínima", mode: "lines+markers", line: { color: cssVar("--tmin"), width: 1.8 }, marker: { size: 4 }, hovertemplate: "%{y:.1f} °C" },
  ], baseLayout({ xaxis: { ...baseLayout().xaxis, tickformat: "%d %b" } }), PCONF);
  P.newPlot("plot-b", [{ x: xd, y: sl(p), name: "Lluvia", type: "bar", marker: { color: cssVar("--prec") }, hovertemplate: "%{y:.1f} mm" }],
    baseLayout({ xaxis: { ...baseLayout().xaxis, tickformat: "%d %b" }, yaxis: { ...baseLayout().yaxis, rangemode: "tozero", title: { text: "mm", font: { size: 10 } } }, showlegend: false, margin: { l: 38, r: 10, t: 4, b: 28 } }), PCONF);
}

function openHydro(kind, id) {
  const cfg = HYDRO.meta[kind].find(x => x.id === id), rec = HYDRO[kind][id];
  if (!cfg || !rec) return;
  S.sel = null;
  selMarker && map.removeLayer(selMarker);
  selMarker = L.circleMarker([+cfg.lat, +cfg.lon], { radius: 18, color: cssVar("--accent"), weight: 3, fill: false, interactive: false }).addTo(map);
  let body;
  if (kind === "gauges") {
    const [lvl, c] = gaugeLevel(cfg, rec);
    body = `<div class="eyebrow"><span class="src-dot" style="--c:#1c7ed6"></span>SAIH Ebro · aforo ${esc(cfg.id)}</div>
      <h2 class="st-name">${esc(cfg.name)}</h2>
      <p class="st-status"><span class="badge" style="background:${c};color:${inkFor(c)}">${lvl}</span> ${rec.t ? `Dato ${ago(rec.t)}` : ""}</p>
      <div class="tiles">
        ${tile("Caudal", fmt(rec.q, 1), "m³/s", c, rec.dv != null ? `${rec.dv > 0 ? "+" : ""}${fmt(rec.dv, 1)} en 3 h` : "")}
        ${tile("Nivel", fmt(rec.h, 2), "m", c)}
        ${tile("Aviso amarillo", fmt(+cfg.warn_yellow, 2), "m", "#f2c500")}
        ${tile("Aviso naranja", fmt(+cfg.warn_orange, 2), "m", "#f76707")}
        ${tile("Aviso rojo", fmt(+cfg.warn_red, 2), "m", "#c92a2a")}
        ${cfg.record_level_m ? tile("Máximo histórico", fmt(+cfg.record_level_m, 2), "m", "var(--hl)", `${esc(cfg.record_date)} · ${fmt(+cfg.record_flow_m3s, 0)} m³/s`) : ""}
      </div>`;
  } else {
    const c = resColor(rec.pct);
    body = `<div class="eyebrow"><span class="src-dot" style="--c:#1c7ed6"></span>SAIH Ebro · embalse ${esc(cfg.id)}</div>
      <h2 class="st-name">${esc(cfg.name)}</h2>
      <p class="st-status">${rec.t ? `Dato ${ago(rec.t)}` : ""}</p>
      <div class="pbar big"><span style="width:${Math.min(100, rec.pct || 0)}%;background:${c}"></span></div>
      <div class="tiles">
        ${tile("Reserva", fmt(rec.pct, 1), "%", c)}
        ${tile("Volumen", fmt(rec.vol, 1), "hm³", c, rec.dv != null ? `${rec.dv > 0 ? "+" : ""}${fmt(rec.dv, 2)} hm³ en 24 h` : "")}
        ${tile("Capacidad", fmt(+cfg.capacity_hm3, 1), "hm³")}
        ${rec.lvl != null ? tile("Cota", fmt(rec.lvl, 2), "m s.n.m.") : ""}
      </div>`;
  }
  openSide("hydro", body + `<div class="chart-block"><div class="chart-title">Últimas 72 horas</div><div class="plot" id="plot-a"></div></div>
    <div class="side-actions">${cfg.link ? `<a class="btn" href="${esc(cfg.link)}" target="_blank" rel="noopener">Ver en el SAIH Ebro ↗</a>` : ""}</div>`);
  plotly().then(P => {
    const s = rec.s || [];
    const x = s.map(p => new Date(p[0] * 1000));
    const tr = kind === "gauges"
      ? [{ x, y: s.map(p => p[1]), name: "Caudal (m³/s)", mode: "lines", line: { color: cssVar("--tmin"), width: 2 }, hovertemplate: "%{y:.1f} m³/s" },
         { x, y: s.map(p => p[2]), name: "Nivel (m)", mode: "lines", yaxis: "y2", line: { color: cssVar("--accent"), width: 1.4, dash: "dot" }, hovertemplate: "%{y:.2f} m" }]
      : [{ x, y: s.map(p => p[1]), name: "Volumen (hm³)", mode: "lines", line: { color: cssVar("--tmin"), width: 2 }, fill: "tozeroy", fillcolor: "rgba(28,126,214,0.08)", hovertemplate: "%{y:.2f} hm³" }];
    P.newPlot("plot-a", tr, baseLayout({ xaxis: { ...baseLayout().xaxis, tickformat: "%d %H:%M" },
      yaxis2: { overlaying: "y", side: "right", showgrid: false, tickfont: { color: cssVar("--accent") } }, margin: { l: 42, r: 36, t: 8, b: 28 } }), PCONF);
  }).catch(() => {});
}

/* ---------- clasificación */
/* hora de la racha máxima, la máxima y la mínima de hoy (columnas «gt», «xt», «nt»: la lectura en que la
   vimos subir o bajar, o la de la serie de 10 min); también en las anomalías de la máxima y la mínima */
const TIME_OF = { gust: "gt", tx: "xt", tn: "nt", xa: "xt", na: "nt" };
/* dirección del viento en 16 rumbos («NNO»): de dónde viene */
const DIR16 = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSO", "SO", "OSO", "O", "ONO", "NO", "NNO"];
/* flecha hacia donde va el viento (d: de dónde viene, en grados) */
const dirArrow = d => d == null ? "" : `<i class="wdir" style="transform:rotate(${Math.round(d)}deg)">↓</i>`;
/* dirección media de un grupo [[dir, vel]]: media vectorial ponderada por la velocidad; null si no hay
   una clara (coherencia < 0,7: unas de un lado y otras de otro) */
function meanDir(list) {
  let x = 0, y = 0, w = 0;
  for (const [d, v] of list) { const k = Math.max(v || 0, 1), r = d * Math.PI / 180; x += k * Math.sin(r); y += k * Math.cos(r); w += k; }
  return w && Math.hypot(x, y) / w >= 0.7 ? (Math.atan2(x, y) * 180 / Math.PI + 360) % 360 : null;
}
function dirName(d) { return DIR16[Math.round(((d % 360) + 360) % 360 / 22.5) % 16]; }
function rankTime(s) { return S.mode !== "hist" && TIME_OF[S.v] ? s[TIME_OF[S.v]] || null : null; }
function openRanking() {
  const def = currentDef();
  let items;
  if (def.hydro === "gauges" && HYDRO) items = HYDRO.meta.gauges.filter(g => !BAD_FLOW.has(g.id)).map(g => [g, HYDRO.gauges[g.id]?.q]).filter(x => x[1] != null).map(([g, v]) => ({ id: g.id, name: g.name, v, kind: "gauges" }));
  else if (def.hydro === "reservoirs" && HYDRO) items = HYDRO.meta.reservoirs.map(r => [r, HYDRO.reservoirs[r.id]?.pct]).filter(x => x[1] != null).map(([r, v]) => ({ id: r.id, name: r.name, v, kind: "reservoirs" }));
  else {
    const view = map.getBounds();
    items = visibleStations().filter(([s]) => view.contains([s.lat, s.lon]) && !(S.onlyAr && OUTSIDE.has(s.prov))).map(([s, v]) => ({ id: s.id, name: s.name, v, src: s.src, alt: s.alt, t: rankTime(s), d: currentDef().dir && S.mode !== "hist" && qFlag(s.q, 3) !== "D" ? s[currentDef().dir] : null }));
  }
  items.sort((a, b) => b.v - a.v);
  const row = (it, i) => `<tr data-id="${esc(it.id)}" data-kind="${it.kind || ""}"><td class="muted num">${i + 1}</td>
    <td><span class="r-name">${esc(it.name)}</span>${it.src ? `<span class="r-meta">${SOURCES[it.src]?.name || it.src}${it.d != null ? ` · del ${dirName(it.d)}` : ""}${it.t ? ` · a las ${hhmm(it.t)}` : ""}</span>` : ""}</td>
    <td class="num rv"><span class="rv-pill" style="background:${def.hydro ? "var(--card-2)" : colorFor(def.scale, it.v)};color:${def.hydro ? "var(--fg)" : inkFor(colorFor(def.scale, it.v))}">${fmt(it.v, def.dec)}</span></td>${it.kind ? "" : HIDE_TD}</tr>`;
  const top = items.slice(0, 15), low = items.slice(-15).reverse();
  const title = S.mode === "hist" && HIST.range ? `${def.label} · ${ddmm(HIST.range[0])} – ${ddmm(HIST.range[1])}` : def.label;
  openSide("rank", `<div class="eyebrow">Clasificación</div><h2 class="st-name">${esc(title)}</h2>
    <p class="st-status">${items.length} estaciones en la zona visible del mapa con los filtros actuales${def.hydro ? "" : ". Clic derecho (o ×) en una fila para ocultarla"}</p>
    <h3 class="block-title">Valores más altos</h3><table class="rank-table">${top.map(row).join("")}</table>
    ${items.length > 15 ? `<h3 class="block-title">Valores más bajos</h3><table class="rank-table">${low.map(row).join("")}</table>` : ""}`);
  $$("#side-body tr[data-id]").forEach(tr => tr.addEventListener("click", () => {
    const id = tr.dataset.id, k = tr.dataset.kind;
    if (k) { const c = HYDRO.meta[k].find(x => x.id === id); map.flyTo([+c.lat, +c.lon], 11); openHydro(k, id); }
    else { const s = BYID.get(id); map.flyTo([s.lat, s.lon], 12); openStation(id, false); }
  }));
  if (!def.hydro) bindRowHide(openRanking);
}

/* ---------------------------------------------------------- búsqueda */
function setupSearch() {
  const inp = $("#search"), ul = $("#search-results");
  let sel = -1, items = [];
  const show = () => {
    const q = norm(inp.value.trim());
    if (q.length < 2) { ul.hidden = true; return; }
    const z = Object.keys(ZONES).filter(k => norm(k).includes(q)).map(k => ({ zone: k }));
    const st = STATIONS.filter(s => s.st !== "na" && (norm(s.name).includes(q) || norm(s.id) === q)).slice(0, 12);
    const hy = HYDRO ? [...HYDRO.meta.reservoirs.map(r => ({ ...r, kind: "reservoirs" })), ...HYDRO.meta.gauges.map(g => ({ ...g, kind: "gauges" }))]
      .filter(x => norm(x.name).includes(q)).slice(0, 4) : [];
    items = [...z, ...st, ...hy];
    sel = -1;
    ul.innerHTML = items.map((it, i) => it.zone ? `<li data-i="${i}"><span class="r-name">${esc(it.zone)}</span><span class="r-meta">Zona</span></li>`
      : it.kind ? `<li data-i="${i}"><span class="r-name">${esc(it.name)}</span><span class="r-meta">${it.kind === "gauges" ? "Aforo" : "Embalse"} · SAIH Ebro</span></li>`
      : `<li data-i="${i}"><span class="r-name">${esc(it.name)}</span><span class="r-meta">${SOURCES[it.src]?.name || it.src}${it.st !== "ok" ? " · sin datos" : ""}</span></li>`).join("")
      || `<li class="empty">Sin resultados</li>`;
    ul.hidden = false;
  };
  const pick = i => {
    const it = items[i]; if (!it) return;
    ul.hidden = true; inp.value = ""; inp.blur();
    if (it.zone) return map.flyToBounds(ZONES[it.zone]);
    if (it.kind) { map.flyTo([+it.lat, +it.lon], 11); return openHydro(it.kind, it.id); }
    map.flyTo([it.lat, it.lon], 12); openStation(it.id, false);
  };
  inp.addEventListener("input", show);
  inp.addEventListener("keydown", e => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      sel = Math.max(0, Math.min(items.length - 1, sel + (e.key === "ArrowDown" ? 1 : -1)));
      $$("li", ul).forEach((li, i) => li.classList.toggle("sel", i === sel));
    } else if (e.key === "Enter") pick(sel < 0 ? 0 : sel);
    else if (e.key === "Escape") { ul.hidden = true; inp.blur(); }
  });
  ul.addEventListener("mousedown", e => { const li = e.target.closest("li[data-i]"); if (li) pick(+li.dataset.i); });
  inp.addEventListener("blur", () => setTimeout(() => (ul.hidden = true), 150));
  document.addEventListener("keydown", e => {
    if (e.key === "/" && document.activeElement !== inp && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) { e.preventDefault(); inp.focus(); }
    if (e.key === "Escape" && S.side) closeSide();
    if ((e.key === "Delete" || e.key === "Backspace") && S.side === "station" && S.sel
        && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) { e.preventDefault(); hideStation(S.sel); }
  });
}

/* ---------------------------------------------------------- comparar */
/* Dos mapas lado a lado (uno encima de otro en el móvil). Cada mitad es la web completa
   con su panel; un selector reducido arriba cambia modo y variable. Los mapas se mueven
   juntos y un círculo marca en cada uno dónde está el ratón en el otro. Mensajes entre
   ventanas del mismo origen: view (centro y zoom), cursor y theme. */
let peer = EMBED && window.parent !== window ? window.parent : null, peerSync = false, ghost = null;
function sendPeer(msg) {
  if (!peer) return;
  try { peer.postMessage({ aragonwx: 1, ...msg }, location.origin); } catch {}
}
function showGhost(ll) {
  if (!ll) { ghost && map.removeLayer(ghost); ghost = null; return; }
  if (!ghost) ghost = L.circleMarker(ll, { radius: 8, color: "#e03131", weight: 2.5, fill: false, interactive: false, pane: "markerPane" }).addTo(map);
  else ghost.setLatLng(ll);
}
function toggleCompare(on = !document.body.classList.contains("compare")) {
  if (EMBED) return;
  document.body.classList.toggle("compare", on);
  S.compare = on; savePrefs();
  $("#btn-compare").classList.toggle("on", on);
  $("#btn-compare").setAttribute("aria-pressed", String(on));
  $("#pane2")?.remove();
  peer = null;
  showGhost(null);
  if (on) {
    const c = map.getCenter();
    const q = new URLSearchParams({ pane: "2", mode: S.mode, v: S.v, hv: S.hv, ar: S.onlyAr ? "1" : "0",
                                    c: `${c.lat.toFixed(4)},${c.lng.toFixed(4)},${map.getZoom()}` });
    if (S.mode === "hist") { q.set("h0", $("#h-start").value); q.set("h1", $("#h-end").value); }
    if (typeof Mos !== "undefined" && Mos.active()) q.set("mos", Mos.pairState());   // AROME-Aragón: el modo complementario
    const f = document.createElement("iframe");
    f.id = "pane2"; f.title = "Segundo mapa para comparar";
    f.src = `${location.pathname}?${q}`;
    document.body.appendChild(f);
    peer = f.contentWindow;
  }
  syncPaneBar();
  // el mapa cambia de tamaño: se recoloca con el mismo centro (el del otro mapa)
  const c0 = map.getCenter(), z0 = map.getZoom();
  for (const ms of [30, 300]) setTimeout(() => { map.invalidateSize({ pan: false }); map.setView(c0, z0, { animate: false }); }, ms);
}
function syncPaneBar() {
  const sel = $("#pb-var");
  if (!sel) return;
  const hist = S.mode === "hist";
  if (sel.dataset.k !== (hist ? "h" : "n")) {
    sel.dataset.k = hist ? "h" : "n";
    if (hist) sel.innerHTML = Object.entries(HVARS).map(([k, d]) => `<option value="${k}">${esc(d.label)}</option>`).join("");
    else {
      const groups = new Map();
      for (const [k, d] of Object.entries(VARS)) { if (!groups.has(d.group)) groups.set(d.group, []); groups.get(d.group).push([k, d]); }
      sel.innerHTML = [...groups].map(([g, it]) => `<optgroup label="${esc(g)}">${it.map(([k, d]) => `<option value="${k}">${esc(d.label)}</option>`).join("")}</optgroup>`).join("")
        + `<optgroup label="Mapa limpio"><option value="none">Ninguna variable</option></optgroup>`;
    }
  }
  sel.value = hist ? S.hv : S.novar ? "none" : S.v;
  $$("#pb-mode button").forEach(b => b.classList.toggle("on", b.dataset.mode === S.mode));
}
/* secciones plegables del panel (Redes, Capas): se recuerda cómo las dejó el usuario */
function setupFolds() {
  S.folds ||= {};
  $$(".ctl[data-fold]").forEach(sec => {
    const k = sec.dataset.fold, btn = $(".fold-btn", sec);
    const apply = () => { sec.classList.toggle("folded", !!S.folds[k]); btn.setAttribute("aria-expanded", String(!S.folds[k])); };
    apply();
    btn.addEventListener("click", () => { S.folds[k] = !S.folds[k]; apply(); savePrefs(); });
  });
}
function setupCompare() {
  setupFolds();
  $("#btn-compare").addEventListener("click", () => toggleCompare());
  $$("#pb-mode button").forEach(b => b.addEventListener("click", () => { if (b.dataset.mode !== S.mode) setMode(b.dataset.mode); }));
  $("#pb-var").addEventListener("change", e => {
    const v = e.target.value;
    if (S.mode === "hist") { $("#h-var").value = v; $("#h-var").dispatchEvent(new Event("change")); }
    else setVar(v);
  });
  $("#pb-panel").addEventListener("click", () => $("#btn-panel").click());
  $("#pb-export").addEventListener("click", () => (S.side === "export" ? closeSide() : MapExport.compare()));
  syncPaneBar();
  /* sincronía fluida: durante el arrastre el otro mapa solo se desplaza (sin redibujar capas, como al
     arrastrarlo con el ratón); el zoom se anima a la vez en los dos (zoomanim); al terminar (moveend) se
     manda la vista final y entonces se redibuja */
  let rafPan = 0;
  map.on("move", () => {
    if (peerSync || map._animatingZoom || rafPan) return;
    rafPan = requestAnimationFrame(() => { rafPan = 0; sendPeer({ t: "pan", c: map.getCenter(), z: map.getZoom() }); });
  });
  map.on("zoomanim", e => { if (!peerSync) sendPeer({ t: "zoom", c: e.center, z: e.zoom }); });
  map.on("moveend", () => { if (!peerSync) sendPeer({ t: "view", c: map.getCenter(), z: map.getZoom() }); });
  let pendingView = null, panDirty = false;
  map.on("zoomend", () => {
    if (!pendingView) return;
    const v = pendingView; pendingView = null;
    peerSync = true;
    try { map.setView(v.c, v.z, { animate: false }); } finally { peerSync = false; }
  });
  map.on("mousemove", e => sendPeer({ t: "cursor", ll: e.latlng }));
  map.on("mouseout", () => sendPeer({ t: "cursor", ll: null }));
  addEventListener("message", e => {
    const d = e.data;
    if (e.origin !== location.origin || !d?.aragonwx || !peer || e.source !== peer) return;
    const same = (c, z) => Math.abs(c.lat - d.c.lat) < 1e-6 && Math.abs(c.lng - d.c.lng) < 1e-6 && z === d.z;
    if (d.t === "pan") {   // arrastre: solo desplazar el mapa, sin moveend
      if (map._animatingZoom || map.getZoom() !== d.z || same(map.getCenter(), map.getZoom())) return;
      const off = map.project(d.c).subtract(map.project(map.getCenter())).round();
      if (!off.x && !off.y) return;
      peerSync = true;
      try { map._stop(); map._rawPanBy(off); map.fire("move"); panDirty = true; } finally { peerSync = false; }
    } else if (d.t === "zoom") {   // zoom animado a la vez que el otro mapa
      if (map._animatingZoom ? map._animateToZoom === d.z : same(map.getCenter(), map.getZoom())) return;
      peerSync = true;
      try { map.setView(d.c, d.z, { animate: true }); } finally { peerSync = false; }
    } else if (d.t === "view") {
      if (map._animatingZoom) { pendingView = d; return; }
      peerSync = true;
      try {
        if (!same(map.getCenter(), map.getZoom())) map.setView(d.c, d.z, { animate: false });
        else if (panDirty) map.fire("moveend");   // tras el arrastre: ahora sí se redibujan las capas
        panDirty = false;
      } finally { peerSync = false; }
    } else if (d.t === "cursor") showGhost(d.ll);
    else if (d.t === "theme") {
      document.documentElement.dataset.theme = d.v;
      onTheme();
    }
  });
}

/* ---------------------------------------------------------- arranque */
// app instalable: service worker (código con red primero; los datos no se guardan)
if ("serviceWorker" in navigator) addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(e => console.warn("SW", e)));

(async function init() {
  const c0 = (PANE.get("c") || "").split(",").map(Number);
  if (EMBED && c0.length === 3 && c0.every(Number.isFinite)) map.setView([c0[0], c0[1]], c0[2], { animate: false });
  else if (isMobile()) map.fitBounds(ZONES["Aragón"], { paddingTopLeft: [4, 44], paddingBottomRight: [4, 175] });
  setBase(S.base);
  buildControls();
  setupCompare();
  if (EMBED) {
    for (const [p, id] of [["h0", "#h-start"], ["h1", "#h-end"]]) if (PANE.get(p)) $(id).value = PANE.get(p);
  }
  setupSearch();
  const h = decodeURIComponent(location.hash.slice(1));
  let startPoint = null;
  if (h) {
    const [v, id] = h.split("/");
    if (VARS[v]) S.v = v;
    if (id && id.startsWith("@")) {
      const [la, lo] = id.slice(1).split(",").map(Number);
      if (Number.isFinite(la) && Number.isFinite(lo)) startPoint = [la, lo];
    } else if (id) S.sel = id;
    updateVarUI();
  }
  await loadStatic().catch(e => console.warn(e));
  await loadNow(true);
  $("#loading").classList.add("done");
  if (!EMBED && S.compare) toggleCompare(true);   // se dejó en doble pantalla
  if (EMBED && PANE.get("mode") === "hist") setMode("hist");
  updateHiddenInfo();
  if (S.sel) openStation(S.sel);
  else if (startPoint) { map.setView(startPoint, 10); openPoint(...startPoint); }
  for (const k of ["cams", "manual", "cynp", "refugios"]) if (S.layers[k]) toggleLayer(k);
  if (typeof Rarity !== "undefined") Rarity.load().then(() => { Rarity.pill(); if (S.side === "station" && S.sel) openStation(S.sel, false); });
  if (!EMBED && !S.sel && !startPoint && typeof Tour !== "undefined") Tour.maybeStart();
  setInterval(() => { if (!document.hidden) loadNow(false); }, REFRESH_MS);
  document.addEventListener("visibilitychange", () => { if (!document.hidden && NOW && Date.now() / 1000 - NOW.ts > 11 * 60) loadNow(false); });
})();
