/* ==========================================================
   Proyecto AROME-Aragón (solo en el modo de edición): mínima prevista por nuestro modelo y resumen de
   cómo ha funcionado frente a AROME. Con una segunda pestaña, HARMONIE-AROME-Aragón: el mismo filtro con
   HARMONIE-AROME de AEMET como base (scraper/aragonwx/mos_kf_h.py, rama «mos-kf-h»: fc/DÍA.png,
   fc/DÍA_harm.png = HARMONIE a 250 m, y summary.json).

   Nuestro modelo es el filtro de Kalman (scraper/aragonwx/mos_kf.py, rama «mos-kf»: fc/DÍA.png y
   summary.json con la verificación). De la rama «mos» (mos.py, que sigue corriendo por debajo) salen
   AROME llevado al MDT (fc/DÍA_arome.png, la misma pasada), las medidas, la niebla y el satélite.
   Código de los PNG: (t + 40)·2,5.
   ========================================================== */

const Mos = (() => {
  const BASE = LOCAL ? "mos/" : `https://raw.githubusercontent.com/${REPO}/mos/`;
  // nuestro modelo (filtro de Kalman, scraper/aragonwx/mos_kf.py): rama «mos-kf»
  const BASE_KF = LOCAL ? "mos-kf/" : `https://raw.githubusercontent.com/${REPO}/mos-kf/`;
  const BASE_KH = LOCAL ? "mos-kf-h/" : `https://raw.githubusercontent.com/${REPO}/mos-kf-h/`;
  // pestaña: «arome» (AROME-Aragón) o «harmonie» (HARMONIE-AROME-Aragón), recordada en el navegador
  const SRC_KEY = "aragonwx-mos-src";
  let src = "arome";
  try { if (localStorage.getItem(SRC_KEY) === "harmonie") src = "harmonie"; } catch {}
  const H = () => src === "harmonie";
  const NM = () => H() ? { m: "HARMONIE-AROME-Aragón", b: "HARMONIE" } : { m: "AROME-Aragón", b: "AROME" };
  // los textos de AROME-Aragón pasados a la pestaña que se ve
  const tx = t => H() ? t.replace(/AROME-Aragón/g, "\u0001").replace(/AROME/g, "HARMONIE").replace(/\u0001/g, "HARMONIE-AROME-Aragón") : t;
  const KS = { arome: null, harmonie: null };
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
  };
  // en la pantalla dividida, el segundo mapa abre el modo con el que se compara
  const PAIR = { ours: "arome", arome: "ours", diff: "ours", err_ours: "err_arome", err_arome: "err_ours", fog: "fog_sat", fog_sat: "fog" };
  const ERR_L = 12, ERR_STEP = 0.02;   // interpolación del error: radio gaussiano (km) y paso de la malla (°)
  const NOLEARN = new Set(["ECOWITT"]);   // como en mos.py: fuera de la interpolación del error
  const cache = new Map();
  const tip = L.tooltip({ direction: "top", offset: [0, -6], opacity: 0.95 });

  async function summary(force) {
    if (!SUM || force) SUM = await getJSON(BASE + "summary.json?t=" + Date.now());
    return SUM;
  }
  async function kfSummary(force) {
    const k = src;
    if (!KS[k] || force) KS[k] = await getJSON((k === "harmonie" ? BASE_KH : BASE_KF) + "summary.json?t=" + Date.now());
    if (k === src) KSUM = KS[k];
    return KS[k];
  }
  const modeDef = m => { const d = MODES[m] || MODES.ours; return { ...d, label: tx(d.label) }; };
  // pct: campos de probabilidad/fracción (código 0–254 = 0–100 %·2,54/100; 255 = sin dato) → %
  async function field(name, pct) {
    const ck = src + "|" + name;
    if (!cache.has(ck)) cache.set(ck, (async () => {
      // «DÍA» a secas: nuestro modelo (rama mos-kf o mos-kf-h); con sufijo o carpeta: AROME, niebla, satélite (rama mos);
      // en la pestaña de HARMONIE, «DÍA_arome» es HARMONIE a 250 m (rama mos-kf-h, fc/DÍA_harm.png)
      const kf = /^\d{4}-\d\d-\d\d$/.test(name), hb = H() && /^\d{4}-\d\d-\d\d_arome$/.test(name);
      const r = await fetch(kf ? (H() ? BASE_KH : BASE_KF) + "fc/" + name + ".png?t=" + (KSUM?.generated || 0)
        : hb ? BASE_KH + "fc/" + name.slice(0, 10) + "_harm.png?t=" + (KSUM?.generated || 0)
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
    return cache.get(ck);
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
    $("#mos-stat").innerHTML = (x ? `${ar.length} estaciones en Aragón · error medio absoluto: ${NM().m} <b>${fmt(x[0], 2)}</b>, ${NM().b} <b>${fmt(x[1], 2)}</b> °C · sesgo ${signed(x[2], 2)} °C<br>Azul: previó más frío de lo medido; rojo: más cálido.` : "");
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
        .bindTooltip(`<b>${name}</b> (${NETN(p.net)})<br>Medida ${fmt(p.t, 1)} °C<br>${NM().m} ${fmt(p.fo, 1)} (${signed(p.fo - p.t, 1)})<br>${NM().b} ${fmt(p.fa, 1)} (${signed(p.fa - p.t, 1)})${NOLEARN.has(p.net) ? "<br><i>Ecowitt: fuera del aprendizaje y de la interpolación del error</i>" : ""}`, { direction: "top", offset: [0, -8] })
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
    await kfSummary().catch(() => null);
    if (!s || !s.fc.length || (H() && !KSUM?.fc?.length)) return toast(`Aún no hay previsiones del modelo ${NM().m}.`);
    if (H() && $("#mos-mode").value.startsWith("fog")) $("#mos-mode").value = "ours";   // HARMONIE-AROME-Aragón no prevé niebla
    const day = $("#mos-day").value || (H() ? KSUM.fc : s.fc)[(H() ? KSUM.fc : s.fc).length - 1], mode = $("#mos-mode").value;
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
    else if (vals.err) lbl = `Error interpolado de ${cur.mode === "err_ours" ? NM().m : NM().b}: ${signed(x, 1)} °C`;
    else {   // siempre las dos previsiones y su diferencia
      const o = at(vals.o, vals.g, la, lo), a = at(vals.a, vals.g, la, lo);
      lbl = `${NM().m} <b>${fmt(o, 1)} °C</b> · ${NM().b} ${fmt(a, 1)} °C · diferencia ${signed(o - a, 1)} °C`;
    }
    tip.setLatLng(e.latlng).setContent(lbl);
    if (!map.hasLayer(tip)) tip.addTo(map);
  }

  /* ---------- como una variable más: leyenda, exportar imagen y pantalla dividida */
  const active = () => !!$("#mos-on")?.checked && document.body.classList.contains("editing");
  function legend() {
    if (!active()) return;
    renderLegend(modeDef($("#mos-mode").value));
  }
  function dayText(d) {
    return new Date(d + "T12:00").toLocaleDateString("es-ES", { weekday: "long", day: "numeric", month: "long", year: "numeric" }).replace(/^./, m => m.toUpperCase());
  }
  // «previsión de la víspera»: qué pasada de AROME la hizo y cuándo estuvo lista (unas 5 h 45 min después)
  function runText(day, short) {
    if (H()) {   // HARMONIE: la pasada de la víspera (12Z, lista en AEMET hacia las 17-18 h)
      const fi = KSUM?.fc_info?.[day], r = fi?.run;
      if (!r) return short ? "previsión de la víspera" : "";
      const t = new Date(r), loc = (d, o) => d.toLocaleString("es-ES", { timeZone: "Europe/Madrid", ...o });
      const it = fi.issued ? loc(new Date(fi.issued * 1000), { weekday: "long", hour: "2-digit", minute: "2-digit", hour12: false }) : null;
      return short ? `previsión de la víspera (HARMONIE de las ${t.getUTCHours()} UTC del ${loc(t, { weekday: "long", day: "numeric" })})`
        : `Previsión de la víspera: nuestro modelo y HARMONIE salen de la misma pasada de HARMONIE-AROME (AEMET), la de las ${t.getUTCHours()} UTC del ${loc(t, { weekday: "long", day: "numeric" })}${it ? `; nuestro modelo se emitió el ${it}` : ""}.`;
    }
    const r = SUM?.arome_runs?.[day]?.tn;
    if (!r) return short ? "previsión de la víspera" : "";
    const t = new Date(r), ready = new Date(t.getTime() + 5.75 * 3600e3);
    const loc = (d, o) => d.toLocaleString("es-ES", { timeZone: "Europe/Madrid", ...o });
    const utc = t.getUTCHours(), h = loc(t, { hour: "numeric", hour12: false });
    const wd = loc(t, { weekday: "long", day: "numeric" });
    const rd = loc(ready, { hour: "2-digit", minute: "2-digit", hour12: false });
    const iss = KSUM?.fc_info?.[day]?.issued, it = iss ? loc(new Date(iss * 1000), { hour: "2-digit", minute: "2-digit", hour12: false }) : null;
    return short ? `previsión de la víspera (AROME de las ${utc} UTC del ${wd})`
      : `Previsión de la víspera: nuestro modelo y AROME salen de la misma pasada de AROME, la de las ${utc} UTC (${h} h en España) del ${wd}, lista hacia las ${rd}${it ? `; nuestro modelo se emitió a las ${it}` : ""}. Después ya no cambia.`;
  }
  function info() {
    if (!active() || !cur.day) return null;
    const m = modeDef(cur.mode), fc = !cur.mode.startsWith("err") && cur.mode !== "fog_sat";
    if (H()) return { ...m, when: `${dayText(cur.day)}${fc ? " · " + runText(cur.day, true) : ""}`,
             note: cur.mode.startsWith("err") ? `Proyecto HARMONIE-AROME-Aragón · ${$("#mos-stat").textContent.split("Azul:")[0].trim()}`
               : cur.mode === "arome" ? "HARMONIE-AROME 2,5 km (AEMET), pasada de la víspera, llevado al relieve de 250 m con −6,5 °C/km"
               : cur.mode === "diff" ? "Proyecto HARMONIE-AROME-Aragón menos HARMONIE llevado al relieve de 250 m (−6,5 °C/km)"
               : "Proyecto HARMONIE-AROME-Aragón: HARMONIE-AROME (AEMET) + la noche de AROME + otros siete modelos + sesgo de cada lugar aprendido con nuestras estaciones (filtro de Kalman), a 250 m" };
    return { ...m, when: `${dayText(cur.day)}${fc ? " · " + runText(cur.day, true) : ""}`,
             note: cur.mode.startsWith("err") ? `Proyecto AROME-Aragón · ${$("#mos-stat").textContent.split("Azul:")[0].trim()}`
               : cur.mode === "arome" ? "AROME 1,3 km (Météo-France), última pasada de la víspera, llevado al relieve de 250 m con −6,5 °C/km"
               : cur.mode === "fog_sat" ? "Satélite MSG (EUMETSAT): nubes bajas bajadas al relieve de 250 m; en blanco, bajo nubes medias o altas"
               : cur.mode === "diff" ? "Proyecto AROME-Aragón menos AROME llevado al relieve de 250 m (−6,5 °C/km)"
               : cur.mode === "fog" ? "Proyecto AROME-Aragón: niebla al amanecer (AROME + relieve + satélite)"
               : "Proyecto AROME-Aragón: AROME + otros siete modelos + sesgo de cada lugar aprendido con nuestras estaciones (filtro de Kalman), a 250 m" };
  }
  /* la capa en un lienzo aparte (exportar). o = {w, h, lonAt(x), latAt(y), mask} */
  function paintFrame(o) {
    if (!active() || !vals) return null;
    const m = modeDef(cur.mode), cv = document.createElement("canvas");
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
  const pairState = () => `${cur.day || ""},${PAIR[cur.mode] || "ours"},${src}`;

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
  const gain = (a, o) => a && o ? `<td class="${o.mae < a.mae ? "mos-win" : "mos-lose"}">${o.mae < a.mae ? "−" : "+"}${fmt(Math.abs(100 * (o.mae - a.mae) / a.mae), 0)} %</td>` : "<td>–</td>";

  async function report() {
    if (H()) return reportH();
    const [s, K] = await Promise.all([summary(true).catch(() => null), kfSummary(true).catch(() => null)]);
    if (!s || !K) return toast("Aún no hay resumen del modelo AROME-Aragón.");
    const KV = K.verif || [], OK = KV.filter(v => !v.late && !v.provisional);
    const kp = (W, k) => pool(W.map(v => ({ n: v[k] ? v.n : 0, s: v[k] && { ...v[k], rmse: 0 } })));
    const c2 = (x, ref) => x ? `<td>${signed(x.bias, 2)}</td><td${ref && x.mae < ref.mae ? ' class="mos-win"' : ""}>${fmt(x.mae, 2)}</td>` : "<td>–</td><td>–</td>";
    const tA = kp(OK, "arome"), t250 = kp(OK, "arome250"), tK = kp(OK, "kf_map"), tS = kp(OK, "kf_st");
    const nightTxt = n => n ? `${n.text} · viento ${fmt(n.ws, 1)} m/s del ${n.sector} · nubes ${n.cloud} % (bajas ${n.cl} %)` +
      (n.calm != null ? ` · calma ${n.calm} % de las horas` : ` · HR ${n.rh} %`) : "–";
    const fogTxt = f => f ? `niebla prevista en el ${fmt(100 * f.ebro, 0)} % del valle del Ebro (${fmt(100 * f.aragon, 0)} % de Aragón)` : "";
    const hm = t => t ? new Date(t * 1000).toLocaleString("es-ES", { timeZone: "Europe/Madrid", weekday: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "–";
    const runH = r => r ? `${new Date(r).getUTCHours()} UTC` : "–";
    const FV = s.verif.filter(v => !v.provisional && v.fog?.ours && v.fog?.arome);
    const fpool = k => { let n = 0, b = 0; for (const v of FV) { const x = v.fog[k]; n += x.n; b += x.n * x.brier; } return n ? b / n : null; };
    const fi = s.fc_info || {}, ki = K.fc_info || {};
    const head = `<tr><th></th><th>días · n</th><th colspan="2">AROME</th><th colspan="2">AROME a 250 m</th><th colspan="2">AROME-Aragón (mapa)</th><th colspan="2">En la estación</th><th>EAM frente a AROME</th></tr>`;
    const html = `
      <div class="mos-head"><b>Proyecto AROME-Aragón · mínimas</b><button class="link-btn" id="mos-x">Cerrar</button></div>
      <p class="hint">Previsión de la víspera. AROME-Aragón parte de la misma pasada de AROME con la que se compara (la última lista la víspera: 15 UTC, hacia las 21:45) y sale a la vez; una vez emitida ya no cambia. Añade otros siete modelos (ICON-EU, UKMO, IFS, AIFS, ARPEGE, DMI, KNMI, pasadas de 12 UTC) y el sesgo de cada lugar aprendido con nuestras estaciones (filtro de Kalman). Errores en °C (previsto − medido), en las mismas estaciones con control de calidad. «Mapa»: el píxel de 250 m (lo que se ve); «en la estación»: la previsión en la propia estación, con su sesgo aprendido. AROME a 250 m: llevado a la altitud con −6,5 °C/km.</p>
      <h4>Próximas noches</h4>
      <table class="mos-t"><tr><th>Día</th><th>Pasada de AROME</th><th>Emitida</th><th style="text-align:left">Noche (según AROME)</th></tr>
        ${Object.keys(ki).filter(d => d >= s.today).map(d => `<tr><td>${d}</td><td>${runH(ki[d].run || fi[d]?.run)}</td><td>${hm(ki[d].issued)}</td><td style="text-align:left">${nightTxt(fi[d]?.night)}${fi[d]?.fog ? `<br><span class="hint">${fogTxt(fi[d].fog)}</span>` : ""}</td></tr>`).join("") || "<tr><td>–</td></tr>"}</table>
      <h4>Días verificados (${OK.length}${OK.length ? `: ${OK[0].day} a ${OK[OK.length - 1].day}` : ""})</h4>
      ${OK.length ? `<table class="mos-t">${head}<tr><td><b>Todos</b></td><td>${OK.length} · ${tA?.n || 0}</td>${c2(tA)}${c2(t250)}${c2(tK, tA)}${c2(tS, tA)}${gain(tA, tK)}</tr></table>`
        : `<p class="hint">Aún no hay días verificados: la primera previsión hecha la víspera se verifica cuando termina su día.</p>`}
      <h4>Día a día</h4>
      <table class="mos-t">${head.replace("días · n", "n")}
        ${KV.slice().reverse().map(v => `<tr><td>${v.day}${v.provisional ? " (hoy, provisional)" : ""}${v.late ? " (hecha ya empezado el día: fuera del total)" : ""}</td><td>${v.n}</td>${c2(v.arome)}${c2(v.arome250)}${c2(v.kf_map, v.arome)}${c2(v.kf_st, v.arome)}${gain(v.arome, v.kf_map)}</tr>`).join("") || "<tr><td>–</td></tr>"}</table>
      <h4>Niebla (madrugada) frente al satélite</h4>
      ${FV.length ? `<table class="mos-t"><tr><th>Día</th><th>Niebla obs.</th><th>Brier nuestro</th><th>Brier AROME</th><th>Aciertos (CSI) nuestro · AROME</th></tr>
        ${FV.slice().reverse().map(v => `<tr><td>${v.day}</td><td>${fmt(100 * v.fog.ours.obs, 1)} %</td><td${v.fog.ours.brier < v.fog.arome.brier ? ' class="mos-win"' : ""}>${fmt(v.fog.ours.brier, 3)}</td><td>${fmt(v.fog.arome.brier, 3)}</td><td>${v.fog.ours.csi ?? "–"} · ${v.fog.arome.csi ?? "–"}</td></tr>`).join("")}
        <tr><td><b>Todos</b></td><td></td><td><b>${fmt(fpool("ours"), 3)}</b></td><td><b>${fmt(fpool("arome"), 3)}</b></td><td></td></tr></table>
        <p class="hint">Píxeles de 250 m de Aragón juzgados por el satélite (8-10 UTC). Brier: error cuadrático de la probabilidad (menor es mejor). AROME: nube baja al amanecer × aire saturado.</p>` : `<p class="hint">Aún no hay días con niebla verificada.</p>`}`;
    let box = $("#mos-panel");
    if (!box) { box = document.createElement("div"); box.id = "mos-panel"; box.className = "mos-panel"; document.body.appendChild(box); }
    box.innerHTML = html; box.hidden = false;
    $("#mos-x").onclick = () => { box.hidden = true; };
  }

  /* resumen de HARMONIE-AROME-Aragón: frente a HARMONIE (tal cual y a 250 m), AROME a 250 m y AROME-Aragón */
  async function reportH() {
    const K = await kfSummary(true).catch(() => null);
    if (!K) return toast("Aún no hay resumen del modelo HARMONIE-AROME-Aragón.");
    const KV = K.verif || [], OK = KV.filter(v => !v.late && !v.provisional);
    const kp = (W, k) => pool(W.map(v => ({ n: v[k] ? v.n : 0, s: v[k] && { ...v[k], rmse: 0 } })));
    const c2 = (x, ref) => x ? `<td>${signed(x.bias, 2)}</td><td${ref && x.mae < ref.mae ? ' class="mos-win"' : ""}>${fmt(x.mae, 2)}</td>` : "<td>–</td><td>–</td>";
    const hm = t => t ? new Date(t * 1000).toLocaleString("es-ES", { timeZone: "Europe/Madrid", weekday: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "–";
    const runH = r => r ? `${new Date(r).getUTCHours()} UTC del ${new Date(r).toLocaleDateString("es-ES", { day: "numeric", month: "short", timeZone: "UTC" })}` : "–";
    const T = ["harm", "harm250", "kf_map", "kf_st", "arome250", "akf_map"].map(k => kp(OK, k)), ki = K.fc_info || {};
    const head = `<tr><th></th><th>días · n</th><th colspan="2">HARMONIE</th><th colspan="2">HARMONIE a 250 m</th><th colspan="2">H.-A.-Aragón (mapa)</th><th colspan="2">En la estación</th><th>EAM frente a HARMONIE</th><th>AROME a 250 m (EAM)</th><th>AROME-Aragón (mapa, EAM)</th></tr>`;
    const c1 = x => `<td>${x ? fmt(x.mae, 2) : "–"}</td>`;
    const row = (lbl, n, x) => `<tr><td>${lbl}</td><td>${n}</td>${c2(x[0])}${c2(x[1])}${c2(x[2], x[0])}${c2(x[3], x[0])}${gain(x[0], x[2])}${c1(x[4])}${c1(x[5])}</tr>`;
    const html = `
      <div class="mos-head"><b>Proyecto HARMONIE-AROME-Aragón · mínimas</b><button class="link-btn" id="mos-x">Cerrar</button></div>
      <p class="hint">El mismo modelo que AROME-Aragón (filtro de Kalman con otros siete modelos y el sesgo de cada lugar aprendido con nuestras estaciones), pero con HARMONIE-AROME de AEMET (2,5 km) como base en lugar de AROME: pasada de las 12 UTC de la víspera (si falta, la de 18 UTC). Aprende desde cero desde el ${K.harm_days?.[0] || "–"} (AEMET no guarda pasadas viejas): las primeras noches es casi HARMONIE con el sesgo de los últimos días. Errores en °C (previsto − medido: sesgo y error medio absoluto, EAM) en las mismas estaciones con control de calidad. «H.-A.-Aragón (mapa)»: el píxel de 250 m de HARMONIE-AROME-Aragón; «en la estación»: con su sesgo aprendido. ${K.days || 0} días aprendidos.</p>
      <h4>Próximas noches</h4>
      <table class="mos-t"><tr><th>Día</th><th>Pasada de HARMONIE</th><th>Emitida</th></tr>
        ${Object.keys(ki).filter(d => d >= K.today).map(d => `<tr><td>${d}</td><td>${runH(ki[d].run)}</td><td>${hm(ki[d].issued)}</td></tr>`).join("") || "<tr><td>–</td></tr>"}</table>
      <h4>Días verificados (${OK.length}${OK.length ? `: ${OK[0].day} a ${OK[OK.length - 1].day}` : ""})</h4>
      ${OK.length ? `<table class="mos-t">${head}${row("<b>Todos</b>", `${OK.length} · ${T[0]?.n || 0}`, T)}</table>`
        : `<p class="hint">Aún no hay días verificados: la primera previsión hecha la víspera se verifica cuando termina su día.</p>`}
      <h4>Día a día</h4>
      <table class="mos-t">${head.replace("días · n", "n")}
        ${KV.slice().reverse().map(v => row(`${v.day}${v.provisional ? " (hoy, provisional)" : ""}${v.late ? " (hecha ya empezado el día: fuera del total)" : ""}`, v.n,
          ["harm", "harm250", "kf_map", "kf_st", "arome250", "akf_map"].map(k => v[k]))).join("") || "<tr><td>–</td></tr>"}</table>`;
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
      <p>Que la previsión de la noche del <b>martes al miércoles</b> (la mínima del miércoles) se hace el <b>martes por la noche</b>. AROME se calcula varias veces al día (las «pasadas»). Usamos la de las <b>15 UTC</b> (16 h en invierno, 17 h en verano), que Météo-France tiene lista hacia las <b>21:45</b>. Si esa falta, se usa la de las 12 UTC. La de las 18 UTC no sirve porque llega pasada la medianoche. Con la pasada se usan también las mínimas ya medidas en los días anteriores y las pasadas de las 12 UTC de los otros modelos, que llegan antes de las 22 h. Debajo del menú se ve la pasada exacta de cada día.</p>
      <h4>1. AROME, el punto de partida</h4>
      <p>AROME es el modelo meteorológico de Météo-France, uno de los más finos que hay para España (cuadros de 1,3 km). Aun así se equivoca, sobre todo en las noches de calma y cielo despejado. El aire frío se acumula en los fondos de valle y en las hondonadas, y AROME no ve bien esos detalles del relieve. Para dibujarlo a 250 m se baja 0,65 °C por cada 100 m de altitud.</p>
      <h4>2. AROME-Aragón, nuestro modelo</h4>
      <p>Corrige AROME con lo que miden <b>nuestras estaciones</b> y con lo que prevén otros modelos:</p>
      <ul>
        <li><b>Escucha a otros modelos.</b> Además de AROME, mira lo que prevén otros siete (el alemán ICON, el británico, el europeo IFS y su versión con inteligencia artificial, el francés ARPEGE, el danés y el neerlandés). Cuando no coinciden, aprende a cuál hacer más caso.</li>
        <li><b>Recuerda cada sitio.</b> Hay lugares que casi siempre amanecen más fríos o más templados de lo que dice el modelo. Se lo aprende y lo guarda durante semanas, y también el error de los últimos días.</li>
        <li><b>Rellena el mapa con cabeza.</b> Donde no hay estación, toma la corrección de las estaciones cercanas que se parecen: a una distancia parecida, a una altitud parecida y en el mismo tipo de terreno (valle, ladera o loma).</li>
      </ul>
      <p><b>Comparación justa:</b> sale a la vez que la última pasada de AROME de la víspera y parte de ella, así que los dos se comparan con los mismos datos. Una vez emitida, la previsión ya no cambia. En una prueba con 26 días guardados sin mirar, escondiendo las estaciones para ver cómo acierta donde no las hay, el error medio fue de 1,2 °C frente a 1,5 de AROME. Le falta por probar con nieblas largas, pleno invierno, verano y en las cumbres, donde hay muy pocas estaciones.</p>
      <h4>Qué se ve en cada opción</h4>
      <ul>
        <li><b>Nuestro modelo / AROME</b>: la mínima prevista por cada uno.</li>
        <li><b>Diferencia</b>: en azul, donde nuestro modelo prevé más frío que AROME; en rojo, más calor.</li>
        <li><b>Error (previsto − medido)</b>: en los días ya pasados, cuánto falló cada modelo en cada estación. Azul: previó demasiado frío; rojo: demasiado calor.</li>
        <li><b>Niebla</b>: probabilidad de niebla al amanecer según nuestro modelo, y la que de verdad vio el satélite.</li>
        <li><b>Resumen</b>: tablas con el error de nuestro modelo y de AROME, día a día y en total.</li>
      </ul>
      <h4>3. HARMONIE-AROME-Aragón (segunda pestaña)</h4>
      <p>Es el mismo modelo, pero parte de <b>HARMONIE-AROME</b>, el modelo de AEMET (cuadros de 2,5 km), en lugar de AROME. Usa su pasada de las 12 UTC de la víspera, que AEMET tiene lista hacia las 17-18 h. Sirve para ver cuál de los dos modelos, ya corregidos con nuestras estaciones, acierta más en Aragón. Como AEMET no guarda las pasadas antiguas, empezó a aprender el 18 de diciembre de 2026: las primeras noches se parece mucho a HARMONIE y va mejorando con los días. No prevé niebla.</p>
      <p class="hint">Proyecto en pruebas, visible solo en el modo de edición. El error medio (EAM) es cuántos grados se equivoca de media, sin importar si es por arriba o por abajo.</p>
      </div>`;
    let box = $("#mos-panel");
    if (!box) { box = document.createElement("div"); box.id = "mos-panel"; box.className = "mos-panel"; document.body.appendChild(box); }
    box.innerHTML = html; box.hidden = false;
    $("#mos-ix").onclick = () => { box.hidden = true; };
  }

  async function fillDays() {
    const [s, K] = await Promise.all([summary(true).catch(() => null), kfSummary(true).catch(() => null)]), sel = $("#mos-day");
    if (!s) return;
    const prev = sel.value, kd = new Set(K?.fc || []);
    const days = H() ? [...kd].sort() : s.fc.filter(d => kd.has(d));   // los días con previsión de nuestro modelo
    sel.innerHTML = days.slice().reverse().map(d => `<option value="${d}">${new Date(d + "T12:00").toLocaleDateString("es-ES", { weekday: "short", day: "numeric", month: "short" })}${d === s.today ? " (hoy)" : d > s.today ? " (mañana)" : ""}</option>`).join("");
    if (prev && days.includes(prev)) sel.value = prev;
  }

  /* pestañas AROME-Aragón / HARMONIE-AROME-Aragón */
  function syncSrc() {
    $$("#mos-src button").forEach(b => b.classList.toggle("on", b.dataset.s === src));
    const o = $("#mos-mode option[value=arome]");
    if (o) o.textContent = H() ? "HARMONIE (llevado a 250 m)" : "AROME (llevado a 250 m)";
    $$("#mos-mode option").forEach(x => { x.textContent = x.value === "arome" ? x.textContent : tx(x.dataset.t ||= x.textContent); x.hidden = H() && x.value.startsWith("fog"); });
    $("#mos-rep").textContent = H() ? "Resumen: HARMONIE-AROME-Aragón frente a HARMONIE" : "Resumen: AROME-Aragón frente a AROME";
  }
  async function setSrc(v) {
    if (v === src) return;
    src = v;
    try { localStorage.setItem(SRC_KEY, v); } catch {}
    KSUM = KS[v];
    syncSrc();
    if ($("#mos-on").checked) { await fillDays(); show(); }
  }

  function init() {
    if (!$("#mos-on")) return;
    $$("#mos-src button").forEach(b => b.addEventListener("click", () => setSrc(b.dataset.s)));
    syncSrc();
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
      const [d, m, sr] = want.split(",");
      if (sr === "harmonie" || sr === "arome") { src = sr; KSUM = KS[sr]; syncSrc(); }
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
