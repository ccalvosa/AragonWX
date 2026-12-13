/* ==========================================================
   Proyecto AROME-Aragón (solo en el modo de edición): mínima prevista por nuestro modelo (AROME
   corregido con el error de los días anteriores en nuestras estaciones y el relieve, a 250 m) y
   resumen de cómo ha funcionado frente a AROME, por redes.

   Lo calcula scraper/aragonwx/mos.py y lo publica en la rama «mos»: summary.json y fc/DÍA.png
   (nuestra) y fc/DÍA_arome.png (AROME llevado al MDT), código (t + 40)·2,5.
   ========================================================== */

const Mos = (() => {
  const BASE = LOCAL ? "mos/" : `https://raw.githubusercontent.com/${REPO}/mos/`;
  // modelo nuevo EN PRUEBAS (filtro de Kalman, scraper/aragonwx/mos_kf.py), en paralelo: rama «mos-kf»
  const BASE_KF = LOCAL ? "mos-kf/" : `https://raw.githubusercontent.com/${REPO}/mos-kf/`;
  let KSUM = null;
  let SUM = null, layer = null, lbls = null, vals = null, cur = { day: null, mode: "ours" }, errPts = [];
  let prevVar = null;   // la variable que había antes de encender la capa (se vuelve a ella al apagarla)
  // leyenda (como las demás variables) de cada modo
  const MODES = {
    ours: { label: "Mínima prevista · AROME-Aragón", unit: "°C", scale: "temp", dec: 1 },
    arome: { label: "Mínima prevista · AROME a 250 m", unit: "°C", scale: "temp", dec: 1 },
    diff: { label: "Diferencia AROME-Aragón − AROME", unit: "°C", scale: "mosdiff", dec: 1, signed: true },
    err_ours: { label: "Error de AROME-Aragón (previsto − medido)", unit: "°C", scale: "err", dec: 1, signed: true },
    err_arome: { label: "Error de AROME (previsto − medido)", unit: "°C", scale: "err", dec: 1, signed: true },
    fog: { label: "Niebla prevista al amanecer · AROME-Aragón", unit: "%", scale: "fog", dec: 0 },
    fog_sat: { label: "Niebla observada (satélite, 8-10 UTC)", unit: "% de las horas", scale: "fog", dec: 0 },
    kf: { label: "Mínima prevista · modelo nuevo (en pruebas)", unit: "°C", scale: "temp", dec: 1 },
    kfdiff: { label: "Diferencia modelo nuevo − AROME-Aragón", unit: "°C", scale: "mosdiff", dec: 1, signed: true },
  };
  // en la pantalla dividida, el segundo mapa abre el modo con el que se compara
  const PAIR = { ours: "arome", arome: "ours", diff: "ours", err_ours: "err_arome", err_arome: "err_ours", fog: "fog_sat", fog_sat: "fog", kf: "ours", kfdiff: "kf" };
  const ERR_L = 12, ERR_STEP = 0.02;   // interpolación del error: radio gaussiano (km) y paso de la malla (°)
  const NOLEARN = new Set(["ECOWITT"]);   // como en mos.py: fuera de la interpolación del error
  const cache = new Map();
  const tip = L.tooltip({ direction: "top", offset: [0, -6], opacity: 0.95 });

  async function summary(force) {
    if (!SUM || force) SUM = await getJSON(BASE + "summary.json?t=" + Date.now());
    return SUM;
  }
  async function kfSummary(force) {
    if (!KSUM || force) KSUM = await getJSON(BASE_KF + "summary.json?t=" + Date.now());
    return KSUM;
  }
  // pct: campos de probabilidad/fracción (código 0–254 = 0–100 %·2,54/100; 255 = sin dato) → %
  async function field(name, pct) {
    if (!cache.has(name)) cache.set(name, (async () => {
      const kf = name.startsWith("kf:");
      const r = await fetch(kf ? BASE_KF + "fc/" + name.slice(3) + ".png?t=" + (KSUM?.generated || 0)
        : BASE + (name.includes("/") ? name : "fc/" + name) + ".png?t=" + (SUM?.generated || 0));
      if (!r.ok) throw new Error(r.status);
      const blob = await r.blob();
      const bmp = await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
      const cv = document.createElement("canvas");
      cv.width = bmp.width; cv.height = bmp.height;
      const ctx = cv.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(bmp, 0, 0);
      const px = ctx.getImageData(0, 0, bmp.width, bmp.height).data, out = new Float32Array(bmp.width * bmp.height);
      for (let i = 0; i < out.length; i++) { const c = px[i * 4]; out[i] = c === 255 ? NaN : pct ? c : c / 2.5 - 40; }
      return out;
    })());
    return cache.get(name);
  }

  async function obsDay(day) {
    const k = "obs:" + day;
    if (!cache.has(k)) cache.set(k, getJSON(BASE + "obs/" + day + ".json?t=" + (SUM?.generated || 0)).catch(() => null));
    return cache.get(k);
  }
  const at = (v, g, la, lo) => {
    const [, W, N] = g.bbox, r = Math.floor((N - la) / g.step), c = Math.floor((lo - W) / g.step);
    return r >= 0 && c >= 0 && r < g.h && c < g.w ? v[r * g.w + c] : NaN;
  };

  // pinta un campo (malla regular en lat/lon) en el mapa (Mercator) recortado a Aragón.
  // crisp: resolución nativa (píxeles de 250 m nítidos al acercar, sin suavizado del navegador); para ello
  // cada fila de la malla ocupa CRISP_K filas de la imagen, así la conversión a Mercator no se come ni duplica filas
  const CRISP_K = 4;
  let paintId = 0;
  function paint(v, g, scale, crisp) {
    const id = ++paintId, K = crisp ? CRISP_K : 1;
    const [S, W, N, E] = g.bbox, cv = document.createElement("canvas"), H = g.h * K;
    cv.width = g.w; cv.height = H;
    const ctx = cv.getContext("2d"), img = ctx.createImageData(g.w, H), out = img.data;
    // el mapa está en Mercator: cada fila de la imagen es una latitud de Mercator (si no, hasta 2 km de desfase)
    const merc = la => Math.log(Math.tan(Math.PI / 4 + la * Math.PI / 360)), yN = merc(N), yS = merc(S);
    const row = new Int32Array(H);
    for (let k = 0; k < H; k++) {
      const y = yN + (k + 0.5) / H * (yS - yN), la = (2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180 / Math.PI;
      row[k] = Math.min(g.h - 1, Math.max(0, Math.floor((N - la) / g.step)));
    }
    const rgb = new Map();
    for (let k = 0; k < H; k++) for (let c0 = 0; c0 < g.w; c0++) {
      const x = v[row[k] * g.w + c0], o = (k * g.w + c0) * 4;
      if (!Number.isFinite(x)) continue;
      const q = Math.round(x * 5);
      let c = rgb.get(q);
      if (!c) { const h = colorFor(scale, q / 5); c = [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]; rgb.set(q, c); }
      out[o] = c[0]; out[o + 1] = c[1]; out[o + 2] = c[2]; out[o + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    if (RINGS?.length) {   // solo Aragón
      ctx.globalCompositeOperation = "destination-in";
      ctx.beginPath();
      for (const ring of RINGS) ring.forEach(([lo, la], k) => { const X = (lo - W) / g.step, Y = (yN - merc(la)) / (yN - yS) * H; k ? ctx.lineTo(X, Y) : ctx.moveTo(X, Y); });
      ctx.fillStyle = "#000"; ctx.fill();
    }
    // blob en vez de dataURL: la imagen nativa es grande y así no pasa por base64
    cv.toBlob(b => {
      if (id !== paintId || !b) return;   // se ha borrado o repintado mientras tanto
      const url = URL.createObjectURL(b);
      layer = L.imageOverlay(url, [[S, W], [N, E]], { opacity: +$("#mos-op").value / 100, interactive: false, className: "mos-img" + (crisp ? " mos-crisp" : "") }).addTo(map);
      layer.once("remove", () => URL.revokeObjectURL(url));
    }, "image/png");
  }

  // error de cada estación (previsto − medido) e interpolación gaussiana del conjunto
  function errInterp(pts, g0) {
    const [S, W, N, E] = g0.bbox, step = ERR_STEP, w = Math.round((E - W) / step), h = Math.round((N - S) / step);
    const kx = 111.32 * Math.cos(41.5 * Math.PI / 180), ky = 110.57, v = new Float32Array(w * h).fill(NaN);
    const P = pts.map(p => [p.lon * kx, p.lat * ky, p.e]), R2 = (3 * ERR_L) ** 2, i2 = 1 / (2 * ERR_L * ERR_L);
    for (let r = 0; r < h; r++) {
      const y = (N - (r + 0.5) * step) * ky;
      for (let c = 0; c < w; c++) {
        const x = (W + (c + 0.5) * step) * kx;
        let sw = 0, se = 0;
        for (const [px, py, e] of P) {
          const d2 = (px - x) ** 2 + (py - y) ** 2;
          if (d2 < R2) { const wt = Math.exp(-d2 * i2); sw += wt; se += wt * e; }
        }
        if (sw > 0.15) v[r * w + c] = se / sw;   // lejos de toda estación: en blanco
      }
    }
    return { v, g: { bbox: [S, W, N, E], step, w, h } };
  }

  async function showErr(s, day, mode) {
    const [o, a, obs] = await Promise.all([field(day), field(day + "_arome"), obsDay(day)]);
    if (!obs || !Object.keys(obs).length) { $("#mos-stat").textContent = ""; return toast("Aún no hay mínimas medidas de ese día."); }
    const g = s.grid, mine = mode === "err_ours", pts = [];
    const live = day === s.today, ecw = $("#mos-ecw").checked;
    for (const [id, [t, la, lo, , net]] of Object.entries(obs)) {
      if (NOLEARN.has(net) && !ecw) continue;
      // hoy: las mismas que en el mapa de mínimas (si el control de calidad la ha ocultado después, fuera)
      if (live) { const st = BYID.get(id); if (!st || st.st !== "ok" || st.tn == null) continue; }
      const fo = at(o, g, la, lo), fa = at(a, g, la, lo);
      if (!Number.isFinite(fo) || !Number.isFinite(fa) || t == null) continue;
      pts.push({ id, lat: la, lon: lo, net, t, fo, fa, e: (mine ? fo : fa) - t });
    }
    const st = l => { const n = l.length; return n ? [l.reduce((x, p) => x + Math.abs(p.fo - p.t), 0) / n, l.reduce((x, p) => x + Math.abs(p.fa - p.t), 0) / n, l.reduce((x, p) => x + (mine ? p.fo : p.fa) - p.t, 0) / n] : null; };
    const ar = pts.filter(p => !RINGS?.length || inAragon(p)), x = st(ar);
    errPts = ar;
    $("#mos-stat").innerHTML = (x ? `${ar.length} estaciones en Aragón · error medio absoluto: AROME-Aragón <b>${fmt(x[0], 2)}</b>, AROME <b>${fmt(x[1], 2)}</b> °C · sesgo ${signed(x[2], 2)} °C<br>Azul: previó más frío de lo medido; rojo: más cálido.` : "");
    if ($("#mos-int").checked) {
      const I = errInterp(pts.filter(p => !NOLEARN.has(p.net)), g);
      paint(I.v, I.g, "err", true);
      vals = { v: I.v, g: I.g, err: true };
    }
    // etiquetas solo de Aragón, agrupadas igual que las de las estaciones («Agrupar estaciones cercanas»)
    lbls = (S.cluster ? makeCluster("err", "mos-lbl") : L.layerGroup()).addTo(map);
    for (const p of ar) {
      const c = colorFor("err", p.e), name = BYID.get(p.id)?.name || p.id;
      L.marker([p.lat, p.lon], { v: p.e, dec: 1, keyboard: false, riseOnHover: true, icon: L.divIcon({ className: "vm-wrap mos-lbl", iconSize: null,
        html: `<span class="vm${NOLEARN.has(p.net) ? " mos-nolearn" : ""}" style="background:${c};color:${inkFor(c)}">${signed(p.e, 1)}</span>` }) })
        .bindTooltip(`<b>${name}</b> (${NETN(p.net)})<br>Medida ${fmt(p.t, 1)} °C<br>AROME-Aragón ${fmt(p.fo, 1)} (${signed(p.fo - p.t, 1)})<br>AROME ${fmt(p.fa, 1)} (${signed(p.fa - p.t, 1)})${NOLEARN.has(p.net) ? "<br><i>Ecowitt: fuera del aprendizaje y de la interpolación del error</i>" : ""}`, { direction: "top", offset: [0, -8] })
        .addTo(lbls);
    }
    document.body.classList.add("mos-err");
    map.on("mousemove", hover);
  }

  function clear() {
    paintId++;   // descarta una imagen que aún se esté preparando
    if (layer) { map.removeLayer(layer); layer = null; }
    if (lbls) { map.removeLayer(lbls); lbls = null; }
    document.body.classList.remove("mos-err");
    map.off("mousemove", hover); map.closeTooltip(tip);
    vals = null; errPts = [];
  }

  async function show() {
    clear();
    if (!$("#mos-on").checked) return;
    const s = await summary().catch(() => null);
    if (!s || !s.fc.length) return toast("Aún no hay previsiones del modelo AROME-Aragón.");
    const day = $("#mos-day").value || s.fc[s.fc.length - 1], mode = $("#mos-mode").value;
    cur = { day, mode };
    legend();
    const rt = $("#mos-run");
    if (rt) { rt.textContent = mode === "fog_sat" || mode.startsWith("err") ? "" : runText(day); rt.hidden = !rt.textContent; }
    $("#mos-errbox").hidden = !mode.startsWith("err");
    $("#mos-int").parentElement.hidden = $("#mos-ecw").parentElement.hidden = false;
    if (mode.startsWith("err") && day > s.today) {   // mañana aún no tiene medidas: se pasa a hoy
      $("#mos-day").value = s.today;
      toast("Ese día aún no tiene mínimas medidas: se muestra el error de hoy (provisional).");
      return show();
    }
    if (mode.startsWith("err")) {
      try { await showErr(s, day, mode); } catch { toast("No se ha podido cargar la previsión o las medidas de ese día."); }
      return;
    }
    if (mode.startsWith("fog")) {   // niebla: nuestra probabilidad o lo que vio el satélite (primeras horas de luz: 8, 9 y 10 UTC)
      const sat = mode === "fog_sat";
      if (sat && !(s.sat || []).includes(day)) return toast(day > s.today ? "La niebla observada de ese día aún no existe." : "No hay imagen de satélite de ese día.");
      let f;
      try { f = await field(sat ? "sat/" + day : day + "_fog", true); }
      catch { return toast("No hay previsión de niebla de ese día."); }
      paint(f, s.grid, "fog", true);
      vals = { v: f, g: s.grid, fog: sat ? "sat" : "fc" };
      $("#mos-errbox").hidden = false; $("#mos-int").parentElement.hidden = $("#mos-ecw").parentElement.hidden = true;
      $("#mos-stat").innerHTML = (sat
        ? "Niebla o nubes bajas vistas por el satélite (MSG: máscara de nubes y altura de su cima, bajada al relieve a 250 m) a las 8, 9 y 10 UTC (con luz: de noche el satélite confunde la niebla con el suelo frío): % de esas horas con niebla. Bajo nubes medias o altas no se sabe (en blanco)."
        : "Probabilidad de niebla o estratos al amanecer según nuestro modelo (AROME + relieve + climatología del satélite + niebla de la noche anterior, aprendido con el satélite).");
      map.on("mousemove", hover);
      return;
    }
    $("#mos-int").parentElement.hidden = $("#mos-ecw").parentElement.hidden = false;
    if (mode === "kf" || mode === "kfdiff") {   // modelo nuevo en pruebas, frente al actual
      let k, o;
      try { await kfSummary(); [k, o] = await Promise.all([field("kf:" + day), field(day)]); }
      catch { return toast("El modelo nuevo (en pruebas) no tiene previsión de ese día."); }
      const v = mode === "kf" ? k : k.map((x, i) => x - o[i]);
      paint(v, s.grid, mode === "kf" ? "temp" : "mosdiff", true);
      vals = { v, g: s.grid, k, o };
      map.on("mousemove", hover);
      return;
    }
    let a, o;
    try { [a, o] = await Promise.all([field(day + "_arome"), field(day)]); }
    catch { return toast("No se ha podido cargar la previsión de ese día."); }
    const v = mode === "arome" ? a : mode === "ours" ? o : o.map((x, i) => x - a[i]);
    paint(v, s.grid, mode === "diff" ? "mosdiff" : "temp", true);
    vals = { v, g: s.grid, a, o };
    map.on("mousemove", hover);
  }

  function hover(e) {
    if (!vals) return;
    const la = e.latlng.lat, lo = e.latlng.lng, x = at(vals.v, vals.g, la, lo);
    if (!Number.isFinite(x) || (RINGS?.length && !inAragon({ lat: la, lon: lo }))) { map.closeTooltip(tip); return; }
    let lbl;
    if (vals.fog) lbl = vals.fog === "sat" ? `Niebla vista por el satélite: ${fmt(x, 0)} % de las horas` : `Probabilidad de niebla: <b>${fmt(x, 0)} %</b>`;
    else if (vals.k) {
      const k = at(vals.k, vals.g, la, lo), o = at(vals.o, vals.g, la, lo);
      lbl = `Modelo nuevo (en pruebas) <b>${fmt(k, 1)} °C</b> · AROME-Aragón ${fmt(o, 1)} °C · diferencia ${signed(k - o, 1)} °C`;
    }
    else if (vals.err) lbl = `Error interpolado de ${cur.mode === "err_ours" ? "AROME-Aragón" : "AROME"}: ${signed(x, 1)} °C`;
    else {   // siempre las dos previsiones y su diferencia
      const o = at(vals.o, vals.g, la, lo), a = at(vals.a, vals.g, la, lo);
      lbl = `AROME-Aragón <b>${fmt(o, 1)} °C</b> · AROME ${fmt(a, 1)} °C · diferencia ${signed(o - a, 1)} °C`;
    }
    tip.setLatLng(e.latlng).setContent(lbl);
    if (!map.hasLayer(tip)) tip.addTo(map);
  }

  /* ---------- como una variable más: leyenda, exportar imagen y pantalla dividida */
  const active = () => !!$("#mos-on")?.checked && document.body.classList.contains("editing");
  function legend() {
    if (!active()) return;
    renderLegend(MODES[$("#mos-mode").value] || MODES.ours);
  }
  function dayText(d) {
    return new Date(d + "T12:00").toLocaleDateString("es-ES", { weekday: "long", day: "numeric", month: "long", year: "numeric" }).replace(/^./, m => m.toUpperCase());
  }
  // «previsión de la víspera»: qué pasada de AROME la hizo y cuándo estuvo lista (unas 5 h 45 min después)
  function runText(day, short) {
    const r = SUM?.arome_runs?.[day]?.tn;
    if (!r) return short ? "previsión de la víspera" : "";
    const t = new Date(r), ready = new Date(t.getTime() + 5.75 * 3600e3);
    const loc = (d, o) => d.toLocaleString("es-ES", { timeZone: "Europe/Madrid", ...o });
    const utc = t.getUTCHours(), h = loc(t, { hour: "numeric", hour12: false });
    const wd = loc(t, { weekday: "long", day: "numeric" });
    const rd = loc(ready, { hour: "2-digit", minute: "2-digit", hour12: false });
    return short ? `previsión de la víspera (AROME de las ${utc} UTC del ${wd})`
      : `Previsión de la víspera: sale de la pasada de AROME de las ${utc} UTC (${h} h en España) del ${wd}, que está lista hacia las ${rd}. Se hace esa noche, con lo medido en las estaciones hasta entonces.`;
  }
  function info() {
    if (!active() || !cur.day) return null;
    const m = MODES[cur.mode] || MODES.ours, fc = !cur.mode.startsWith("err") && cur.mode !== "fog_sat";
    return { ...m, when: `${dayText(cur.day)}${fc ? " · " + runText(cur.day, true) : ""}`,
             note: cur.mode.startsWith("err") ? `Proyecto AROME-Aragón · ${$("#mos-stat").textContent.split("Azul:")[0].trim()}`
               : cur.mode === "arome" ? "AROME 1,3 km (Météo-France), última pasada de la víspera, llevado al relieve de 250 m con −6,5 °C/km"
               : cur.mode === "fog_sat" ? "Satélite MSG (EUMETSAT): nubes bajas bajadas al relieve de 250 m; en blanco, bajo nubes medias o altas"
               : cur.mode === "diff" ? "Proyecto AROME-Aragón menos AROME llevado al relieve de 250 m (−6,5 °C/km)"
               : cur.mode === "kf" ? "Modelo nuevo en pruebas: AROME + otros seis modelos + sesgos del lugar (filtro de Kalman), a 250 m"
               : cur.mode === "kfdiff" ? "Modelo nuevo en pruebas menos AROME-Aragón actual"
               : "Proyecto AROME-Aragón: AROME corregido con nuestras estaciones y el relieve a 250 m" };
  }
  /* la capa en un lienzo aparte (exportar). o = {w, h, lonAt(x), latAt(y), mask} */
  function paintFrame(o) {
    if (!active() || !vals) return null;
    const m = MODES[cur.mode] || MODES.ours, cv = document.createElement("canvas");
    cv.width = o.w; cv.height = o.h;
    const ctx = cv.getContext("2d"), img = ctx.createImageData(o.w, o.h), out = img.data, rgb = new Map();
    let vmin = Infinity, vmax = -Infinity;
    for (let y = 0; y < o.h; y++) {
      const la = o.latAt(y + 0.5);
      for (let xx = 0; xx < o.w; xx++) {
        const i = (y * o.w + xx) * 4;
        if (o.mask && !o.mask[i + 3]) continue;
        const v = at(vals.v, vals.g, la, o.lonAt(xx + 0.5));
        if (!Number.isFinite(v)) continue;
        if (v < vmin) vmin = v;
        if (v > vmax) vmax = v;
        const q = Math.round(v * 5);
        let c = rgb.get(q);
        if (!c) { const h = colorFor(m.scale, q / 5); c = [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]; rgb.set(q, c); }
        out[i] = c[0]; out[i + 1] = c[1]; out[i + 2] = c[2]; out[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return vmin <= vmax ? { canvas: cv, vmin, vmax, opacity: +$("#mos-op").value / 100 } : null;
  }
  const valueAt = (la, lo) => { if (!vals) return null; const v = at(vals.v, vals.g, la, lo); return Number.isFinite(v) ? v : null; };
  const errRange = () => [Math.min(...errPts.map(p => p.e)), Math.max(...errPts.map(p => p.e))];
  const dots = () => errPts.map(p => ({ lat: p.lat, lon: p.lon, col: colorFor("err", p.e) }));
  const pairState = () => `${cur.day || ""},${PAIR[cur.mode] || "ours"}`;

  // encender: mapa limpio (sin variable de estaciones ni krigeado); apagar: vuelve la variable de antes.
  // Elegir una variable con la capa encendida la apaga.
  function setOn(on) {
    if (on) {
      if (prevVar == null) prevVar = S.novar ? "none" : S.v;
      if (S.anim === "arome") setLayer("arome", false);
      if (!S.novar) setVar("none");
    } else {
      clear();
      const pv = prevVar; prevVar = null;
      if (pv != null && pv !== "none" && S.novar) setVar(pv); else render();
    }
  }
  function off() {
    if (!$("#mos-on").checked) return;
    $("#mos-on").checked = false; $("#mos-opts").hidden = true; prevVar = null; clear();
  }

  /* ---------- resumen de verificación */
  const NETN = s => SOURCES[s]?.name || s;
  function pool(list) {   // junta estadísticas diarias (ponderadas por n)
    let n = 0, b = 0, a = 0, r = 0;
    for (const x of list) if (x && x.s) { n += x.n; b += x.n * x.s.bias; a += x.n * x.s.mae; r += x.n * x.s.rmse ** 2; }
    return n ? { n, bias: b / n, mae: a / n, rmse: Math.sqrt(r / n) } : null;
  }
  const cell = (s, ref) => s ? `<td>${signed(s.bias, 1)}</td><td${ref && s.mae < ref.mae ? ' class="mos-win"' : ""}>${fmt(s.mae, 2)}</td><td>${fmt(s.rmse, 2)}</td>` : "<td>–</td><td>–</td><td>–</td>";
  const gain = (a, o) => a && o ? `<td class="${o.mae < a.mae ? "mos-win" : "mos-lose"}">${o.mae < a.mae ? "−" : "+"}${fmt(Math.abs(100 * (o.mae - a.mae) / a.mae), 0)} %</td>` : "<td>–</td>";
  const invTxt = v => v == null ? "–" : `${v > 0 ? "+" : ""}${fmt(v, 1)}${v >= 3 ? " ⬆" : ""}`;

  async function report() {
    const s = await summary(true).catch(() => null);
    if (!s) return toast("Aún no hay resumen del modelo AROME-Aragón.");
    const V = s.verif.filter(v => !v.provisional), last = s.verif[s.verif.length - 1];
    const nets = [...new Set(V.flatMap(v => Object.keys(v.nets)))];
    const P = k => ({ a: pool(V.map(v => ({ n: (k ? v.nets[k] : v)?.n || 0, s: (k ? v.nets[k] : v)?.arome }))),
                      o: pool(V.map(v => ({ n: (k ? v.nets[k] : v)?.n || 0, s: (k ? v.nets[k] : v)?.ours }))) });
    const all = P(null), val = { a: pool(V.map(v => ({ n: v.valley.n, s: v.valley.arome }))), o: pool(V.map(v => ({ n: v.valley.n, s: v.valley.ours }))) };
    // por tipo de noche
    const types = [...new Set(V.map(v => v.night?.type).filter(Boolean))];
    const TYPEN = { rad: "Radiativa (calma y despejada)", wind: "Ventosa", cloud: "Nubosa", fog: "Nieblas o estratos", mixed: "Mixta" };
    const byType = types.map(t => { const W = V.filter(v => v.night?.type === t);
      return [TYPEN[t] || t, W.length, { a: pool(W.map(v => ({ n: v.n, s: v.arome }))), o: pool(W.map(v => ({ n: v.n, s: v.ours }))) }]; });
    const nightTxt = n => n ? `${n.text} · viento ${fmt(n.ws, 1)} m/s del ${n.sector} · nubes ${n.cloud} % (bajas ${n.cl} %)` +
      (n.calm != null ? ` · calma ${n.calm} % de las horas · inversión ${signed(n.inv, 1)} °C (100 m − 2 m)` : ` · HR ${n.rh} %`) : "–";
    const fogTxt = f => f ? `niebla prevista en el ${fmt(100 * f.ebro, 0)} % del valle del Ebro (${fmt(100 * f.aragon, 0)} % de Aragón)` : "";
    const eveTxt = e => e ? `corregida con la tarde (${e.n} estaciones, ${e.hours.join(" y ")} h: AROME ${e.mean > 0 ? "se queda frío" : "va cálido"} ${fmt(Math.abs(e.mean), 1)} °C)` : "sin la tarde todavía";
    // niebla: nuestro modelo frente a AROME (nube baja × saturación) contra el satélite
    const FV = V.filter(v => v.fog?.ours && v.fog?.arome);
    const fpool = k => { let n = 0, b = 0;
      for (const v of FV) { const x = v.fog[k]; n += x.n; b += x.n * x.brier; } return n ? b / n : null; };
    const v2 = pool(V.map(v => ({ n: v.n, s: v.v2 })));
    const a250 = pool(V.map(v => ({ n: v.arome250 ? v.n : 0, s: v.arome250 })));
    const fi = s.fc_info || {};
    // modelo nuevo en pruebas: mismas estaciones y días, previsiones hechas la víspera
    let kfHtml = "";
    const K = await kfSummary(true).catch(() => null);
    if (K) {
      const KV = (K.verif || []).filter(v => !v.late && v.prod_map);
      const kp = k => pool(KV.map(v => ({ n: v.n, s: v[k] && { ...v[k], rmse: 0 } })));
      const c2 = (x, ref) => x ? `<td>${signed(x.bias, 2)}</td><td${ref && x.mae < ref.mae ? ' class="mos-win"' : ""}>${fmt(x.mae, 2)}</td>` : "<td>–</td><td>–</td>";
      const tA = kp("arome250"), tP = kp("prod_map"), tK = kp("kf_map"), tS = kp("kf_st");
      kfHtml = `<h4>Modelo nuevo en pruebas (filtro de Kalman) frente al actual</h4>
        <p class="hint">Corre en paralelo desde el ${K.first_live || "13-12-2026"} sin tocar el actual. Además de AROME usa ICON-EU, UKMO, IFS, AIFS, ARPEGE, DMI y KNMI (pasadas de las 12Z de la víspera), y aprende el sesgo de cada lugar. Mismas estaciones y días, previsiones hechas la víspera. «Mapa»: el valor del píxel de 250 m (lo que se ve); «estación»: la previsión en la propia estación (con su sesgo aprendido). Sesgo y EAM en °C.</p>
        ${KV.length ? `<table class="mos-t"><tr><th></th><th>días · n</th><th colspan="2">AROME 250 m</th><th colspan="2">Actual (mapa)</th><th colspan="2">Nuevo (mapa)</th><th colspan="2">Nuevo (estación)</th></tr>
          <tr><td>Todos</td><td>${KV.length} · ${tA?.n || 0}</td>${c2(tA)}${c2(tP, tA)}${c2(tK, tP)}${c2(tS, tP)}</tr>
          ${KV.slice().reverse().map(v => `<tr><td>${v.day}</td><td>${v.n}</td>${c2(v.arome250)}${c2(v.prod_map, v.arome250)}${c2(v.kf_map, v.prod_map)}${c2(v.kf_st, v.prod_map)}</tr>`).join("")}</table>`
          : `<p class="hint">Aún no hay días verificados (la primera previsión hecha la víspera se verifica al día siguiente).</p>`}`;
    }
    const head = `<tr><th></th><th>n</th><th colspan="3">AROME (sesgo · EAM · RECM)</th><th colspan="3">AROME-Aragón</th><th>EAM</th></tr>`;
    const row = (name, x, n) => `<tr><td>${name}</td><td>${n}</td>${cell(x.a)}${cell(x.o, x.a)}${gain(x.a, x.o)}</tr>`;
    const html = `
      <div class="mos-head"><b>Proyecto AROME-Aragón · mínimas</b><button class="link-btn" id="mos-x">Cerrar</button></div>
      <p class="hint">Previsión hecha la víspera: AROME (última pasada del día anterior) corregido con el error que ha cometido los días anteriores en nuestras estaciones (con control de calidad), repartido con el relieve a 250 m y según la inversión. Errores en °C (previsto − observado). Pesos aprendidos solo con días anteriores. ⬆: inversión (la mínima sube con la altitud en la depresión del Ebro, °C/km).</p>
      <h4>Próximas noches (según AROME)</h4>
      <table class="mos-t">${Object.entries(fi).map(([d, x]) => `<tr><td>${d}</td><td style="text-align:left">${nightTxt(x.night)}</td><td>inversión ayer ${invTxt(x.inv_prev)}</td></tr><tr><td></td><td colspan="2" style="text-align:left" class="hint">${[eveTxt(x.eve), fogTxt(x.fog)].filter(Boolean).join(" · ")}</td></tr>`).join("") || "<tr><td>–</td></tr>"}</table>
      <h4>Todos los días verificados (${V.length}: ${V[0]?.day || "–"} a ${V[V.length - 1]?.day || "–"})</h4>
      <table class="mos-t">${head}${row("Todas", all, all.a?.n || 0)}${row("Fondos de valle", val, val.a?.n || 0)}
        ${nets.map(k => { const x = P(k); return row(NETN(k), x, x.a?.n || 0); }).join("")}</table>
      ${v2 ? `<p class="hint">Versión anterior del modelo (v2, sin la tarde, la nieve, la niebla ni el relieve fino) en los mismos días: EAM ${fmt(v2.mae, 2)} °C.${a250 ? ` AROME llevado a la altitud de cada estación con −6,5 °C/km (la base de nuestro modelo): ${fmt(a250.mae, 2)} °C (de noche, en los valles, el gradiente estándar falla: hay inversión).` : ""}</p>` : ""}
      <h4>Niebla (madrugada) frente al satélite</h4>
      ${FV.length ? `<table class="mos-t"><tr><th>Día</th><th>Niebla obs.</th><th>Brier nuestro</th><th>Brier AROME</th><th>Aciertos (CSI) nuestro · AROME</th><th>Detectadas (POD) · falsas (FAR)</th></tr>
        ${FV.slice().reverse().map(v => `<tr><td>${v.day}</td><td>${fmt(100 * v.fog.ours.obs, 1)} %</td><td${v.fog.ours.brier < v.fog.arome.brier ? ' class="mos-win"' : ""}>${fmt(v.fog.ours.brier, 3)}</td><td>${fmt(v.fog.arome.brier, 3)}</td><td>${v.fog.ours.csi ?? "–"} · ${v.fog.arome.csi ?? "–"}</td><td>${v.fog.ours.pod ?? "–"} · ${v.fog.ours.far ?? "–"}</td></tr>`).join("")}
        <tr><td><b>Todos</b></td><td></td><td><b>${fmt(fpool("ours"), 3)}</b></td><td><b>${fmt(fpool("arome"), 3)}</b></td><td></td><td></td></tr></table>
        <p class="hint">Píxeles de 250 m de Aragón juzgados por el satélite. Brier: error cuadrático de la probabilidad (menor es mejor). AROME: nube baja al amanecer × aire saturado.</p>` : `<p class="hint">Aún no hay días con niebla verificada.</p>`}
      <h4>Por tipo de noche</h4>
      <table class="mos-t">${head.replace("<th>n</th>", "<th>días · n</th>")}${byType.map(([t, nd, x]) => row(t, x, `${nd} · ${x.a?.n || 0}`)).join("")}</table>
      <h4>Día a día</h4>
      <table class="mos-t"><tr><th>Día</th><th>n</th><th colspan="3">AROME</th><th colspan="3">AROME-Aragón</th><th>EAM</th><th>v2</th><th>Inversión obs. · AROME · nuestra</th><th style="text-align:left">Noche (AROME)</th></tr>
        ${s.verif.slice().reverse().map(v => `<tr><td>${v.day}${v.provisional ? " (prov.)" : ""}</td><td>${v.n}</td>${cell(v.arome)}${cell(v.ours, v.arome)}${gain(v.arome, v.ours)}<td>${v.v2 ? fmt(v.v2.mae, 2) : "–"}</td><td>${invTxt(v.inv_obs)} · ${invTxt(v.inv_arome)} · ${invTxt(v.inv_ours)}</td><td style="text-align:left">${v.night ? `${v.night.text}, ${fmt(v.night.ws, 1)} m/s ${v.night.sector}, nubes ${v.night.cloud} %` : "–"}</td></tr>`).join("")}</table>
      <h4>Lo aprendido (${s.train_days || 0} días de entrenamiento)</h4>
      <table class="mos-t">${s.weights.map((w, i) => `<tr${s.weights_groups && i && s.weights_groups[i] !== s.weights_groups[i - 1] ? ' class="mos-sep"' : ""}><td>${s.weights_names[i]}</td><td>${signed(w, 2)}</td></tr>`).join("")}</table>
      ${s.weights_reg ? `<h4>Ajuste propio de cada tipo de noche (se suma a lo anterior)</h4>
        <table class="mos-t"><tr><th></th>${Object.keys(s.weights_reg).map(r => `<th>${(TYPEN[r] || r).split(" (")[0]}</th>`).join("")}</tr>
        ${s.weights_reg_names.map((n, j) => `<tr><td>${n}</td>${Object.values(s.weights_reg).map(w => `<td>${Math.abs(w[j]) < 0.005 ? "·" : signed(w[j], 2)}</td>`).join("")}</tr>`).join("")}</table>` : ""}
      ${s.fog_weights ? `<h4>Modelo de niebla</h4>
        <table class="mos-t">${s.fog_weights.map((w, i) => `<tr><td>${s.fog_weights_names[i]}</td><td>${signed(w, 2)}</td></tr>`).join("")}</table>
        <p class="hint">Regresión logística aprendida con el satélite (pesos sobre el logaritmo de la razón de probabilidades).</p>` : ""}
      <p class="hint">Persistencia: fracción del error de AROME de ayer que se repite. Términos de la noche: °C por unidad (radiativa y nubosidad de 0 a 1; relieve en km: un fondo de valle 50 m por debajo de su entorno es −0,05).</p>
      ${kfHtml}
      ${last ? `<p class="hint">Inversión observada el último día: ${invTxt(s.inv_obs[s.today] ?? last.inv_obs)} °C/km.</p>` : ""}`;
    let box = $("#mos-panel");
    if (!box) { box = document.createElement("div"); box.id = "mos-panel"; box.className = "mos-panel"; document.body.appendChild(box); }
    box.innerHTML = html; box.hidden = false;
    $("#mos-x").onclick = () => { box.hidden = true; };
  }

  /* ---------- explicación sencilla (botón «i») */
  function explain() {
    const html = `
      <div class="mos-head"><b>¿Qué es esto? Previsión de la temperatura mínima en Aragón</b><button class="link-btn" id="mos-ix">Cerrar</button></div>
      <div class="mos-info">
      <p>Todas las capas de este apartado prevén lo mismo: <b>la temperatura más baja de la noche</b> (la mínima del día) en cada trozo de Aragón de 250 × 250 m. La previsión se hace la víspera por la noche.</p>
      <h4>¿Qué quiere decir «previsión de la víspera»?</h4>
      <p>Que la previsión de la noche del <b>martes al miércoles</b> (la mínima del miércoles) se hace el <b>martes por la noche</b>. AROME se calcula varias veces al día (las «pasadas»). Usamos la de las <b>15 UTC</b> (16 h en invierno, 17 h en verano), que Météo-France tiene lista hacia las <b>21:45</b>. Si esa falta, se usa la de las 12 UTC. La de las 18 UTC no sirve porque llega pasada la medianoche. Con la pasada se usan también las mínimas ya medidas en los días anteriores y lo que marcan las estaciones esa tarde, hasta que la pasada está lista. El modelo nuevo usa además las pasadas de las 12 UTC de los otros modelos, que llegan antes de las 22 h. Debajo del menú se ve la pasada exacta de cada día.</p>
      <h4>1. AROME, el punto de partida</h4>
      <p>AROME es el modelo meteorológico de Météo-France, uno de los más finos que hay para España (cuadros de 1,3 km). Aun así se equivoca, sobre todo en las noches de calma y cielo despejado. El aire frío se acumula en los fondos de valle y en las hondonadas, y AROME no ve bien esos detalles del relieve. Para dibujarlo a 250 m se baja 0,65 °C por cada 100 m de altitud.</p>
      <h4>2. AROME-Aragón (el modelo actual)</h4>
      <p>Corrige AROME con lo que miden <b>nuestras estaciones</b>. Cada día compara lo que AROME previó con lo que de verdad se midió y aprende sus fallos: dónde suele quedarse corto, cómo depende del relieve y del tipo de noche (calma, viento, nubes, niebla…). Así corrige la noche siguiente. Usa también lo medido a última hora de la tarde, la nieve y la niebla vista por el satélite.</p>
      <h4>3. Modelo nuevo (en pruebas)</h4>
      <p>Es una versión mejorada que corre <b>a la vez</b> que el actual, sin sustituirlo, para compararlos con días nuevos. Cambia tres cosas:</p>
      <ul>
        <li><b>Escucha a otros modelos.</b> Además de AROME, mira lo que prevén otros siete (el alemán ICON, el británico, el europeo IFS y su versión con inteligencia artificial, el francés ARPEGE, el danés y el neerlandés). Cuando no coinciden, aprende a cuál hacer más caso.</li>
        <li><b>Recuerda cada sitio.</b> Hay lugares que casi siempre amanecen más fríos o más templados de lo que dice el modelo. El nuevo se lo aprende y lo guarda durante semanas, no solo unos días.</li>
        <li><b>Rellena el mapa con más cabeza.</b> Donde no hay estación, toma la corrección de las estaciones cercanas que se parecen: a una distancia parecida, a una altitud parecida y en el mismo tipo de terreno (valle, ladera o loma).</li>
      </ul>
      <p>En una prueba con 26 días que se guardaron sin mirar, y escondiendo las estaciones para ver cómo acierta donde no las hay, el error medio fue: AROME 1,5 °C, modelo actual 1,4 °C, <b>modelo nuevo 1,2 °C</b>. Le falta por probar con nieblas largas, pleno invierno, verano y en las cumbres, donde hay muy pocas estaciones.</p>
      <h4>Qué se ve en cada opción</h4>
      <ul>
        <li><b>Nuestro modelo / AROME / Modelo nuevo</b>: la mínima prevista por cada uno.</li>
        <li><b>Diferencia</b>: en azul, donde el primero prevé más frío que el segundo; en rojo, más calor.</li>
        <li><b>Error (previsto − medido)</b>: en los días ya pasados, cuánto falló cada modelo en cada estación. Azul: previó demasiado frío; rojo: demasiado calor.</li>
        <li><b>Niebla</b>: probabilidad de niebla al amanecer según nuestro modelo, y la que de verdad vio el satélite.</li>
        <li><b>Resumen</b>: tablas con el error de cada modelo, día a día y en total, también la comparación del modelo nuevo con el actual.</li>
      </ul>
      <p class="hint">Proyecto en pruebas, visible solo en el modo de edición. El error medio (EAM) es cuántos grados se equivoca de media, sin importar si es por arriba o por abajo.</p>
      </div>`;
    let box = $("#mos-panel");
    if (!box) { box = document.createElement("div"); box.id = "mos-panel"; box.className = "mos-panel"; document.body.appendChild(box); }
    box.innerHTML = html; box.hidden = false;
    $("#mos-ix").onclick = () => { box.hidden = true; };
  }

  async function fillDays() {
    const s = await summary(true).catch(() => null), sel = $("#mos-day");
    if (!s) return;
    const prev = sel.value;
    sel.innerHTML = s.fc.slice().reverse().map(d => `<option value="${d}">${new Date(d + "T12:00").toLocaleDateString("es-ES", { weekday: "short", day: "numeric", month: "short" })}${d === s.today ? " (hoy)" : d > s.today ? " (mañana)" : ""}</option>`).join("");
    if (prev && s.fc.includes(prev)) sel.value = prev;
  }

  function init() {
    if (!$("#mos-on")) return;
    $("#mos-on").addEventListener("change", async () => {
      const on = $("#mos-on").checked;
      $("#mos-opts").hidden = !on;
      setOn(on);
      if (on) { await fillDays(); show(); }
    });
    for (const id of ["#mos-day", "#mos-mode", "#mos-int", "#mos-ecw"]) $(id).addEventListener("change", show);
    $("#cluster")?.addEventListener("change", () => { if (lbls) show(); });
    $("#mos-op").addEventListener("input", () => layer?.setOpacity(+$("#mos-op").value / 100));
    $("#mos-rep").addEventListener("click", report);
    $("#mos-info")?.addEventListener("click", e => { e.preventDefault(); e.stopPropagation(); explain(); });
    // fuera del modo de edición no se ve
    new MutationObserver(() => {
      if (!$("#mos-on").checked) return;
      if (!document.body.classList.contains("editing")) setOn(false), off();
      else if (!document.body.classList.contains("novar")) off();   // se ha elegido una variable de arriba
    }).observe(document.body, { attributes: true, attributeFilter: ["class"] });
    // segundo mapa de la pantalla dividida: arranca con la capa en el modo pedido (?mos=día,modo)
    const want = EMBED && PANE.get("mos");
    if (want) {
      const [d, m] = want.split(",");
      const go = async () => {
        if (!document.body.classList.contains("editing") || $("#mos-on").checked) return false;
        $("#mos-on").checked = true; $("#mos-opts").hidden = false; setOn(true);
        await fillDays();
        if (d && [...$("#mos-day").options].some(o => o.value === d)) $("#mos-day").value = d;
        if (MODES[m]) $("#mos-mode").value = m;
        show();
        return true;
      };
      let n = 0;
      const t = setInterval(async () => { if (await go() || ++n > 60) clearInterval(t); }, 500);
    }
  }
  init();
  return { show, report, active, legend, info, paint: paintFrame, valueAt, dots, errRange, pairState };
})();
