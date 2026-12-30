/* ==========================================================
   Escalas de color y definición de variables.
   Las escalas son las de la web anterior (umbral inferior de cada color,
   de mayor a menor), para que el mapa se siga leyendo igual.
   ========================================================== */

const SCALES = {
  temp: { below: "#96308C", stops: [
    [44, "#8A360F"], [42, "#A1362E"], [40, "#B2334F"], [38, "#D13370"], [36, "#E83391"], [34, "#FF33B2"],
    [32, "#FF0000"], [30, "#FF8000"], [28, "#FF9E00"], [26, "#FFBF00"], [24, "#FFDE00"], [22, "#FFFF00"],
    [20, "#CCFF00"], [18, "#66FF66"], [16, "#21B2AB"], [14, "#14C4BF"], [12, "#0AD9D6"], [10, "#40E0D0"],
    [8, "#1F8FFF"], [6, "#1C70DB"], [4, "#1C54B8"], [2, "#1A3694"], [0, "#1A1A70"], [-2, "#FFFFFF"],
    [-4, "#E0C9F7"], [-6, "#C494F0"], [-8, "#A661E8"], [-10, "#8A2BE3"], [-15, "#D1218F"], [-20, "#B5298C"],
    [-25, "#96308C"]] },
  prec: { below: "#9aa3ad", zero: true, stops: [
    [250, "#DB8D8C"], [120, "#CC5453"], [100, "#FF0000"], [80, "#FF7A08"], [60, "#FFBA0F"], [40, "#FFFF00"],
    [30, "#BFE600"], [20, "#80CC00"], [10, "#009900"], [5, "#00B240"], [2, "#00CC80"], [1, "#33F5DE"],
    [0.5, "#B0E0E6"], [0.1, "#d4eef2"]] },
  prec1h: { below: "#9aa3ad", zero: true, stops: [
    [90, "#FF00FF"], [60, "#800080"], [30, "#FF0000"], [15, "#FFA500"], [7.5, "#FFFF00"], [2, "#008000"],
    [0.5, "#0000FF"], [0.1, "#ADD8E6"]] },
  precYear: { below: "#9aa3ad", stops: [
    [2000, "#DB8D8C"], [1800, "#CC5453"], [1600, "#FF0000"], [1400, "#FF7A08"], [1200, "#FFBA0F"],
    [1000, "#FFFF00"], [900, "#BFE600"], [800, "#80CC00"], [700, "#009900"], [600, "#00B240"],
    [500, "#00CC80"], [400, "#33F5DE"], [300, "#B0E0E6"], [200, "#5f8f99"]] },
  precMonth: { below: "#9aa3ad", zero: true, stops: [
    [400, "#DB8D8C"], [300, "#CC5453"], [250, "#FF0000"], [200, "#FF7A08"], [150, "#FFBA0F"], [120, "#FFFF00"],
    [100, "#BFE600"], [80, "#80CC00"], [60, "#009900"], [40, "#00B240"], [25, "#00CC80"], [10, "#33F5DE"],
    [5, "#B0E0E6"], [0.1, "#d4eef2"]] },
  wind: { below: "#D9F8F8", stops: [
    [140, "#BE003D"], [130, "#AB1A85"], [120, "#9933CC"], [110, "#9966FF"], [100, "#FF78D4"], [90, "#FF5959"],
    [80, "#FF691F"], [70, "#FF8A17"], [60, "#FFC90A"], [50, "#D9F200"], [40, "#A8F500"], [30, "#4FFAB8"],
    [20, "#66F7ED"], [10, "#B0FAF7"]] },
  // nieve acumulada (cm, 10:1)
  snow: { below: "#9aa3ad", zero: true, stops: [
    [100, "#3d0a5c"], [75, "#6a1b9a"], [50, "#9c3fc4"], [40, "#c86ee0"], [30, "#163c96"], [20, "#1f58b8"],
    [15, "#2f75d0"], [10, "#4a93e0"], [5, "#6aaeea"], [2, "#8cc2f0"], [1, "#a9d3f4"], [0.5, "#c2e0f7"],
    [0.2, "#d9ecfa"]] },
  // espesor de nieve en el suelo (cm)
  snowDepth: { below: "#c9cfd6", zero: true, stops: [
    [300, "#3d0a5c"], [200, "#6a1b9a"], [150, "#9c3fc4"], [100, "#163c96"], [75, "#1f58b8"], [50, "#2f75d0"],
    [30, "#4a93e0"], [20, "#6aaeea"], [10, "#8cc2f0"], [5, "#a9d3f4"], [1, "#d9ecfa"]] },
  // cota de nieve (m): más intenso cuanto más baja
  cota: { below: "#4a148c", stops: [
    [3500, "#f4e1d2"], [3000, "#f6c49a"], [2500, "#f3a86b"], [2200, "#e9d36a"], [1900, "#b9dd7a"],
    [1600, "#7fd0a8"], [1300, "#4fc3d9"], [1000, "#3b97e0"], [800, "#3a6fd8"], [600, "#4b4fc4"],
    [400, "#6a35b0"], [200, "#82269c"], [0, "#5e1a7e"]] },
  // reflectividad del radar (dBZ), la paleta de RadarSpain (radarspain.es): en el mapa se interpola
  // grado a grado entre estos colores y los ecos débiles son semitransparentes (RADAR_Z en radar.js)
  dbz: { below: "#e9ecef", stops: [
    [80, "#ffffff"], [72, "#ff005a"], [66, "#ff0000"], [60, "#ff8000"], [54, "#ffbb00"], [48, "#ffff00"],
    [42, "#00ff00"], [36, "#00bf00"], [30, "#438223"], [24, "#00fcfc"], [18, "#0093fc"], [12, "#0000fc"],
    [0, "#4818ec"], [-10, "#6e2bcf"]] },
  // velocidad radial (m/s): verde se acerca, rojo se aleja
  vrad: { below: "#00381a", stops: [
    [30, "#67000d"], [24, "#a50f15"], [18, "#d7301f"], [12, "#fc6a4a"], [6, "#fcae91"], [2, "#fde0d2"],
    [-2, "#d9d9d9"], [-6, "#c7e9c0"], [-12, "#74c476"], [-18, "#31a354"], [-24, "#006d2c"], [-30, "#00441b"]] },
  // anomalía respecto a la normal (°C): azul más frío, rojo más cálido
  anom: { below: "#053061", stops: [
    [10, "#67001f"], [8, "#b2182b"], [6, "#d6604d"], [4, "#f4a582"], [2, "#fddbc7"], [-2, "#f7f7f7"],
    [-4, "#d1e5f0"], [-6, "#92c5de"], [-8, "#4393c3"], [-10, "#2166ac"]] },
  // error de una previsión (previsto − medido, °C): blanco entre −1 y +1
  err: { below: "#053061", stops: [
    [5, "#67001f"], [4, "#b2182b"], [3, "#d6604d"], [2, "#f4a582"], [1, "#fddbc7"], [-1, "#f7f7f7"],
    [-2, "#d1e5f0"], [-3, "#92c5de"], [-4, "#4393c3"], [-5, "#2166ac"]] },
  // diferencia entre dos previsiones (°C): blanco solo entre −0,2 y +0,2, tramos de medio grado
  mosdiff: { below: "#053061", stops: [
    [3, "#67001f"], [2, "#b2182b"], [1.5, "#d6604d"], [1, "#f4a582"], [0.5, "#fbc5a8"], [0.2, "#fde6da"], [-0.2, "#f7f7f7"],
    [-0.5, "#dbe9f3"], [-1, "#b5d4e9"], [-1.5, "#92c5de"], [-2, "#4393c3"], [-3, "#2166ac"]] },
  fog: { below: "#ffffff", zero: true, stops: [   // probabilidad de niebla (%)
    [90, "#3f007d"], [75, "#6a51a3"], [60, "#807dba"], [45, "#9e9ac8"], [30, "#bcbddc"], [15, "#dadaeb"],
    [5, "#efedf5"]] },
  hum: { below: "#8c510a", stops: [
    [95, "#08306b"], [90, "#08519c"], [80, "#2171b5"], [70, "#4292c6"], [60, "#6baed6"], [50, "#9ecae1"],
    [40, "#c6dbef"], [30, "#f6e8c3"], [20, "#dfc27d"], [10, "#bf812d"]] },
  days: { below: "#d9dde2", zero: true, stops: [
    [60, "#67000d"], [40, "#a50f15"], [30, "#cb181d"], [20, "#ef3b2c"], [15, "#fb6a4a"], [10, "#fc9272"],
    [5, "#fcbba1"], [1, "#fee0d2"]] },
  daysCold: { below: "#d9dde2", zero: true, stops: [
    [60, "#3f007d"], [40, "#54278f"], [30, "#6a51a3"], [20, "#807dba"], [15, "#9e9ac8"], [10, "#bcbddc"],
    [5, "#dadaeb"], [1, "#efedf5"]] },
  daysWet: { below: "#d9dde2", zero: true, stops: [
    [60, "#00441b"], [40, "#006d2c"], [30, "#238b45"], [20, "#41ab5d"], [15, "#74c476"], [10, "#a1d99b"],
    [5, "#c7e9c0"], [1, "#e5f5e0"]] },
};

