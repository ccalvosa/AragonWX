/* ==========================================================
   Modelos sobre el mapa: AROME France HD 1,3 km (Météo-France) y
   HARMONIE-AROME 2,5 km (AEMET), con una pestaña para cada uno.

   Los PNG traen un valor codificado por píxel (escala de grises,
   255 = sin dato) en una rejilla de 0,01° cuyas filas ya están
   nativa de 0,01° sin reproyectar. No se estiran como imagen: una
   capa propia pinta cada píxel de la pantalla con el valor de la
   celda nativa que lo contiene (sin interpolar ni suavizar), así a
   cualquier zoom se ve la resolución real del modelo.

   Los publican scraper/aragonwx/arome.py en la rama «arome» y
   scraper/aragonwx/harmonie.py en la rama «harmonie» (mismo formato).
   ========================================================== */

const Arome = (() => {
  const MODELS = {
    arome:    { branch: "arome", name: "AROME 1,3 km", short: "AROME", src: "Météo-France", sub: "Météo-France · hasta 51 h",
                note: "AROME (Météo-France)", vars: ["pr1", "pacc", "snow", "cota", "gust", "t2m", "tx", "tn", "gx"] },
    harmonie: { branch: "harmonie", name: "HARMONIE-AROME 2,5 km", short: "HARMONIE", src: "AEMET", sub: "AEMET · hasta 72 h",
                note: "HARMONIE-AROME (AEMET)", vars: ["pr1", "pacc", "wind", "gust", "t2m", "tx", "tn", "gx"] },
  };
  const MODEL_KEY = "aragonwx-model-src";
  let model = "arome";
  try { const m = localStorage.getItem(MODEL_KEY); if (MODELS[m]) model = m; } catch {}
  const VARS = {
    pr1:  { label: "Lluvia en 1 hora", unit: "mm", scale: "prec1h", dec: 1, dec0: c => (c / 25) ** 2, min: 0.1 },
    pacc: { label: "Lluvia acumulada desde el inicio", unit: "mm", scale: "prec", dec: 1, dec0: c => (c / 16) ** 2, min: 0.1 },
    gust: { label: "Racha máxima en la hora", unit: "km/h", scale: "wind", dec: 0, dec0: c => c, min: -1 },
    wind: { label: "Viento medio a 10 m", unit: "km/h", scale: "wind", dec: 0, dec0: c => c, min: -1 },
    snow: { label: "Nieve acumulada desde el inicio", unit: "cm", scale: "snow", dec: 1, dec0: c => (c / 25) ** 2, min: 0.2 },
    cota: { label: "Cota de nieve si precipita (calculada a 2,5 km)", unit: "m", scale: "cota", dec: 0, dec0: c => c * 20, min: -1 },
    t2m:  { label: "Temperatura a 2 m", unit: "°C", scale: "temp", dec: 1, dec0: c => c / 2.5 - 40, min: -99 },
    tx:   { label: "Máxima del día", unit: "°C", scale: "temp", dec: 1, dec0: c => c / 2.5 - 40, min: -99, daily: true },
    tn:   { label: "Mínima del día", unit: "°C", scale: "temp", dec: 1, dec0: c => c / 2.5 - 40, min: -99, daily: true },
    gx:   { label: "Racha máxima del día", unit: "km/h", scale: "wind", dec: 0, dec0: c => c, min: -1, daily: true },
  };
  /* tx/tn/gx: un fotograma por día (h = las 12:00 locales); qué horas del día cubre la pasada (y, en el día
     en curso, desde qué hora es de esta pasada: lo anterior, de las pasadas anteriores) */
  const dayText = (f, long) => {
    const day = new Date(f.t).toLocaleDateString("es-ES", { weekday: long ? "long" : "short", day: "numeric", month: long ? "long" : undefined, timeZone: "Europe/Madrid" });
    const c = M?.daycover?.[String(f.h)];
    const part = (c && (c[0] > 0 || c[1] < 23) ? ` (de las ${c[0]}:00 a las ${c[1]}:59)` : "")
      + (c && c[2] != null ? `${long ? "; hasta las" : " · hasta"} ${c[2]}:00${long ? " con pasadas anteriores" : " h, pasadas ant."}` : "");   // día en curso
    return day + part;
  };
  /* opacidad del campo (deja ver el mapa de fondo), recordada en este navegador */
  const OP_KEY = "aragonwx-arome-op";
  let opacity = 60;
  try { const o = +localStorage.getItem(OP_KEY); if (o >= 20 && o <= 100) opacity = o; } catch {}
  const SUB = 8;   // subdivisiones de la tabla de color por cada código (interpolación fina)
  let M = null, v = "pr1", field = null, current = null;
  const cache = new Map();   // "var:h" -> Promise<Uint8Array>
  const LUTS = {};
  const tip = document.createElement("div");
  tip.className = "arome-tip"; tip.hidden = true;
  document.querySelector(".mapapp").appendChild(tip);

  const base = (mdl = model) => (LOCAL ? `out/${MODELS[mdl].branch}_pub/` : `https://raw.githubusercontent.com/${REPO}/${MODELS[mdl].branch}/`);
  const mercY = lat => Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360));

  /* tabla de color por tramos indexada por código·SUB (SUB da precisión a los bordes) */
  function lut(key) {
    if (LUTS[key]) return LUTS[key];
    const d = VARS[key], n = 255 * SUB, out = new Uint8ClampedArray((n + 1) * 4);
    for (let i = 0; i <= n; i++) {
      const val = d.dec0(i / SUB);
      if (val < d.min) continue;
      const s = SCALES[d.scale];
      if (s.zero && val < s.stops[s.stops.length - 1][0]) continue;   // por debajo del primer tramo: transparente
      const h = colorFor(d.scale, val);
      out.set([parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16), 255], i * 4);
    }
    return (LUTS[key] = out);
  }

  /* ---------- capa que pinta el campo a resolución de pantalla ---------- */
  const FieldLayer = L.Layer.extend({
    onAdd(map) {
      this._map = map;
      this._cv = L.DomUtil.create("canvas", "arome-canvas leaflet-zoom-hide");
      map.getPane("interp").appendChild(this._cv);
      this._cv.style.opacity = opacity / 100;
      map.on("moveend zoomend resize viewreset", this._draw, this);
      map.on("zoomstart", this._hide, this);
      this._draw();
    },
    onRemove(map) {
      map.off("moveend zoomend resize viewreset", this._draw, this);
      map.off("zoomstart", this._hide, this);
      this._cv.remove();
    },
    setData(codes, key) { this._codes = codes; this._key = key; this._draw(); },
    _hide() { this._cv.style.visibility = "hidden"; },
    _draw() {
      const map = this._map, cv = this._cv;
      if (!map || !this._codes || !M) return;
      const size = map.getSize(), pad = 0.2;
      const px = Math.round(size.x * pad), py = Math.round(size.y * pad);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const W = size.x + 2 * px, H = size.y + 2 * py;
      const cw = Math.round(W * dpr), ch = Math.round(H * dpr);
      cv.width = cw; cv.height = ch;
      cv.style.width = W + "px"; cv.style.height = H + "px";
      L.DomUtil.setPosition(cv, map.containerPointToLayerPoint([-px, -py]));

      const [S0, W0, N0, E0] = M.bbox, gw = M.w, gh = M.h;
      const tl = map.containerPointToLatLng([-px, -py]), br = map.containerPointToLatLng([size.x + px, size.y + py]);
      // celda nativa que contiene cada píxel (vecino más próximo, sin interpolar):
      // columnas lineales en longitud; filas a partir de la latitud real de cada fila de pantalla
      const native = M.grid === "latlon", st = M.step || (E0 - W0) / (gw - 1);
      const mN = mercY(N0), mS = mercY(S0);
      const colIx = new Int32Array(cw);
      for (let i = 0; i < cw; i++) {
        const lon = tl.lng + (i + 0.5) / cw * (br.lng - tl.lng);
        const ix = native ? Math.round((lon - W0) / st) : Math.floor((lon - W0) / (E0 - W0) * gw);
        colIx[i] = ix < 0 || ix >= gw ? -1 : ix;
      }
      const ctx = cv.getContext("2d");
      const img = ctx.createImageData(cw, ch), out = img.data;
      const codes = this._codes, T = lut(this._key);
      for (let j = 0; j < ch; j++) {
        const lat = map.containerPointToLatLng([0, -py + (j + 0.5) / dpr]).lat;
        const iy = native ? Math.round((N0 - lat) / st) : Math.floor((mN - mercY(lat)) / (mN - mS) * gh);
        if (iy < 0 || iy >= gh) continue;
        const row = iy * gw;
        let o = j * cw * 4;
        for (let i = 0; i < cw; i++, o += 4) {
          const ix = colIx[i];
          if (ix < 0) continue;
          const code = codes[row + ix];
          if (code === 255) continue;
          const k = code * SUB * 4;
          if (!T[k + 3]) continue;
          out[o] = T[k]; out[o + 1] = T[k + 1]; out[o + 2] = T[k + 2]; out[o + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
      // vista «Aragón»: el modelo solo dentro de Aragón (el resto, desde la vista «España»)
      if (S.onlyAr && RINGS?.length) {
        ctx.globalCompositeOperation = "destination-in";
        ctx.beginPath();
        for (const ring of RINGS) {
          ring.forEach(([lo, la], k) => {
            const q = map.latLngToContainerPoint([la, lo]), X = (q.x + px) * dpr, Y = (q.y + py) * dpr;
            k ? ctx.lineTo(X, Y) : ctx.moveTo(X, Y);
          });
          ctx.closePath();
        }
        ctx.fillStyle = "#000"; ctx.fill();
        ctx.globalCompositeOperation = "source-over";
      }
      this._px = px; this._py = py; this._dpr = dpr;
      cv.style.visibility = "visible";
    },
    /* ¿hay color pintado en este punto de la pantalla? (fuera de Aragón, recortado, no) */
    painted(cp) {
      const cv = this._cv;
      if (!cv || cv.style.visibility === "hidden") return false;
      const x = Math.round((cp.x + this._px) * this._dpr), y = Math.round((cp.y + this._py) * this._dpr);
      return x >= 0 && y >= 0 && x < cv.width && y < cv.height && cv.getContext("2d").getImageData(x, y, 1, 1).data[3] > 0;
    },
  });

  /* ---------- fotogramas ---------- */
  function frame(key, h, m = M) {
    const k = `${m._base}|${m.run}|${key}:${h}`;
    if (cache.has(k)) return cache.get(k);
    const p = new Promise((res, rej) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => {
        const cv = document.createElement("canvas");
        cv.width = img.width; cv.height = img.height;
        const ctx = cv.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        const px = ctx.getImageData(0, 0, cv.width, cv.height).data;
        const codes = new Uint8Array(cv.width * cv.height);
        for (let i = 0, j = 0; i < codes.length; i++, j += 4) codes[i] = px[j];
        res(codes);
      };
      img.onerror = () => rej(new Error("no se pudo cargar " + k));
      img.src = `${m._base}${key}_${String(h).padStart(2, "0")}.png?r=${encodeURIComponent(m.run)}`;
    });
    cache.set(k, p);
    p.catch(() => cache.delete(k));
    if (cache.size > 80) cache.delete(cache.keys().next().value);   // límite de memoria
    return p;
  }

  async function start() {
    if (S.anim === "obs10") stopTimebar();
    for (const k of ["radar", "sat", "li"]) if (S.layers[k]) { S.layers[k] = false; $("#lyr-" + k).checked = false; await toggleLayer(k); }
    const mdl = model;
    let m;
    try { m = await getJSON(base(mdl) + "manifest.json" + bust()); m._base = base(mdl); }
    catch {
      S.layers.arome = false; $("#lyr-arome").checked = false; stop(); syncModelUI();
      if (typeof syncTools === "function") syncTools();
      return toast(`${MODELS[mdl].name} todavía no está disponible.`);
    }
    if (mdl !== model) return;   // se ha cambiado de pestaña mientras cargaba
    M = m;
    cache.clear();
    // variables que no trae esta pasada (p. ej. la nieve, antes de la primera pasada que la incluye): sin botón
    const has = k => (M.hours[k] || []).length > 0;
    $$("#model-opts button").forEach(b => { if (VARS[b.dataset.v]) b.hidden = !has(b.dataset.v); });
    if (!has(v)) v = has("pr1") ? "pr1" : "t2m";
    $("#arome-mode").hidden = false;
    const run = new Date(M.run);
    $("#arome-info").textContent = `Pasada de las ${String(run.getUTCHours()).padStart(2, "0")} UTC (${run.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Madrid" })} hora peninsular) del ${run.toLocaleDateString("es-ES", { day: "numeric", month: "short", timeZone: "Europe/Madrid" })} · hasta H+${String(Math.max(...Object.values(M.hours).flat())).padStart(2, "0")} · ${MODELS[model].src}`;
    applyHide();
    field ||= new FieldLayer();
    if (!map.hasLayer(field)) field.addTo(map);
    setVar(v, true);
  }

  function setVar(key, first) {
    if (M && !(M.hours[key] || []).length) key = (M.hours.pr1 || []).length ? "pr1" : "t2m";   // variable que este modelo no tiene
    v = key;
    $$("#arome-mode button").forEach(b => b.classList.toggle("on", b.dataset.av === key));
    if (!M) return;
    const t0 = Date.parse(M.run);
    TB.frames = (M.hours[key] || []).map(h => ({ t: t0 + h * 3600e3, h }));
    S.anim = "arome";
    const r = $("#tb-range");
    r.max = TB.frames.length - 1;
    if (first || TB.i == null) {   // empieza en la hora más cercana a ahora
      let best = 0;
      TB.frames.forEach((f, i) => { if (Math.abs(f.t - Date.now()) < Math.abs(TB.frames[best].t - Date.now())) best = i; });
      TB.i = best;
    }
    TB.i = Math.max(0, Math.min(TB.i, TB.frames.length - 1));
    r.value = TB.i;
    $("#timebar").hidden = false;
    $("#tb-what").textContent = MODELS[model].name;
    legend();
    show(TB.i);
  }

  async function show(i) {
    const f = TB.frames[i];
    if (!f || !M) return;
    const when = new Date(f.t).toLocaleString("es-ES", { weekday: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Madrid" });
    $("#tb-label").textContent = VARS[v].daily ? `${VARS[v].label} · ${dayText(f)}` : `${when} · H+${String(f.h).padStart(2, "0")}`;
    const key = v;
    let codes;
    try { codes = await frame(key, f.h); } catch (e) { console.warn(e); return; }
    if (S.anim !== "arome" || key !== v || TB.frames[TB.i] !== f) return;
    current = codes;
    field?.setData(codes, key);
    for (const d of [1, 2, 3]) { const n = TB.frames[(i + d) % TB.frames.length]; if (n) frame(key, n.h).catch(() => {}); }
  }

  function stop() {
    if (field && map.hasLayer(field)) map.removeLayer(field);
    current = null; tip.hidden = true;
    $("#arome-mode").hidden = true;
    applyHide();
    if (S.anim === "arome") {
      clearInterval(TB.timer); TB.timer = null; $("#tb-play").textContent = "▶";
      S.anim = null; $("#timebar").hidden = true;
      renderLegend(currentDef());
    }
  }

  function legend() {
    const d = VARS[v];
    renderLegend({ label: `${MODELS[model].name} · ${d.label}`, unit: d.unit, scale: d.scale });
  }

  /* valor bajo el ratón: la misma celda que se dibuja */
  function valueAt(lat, lon) {
    if (!M || !current) return null;
    const [S0, W0, N0, E0] = M.bbox, gw = M.w, gh = M.h;
    const native = M.grid === "latlon", st = M.step || (E0 - W0) / (gw - 1);
    const ix = native ? Math.round((lon - W0) / st) : Math.floor((lon - W0) / (E0 - W0) * gw);
    const iy = native ? Math.round((N0 - lat) / st) : Math.floor((mercY(N0) - mercY(lat)) / (mercY(N0) - mercY(S0)) * gh);
    if (ix < 0 || ix >= gw || iy < 0 || iy >= gh) return null;
    const c = current[iy * gw + ix];
    return c === 255 ? null : VARS[v].dec0(c);
  }
  map.on("mousemove", e => {
    if (S.anim !== "arome") return;
    const val = field?.painted(e.containerPoint) ? valueAt(e.latlng.lat, e.latlng.lng) : null;
    if (val == null) { tip.hidden = true; return; }
    const d = VARS[v];
    tip.textContent = v === "cota" && val < 20 ? "AROME: nieve hasta el suelo si precipita"
      : `${MODELS[model].short}${d.daily ? " " + d.label.toLowerCase() : ""} ${fmt(d.scale === "temp" ? val : Math.max(val, 0), d.dec)} ${d.unit}`;
    tip.style.left = e.containerPoint.x + 14 + "px";
    tip.style.top = e.containerPoint.y - 10 + "px";
    tip.hidden = false;
  });
  map.on("mouseout", () => (tip.hidden = true));
  $("#arome-hide").addEventListener("change", applyHide);
  const op = $("#arome-op");
  op.value = opacity;
  $("#arome-op-v").textContent = opacity + " %";
  op.addEventListener("input", () => {
    opacity = +op.value;
    $("#arome-op-v").textContent = opacity + " %";
    if (field?._cv) field._cv.style.opacity = opacity / 100;
    try { localStorage.setItem(OP_KEY, String(opacity)); } catch {}
  });

  /* Cota de nieve más baja de AROME en cada punto entre t0 y t1 (ms), para el krigeado de la lluvia.
     Usa la última pasada aunque la capa esté apagada; como mucho 8 horas repartidas por el periodo.
     Devuelve un array (m o null por punto) o null si no hay AROME. */
  let MC = null, MCt = 0;
  async function cotaMin(points, t0, t1) {
    if (!MC || Date.now() - MCt > 600e3) { MC = await getJSON(base("arome") + "manifest.json" + bust()); MC._base = base("arome"); MCt = Date.now(); }
    const m = MC, hs = m.hours?.cota || [], r0 = Date.parse(m.run), at = h => r0 + h * 3600e3;
    if (!hs.length || m.grid !== "latlon") return null;
    let sel = hs.filter(h => at(h) >= t0 - 1800e3 && at(h) <= t1 + 1800e3);
    if (!sel.length) sel = [hs.reduce((a, h) => (Math.abs(at(h) - t1) < Math.abs(at(a) - t1) ? h : a))];
    if (sel.length > 8) { const k = (sel.length - 1) / 7; sel = [...new Set(Array.from({ length: 8 }, (_, i) => sel[Math.round(i * k)]))]; }
    const fields = await Promise.all(sel.map(h => frame("cota", h, m)));
    const [, W0, N0] = m.bbox, st = m.step;
    return points.map(p => {
      const ix = Math.round((p.lon - W0) / st), iy = Math.round((N0 - p.lat) / st);
      if (ix < 0 || ix >= m.w || iy < 0 || iy >= m.h) return null;
      let mn = Infinity;
      for (const f of fields) { const c = f[iy * m.w + ix]; if (c !== 255 && c * 20 < mn) mn = c * 20; }
      return mn === Infinity ? null : mn;
    });
  }

  /* Campo de la cota de nieve más baja de AROME entre t0 y t1 (ms), en su rejilla nativa (m; Infinity sin
     dato), para la trama de «puede haber nevado» de la interpolación de la lluvia. null si no hay AROME. */
  async function cotaField(t0, t1) {
    if (!MC || Date.now() - MCt > 600e3) { MC = await getJSON(base("arome") + "manifest.json" + bust()); MC._base = base("arome"); MCt = Date.now(); }
    const m = MC, hs = m.hours?.cota || [], r0 = Date.parse(m.run), at = h => r0 + h * 3600e3;
    if (!hs.length || m.grid !== "latlon") return null;
    let sel = hs.filter(h => at(h) >= t0 - 1800e3 && at(h) <= t1 + 1800e3);
    if (!sel.length) sel = [hs.reduce((a, h) => (Math.abs(at(h) - t1) < Math.abs(at(a) - t1) ? h : a))];
    if (sel.length > 8) { const k = (sel.length - 1) / 7; sel = [...new Set(Array.from({ length: 8 }, (_, i) => sel[Math.round(i * k)]))]; }
    const fields = await Promise.all(sel.map(h => frame("cota", h, m)));
    const min = new Float32Array(m.w * m.h).fill(Infinity);
    for (const f of fields) for (let i = 0; i < min.length; i++) { const c = f[i]; if (c !== 255 && c * 20 < min[i]) min[i] = c * 20; }
    const [, W0, N0] = m.bbox;
    return { W0, N0, step: m.step, w: m.w, h: m.h, min };
  }

  /* el fotograma que se ve, pintado en un lienzo aparte (exportar imagen): cada píxel con su celda
     nativa, solo donde mask (alfa) > 0. o = {w, h, lonAt(x), latAt(y), mask} */
  function paint(o) {
    if (!M || !current) return null;
    const { w, h, mask } = o, T = lut(v), cv = document.createElement("canvas");
    cv.width = w; cv.height = h;
    const ctx = cv.getContext("2d"), img = ctx.createImageData(w, h), out = img.data, d = VARS[v];
    let vmin = Infinity, vmax = -Infinity;
    const lons = Float64Array.from({ length: w }, (_, x) => o.lonAt(x + 0.5));
    for (let y = 0; y < h; y++) {
      const lat = o.latAt(y + 0.5);
      for (let x = 0; x < w; x++) {
        const o4 = (y * w + x) * 4;
        if (mask && !mask[o4 + 3]) continue;
        const [S0, W0, N0, E0] = M.bbox, gw = M.w, gh = M.h;
        const native = M.grid === "latlon", st = M.step || (E0 - W0) / (gw - 1);
        const ix = native ? Math.round((lons[x] - W0) / st) : Math.floor((lons[x] - W0) / (E0 - W0) * gw);
        const iy = native ? Math.round((N0 - lat) / st) : Math.floor((mercY(N0) - mercY(lat)) / (mercY(N0) - mercY(S0)) * gh);
        if (ix < 0 || ix >= gw || iy < 0 || iy >= gh) continue;
        const code = current[iy * gw + ix];
        if (code === 255) continue;
        const k = code * SUB * 4;
        if (!T[k + 3]) continue;
        const val = d.dec0(code);
        if (val < vmin) vmin = val;
        if (val > vmax) vmax = val;
        out[o4] = T[k]; out[o4 + 1] = T[k + 1]; out[o4 + 2] = T[k + 2]; out[o4 + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return { canvas: cv, vmin, vmax };
  }
  /* qué se ve: variable, hora prevista y pasada */
  function info() {
    const d = VARS[v], f = TB.frames?.[TB.i];
    if (!M || !f) return null;
    const run = new Date(M.run), tz = { timeZone: "Europe/Madrid" };
    const when = new Date(f.t).toLocaleString("es-ES", { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", ...tz });
    return { label: `${MODELS[model].name} · ${d.label}`, unit: d.unit, scale: d.scale, dec: d.dec,
             when: d.daily ? dayText(f, true).replace(/^./, m => m.toUpperCase())
               : `${when.replace(/^./, m => m.toUpperCase())} · H+${String(f.h).padStart(2, "0")}`,
             note: `Previsión de ${MODELS[model].note}, pasada de las ${String(run.getUTCHours()).padStart(2, "0")} UTC del ${run.toLocaleDateString("es-ES", { day: "numeric", month: "short", ...tz })}` };
  }
  /* pestañas AROME / HARMONIE-AROME: con la capa encendida se cambia al momento (misma variable y hora
     si el otro modelo la tiene); apagada, solo se elige el modelo para la próxima vez */
  function syncModelUI() {
    $$("#model-tabs button").forEach(b => b.classList.toggle("on", b.dataset.m === model));
    $("#model-sub").textContent = MODELS[model].sub;
    if (!S.layers.arome || !M) $$("#model-opts button").forEach(b => { if (VARS[b.dataset.v]) b.hidden = !MODELS[model].vars.includes(b.dataset.v); });
  }
  async function setModel(mdl) {
    if (!MODELS[mdl] || mdl === model) return;
    model = mdl;
    try { localStorage.setItem(MODEL_KEY, mdl); } catch {}
    M = null;
    syncModelUI();
    if (S.layers.arome) await start();
    if (typeof syncTools === "function") syncTools();
  }
  $$("#model-tabs button").forEach(b => b.addEventListener("click", () => setModel(b.dataset.m)));
  syncModelUI();

  return { start, stop, show, setVar, setModel, legend, cotaMin, cotaField, paint, info, valueAt,
           redraw: () => field?._draw(), current: () => v, active: () => S.anim === "arome",
           model: () => model, modelShort: () => MODELS[model].short };
})();
