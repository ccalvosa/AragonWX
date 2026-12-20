/* ==========================================================
   Radar de Zaragoza (AEMET, Perdiguera) desde EUMETNET OPERA.

   scraper/aragonwx/radar.py publica en la rama «radar» la elevación más
   baja (0,5°) de cada volumen, en coordenadas polares (fila = rayo,
   columna = celda), como PNG en escala de grises:
     reflectividad  dBZ = código/2 − 32      (0 = sin eco)
     velocidad      m/s = (código − 128)/3   (+ se aleja del radar; 0 = sin dato)
   Tres productos, cada uno con su exploración (una imagen cada 10 min):
     zh  reflectividad de alta resolución: exploración Doppler, 150 km, 500 m
     zl  reflectividad de baja resolución: largo alcance, 250 km, 1 km
     v   velocidad radial: exploración Doppler
     a1 … a24  lluvia estimada en 1, 3, 6, 12 y 24 h (largo alcance, corregida con pluviómetros)

   La animación muestra las últimas 1, 3, 6, 12 o 24 h (la rama guarda 24 h).
   «Exportar animación» (js/animexport.js) graba la animación de la vista actual
   con animFrame (cada fotograma del radar) y drawTiles (mapa base).

   La capa pinta cada píxel de la pantalla con la celda del radar que le
   corresponde, sin estirar ni suavizar: se ve la resolución real a cualquier zoom.
   ========================================================== */