function colorFor(scale, v) {
  const s = SCALES[scale];
  if (v == null || Number.isNaN(v)) return "#8a8f98";
  if (s.zero && v <= 0) return s.below;
  for (const [th, c] of s.stops) if (v > th || (th === s.stops[s.stops.length - 1][0] && v >= th)) return c;
  return s.below;
}

/* Versión continua: interpola en RGB entre los umbrales de la escala (sin saltos).
   Devuelve [r, g, b] o null por debajo del primer umbral en escalas con «zero». */
const _rgb = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
function colorCont(scale, v) {
  const s = SCALES[scale], st = s.stops;   // umbrales de mayor a menor
  if (v == null || Number.isNaN(v)) return null;
  if (v >= st[0][0]) return _rgb(st[0][1]);
  for (let k = 1; k < st.length; k++) {
    const [lo, clo] = st[k], [hi, chi] = st[k - 1];
    if (v >= lo) {
      const f = (v - lo) / (hi - lo), a = _rgb(clo), b = _rgb(chi);
      return [0, 1, 2].map(i => Math.round(a[i] + (b[i] - a[i]) * f));
    }
  }
  return s.zero ? null : _rgb(s.below);
}

/* Escalas de precipitación con más tramos: los colores de los umbrales nuevos se
   interpolan de la paleta original, así los tonos de referencia no cambian. */
