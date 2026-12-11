/* ==========================================================
   Proyecto AROME-Aragón (solo en el modo de edición): mínima prevista por nuestro modelo (AROME
   corregido con el error de los días anteriores en nuestras estaciones y el relieve, a 250 m) y
   resumen de cómo ha funcionado frente a AROME, por redes.

   Lo calcula scraper/aragonwx/mos.py y lo publica en la rama «mos»: summary.json y fc/DÍA.png
   (nuestra) y fc/DÍA_arome.png (AROME llevado al MDT), código (t + 40)·2,5.
   ========================================================== */

const Mos = (() => {
  const BASE = LOCAL ? "mos/" : `https://raw.githubusercontent.com/${REPO}/mos/`;
  let SUM = null, layer = null, vals = null, cur = { day: null, mode: "ours" };
  const cache = new Map();
  const tip = L.tooltip({ direction: "top", offset: [0, -6], opacity: 0.95 });

  async function summary(force) {
    if (!SUM || force) SUM = await getJSON(BASE + "summary.json?t=" + Date.now());
    return SUM;
  }
  async function field(name) {
    if (!cache.has(name)) cache.set(name, (async () => {
      const blob = await (await fetch(BASE + "fc/" + name + ".png?t=" + (SUM?.generated || 0))).blob();
      const bmp = await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
      const cv = document.createElement("canvas");
      cv.width = bmp.width; cv.height = bmp.height;
      const ctx = cv.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(bmp, 0, 0);
      const px = ctx.getImageData(0, 0, bmp.width, bmp.height).data, out = new Float32Array(bmp.width * bmp.height);
      for (let i = 0; i < out.length; i++) { const c = px[i * 4]; out[i] = c === 255 ? NaN : c / 2.5 - 40; }
      return out;
    })());
    return cache.get(name);
  }

  function clear() {
    if (layer) { map.removeLayer(layer); layer = null; }
    map.off("mousemove", hover); map.closeTooltip(tip);
    vals = null;
  }

  async function show() {
    clear();
    if (!$("#mos-on").checked) return;
    const s = await summary().catch(() => null);
    if (!s || !s.fc.length) return toast("Aún no hay previsiones del modelo AROME-Aragón.");
    const day = $("#mos-day").value || s.fc[s.fc.length - 1], mode = $("#mos-mode").value;
    cur = { day, mode };
    let v;
    try {
      const a = await field(day + "_arome"), o = mode === "arome" ? null : await field(day);
      v = mode === "arome" ? a : mode === "ours" ? o : o.map((x, i) => x - a[i]);
    } catch { return toast("No se ha podido cargar la previsión de ese día."); }
    const g = s.grid, [S, W, N, E] = g.bbox, cv = document.createElement("canvas");
    cv.width = g.w; cv.height = g.h;
    const ctx = cv.getContext("2d"), img = ctx.createImageData(g.w, g.h), out = img.data, scale = mode === "diff" ? "anom" : "temp";
    // el mapa está en Mercator: cada fila de la imagen es una latitud de Mercator (si no, hasta 2 km de desfase)
    const merc = la => Math.log(Math.tan(Math.PI / 4 + la * Math.PI / 360)), yN = merc(N), yS = merc(S);
    const row = new Int32Array(g.h);
    for (let k = 0; k < g.h; k++) {
      const y = yN + (k + 0.5) / g.h * (yS - yN), la = (2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180 / Math.PI;
      row[k] = Math.min(g.h - 1, Math.max(0, Math.floor((N - la) / g.step)));
    }
    const rgb = new Map();
    for (let k = 0; k < g.h; k++) for (let c0 = 0; c0 < g.w; c0++) {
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
      for (const ring of RINGS) ring.forEach(([lo, la], k) => { const X = (lo - W) / g.step, Y = (yN - merc(la)) / (yN - yS) * g.h; k ? ctx.lineTo(X, Y) : ctx.moveTo(X, Y); });
      ctx.fillStyle = "#000"; ctx.fill();
    }
    layer = L.imageOverlay(cv.toDataURL(), [[S, W], [N, E]], { opacity: +$("#mos-op").value / 100, interactive: false, className: "mos-img" }).addTo(map);
    vals = { v, g };
    map.on("mousemove", hover);
  }

  function hover(e) {
    if (!vals) return;
    const { v, g } = vals, [S, W, N] = g.bbox, r = Math.floor((N - e.latlng.lat) / g.step), c = Math.floor((e.latlng.lng - W) / g.step);
    const x = r >= 0 && c >= 0 && r < g.h && c < g.w ? v[r * g.w + c] : NaN;
    if (!Number.isFinite(x) || (RINGS?.length && !inAragon({ lat: e.latlng.lat, lon: e.latlng.lng }))) { map.closeTooltip(tip); return; }
    const lbl = cur.mode === "diff" ? `Nuestro − AROME ${x > 0 ? "+" : ""}${fmt(x, 1)} °C` : `${cur.mode === "ours" ? "AROME-Aragón" : "AROME (250 m)"} mín. ${fmt(x, 1)} °C`;
    tip.setLatLng(e.latlng).setContent(lbl);
    if (!map.hasLayer(tip)) tip.addTo(map);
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
    const nightTxt = n => n ? `${n.text} · viento ${fmt(n.ws, 1)} m/s del ${n.sector} · nubes ${n.cloud} % (bajas ${n.cl} %) · HR ${n.rh} %` : "–";
    const fi = s.fc_info || {};
    const head = `<tr><th></th><th>n</th><th colspan="3">AROME (sesgo · EAM · RECM)</th><th colspan="3">AROME-Aragón</th><th>EAM</th></tr>`;
    const row = (name, x, n) => `<tr><td>${name}</td><td>${n}</td>${cell(x.a)}${cell(x.o, x.a)}${gain(x.a, x.o)}</tr>`;
    const html = `
      <div class="mos-head"><b>Proyecto AROME-Aragón · mínimas</b><button class="link-btn" id="mos-x">Cerrar</button></div>
      <p class="hint">Previsión hecha la víspera: AROME (última pasada del día anterior) corregido con el error que ha cometido los días anteriores en nuestras estaciones (con control de calidad), repartido con el relieve a 250 m y según la inversión. Errores en °C (previsto − observado). Pesos aprendidos solo con días anteriores. ⬆: inversión (la mínima sube con la altitud en la depresión del Ebro, °C/km).</p>
      <h4>Próximas noches (según AROME)</h4>
      <table class="mos-t">${Object.entries(fi).map(([d, x]) => `<tr><td>${d}</td><td style="text-align:left">${nightTxt(x.night)}</td><td>inversión ayer ${invTxt(x.inv_prev)}</td></tr>`).join("") || "<tr><td>–</td></tr>"}</table>
      <h4>Todos los días verificados (${V.length}: ${V[0]?.day || "–"} a ${V[V.length - 1]?.day || "–"})</h4>
      <table class="mos-t">${head}${row("Todas", all, all.a?.n || 0)}${row("Fondos de valle", val, val.a?.n || 0)}
        ${nets.map(k => { const x = P(k); return row(NETN(k), x, x.a?.n || 0); }).join("")}</table>
      <h4>Por tipo de noche</h4>
      <table class="mos-t">${head.replace("<th>n</th>", "<th>días · n</th>")}${byType.map(([t, nd, x]) => row(t, x, `${nd} · ${x.a?.n || 0}`)).join("")}</table>
      <h4>Día a día</h4>
      <table class="mos-t"><tr><th>Día</th><th>n</th><th colspan="3">AROME</th><th colspan="3">AROME-Aragón</th><th>EAM</th><th>Inversión obs. · AROME · nuestra</th><th style="text-align:left">Noche (AROME)</th></tr>
        ${s.verif.slice().reverse().map(v => `<tr><td>${v.day}${v.provisional ? " (prov.)" : ""}</td><td>${v.n}</td>${cell(v.arome)}${cell(v.ours, v.arome)}${gain(v.arome, v.ours)}<td>${invTxt(v.inv_obs)} · ${invTxt(v.inv_arome)} · ${invTxt(v.inv_ours)}</td><td style="text-align:left">${v.night ? `${v.night.text}, ${fmt(v.night.ws, 1)} m/s ${v.night.sector}, nubes ${v.night.cloud} %` : "–"}</td></tr>`).join("")}</table>
      <h4>Lo aprendido (${s.train_days || 0} días de entrenamiento)</h4>
      <table class="mos-t">${s.weights.map((w, i) => `<tr><td>${s.weights_names[i]}</td><td>${signed(w, 2)}</td></tr>`).join("")}</table>
      <p class="hint">Persistencia: fracción del error de AROME de ayer que se repite. Términos de la noche: °C por unidad (radiativa y nubosidad de 0 a 1; relieve en km: un fondo de valle 50 m por debajo de su entorno es −0,05).</p>
      ${last ? `<p class="hint">Inversión observada el último día: ${invTxt(s.inv_obs[s.today] ?? last.inv_obs)} °C/km.</p>` : ""}`;
    let box = $("#mos-panel");
    if (!box) { box = document.createElement("div"); box.id = "mos-panel"; box.className = "mos-panel"; document.body.appendChild(box); }
    box.innerHTML = html; box.hidden = false;
    $("#mos-x").onclick = () => { box.hidden = true; };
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
    $("#mos-on").addEventListener("change", async () => { $("#mos-opts").hidden = !$("#mos-on").checked; if ($("#mos-on").checked) await fillDays(); show(); });
    for (const id of ["#mos-day", "#mos-mode"]) $(id).addEventListener("change", show);
    $("#mos-op").addEventListener("input", () => layer?.setOpacity(+$("#mos-op").value / 100));
    $("#mos-rep").addEventListener("click", report);
    // fuera del modo de edición no se ve
    new MutationObserver(() => { if (!document.body.classList.contains("editing") && $("#mos-on").checked) { $("#mos-on").checked = false; $("#mos-opts").hidden = true; clear(); } })
      .observe(document.body, { attributes: true, attributeFilter: ["class"] });
  }
  init();
  return { show, report };
})();
