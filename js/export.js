/* ==========================================================
   Exportar el mapa interpolado como imagen PNG: el krigeado que se ve
   (Aragón o España), recortado al contorno, con límites, leyenda del
   rango pintado, cabecera con la variable y la hora, y opcionalmente
   unas pocas estaciones representativas (oficiales, repartidas por el
   mapa, más la de valor más alto y la de más bajo).
   Se dibuja en un lienzo aparte, sin el mapa de fondo.
   ========================================================== */

const MapExport = (() => {
  let withStations = true;
  const BOX = { ar: [[39.82, -2.2], [42.97, 0.8]], es: [[35.95, -9.35], [43.85, 4.35]] };
  const mercY = lat => Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360)) * 180 / Math.PI;
  const latOf = y => (360 / Math.PI) * Math.atan(Math.exp(y * Math.PI / 180)) - 90;
  const fileName = () => `${INTERP?.es ? "espana" : "aragon"}-${INTERP?.def.label ? slug(INTERP.def.label) : "mapa"}-${new Date().toISOString().slice(0, 10)}.png`;
  const slug = t => t.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

  function download(blob) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = fileName(); a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }

  function when() {
    if (S.mode === "hist") {
      const d = v => v ? new Date(v + "T12:00").toLocaleDateString("es-ES", { day: "numeric", month: "short", year: "numeric" }) : "";
      const a = $("#h-start").value, b = $("#h-end").value;
      return a === b ? d(a) : `Del ${d(a)} al ${d(b)}`;
    }
    const day = new Date(NOW.ts * 1000).toLocaleDateString("es-ES", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    return `${day.replace(/^./, m => m.toUpperCase())} · datos de las ${hhmm(NOW.ts)}`;
  }

  /* estaciones representativas: extremos sin avisos de calidad y, después, oficiales repartidas
     (punto más lejano a las ya elegidas) hasta N o hasta que queden muy juntas */
  function pickStations(pts, toXY, N, minPx) {
    const good = pts.filter(p => !p.s.qc && Number.isFinite(p.v)).map(p => ({ ...p, xy: toXY(p.lat, p.lon) }));
    if (!good.length) return [];
    const chosen = [];
    const far = q => chosen.reduce((m, c) => Math.min(m, Math.hypot(q.xy[0] - c.xy[0], q.xy[1] - c.xy[1])), Infinity);
    const hi = good.reduce((a, b) => (b.v > a.v ? b : a)), lo = good.reduce((a, b) => (b.v < a.v ? b : a));
    chosen.push(hi);
    if (far(lo) > minPx * 0.6) chosen.push(lo);
    const off = good.filter(p => SOURCES[p.s.src]?.official);
    const pool = off.length >= N ? off : good;
    while (chosen.length < N) {
      let best = null, bd = 0;
      for (const q of pool) { const d = far(q); if (d > bd) { bd = d; best = q; } }
      if (!best || bd < minPx) break;
      chosen.push(best);
    }
    return chosen;
  }

  async function image() {
    if (!INTERP) throw new Error("sin krigeado");
    await document.fonts?.ready;
    const { mod, pts, es, def } = INTERP;
    const rings = es ? ES_RINGS : RINGS, [[S0, W0], [N0, E0]] = BOX[es ? "es" : "ar"];
    const W = es ? 1600 : 1080, P = 48, mw = W - 2 * P;
    const k = mw / (E0 - W0), y0m = mercY(N0), mh = Math.round((y0m - mercY(S0)) * k);
    const headH = 170, legH = 150, footH = 86, H = P + headH + mh + legH + footH;
    const MX = P, MY = P + headH;
    const toXY = (lat, lon) => [(lon - W0) * k, (y0m - mercY(lat)) * k];
    const lonAt = x => W0 + x / k, latAt = y => latOf(y0m - y / k);

    const cv = document.createElement("canvas");
    cv.width = W; cv.height = H;
    const x = cv.getContext("2d"), c = n => cssVar(n), F = (w, s) => `${w} ${s}px "Plus Jakarta Sans", system-ui, sans-serif`;
    const text = (t, X, Y, font, color, align = "left", maxW) => {
      x.font = font; x.fillStyle = color; x.textAlign = align; x.textBaseline = "alphabetic";
      t = String(t);
      if (maxW) while (x.measureText(t).width > maxW && t.length > 3) t = t.slice(0, -2) + "…";
      x.fillText(t, X, Y);
    };
    const path = (ctx, ox, oy) => {
      ctx.beginPath();
      for (const ring of rings) {
        ring.forEach(([lo, la], i) => { const [px, py] = toXY(la, lo); i ? ctx.lineTo(ox + px, oy + py) : ctx.moveTo(ox + px, oy + py); });
        ctx.closePath();
      }
    };

    // fondo y cabecera (como el resumen del día)
    x.fillStyle = c("--bg"); x.fillRect(0, 0, W, H);
    ["#1c7ed6", "#74c0fc", "#ffd8a8", "#ff8787", "#e03131"].forEach((col, i) => { x.fillStyle = col; x.fillRect(P + i * 11, P, 12, 56); });
    text(es ? "ESTACIONES DE ARAGÓN · ESPAÑA" : "ESTACIONES DE ARAGÓN", P + 76, P + 22, F(700, 20), c("--accent"));
    text(def.label, P + 76, P + 58, F(800, 40), c("--fg"), "left", W - 2 * P - 76);
    text(when(), P, P + 108, F(600, 24), c("--muted"), "left", W - 2 * P);
    text(`Interpolación por krigeado de ${mod.n} puntos${mod.trend ? ` · con la altitud (${mod.note})` : ""}`, P, P + 140, F(500, 20), c("--muted"), "left", W - 2 * P);

    // máscara del contorno y campo interpolado
    const mcv = document.createElement("canvas");
    mcv.width = mw; mcv.height = mh;
    const mctx = mcv.getContext("2d");
    path(mctx, 0, 0); mctx.fillStyle = "#000"; mctx.fill();
    const mask = mctx.getImageData(0, 0, mw, mh).data;
    await new Promise(r => setTimeout(r, 0));
    const { canvas: field, vmin, vmax } = Interp.paint(mod, { w: mw, h: mh, lonAt, latAt, mask });
    // sombra del contorno, campo y límites
    x.save(); path(x, MX, MY); x.shadowColor = "rgba(0,0,0,0.25)"; x.shadowBlur = 18; x.fillStyle = c("--card-2"); x.fill(); x.restore();
    x.drawImage(field, MX, MY);
    x.lineJoin = "round";
    if (es && RINGS) {   // Aragón resaltado dentro de España
      x.beginPath();
      for (const ring of RINGS) { ring.forEach(([lo, la], i) => { const [px, py] = toXY(la, lo); i ? x.lineTo(MX + px, MY + py) : x.moveTo(MX + px, MY + py); }); x.closePath(); }
      x.strokeStyle = "rgba(20,20,20,0.75)"; x.lineWidth = 1.6; x.stroke();
    }
    path(x, MX, MY); x.strokeStyle = "rgba(20,20,20,0.85)"; x.lineWidth = es ? 1.4 : 2; x.stroke();

    // estaciones representativas
    if (withStations) {
      const sts = pickStations(pts, toXY, es ? 26 : 14, es ? 120 : 110);
      for (const p of sts) {
        const [px, py] = p.xy, X = MX + px, Y = MY + py, col = colorFor(def.scale, p.v), val = fmt(p.v, def.dec);
        x.beginPath(); x.arc(X, Y, 4.5, 0, 2 * Math.PI); x.fillStyle = "#111"; x.fill(); x.strokeStyle = "#fff"; x.lineWidth = 1.5; x.stroke();
        x.font = F(800, 19); const tw = x.measureText(val).width + 16;
        x.beginPath(); x.roundRect(X - tw / 2, Y - 36, tw, 26, 8); x.fillStyle = col; x.fill(); x.strokeStyle = "rgba(0,0,0,0.55)"; x.lineWidth = 1.2; x.stroke();
        text(val, X, Y - 16, F(800, 19), inkFor(col), "center");
        x.font = F(700, 14); x.lineWidth = 3.5; x.strokeStyle = "rgba(255,255,255,0.9)"; x.textAlign = "center";
        let name = p.s.name; while (x.measureText(name).width > 170 && name.length > 4) name = name.slice(0, -2) + "…";
        x.strokeText(name, X, Y + 21); text(name, X, Y + 21, F(700, 14), "#111", "center");
      }
    }

    // leyenda: solo los tramos de color que aparecen en el mapa
    const LY = MY + mh + 34, sc = SCALES[legendScale(def)], asc = sc.stops.slice().reverse();
    let cells = [];
    if (Number.isFinite(vmin)) {
      if (vmin < asc[0][0] && !(sc.zero && def.scale.startsWith("prec"))) cells.push([null, sc.below]);
      asc.forEach(([t, col], i) => { const nxt = asc[i + 1]?.[0] ?? Infinity; if (t <= vmax && nxt > vmin) cells.push([t, col]); });
    }
    text(`${def.label} (${def.unit})`, P, LY, F(700, 20), c("--fg"));
    if (cells.length) {
      const cw = Math.min(90, mw / cells.length), bx = P, by = LY + 16;
      cells.forEach(([t, col], i) => {
        x.fillStyle = col; x.fillRect(bx + i * cw, by, cw, 30);
        const every = Math.ceil(cells.length / (es ? 18 : 12));
        if (t != null && i % every === 0) text(String(t).replace(".", ","), bx + i * cw, by + 56, F(600, 17), c("--muted"), i ? "center" : "left");
      });
      x.strokeStyle = c("--border"); x.lineWidth = 1; x.strokeRect(bx, by, cw * cells.length, 30);
    }

    // pie
    text("Interpolación orientativa entre estaciones; datos de AEMET, SAIH Ebro, SIAR y redes de aficionados", P, H - P - 26, F(500, 17), c("--muted"), "left", W - 2 * P);
    text("ccalvosa.github.io/AragonWX", P, H - P + 2, F(700, 24), c("--accent"));
    return new Promise(res => cv.toBlob(res, "image/png"));
  }

  let previewUrl = null;
  async function open() {
    if (!INTERP) return toast("Activa la interpolación para exportarla.");
    openSide("export", `<div class="eyebrow">Exportar mapa</div>
      <h2 class="st-name">${esc(INTERP.def.label)}</h2>
      <p class="st-status">${INTERP.es ? "España peninsular y Baleares" : "Aragón"} · interpolación con su leyenda, como imagen PNG.</p>
      <div class="seg seg-sm sum-seg" id="exp-seg"><button data-s="0" class="${withStations ? "" : "on"}">Sin estaciones</button><button data-s="1" class="${withStations ? "on" : ""}">Estaciones representativas</button></div>
      <div class="side-actions"><button class="btn" id="exp-img">Descargar imagen</button>${navigator.share ? `<button class="btn ghost" id="exp-share">Compartir</button>` : ""}</div>
      <div class="exp-preview" id="exp-preview"><span class="muted small">Generando vista previa…</span></div>`);
    $$("#exp-seg button").forEach(b => b.addEventListener("click", () => { withStations = b.dataset.s === "1"; open(); }));
    let blobP = image();
    $("#exp-img").addEventListener("click", () => blobP.then(download).catch(fail));
    $("#exp-share")?.addEventListener("click", () => blobP.then(blob => {
      const f = new File([blob], fileName(), { type: "image/png" });
      return (navigator.canShare?.({ files: [f] }) ? navigator.share({ files: [f], title: INTERP.def.label }) : Promise.reject()).catch(() => download(blob));
    }).catch(fail));
    blobP.then(blob => {
      const el = $("#exp-preview");
      if (!el || S.side !== "export") return;
      previewUrl && URL.revokeObjectURL(previewUrl);
      previewUrl = URL.createObjectURL(blob);
      el.innerHTML = `<img src="${previewUrl}" alt="Vista previa del mapa exportado">`;
    }).catch(fail);
  }
  const fail = e => { console.warn("exportar", e); toast("No se pudo generar la imagen."); };

  return { open, image };
})();