function refineScale(key, thresholds) {
  const hex = c => "#" + c.map(x => x.toString(16).padStart(2, "0")).join("").toUpperCase();
  const stops = thresholds.slice().sort((a, b) => b - a).map(t => [t, hex(colorCont(key, t) || _rgb(SCALES[key].stops.at(-1)[1]))]);
  SCALES[key] = { ...SCALES[key], stops };
}
refineScale("prec", [0.1, 0.2, 0.5, 1, 1.5, 2, 3, 4, 5, 6, 8, 10, 12.5, 15, 20, 25, 30, 35, 40, 50, 60, 70, 80, 90,
                     100, 110, 120, 150, 200, 250]);
refineScale("prec1h", [0.1, 0.2, 0.3, 0.5, 0.75, 1, 1.5, 2, 3, 4, 5, 6, 7.5, 10, 12.5, 15, 20, 25, 30, 40, 50, 60,
                       75, 90]);

/* Texto legible sobre un fondo de color */
function inkFor(hex) {
  const h = hex.replace("#", "");
  const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) > 150 ? "#111" : "#fff";
}

/* calidad de la estación para la(s) posición(es) q: "D" si alguna es deficiente,
   "C" si todas están contrastadas (la temperatura actual depende de la máxima y de la mínima) */
function qFlag(sq, q) {
  if (q == null || !sq) return "";
  const k = Array.isArray(q) ? q : [q];
  return k.some(i => sq[i] === "D") ? "D" : k.every(i => sq[i] === "C") ? "C" : "";
}

/* ----- variables del modo «Ahora» -----
   q: posición de la bandera de calidad (0 máx, 1 mín, 2 lluvia, 3 viento), o varias */