const Radar = (() => {
  const base = () => (LOCAL ? "out/radar_pub/" : `https://raw.githubusercontent.com/${REPO}/radar/`);
  const ZMIN = -10;   // dBZ: por debajo, transparente
  /* paleta de reflectividad de RadarSpain: [dBZ, r, g, b, alfa], interpolada grado a grado */
  const RADAR_Z = [[-10, 110, 43, 207, 120], [0, 72, 24, 236, 190], [12, 0, 0, 252, 235], [18, 0, 147, 252, 238],
    [24, 0, 252, 252, 240], [30, 67, 130, 35, 242], [36, 0, 191, 0, 245], [42, 0, 255, 0, 248], [48, 255, 255, 0, 250],
    [54, 255, 187, 0, 252], [60, 255, 128, 0, 254], [66, 255, 0, 0, 255], [72, 255, 0, 90, 255], [80, 255, 255, 255, 255]];
  function zColor(v) {
    const d = Math.floor(v);   // como RadarSpain: un color por cada dBZ entero
    if (d >= 80) return RADAR_Z[RADAR_Z.length - 1].slice(1);
    let k = 1; while (RADAR_Z[k][0] <= d) k++;
    const a = RADAR_Z[k - 1], b = RADAR_Z[k], f = (d - a[0]) / (b[0] - a[0]);
    return [1, 2, 3, 4].map(i => Math.round(a[i] + (b[i] - a[i]) * f));
  }
  const MODES = {
    zh: { label: "Reflectividad · alta resolución", unit: "dBZ", scale: "dbz", kind: "dop", q: "z", what: "exploración Doppler: 500 m hasta 150 km" },
    zl: { label: "Reflectividad · baja resolución", unit: "dBZ", scale: "dbz", kind: "lr", q: "z", what: "largo alcance: 1 km hasta 250 km" },
    v:  { label: "Velocidad radial", unit: "m/s", scale: "vrad", kind: "dop", q: "v", what: "exploración Doppler: 500 m hasta 150 km" },
  };
  const PERIODS = [1, 3, 6, 12, 24];
  for (const h of PERIODS)   // lluvia: hasta 3 h con la escala horaria, más con la diaria
    MODES["a" + h] = { label: `Lluvia estimada en ${h} ${h === 1 ? "hora" : "horas"}`, unit: "mm", scale: h <= 3 ? "prec1h" : "prec", q: h <= 3 ? "a1" : "a24", acc: h };
  const Q = () => MODES[mode].q;
  let M = null, mode = "zh", layer = null, cur = null, token = 0, timer = null, marks = null;
  /* horas de animación (1, 3, 6, 12 o 24), recordadas en este navegador */
  const WIN_KEY = "aragonwx-radar-win";
  let win = 3;
  try { win = [1, 3, 6, 12, 24].includes(+localStorage.getItem(WIN_KEY)) ? +localStorage.getItem(WIN_KEY) : 3; } catch {}
  /* opacidad del radar (deja ver el mapa de fondo), recordada en este navegador */
  const OP_KEY = "aragonwx-radar-op";
  let opacity = 85;
  try { const o = +localStorage.getItem(OP_KEY); if (o >= 20 && o <= 100) opacity = o; } catch {}
  /* filtros de la reflectividad, recordados en este navegador: neg (sin dBZ negativos) y fix (sin
     ecos fijos —parques eólicos, montañas: celdas con eco más del 50 % del tiempo en ~7 días sin lluvia, del mapa
     clutter.png que calcula radar.py— ni manchas sueltas de menos de 12 km² ni rayas finas a lo largo de un rayo) */
  const FILT_KEY = "aragonwx-radar-filt";
  let filt = { neg: false, low: false, fix: true };   // low: sin ecos de menos de 10 dBZ   // por defecto, filtrado (se puede quitar para comparar)
  try { filt = { ...filt, ...JSON.parse(localStorage.getItem(FILT_KEY) || "{}") }; } catch {}
  // mismo umbral que radar.py; el mapa solo aprende donde no llueve (ver radar.py)
  const CLUTTER_ON = 0.5, CLUTTER_PRONE = 0.08, PRONE_KM2 = 60;
  const WET_KM = 15, WET_MM = 0.5;   // con lluvia en una estación a ≤ 15 km, las manchas pequeñas no se quitan
  const BLOB_KM2 = 12, BLOB_CORE = 35;   // manchas: área mínima (km²) y núcleo que las salva (dBZ)
  let clutter = null;   // Promise<Uint8Array> (geometría arch_geo; código = frecuencia · 250)
  const cleaned = new WeakMap();   // array original -> {key, out}
  const cache = new Map();   // nombre de PNG -> Promise<Uint8Array>
  /* fase de la precipitación (lluvia / aguanieve / nieve): rejilla de scraper/aragonwx/fase_precip.py (rama
     «data», carpeta fase/) que da la paleta de cada celda. Apagada por defecto; se recuerda en el navegador.
     Los umbrales y los colores vienen del CONFIG de ese módulo, en el manifiesto. */
  const FASE_KEY = "aragonwx-radar-fase", FASE_MAX = 30 * 60e3;   // imagen y rejilla, a ≤ 30 min
  const FASE_TXT = { 1: "lluvia", 2: "aguanieve", 3: "nieve" };
  const ESQ_TXT = { dt_tw: "termómetro húmedo (DT-Tw)", dt_ks: "Koistinen-Saltikoff (DT-KS)", combinado: "combinado (DT-Tw y DT-KS)" };
  let fase = false, F = null, F_T = 0, F_LUT = null;
  try { fase = localStorage.getItem(FASE_KEY) === "1"; } catch {}
  const faseOn = () => fase && Q() === "z";
  const tip = document.createElement("div");
  tip.className = "arome-tip"; tip.hidden = true;
  document.querySelector(".mapapp").appendChild(tip);

  const rgb = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16), 255];
  const zmin = () => (filt.low ? 10 : filt.neg ? 0 : ZMIN);
  const zLut = () => { const t = new Uint8ClampedArray(256 * 4); for (let c = 1; c < 256; c++) { const v = c / 2 - 32; if (v >= zmin()) t.set(zColor(v), c * 4); } return t; };
  const LUT = {
    z: zLut(),
    v: (() => { const t = new Uint8ClampedArray(256 * 4); for (let c = 1; c < 256; c++) t.set(rgb(colorFor("vrad", (c - 128) / 3)), c * 4); return t; })(),
  };
  for (const [q, sc] of [["a1", "prec1h"], ["a24", "prec"]]) {   // lluvia: código = √mm · 16
    const t = new Uint8ClampedArray(256 * 4);
    for (let c = 1; c < 256; c++) { const mm = (c / 16) ** 2; if (mm >= 0.1) t.set(rgb(colorFor(sc, mm)), c * 4); }
    LUT[q] = t;
  }
  const decode = { z: c => c / 2 - 32, v: c => (c - 128) / 3, a1: c => (c / 16) ** 2, a24: c => (c / 16) ** 2 };

  function png(name, root = base()) {
    if (!cache.has(name)) {
      cache.set(name, (async () => {
        const blob = await (await fetch(root + name)).blob();
        const bmp = await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
        const cv = document.createElement("canvas");
        cv.width = bmp.width; cv.height = bmp.height;
        const ctx = cv.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(bmp, 0, 0);
        const px = ctx.getImageData(0, 0, bmp.width, bmp.height).data, out = new Uint8Array(bmp.width * bmp.height);
        for (let i = 0; i < out.length; i++) out[i] = px[i * 4];
        return out;
      })().catch(e => { cache.delete(name); throw e; }));
    }
    return cache.get(name);
  }

  /* fotogramas para la barra de tiempo (en velocidad, solo los Doppler) */
  function frames() {
    if (!M) return [];
    const d = MODES[mode];
    if (d.acc) {   // sin el filtro: el acumulado con los ecos fijos (si el servidor ya lo publica)
      const p = accOf(d.acc), file = p && (!filt.fix && p.raw ? p.raw : p.f);
      return file ? [{ t: Date.parse(M.acc.t), rf: { ...M.acc, z: file, elev: 0.5 } }] : [];
    }
    const all = M.frames.filter(f => f.kind === d.kind && (d.q === "z" || f.v)).map(f => ({ t: Date.parse(f.t), rf: f }));
    const t0 = (all.at(-1)?.t ?? 0) - win * 3600e3;
    return all.filter(f => f.t > t0);
  }
  /* acumulado de h horas: {f, n, e} (los manifiestos antiguos solo traen 1 y 24 h) */
  function accOf(h) {
    const a = M?.acc;
    if (!a) return null;
    if (a.per) return a.per[h] || null;
    return h === 1 ? { f: a.h1, n: a.n1, e: a.e1 } : h === 24 ? { f: a.h24, n: a.n24, e: a.e24 } : null;
  }
  const fileOf = f => (Q() === "v" ? f.v : f.z);

  /* reflectividad filtrada (ecos fijos y píxeles sueltos) de un fotograma: un array nuevo, en caché */
  async function clean(f, a, q) {
    if (q !== "z" || !filt.fix) return a;
    const key = JSON.stringify(filt);
    const c = cleaned.get(a);
    if (c && c.key === key) return c.out;
    const cl = M.arch_geo ? await (clutter ||= png("clutter.png").catch(() => null)) : null;
    const g = M.arch_geo, nr = f.nrays, nb = f.nbins, out = new Uint8Array(a);
    const c0 = Math.ceil((zmin() + 32) * 2);   // código mínimo que se pinta
    const prone = new Uint8Array(nr * nb);   // celdas con eco a menudo (≥ CLUTTER_PRONE del tiempo)
    if (cl) for (let r = 0; r < nr; r++) {
      const az = f.az0 + (r + 0.5) * 360 / nr;
      const gr = Math.floor(((az - g.az0 + 720) % 360) * g.nrays / 360) % g.nrays;
      for (let b = 0; b < nb; b++) {
        const gb = Math.floor((f.rstart + (b + 0.5) * f.rscale - g.rstart) / g.rscale);
        if (gb < 0 || gb >= g.nbins) continue;
        const v = cl[gr * g.nbins + gb];
        if (v >= CLUTTER_ON * 250) out[r * nb + b] = 0;
        else if (v >= CLUTTER_PRONE * 250) prone[r * nb + b] = 1;
      }
    }
    // manchas (celdas con eco unidas, 8 vecinas): fuera las pequeñas (< BLOB_KM2, salvo con un núcleo
    // ≥ BLOB_CORE dBZ, un chubasco pequeño de verdad) y las rayas finas a lo largo de un rayo (interferencias)
    // celdas cerca de estaciones con lluvia hoy (o en 24 h): ahí una mancha pequeña sobre celdas con
    // eco a menudo es lluvia de verdad (p. ej. de retención en el Pirineo), no un eco fijo
    const wet = new Uint8Array(nr * nb);
    if (M.site && typeof STATIONS !== "undefined" && STATIONS) for (const s of STATIONS) {
      const mm = Math.max(s.pr ?? 0, s.p24 ?? 0);
      if (s.st !== "ok" || mm < WET_MM || s.lat == null) continue;
      const d = (s.lon - M.site.lon) * rad, l = s.lat * rad;
      const [dist, az] = polar(Math.sin(l), Math.cos(l), Math.sin(d), Math.cos(d));
      const b = Math.floor((dist - f.rstart) / f.rscale);
      if (b < 0 || b >= nb) continue;
      const r = Math.floor(((az - f.az0 + 720) % 360) * nr / 360) % nr;
      const db = Math.ceil(WET_KM * 1000 / f.rscale), dr = Math.min(nr >> 1, Math.ceil(WET_KM * 1000 / Math.max(dist, 1000) / (2 * Math.PI) * nr));
      for (let k = -dr; k <= dr; k++) {
        const rr = ((r + k) % nr + nr) % nr;
        for (let bb = Math.max(0, b - db); bb <= Math.min(nb - 1, b + db); bb++) wet[rr * nb + bb] = 1;
      }
    }
    const res = new Uint8Array(out), seen = new Uint8Array(nr * nb), stack = [], cells = [];
    const dAz = 2 * Math.PI / nr, km = f.rscale / 1000, core = Math.ceil((BLOB_CORE + 32) * 2);
    for (let s0 = 0; s0 < nr * nb; s0++) {
      if (seen[s0] || out[s0] < c0) continue;
      seen[s0] = 1; stack.push(s0); cells.length = 0;
      let area = 0, np = 0, nw = 0, mx = 0, rays = new Set(), b0 = Infinity, b1 = -Infinity;
      while (stack.length) {
        const i = stack.pop(), r = Math.floor(i / nb), b = i % nb;
        cells.push(i); np += prone[i]; nw += wet[i];
        area += km * ((f.rstart + (b + 0.5) * f.rscale) / 1000) * dAz;
        if (out[i] > mx) mx = out[i];
        rays.add(r); if (b < b0) b0 = b; if (b > b1) b1 = b;
        for (let dr = -1; dr <= 1; dr++) for (let db = -1; db <= 1; db++) {
          const bb = b + db;
          if ((!dr && !db) || bb < 0 || bb >= nb) continue;
          const k = ((r + dr + nr) % nr) * nb + bb;
          if (!seen[k] && out[k] >= c0) { seen[k] = 1; stack.push(k); }
        }
      }
      const streak = (rays.size <= 2 && b1 - b0 + 1 >= 3 * rays.size) || (b1 === b0 && rays.size >= 3);   // raya radial o arco de una celda
      const fixed = area < PRONE_KM2 && np >= 0.3 * cells.length && !nw;   // mancha pequeña sobre celdas con eco a menudo (sin lluvia cerca)
      if (streak || fixed || (area < (nw ? 4 : BLOB_KM2) && (mx < core || area < 4)))   // con lluvia cerca, solo los puntos sueltos (< 4 km²)
        for (const i of cells) res[i] = 0;   // núcleo fuerte: solo si no es un punto (aerogenerador)
    }
    cleaned.set(a, { key, out: res });
    return res;
  }
  function setFilt(k, on) {
    filt[k] = on;
    try { localStorage.setItem(FILT_KEY, JSON.stringify(filt)); } catch {}
    LUT.z = zLut();
    if (cur?.f) show(MODES[mode].acc ? frames()[0]?.rf || cur.f : cur.f);
  }
  const hm = t => new Date(t).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
  const stampMs = s => Date.UTC(+s.slice(0, 4), s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(9, 11), +s.slice(11, 13));
  /* color (r, g, b, 255) de una paleta [[dBZ, "#hex"], …] interpolada */
  function ramp(p, v) {
    let k = 1; while (k < p.length - 1 && v > p[k][0]) k++;
    const f = Math.max(0, Math.min(1, (v - p[k - 1][0]) / (p[k][0] - p[k - 1][0])));
    const a = rgb(p[k - 1][1]), b = rgb(p[k][1]);
    return [0, 1, 2, 3].map(i => Math.round(a[i] + (b[i] - a[i]) * f));
  }
  async function faseLoad() {
    if (F && Date.now() - F_T < 110e3) return F;
    F_T = Date.now();
    try {
      const m = await getJSON(DATA_URL + "fase/manifest.json" + bust());
      const mk = p => { const t = new Uint8ClampedArray(256 * 4); for (let c = 1; c < 256; c++) t.set(ramp(p, c / 2 - 32), c * 4); return t; };
      F_LUT = { 2: m.pintar_aguanieve ? mk(m.paleta_aguanieve) : null, 3: mk(m.paleta_nieve), gris: [...rgb(m.color_sin_clasificar).slice(0, 3), 130] };
      F = m;
    } catch { /* se queda la anterior, si la hay */ }
    return F;
  }
  /* rejilla de fase más cercana a un fotograma: {a, g, t (hora de las estaciones)} o null */
  async function faseFor(f) {
    if (!faseOn() || !await faseLoad()) return null;
    const t = Date.parse(f.t);
    let best = null, bd = FASE_MAX + 1;
    for (const s in F.frames) { const d = Math.abs(stampMs(s) - t); if (d < bd) { bd = d; best = s; } }
    if (!best) return null;
    const a = await png(`f_${best}.png?v=${F.frames[best].v}`, DATA_URL + "fase/").catch(() => null);
    return a && { a, g: F.grid, t: F.frames[best].t * 1000 };
  }
  /* código de fase de un punto (1 lluvia, 2 aguanieve, 3 nieve; +4 incierta). Fuera de la rejilla, el borde, incierta */
  function faseAt(ph, lat, lon) {
    const g = ph.g, r = Math.floor((g.n - lat) / g.step), c = Math.floor((lon - g.w) / g.step);
    const r1 = Math.max(0, Math.min(g.rows - 1, r)), c1 = Math.max(0, Math.min(g.cols - 1, c));
    const v = ph.a[r1 * g.cols + c1];
    return r === r1 && c === c1 ? v : v | 4;
  }
  function setFase(on) {
    fase = on;
    try { localStorage.setItem(FASE_KEY, on ? "1" : "0"); } catch {}
    if (cur?.f) show(cur.f);
  }
  /* paletas de la leyenda de fase: [{txt, cols: [[dBZ, css]]}] */
  function faseRamps() {
    if (!F) return [];
    const css = c => `rgb(${c.slice(0, 3).join(",")})`, v = [10, 15, 20, 25, 30, 35, 40, 45, 50].filter(d => d >= F.dbz_min);
    return [["Lluvia", d => zColor(d)], F.pintar_aguanieve && ["Aguanieve", d => ramp(F.paleta_aguanieve, d)], ["Nieve", d => ramp(F.paleta_nieve, d)]]
      .filter(Boolean).map(([txt, fn]) => ({ txt, cols: v.map(d => [d, css(fn(d))]) }));
  }
  const num = v => String(v).replace(".", ",");
  function faseRule() {
    const tw = `nieve si Tw ≤ ${num(F.tw_nieve)} °C, lluvia si Tw ≥ ${num(F.tw_lluvia)} °C`;
    const ks = `nieve si p ≥ ${num(F.ks_nieve)}, lluvia si p ≤ ${num(F.ks_lluvia)}`;
    return F.esquema === "dt_tw" ? tw : F.esquema === "dt_ks" ? ks : `${tw}; ${ks}; si no coinciden, aguanieve`;
  }
  /* leyenda de fase dibujada en un lienzo (exportaciones); devuelve el ancho */
  function faseDraw(ctx, x, y, u, color) {
    ctx.save();
    ctx.textAlign = "left"; ctx.font = `600 ${11 * u}px system-ui, sans-serif`;
    let x0 = x;
    for (const r of faseRamps()) {
      r.cols.forEach(([, c], i) => { ctx.fillStyle = c; ctx.fillRect(x0 + i * 10 * u, y, 10 * u, 10 * u); });
      ctx.fillStyle = color;
      ctx.fillText(`${r.txt} ${r.cols[0][0]}–${r.cols.at(-1)[0]} dBZ`, x0, y + 22 * u);
      x0 += (r.cols.length * 10 + 24) * u;
    }
    ctx.restore();
    return x0 - x;
  }
  /* leyenda de fase sobre el mapa, con la hora del radar y la de las estaciones */
  const flg = document.createElement("div");
  flg.className = "fase-lg"; flg.hidden = true; flg.title = "Clic: plegar o desplegar";
  if (window.innerWidth <= 720) flg.classList.add("min");   // en el móvil empieza plegada
  flg.addEventListener("click", () => flg.classList.toggle("min"));
  document.querySelector(".mapapp").appendChild(flg);
  function faseInfo() {
    flg.hidden = !(layer && cur && faseOn());
    if (flg.hidden) return;
    if (!cur.ph) { flg.innerHTML = `<b>Fase de la precipitación</b><small>Sin datos de estaciones para esta hora: se ve el radar normal.</small>`; return; }
    const tr = F.trama, hatch = `repeating-linear-gradient(135deg, #868e96 0 ${tr.ancho}px, rgba(134,142,150,${tr.alfa}) ${tr.ancho}px ${tr.periodo}px)`;
    flg.innerHTML = `<b>Fase de la precipitación</b> <small>dBZ</small>
      ${faseRamps().map(r => `<div class="fl-r"><span>${r.txt}</span><i>${r.cols.map(([d, c]) => `<em style="background:${c}" title="${d} dBZ"></em>`).join("")}</i></div>`).join("")}
      <div class="fl-r fl-t"><span></span><i>${faseRamps()[0].cols.map(([d], i) => `<em>${i % 2 ? "" : d}</em>`).join("")}</i></div>
      <div class="fl-r"><span>Incierta</span><i style="background:${hatch}" title="A más de ${F.incierta_km} km de una estación con humedad, o fuera de su rango de altitudes ± ${F.incierta_m} m"></i></div>
      <div class="fl-r"><span>Sin clasificar</span><i style="background:${F.color_sin_clasificar}80" title="Ecos de menos de ${F.dbz_min} dBZ"></i></div>
      <small>Radar ${hm(Date.parse(cur.f.t))} · estaciones ${hm(cur.ph.t)}<br>${ESQ_TXT[F.esquema]}: ${faseRule()}</small>`;
  }
  function preload() { frames().forEach(({ rf }) => png(fileOf(rf)).catch(() => {})); }
  async function show(f) {
    const my = ++token;
    const raw = await png(fileOf(f)).catch(() => null);
    const a = raw && await clean(f, raw, Q());
    if (my !== token || !a) return;
    const ph = await faseFor(f);
    if (my !== token) return;
    cur = { f, a, q: Q(), h: MODES[mode].acc, ph };
    if (!layer) layer = new PolarLayer().addTo(map); else layer._draw();
    info(); faseInfo();
  }

  /* distancia (m) y acimut (°) desde el radar, con trigonometría esférica */
  const R = 6371000, rad = Math.PI / 180;
  function polar(sinLat, cosLat, sinD, cosD) {
    const s = M.site, sl0 = Math.sin(s.lat * rad), cl0 = Math.cos(s.lat * rad);
    const x = cosLat * sinD, y = cl0 * sinLat - sl0 * cosLat * cosD;
    return [R * Math.hypot(x, y), (Math.atan2(x, y) / rad + 360) % 360];
  }
  function cell(fr, arr, dist, az) {
    const bin = Math.floor((dist - fr.rstart) / fr.rscale);
    if (bin < 0 || bin >= fr.nbins) return -1;
    const ray = Math.floor(((az - fr.az0 + 720) % 360) * fr.nrays / 360) % fr.nrays;
    return arr[ray * fr.nbins + bin];
  }

  /* pinta la exploración en out (RGBA, cw×ch). lngOf(x) y latOf(y) dan la longitud de cada columna y la
     latitud de cada fila (Mercator es separable); [xa, xb) × [ya, yb) es la caja que hay que recorrer. */
  function paintPolar(out, cw, f, a, lut, lngOf, latOf, xa, xb, ya, yb, ph = null) {
    const lngs = ph && Float64Array.from({ length: xb }, (_, x) => (x < xa ? 0 : lngOf(x)));
    const cMin = ph ? (F.dbz_min + 32) * 2 : 0, tr = ph && F.trama, dk = Math.min(window.devicePixelRatio || 1, 2);
    const sinD = new Float64Array(xb), cosD = new Float64Array(xb);
    for (let x = xa; x < xb; x++) {
      const d = (lngOf(x) - M.site.lon) * rad;
      sinD[x] = Math.sin(d); cosD[x] = Math.cos(d);
    }
    for (let y = ya; y < yb; y++) {
      const latD = latOf(y), lat = latD * rad, sl = Math.sin(lat), cl = Math.cos(lat);
      let o = (y * cw + xa) * 4;
      for (let x = xa; x < xb; x++, o += 4) {
        const [dist, az] = polar(sl, cl, sinD[x], cosD[x]);
        const c = cell(f, a, dist, az);
        if (c <= 0) continue;
        const k = c * 4;
        if (!lut[k + 3]) continue;
        if (ph) {
          const p = c < cMin ? 0 : faseAt(ph, latD, lngs[x]);
          if (!(p & 3)) { out[o] = F_LUT.gris[0]; out[o + 1] = F_LUT.gris[1]; out[o + 2] = F_LUT.gris[2]; out[o + 3] = F_LUT.gris[3]; continue; }
          const l = F_LUT[p & 3] || lut;   // lluvia: la paleta de siempre
          out[o] = l[k]; out[o + 1] = l[k + 1]; out[o + 2] = l[k + 2];
          out[o + 3] = p & 4 && ((x + y) / dk) % tr.periodo >= tr.ancho ? l[k + 3] * tr.alfa : l[k + 3];
          continue;
        }
        out[o] = lut[k]; out[o + 1] = lut[k + 1]; out[o + 2] = lut[k + 2]; out[o + 3] = lut[k + 3];
      }
    }
  }
  /* caja de píxeles (escala k sobre los puntos del contenedor, desplazados ox, oy) que contiene el alcance */
  function rangeBox(f, k, ox, oy, cw, ch) {
    const rmax = f.rstart + f.nbins * f.rscale;
    const bb = L.latLng(M.site.lat, M.site.lon).toBounds(2 * rmax * 1.02);
    const p0 = map.latLngToContainerPoint(bb.getNorthWest()), p1 = map.latLngToContainerPoint(bb.getSouthEast());
    return [Math.max(0, Math.floor((p0.x + ox) * k)), Math.min(cw, Math.ceil((p1.x + ox) * k)),
            Math.max(0, Math.floor((p0.y + oy) * k)), Math.min(ch, Math.ceil((p1.y + oy) * k))];
  }

  const PolarLayer = L.Layer.extend({
    onAdd(map) {
      this._map = map;
      this._cv = L.DomUtil.create("canvas", "arome-canvas leaflet-zoom-hide");
      this._cv.style.opacity = opacity / 100;
      map.getPane("radar").appendChild(this._cv);
      map.on("moveend zoomend resize viewreset", this._draw, this);
      map.on("zoomstart", this._hide, this);
      this._draw();
    },
    onRemove(map) {
      map.off("moveend zoomend resize viewreset", this._draw, this);
      map.off("zoomstart", this._hide, this);
      this._cv.remove();
    },
    getAttribution: () => 'Radar <a href="https://www.eumetnet.eu/observations/opera/" target="_blank" rel="noopener">EUMETNET OPERA</a> · AEMET',
    _hide() { this._cv.style.visibility = "hidden"; },
    _draw() {
      if (!cur) return;
      const map = this._map, cv = this._cv, size = map.getSize();
      const pad = 0.1, px = Math.round(size.x * pad), py = Math.round(size.y * pad);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const W = size.x + 2 * px, H = size.y + 2 * py, cw = Math.round(W * dpr), ch = Math.round(H * dpr);
      cv.width = cw; cv.height = ch; cv.style.width = W + "px"; cv.style.height = H + "px";
      L.DomUtil.setPosition(cv, map.containerPointToLayerPoint([-px, -py]));
      const ctx = cv.getContext("2d"), img = ctx.createImageData(cw, ch), out = img.data;
      // solo la caja que contiene el alcance máximo
      const { f, a } = cur;
      const [xa, xb, ya, yb] = rangeBox(f, dpr, px, py, cw, ch);
      if (xb > xa && yb > ya)
        paintPolar(out, cw, f, a, LUT[cur.q], x => map.containerPointToLatLng([(x + 0.5) / dpr - px, 0]).lng,
          y => map.containerPointToLatLng([0, (y + 0.5) / dpr - py]).lat, xa, xb, ya, yb, cur.ph);
      ctx.putImageData(img, 0, 0);
      cv.style.visibility = "visible";
    },
  });

  /* valor bajo el ratón: la misma celda que se dibuja */
  function valueAt(lat, lon) {
    if (!cur || !M) return null;
    const d = (lon - M.site.lon) * rad, l = lat * rad;
    const [dist, az] = polar(Math.sin(l), Math.cos(l), Math.sin(d), Math.cos(d));
    const c = cell(cur.f, cur.a, dist, az);
    if (c <= 0) return null;
    const v = decode[cur.q](c);
    return cur.q === "z" && v < zmin() ? null : { v, km: dist / 1000, p: cur.ph && v >= F.dbz_min ? faseAt(cur.ph, lat, lon) : 0 };
  }
  map.on("mousemove", e => {
    if (!layer || !S.layers.radar) { tip.hidden = true; return; }
    const r = valueAt(e.latlng.lat, e.latlng.lng);
    if (!r) { tip.hidden = true; return; }
    tip.textContent = cur.h ? `Radar ${fmt(r.v, r.v < 10 ? 1 : 0)} mm en ${cur.h} h (estimado)`
      : cur.q === "z" ? `Radar ${Math.round(r.v)} dBZ · a ${Math.round(r.km)} km${r.p & 3 ? ` · ${FASE_TXT[r.p & 3]}${r.p & 4 ? " (incierta)" : ""}` : ""}`
      : `Radar ${r.v > 0 ? "+" : ""}${fmt(r.v, 1)} m/s · ${Math.abs(r.v) < 1 ? "casi nula" : r.v > 0 ? "se aleja" : "se acerca"}`;
    tip.style.left = e.containerPoint.x + 14 + "px";
    tip.style.top = e.containerPoint.y - 10 + "px";
    tip.hidden = false;
  });
  map.on("mouseout", () => (tip.hidden = true));

  /* leyenda y datos de la imagen en el panel */
  function info() {
    const el = $("#radar-info");
    if (!el || !M) return;
    const d = MODES[mode], sc = SCALES[d.scale], stops = sc.stops.slice().reverse();
    const every = Math.ceil(stops.length / 8);
    const f = cur?.f;
    el.innerHTML = `<div class="lg-title">${d.label} <small>${d.unit}</small></div>
      <div class="lg-bar">${stops.map(([t, c]) => `<span class="lg-c" style="background:${c}" title="> ${t}"></span>`).join("")}</div>
      <div class="lg-ticks">${stops.map(([t], i) => `<span>${i % every ? "" : String(t).replace(".", ",")}</span>`).join("")}</div>
      <p class="hint">${d.acc ? accNote(d) : `${esc(M.site.name)} · elevación ${f ? String(f.elev).replace(".", ",") : "0,5"}° · ${d.what} · una imagen cada 10 min
        ${mode === "v" ? "<br>Verde: se acerca al radar · rojo: se aleja. Sin corregir el plegado de velocidades (±40 m/s)." : ""}`}</p>`;
  }
  /* explicación de la lluvia estimada: hasta cuándo, cobertura y corrección con pluviómetros */
  function accNote(d) {
    const a = M.acc;
    if (!a) return "Todavía no hay acumulados.";
    const p = accOf(d.acc);
    if (!p) return "Este acumulado todavía no está disponible.";
    const h1 = d.acc === 1, n = p.n, e = p.e;
    const t = new Date(a.t).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
    const cov = n >= e ? "" : n >= (h1 ? 4 : 0.8 * e) ? ` (faltan ${e - n} imágenes; se ha completado el hueco)`
      : ` · <b>incompleto: solo ${Math.round(n * 10 / 60 * 10) / 10} h de datos</b>`;
    const bias = a.bias ? `corregida con ${a.pairs} pluviómetros de AEMET (el radar se multiplica por ${a.bias.toFixed(2).replace(".", ",")})`
      : "sin corregir con pluviómetros (pocos con lluvia o faltan datos)";
    return `Hasta las ${t}${cov} · largo alcance (1 km, 250 km) · intensidad con Marshall-Palmer, ${bias}. `
      + (filt.fix || !accOf(d.acc)?.raw ? `No cuenta ${a.clutter} celdas con ecos fijos del terreno (se pueden ver quitando el filtro). ` : `<b>Sin filtrar:</b> incluye ${a.clutter} celdas con ecos fijos del terreno (montañas, parques eólicos), que no son lluvia. `)
      + `Es una estimación: el radar ve la lluvia en altura y lejos del radar se queda corto.`;
  }

  /* ---------- fotogramas para exportar la animación (js/animexport.js) ---------- */
  function img(url) {
    return new Promise(res => { const im = new Image(); im.crossOrigin = "anonymous"; im.onload = () => res(im); im.onerror = () => res(null); im.src = url; });
  }
  /* teselas de una capa de Leaflet dibujadas en ctx a la escala k (mismo encuadre que el mapa) */
  async function drawTiles(ctx, lyr, k) {
    const o = lyr.options, zoom = map.getZoom();
    const z = Math.max(o.minZoom || 0, Math.min(Math.round(zoom), o.maxNativeZoom ?? o.maxZoom ?? 18));
    const sc = map.getZoomScale(zoom, z), size = map.getSize();
    const tl = map.project(map.containerPointToLatLng([0, 0]), z), br = map.project(map.containerPointToLatLng([size.x, size.y]), z);
    const T = 256, n = 2 ** z, jobs = [];
    for (let ty = Math.floor(tl.y / T); ty <= Math.floor(br.y / T); ty++) {
      if (ty < 0 || ty >= n) continue;
      for (let tx = Math.floor(tl.x / T); tx <= Math.floor(br.x / T); tx++) {
        const url = L.Util.template(lyr._url, { ...o, x: ((tx % n) + n) % n, y: ty, z, s: "a", r: "" });
        jobs.push(img(url).then(im => im && [im, (tx * T - tl.x) * sc * k, (ty * T - tl.y) * sc * k]));
      }
    }
    ctx.globalAlpha = o.opacity ?? 1;
    for (const t of await Promise.all(jobs)) if (t) ctx.drawImage(t[0], t[1], t[2], T * sc * k + 0.5, T * sc * k + 0.5);
    ctx.globalAlpha = 1;
  }
  /* un fotograma del radar (modo actual, con los filtros) en un lienzo W×H a la escala k del mapa */
  async function animFrame(rf, W, H, k) {
    const d = MODES[mode];
    const raw = await png(d.acc ? rf.z : (d.q === "v" ? rf.v : rf.z)).catch(() => null);
    if (!raw) return null;
    const a = await clean(rf, raw, d.q), ph = await faseFor(rf);
    const cv = document.createElement("canvas"); cv.width = W; cv.height = H;
    const cx = cv.getContext("2d"), im = cx.createImageData(W, H);
    const lngOf = x => map.containerPointToLatLng([(x + 0.5) / k, 0]).lng, latOf = y => map.containerPointToLatLng([0, (y + 0.5) / k]).lat;
    const [xa, xb, ya, yb] = rangeBox(rf, k, 0, 0, W, H);
    if (xb > xa && yb > ya) paintPolar(im.data, W, rf, a, LUT[d.q], lngOf, latOf, xa, xb, ya, yb, ph);
    cx.putImageData(im, 0, 0);
    return cv;
  }
  function animInfo() {
    if (!M) return null;
    const d = MODES[mode];
    const fa = faseOn() && !!F;
    return { label: d.label + (fa ? " · fase" : ""), unit: d.unit, scale: d.scale, acc: d.acc, fase: fa, site: M.site, opacity: opacity / 100,
             credit: `Radar de ${M.site.name} · AEMET · EUMETNET OPERA` };
  }

  async function load() {
    M = await getJSON(base() + "manifest.json" + bust());
    if (!M.frames?.length) throw new Error("sin imágenes");
    return M;
  }

  async function start() {
    await load();
    $("#radar-mode").hidden = false;
    marks ||= L.layerGroup([
      L.circle([M.site.lat, M.site.lon], { radius: 150000, pane: "radar", interactive: false, color: "#868e96", weight: 1, dashArray: "4 4", fill: false, opacity: 0.6 }),
      L.circle([M.site.lat, M.site.lon], { radius: 250000, pane: "radar", interactive: false, color: "#868e96", weight: 1, dashArray: "2 6", fill: false, opacity: 0.5 }),
      L.circleMarker([M.site.lat, M.site.lon], { radius: 4, weight: 2, color: "#fff", fillColor: "#212529", fillOpacity: 1, pane: "radar" })
        .bindTooltip(`Radar de ${M.site.name} · AEMET · ${Math.round(M.site.h)} m`),
    ]);
    marks.addTo(map);
    // precarga para que la animación vaya fluida
    preload();
    clearInterval(timer);
    timer = setInterval(refresh, 120e3);
  }
  async function refresh() {
    if (!S.layers.radar) return;
    const n = M?.frames.at(-1)?.t;
    try { await load(); } catch { return; }
    if (M.frames.at(-1)?.t !== n) {
      const atEnd = TB.i >= TB.frames.length - 1 && !TB.timer;
      refreshTimebar(atEnd);
    }
  }
  function stop() {
    clearInterval(timer); timer = null;
    layer && map.removeLayer(layer); layer = null; cur = null;
    marks && map.removeLayer(marks);
    tip.hidden = true; flg.hidden = true;
    $("#radar-mode").hidden = true;
  }
  const op = $("#radar-op");
  op.value = opacity;
  $("#radar-op-v").textContent = opacity + " %";
  op.addEventListener("input", () => {
    opacity = +op.value;
    $("#radar-op-v").textContent = opacity + " %";
    if (layer?._cv) layer._cv.style.opacity = opacity / 100;
    try { localStorage.setItem(OP_KEY, String(opacity)); } catch {}
  });

  function setWin(h) {
    win = h;
    try { localStorage.setItem(WIN_KEY, String(h)); } catch {}
    if (M) preload();
  }
  function setMode(m) {
    mode = m;
    if (M) preload();
  }

  /* la imagen que se ve, pintada en un lienzo aparte (exportar): o = {w, h, lonAt(x), latAt(y)} */
  function paint(o) {
    if (!cur || !M) return null;
    const cv = document.createElement("canvas");
    cv.width = o.w; cv.height = o.h;
    const ctx = cv.getContext("2d"), img = ctx.createImageData(o.w, o.h);
    paintPolar(img.data, o.w, cur.f, cur.a, LUT[cur.q], x => o.lonAt(x + 0.5), y => o.latAt(y + 0.5), 0, o.w, 0, o.h, cur.ph);
    ctx.putImageData(img, 0, 0);
    return { canvas: cv, opacity: opacity / 100 };
  }
  function meta() {
    if (!cur || !M) return null;
    const d = MODES[mode], t = Date.parse(cur.f.t);
    const when = Number.isFinite(t) ? new Date(t).toLocaleString("es-ES", { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }) : "";
    return { label: `Radar · ${d.label}${cur.ph ? " · fase" : ""}`, fase: !!cur.ph, unit: d.unit, scale: d.scale, dec: d.q === "z" ? 0 : 1, when: when.replace(/^./, m => m.toUpperCase()),
             note: `Radar de ${M.site.name} (AEMET, EUMETNET OPERA)${cur.ph ? ` · fase con las estaciones de las ${hm(cur.ph.t)}: ${faseRule()}; a rayas, incierta` : ""}` };
  }
  for (const [id, k] of [["#radar-neg", "neg"], ["#radar-low", "low"], ["#radar-fix", "fix"]]) {
    const el = $(id);
    if (!el) continue;
    el.checked = filt[k];
    el.addEventListener("change", () => setFilt(k, el.checked));
  }
  const fEl = $("#radar-fase");
  if (fEl) { fEl.checked = fase; fEl.addEventListener("change", () => setFase(fEl.checked)); }
  return { faseDraw, start, stop, show, frames, setMode, setWin, animFrame, animInfo, drawTiles, paint, meta, ready: () => !!M, mode: () => mode, win: () => win, MODES };
})();
