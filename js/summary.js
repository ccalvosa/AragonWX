/* ==========================================================
   Resumen del día en Aragón: extremos, ríos, embalses y avisos,
   con descarga como imagen (1080×1920) para redes sociales.
   Usa todas las estaciones de Aragón (no solo las de la zona visible),
   salvo las de calidad «Deficiente» y las ocultas a mano. Las marcadas
   por el control de calidad automático salen con ⚠ (muchas son frías de
   verdad: dolinas, valles); clic derecho o × en la fila para ocultarlas.
   ========================================================== */

const Summary = (() => {
  let official = false;
  const CATS = [
    { id: "txh", k: "tx", title: "Máxima más alta", unit: "°C", scale: "temp", dir: -1, dec: 1, q: 0 },
    { id: "txl", k: "tx", title: "Máxima más baja", unit: "°C", scale: "temp", dir: 1, dec: 1, q: 0 },
    { id: "tnh", k: "tn", title: "Mínima más alta", unit: "°C", scale: "temp", dir: -1, dec: 1, q: 1 },
    { id: "tnl", k: "tn", title: "Mínima más baja", unit: "°C", scale: "temp", dir: 1, dec: 1, q: 1 },
    { id: "pr", k: "pr", title: "Más lluvia hoy", unit: "mm", scale: "prec", dir: -1, dec: 1, q: 2, min: 0.1 },
    { id: "gust", k: "gust", title: "Racha más fuerte", unit: "km/h", scale: "wind", dir: -1, dec: 0, q: 3 },
  ];
  // orden en la imagen (3 filas × 2): los extremos de titular arriba
  const IMG_ORDER = ["txh", "tnl", "txl", "tnh", "pr", "gust"];
  const NOWCATS = [
    { k: "ta", title: "Ahora, la más cálida", unit: "°C", scale: "temp", dir: -1, dec: 1, q: [0, 1] },
    { k: "ta", title: "Ahora, la más fría", unit: "°C", scale: "temp", dir: 1, dec: 1, q: [0, 1] },
  ];

  function pool() {
    return STATIONS.filter(s => s.st === "ok" && !S.hidden.has(s.id) && inAragon(s) && !OUTSIDE.has(s.prov) && (!official || SOURCES[s.src]?.official));
  }
  function top(c, n = 10) {
    return dedupe(pool().filter(s => s[c.k] != null && (c.min == null || s[c.k] >= c.min)
        && qFlag(s.q, c.q) !== "D"))
      .sort((a, b) => (a[c.k] - b[c.k]) * c.dir).slice(0, n);
  }
  function rivers() {
    if (!HYDRO) return [];
    return HYDRO.meta.gauges.filter(g => !BAD_FLOW.has(g.id)).map(g => [g, HYDRO.gauges[g.id], gaugeLevel(g, HYDRO.gauges[g.id])])
      .filter(([, r, [lv]]) => r && !r.stale && /Aviso/.test(lv)).sort((a, b) => (b[1].h ?? 0) - (a[1].h ?? 0));
  }
  function reservoirs() {
    if (!HYDRO) return null;
    let vol = 0, cap = 0, dv = 0;
    for (const r of HYDRO.meta.reservoirs) {
      const x = HYDRO.reservoirs[r.id];
      if (!x || x.vol == null || !+r.capacity_hm3) continue;
      vol += x.vol; cap += +r.capacity_hm3; dv += x.dv || 0;
    }
    return cap ? { pct: vol / cap * 100, vol, cap, dv } : null;
  }
  const dateLong = () => new Date().toLocaleDateString("es-ES", { weekday: "long", day: "numeric", month: "long", year: "numeric" });

  function row(s, c, i) {
    const col = colorFor(c.scale, s[c.k]);
    const qc = (s.qc || []).some(code => code.startsWith(c.k + "_"));
    return `<tr data-id="${esc(s.id)}"><td class="muted num">${i + 1}</td><td><span class="r-name">${esc(s.name)}${qc ? ` <span class="qc-warn" title="El control de calidad automático duda de este valor">⚠</span>` : ""}</span>
      <span class="r-meta">${SOURCES[s.src]?.name || s.src}${s.alt != null ? ` · ${s.alt} m` : ""}</span></td>
      <td class="num rv"><span class="rv-pill" style="background:${col};color:${inkFor(col)}">${fmt(s[c.k], c.dec)}</span></td>${HIDE_TD}</tr>`;
  }

  function open() {
    const rv = rivers(), em = reservoirs(), av = typeof Avisos !== "undefined" ? Avisos.aragon() : [];
    const block = c => {
      const t = top(c);
      return `<h3 class="block-title">${c.title} <small>${c.unit}</small></h3>
        ${t.length ? `<table class="rank-table">${t.map((s, i) => row(s, c, i)).join("")}</table>` : `<p class="st-status">Sin datos.</p>`}`;
    };
    openSide("summary", `<div class="eyebrow">Resumen del día</div>
      <h2 class="st-name">${dateLong().replace(/^./, m => m.toUpperCase())}</h2>
      <p class="st-status">Aragón · datos de las ${hhmm(NOW_TS())}. Todas las estaciones de Aragón salvo las deficientes y las ocultas a mano. ⚠ = dudosa según el control automático. Clic derecho (o ×) en una fila para ocultarla.</p>
      <div class="seg seg-sm sum-seg" id="sum-seg"><button data-o="0" class="${official ? "" : "on"}">Todas las redes</button><button data-o="1" class="${official ? "on" : ""}">Solo redes oficiales</button></div>
      <div class="side-actions"><button class="btn" id="sum-img">Descargar imagen</button>${navigator.share ? `<button class="btn ghost" id="sum-share">Compartir</button>` : ""}</div>
      ${typeof Rarity !== "undefined" && Rarity.ready() ? Rarity.summaryHTML() : ""}
      ${CATS.map(block).join("")}
      ${NOWCATS.map(block).join("")}
      <h3 class="block-title">Ríos en aviso</h3>
      ${rv.length ? `<table class="rank-table">${rv.map(([g, r, [lv, c]]) => `<tr data-g="${g.id}"><td><span class="r-name">${esc(g.name)}</span><span class="r-meta">${fmt(r.q, 1)} m³/s</span></td>
        <td class="num rv"><span class="rv-pill" style="background:${c};color:${inkFor(c)}">${lv.replace("Aviso ", "")} · ${fmt(r.h, 2)} m</span></td></tr>`).join("")}</table>`
        : `<p class="st-status">Ningún aforo por encima de su umbral de aviso.</p>`}
      <h3 class="block-title">Embalses</h3>
      ${em ? `<p class="st-status"><b>${fmt(em.pct, 1)} %</b> de la capacidad (${fmt(em.vol, 0)} de ${fmt(em.cap, 0)} hm³) · ${em.dv >= 0 ? "+" : ""}${fmt(em.dv, 1)} hm³ en 24 h</p>` : `<p class="st-status">Sin datos.</p>`}
      <h3 class="block-title">Avisos de AEMET</h3>
      ${av.length ? av.map(a => `<p class="small"><span class="badge" style="background:${Avisos.COL[a.level]};color:${inkFor(Avisos.COL[a.level])}">${Avisos.LV[a.level]}</span>
        ${esc(a.area)}: ${esc(Avisos.what(a))} <span class="muted">(${Avisos.range(a)})</span></p>`).join("") : `<p class="st-status">Sin avisos en Aragón.</p>`}`);
    $$("#sum-seg button").forEach(b => b.addEventListener("click", () => { official = b.dataset.o === "1"; open(); }));
    $$("#side-body tr[data-id]").forEach(tr => tr.addEventListener("click", () => { const s = BYID.get(tr.dataset.id); map.flyTo([s.lat, s.lon], 12); openStation(s.id, false); }));
    bindRowHide(open);
    $$("#side-body tr[data-g]").forEach(tr => tr.addEventListener("click", () => { const g = HYDRO.meta.gauges.find(x => x.id === tr.dataset.g); map.flyTo([+g.lat, +g.lon], 11); openHydro("gauges", g.id); }));
    $("#sum-img").addEventListener("click", () => image().then(blob => download(blob)));
    $("#sum-share")?.addEventListener("click", () => image().then(blob => {
      const f = new File([blob], fileName(), { type: "image/png" });
      (navigator.canShare?.({ files: [f] }) ? navigator.share({ files: [f], title: "Resumen del día en Aragón" }) : Promise.reject()).catch(() => download(blob));
    }));
  }
  const NOW_TS = () => NOW?.ts;
  const fileName = () => `resumen-aragon-${new Date().toISOString().slice(0, 10)}.png`;
  function download(blob) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = fileName(); a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }

  /* ---------- imagen 1080×1920 ---------- */
  async function image() {
    await document.fonts?.ready;
    // 1080×1920 (9:16): seis categorías con su top 10, más ríos, embalses y avisos
    const W = 1080, H = 1920, P = 56, cv = document.createElement("canvas");
    cv.width = W; cv.height = H;
    const x = cv.getContext("2d"), c = n => cssVar(n), F = (w, s) => `${w} ${s}px "Plus Jakarta Sans", system-ui, sans-serif`;
    const round = (X, Y, w, h, r, fill, stroke) => { x.beginPath(); x.roundRect(X, Y, w, h, r); if (fill) { x.fillStyle = fill; x.fill(); } if (stroke) { x.strokeStyle = stroke; x.lineWidth = 2; x.stroke(); } };
    const text = (t, X, Y, font, color, align = "left", maxW) => {
      x.font = font; x.fillStyle = color; x.textAlign = align; x.textBaseline = "alphabetic";
      t = String(t);
      if (maxW) while (x.measureText(t).width > maxW && t.length > 3) t = t.slice(0, -2) + "…";
      x.fillText(t, X, Y);
    };
    x.fillStyle = c("--bg"); x.fillRect(0, 0, W, H);
    // cabecera
    ["#1c7ed6", "#74c0fc", "#ffd8a8", "#ff8787", "#e03131"].forEach((col, i) => { x.fillStyle = col; x.fillRect(P + i * 11, P, 12, 56); });
    text("ESTACIONES DE ARAGÓN", P + 76, P + 22, F(700, 20), c("--accent"));
    text("Resumen del día", P + 76, P + 58, F(800, 42), c("--fg"));
    text(dateLong().replace(/^./, m => m.toUpperCase()), P, P + 112, F(600, 26), c("--muted"));
    text(`Datos hasta las ${hhmm(NOW_TS())}${official ? " · solo AEMET, SAIH y SIAR" : ""}`, W - P, P + 112, F(500, 22), c("--muted"), "right");
    // seis bloques en 3×2, en el orden de IMG_ORDER
    const gap = 20, gw = (W - 2 * P - gap) / 2, gh = 466, y0 = P + 150;
    IMG_ORDER.forEach((k, i) => {
      const cat = CATS.find(cc => cc.id === k);
      const X = P + (i % 2) * (gw + gap), Y = y0 + Math.floor(i / 2) * (gh + gap);
      round(X, Y, gw, gh, 22, c("--card"), c("--border"));
      const t = top(cat, 10);
      text(cat.title.toUpperCase(), X + 26, Y + 40, F(700, 18), c("--muted"));
      if (!t.length) { text("Sin datos", X + 26, Y + 120, F(700, 34), c("--muted")); return; }
      const s0 = t[0], col = colorFor(cat.scale, s0[cat.k]), val = fmt(s0[cat.k], cat.dec);
      round(X + 26, Y + 56, gw - 52, 84, 16, col, inkFor(col) === "#111" && /^#(F|E)/i.test(col) ? c("--border") : null);
      text(val, X + 46, Y + 118, F(800, 54), inkFor(col));
      x.font = F(800, 54);
      text(cat.unit, X + 54 + x.measureText(val).width, Y + 118, F(700, 24), inkFor(col));
      text(s0.name, X + 26, Y + 176, F(700, 26), c("--fg"), "left", gw - 52);
      text(`${SOURCES[s0.src]?.name || s0.src}${s0.alt != null ? ` · ${s0.alt} m` : ""}`, X + 26, Y + 204, F(500, 18), c("--muted"), "left", gw - 52);
      t.slice(1).forEach((s, j) => {
        const yy = Y + 242 + j * 25;
        text(`${j + 2}.`, X + 26, yy, F(600, 19), c("--muted"));
        text(s.name, X + 56, yy, F(600, 19), c("--fg"), "left", gw - 190);
        text(`${fmt(s[cat.k], cat.dec)} ${cat.unit}`, X + gw - 26, yy, F(700, 19), c("--fg"), "right");
      });
    });
    // fila inferior: ríos, embalses y avisos
    const Y2 = y0 + 3 * gh + 3 * gap, w3 = (W - 2 * P - 2 * gap) / 3, h3 = 124;
    const rv = rivers(), em = reservoirs(), av = typeof Avisos !== "undefined" ? Avisos.aragon() : [];
    const nz = new Set(av.map(a => a.zone)).size;
    const tiles = [
      ["RÍOS EN AVISO", rv.length ? String(rv.length) : "Ninguno", rv.length ? rv.slice(0, 2).map(([g]) => g.name).join(", ") : "todos los aforos bajo umbral"],
      ["EMBALSES", em ? `${fmt(em.pct, 0)} %` : "—", em ? `${em.dv >= 0 ? "+" : ""}${fmt(em.dv, 1)} hm³ en 24 h` : ""],
      ["AVISOS AEMET", nz ? `${nz} ${nz === 1 ? "zona" : "zonas"}` : "Ninguno", nz ? [...new Set(av.map(a => a.phen_name))].join(", ") : "sin avisos en Aragón"],
    ];
    tiles.forEach(([t, v, sub], i) => {
      const X = P + i * (w3 + gap);
      round(X, Y2, w3, h3, 20, c("--card"), c("--border"));
      text(t, X + 22, Y2 + 36, F(700, 17), c("--muted"));
      text(v, X + 22, Y2 + 84, F(800, 36), c("--fg"), "left", w3 - 44);
      text(sub, X + 22, Y2 + 108, F(500, 17), c("--muted"), "left", w3 - 44);
    });
    // pie
    text("Datos: AEMET · SAIH Ebro · Weather Underground · WeatherCloud · Meteoclimatic · Ibericam · Holfuy · AVAMET · WeatherLink", P, H - P - 20, F(500, 17), c("--muted"), "left", W - 2 * P);
    text("ccalvosa.github.io/AragonWX", P, H - P + 8, F(700, 24), c("--accent"));
    return new Promise(res => cv.toBlob(res, "image/png"));
  }

  return { open, image };
})();