const VARS = {
  ta:   { group: "Temperatura", short: "Actual", label: "Temperatura actual", unit: "°C", scale: "temp", q: [0, 1], dec: 1, filter: "temp" },
  tx:   { group: "Temperatura", short: "Máxima", label: "Máxima de hoy", unit: "°C", scale: "temp", q: 0, dec: 1, filter: "temp" },
  tn:   { group: "Temperatura", short: "Mínima", label: "Mínima de hoy", unit: "°C", scale: "temp", q: 1, dec: 1, filter: "temp" },
  xa:   { group: "Temperatura", short: "Anomalía máx.", label: "Máxima de hoy respecto a lo normal", unit: "°C", scale: "anom", q: 0, dec: 1, filter: "anom", signed: true },
  na:   { group: "Temperatura", short: "Anomalía mín.", label: "Mínima de hoy respecto a lo normal", unit: "°C", scale: "anom", q: 1, dec: 1, filter: "anom", signed: true },
  pr:   { group: "Precipitación", short: "Hoy", label: "Lluvia de hoy", unit: "mm", scale: "prec", q: 2, dec: 1, filter: "prec" },
  p1:   { group: "Precipitación", short: "1 h", label: "Lluvia en la última hora", unit: "mm", scale: "prec1h", q: 2, dec: 1, filter: "prec" },
  p24:  { group: "Precipitación", short: "24 h", label: "Lluvia en las últimas 24 h", unit: "mm", scale: "prec", q: 2, dec: 1, filter: "prec" },
  gust: { group: "Viento y humedad", short: "Racha", label: "Racha máxima de hoy", unit: "km/h", scale: "wind", q: 3, dec: 0, filter: "wind", dir: "gd" },
  ws:   { group: "Viento y humedad", short: "Viento medio", label: "Viento medio actual", unit: "km/h", scale: "wind", q: 3, dec: 0, filter: "wind", dir: "wd", strictQ: true },
  hr:   { group: "Viento y humedad", short: "Humedad", label: "Humedad relativa", unit: "%", scale: "hum", dec: 0, filter: "hum" },
  snow: { group: "Nieve", short: "Espesor", label: "Espesor de nieve (Aneto y refugios)", unit: "cm", scale: "snowDepth", dec: 0, filter: "snow", nointerp: true },
  q:    { group: "Agua", short: "Ríos", label: "Caudal de los ríos", unit: "m³/s", hydro: "gauges", dec: 1 },
  pct:  { group: "Agua", short: "Embalses", label: "Reserva de los embalses", unit: "%", hydro: "reservoirs", dec: 0 },
};

/* ----- variables del modo «Histórico» (clave = campo_agregado) ----- */
const HVARS = {
  x_max:  { f: "x", agg: "max",  label: "Máxima más alta", unit: "°C", scale: "temp", q: 0, dec: 1 },
  x_mean: { f: "x", agg: "mean", label: "Media de las máximas", unit: "°C", scale: "temp", q: 0, dec: 1 },
  n_min:  { f: "n", agg: "min",  label: "Mínima más baja", unit: "°C", scale: "temp", q: 1, dec: 1 },
  n_mean: { f: "n", agg: "mean", label: "Media de las mínimas", unit: "°C", scale: "temp", q: 1, dec: 1 },
  m_mean: { f: "m", agg: "mean", label: "Temperatura media", unit: "°C", scale: "temp", q: 0, dec: 1 },
  p_sum:  { f: "p", agg: "sum",  label: "Lluvia acumulada", unit: "mm", scale: "prec", q: 2, dec: 1 },
  p_max:  { f: "p", agg: "max",  label: "Lluvia máxima en un día", unit: "mm", scale: "prec", q: 2, dec: 1 },
  p_days: { f: "p", agg: "count", th: 1, label: "Días de lluvia (≥ 1 mm)", unit: "días", scale: "daysWet", q: 2, dec: 0 },
  n_frost:{ f: "n", agg: "below", th: 0, label: "Días de helada", unit: "días", scale: "daysCold", q: 1, dec: 0 },
  x_hot:  { f: "x", agg: "count", th: 35, label: "Días de calor (≥ 35 °C)", unit: "días", scale: "days", q: 0, dec: 0 },
  w_max:  { f: "w", agg: "max",  label: "Racha máxima", unit: "km/h", scale: "wind", q: 3, dec: 0 },
};

const SOURCES = {
  AEMET:    { name: "AEMET", short: "AEMET", official: true, color: "#e8590c" },
  SAIH:     { name: "SAIH Ebro", short: "SAIH", official: true, color: "#1c7ed6" },
  SEGURA:   { name: "SAIH Segura", short: "SAIH Segura", official: true, color: "#1098ad" },   // solo en «España»
  WU:       { name: "Weather Underground", short: "WU", color: "#868e96" },
  WUES:     { name: "Weather Underground (España)", short: "WU", color: "#5f3dc4" },   // resto de España: solo en «España»
  WC:       { name: "WeatherCloud", short: "WC", color: "#4dabf7" },
  MC:       { name: "Meteoclimatic", short: "MC", color: "#2b8a3e" },
  IBERICAM: { name: "Ibericam", short: "Ibericam", color: "#9c36b5" },
  HOLFUY:   { name: "Holfuy", short: "Holfuy", color: "#e64980" },
  AVAMET:   { name: "AVAMET", short: "AVAMET", color: "#f08c00" },
  AVAMETES: { name: "AVAMET (España)", short: "AVAMET", color: "#e67700" },   // solo en «España»
  ECOWITT:  { name: "Ecowitt", short: "EW", color: "#495057" },
  WL:       { name: "WeatherLink", short: "WL", color: "#3b5bdb" },
  SIAR:     { name: "SIAR", short: "SIAR", official: true, color: "#0c8599" },
  ARANTEC:  { name: "Arantec", short: "Arantec", color: "#495057" },
  // hidden: sus datos no se enseñan (ni marcadores, ni fichas, ni listas); solo entran en el krigeado
  CYNP:     { name: "Clima y Nieve Pirineos", short: "CyNP", color: "#0b7285", hidden: true },
  REFUGIO:  { name: "Refugios (FAM)", short: "Refugio", color: "#5c940d" },   // parte diario manual: solo histórico (refugios.py)
};

/* nombre que se enseña: «Nombre (RED, 1234 m)». El de la lista se guarda en s.base (editor).
   Se quita la coletilla de la red que ya traen algunos nombres («Zuera Wc», «Ejea WU»…). */
function stationLabel(s) {
  const short = SOURCES[s.src]?.short || s.src;
  let base = String(s.base ?? s.name ?? s.id).trim();
  const tail = new RegExp("[\\s(·-]+(" + short + "|" + s.src + ")\\)?$", "i");   // códigos alfanuméricos
  if (tail.test(base) && base.replace(tail, "").trim()) base = base.replace(tail, "").trim();
  base = base.replace(/\s*\(([^()]+)\)$/, ", $1");   // sin doble paréntesis: «Latas (Sabiñánigo)» -> «Latas, Sabiñánigo»
  const alt = s.alt != null ? `${s.ae ? "≈" : ""}${Math.round(s.alt)} m` : "";
  return `${base} (${short}${alt ? ", " + alt : ""})`;
}

const ZONES = {
  "Aragón": [[39.8, -2.2], [43.1, 0.8]],
  "España (AEMET)": [[35.9, -9.4], [43.8, 4.4]],
  "Pirineo": [[42.25, -1.1], [42.95, 0.8]],
  "Huesca": [[42.098, -0.4985], [42.175, -0.3562]],
  "Zaragoza": [[41.5708, -1.1385], [41.7777, -0.667]],
  "Teruel": [[40.2852, -1.215], [40.4285, -1.045]],
  "Calatayud": [[41.312, -1.692], [41.3985, -1.575]],
  "Utebo": [[41.699, -1.028], [41.7325, -0.974]],
  "Monzón": [[41.872, 0.135], [41.955, 0.255]],
  "Barbastro": [[42.014, 0.0891], [42.0583, 0.1605]],
  "Ejea de los Caballeros": [[41.995, -1.365], [42.275, -1.055]],
  "Alcañiz": [[40.9755, -0.3763], [41.192, 0.0369]],
  "Fraga": [[41.445, 0.245], [41.615, 0.455]],
  "Valle del Ebro": [[41.2, -1.9], [41.9, 0.3]],
  "Sistema Ibérico": [[40.0, -2.0], [41.4, -0.3]],
};
