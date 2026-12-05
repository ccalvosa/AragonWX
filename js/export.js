/* ==========================================================
   Exportar el mapa interpolado como imagen PNG: el krigeado que se ve
   (Aragón o España, con Canarias en un recuadro), recortado al contorno,
   con límites provinciales, leyenda del rango pintado, cabecera con la
   variable y la hora, y opcionalmente las poblaciones principales (con
   su estación de AEMET) y unas pocas estaciones representativas (la de
   valor más alto, la de más bajo y oficiales repartidas). Se dibuja en un lienzo aparte, sin el mapa de fondo.
   ========================================================== */

const MapExport = (() => {
  let withStations = true;
  // caja del mapa principal (la de España deja sitio abajo a la izquierda para Canarias)
  const BOX = { ar: [[39.82, -2.2], [42.97, 0.8]], es: [[35.2, -9.45], [43.85, 4.35]] };
  const IC_SCALE = 0.62;
  const mercY = lat => Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360)) * 180 / Math.PI;
  const latOf = y => (360 / Math.PI) * Math.atan(Math.exp(y * Math.PI / 180)) - 90;
  const slug = t => t.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const fileName = () => `${INTERP?.es ? "espana" : "aragon"}-${INTERP ? slug(INTERP.def.label) : "mapa"}-${new Date().toISOString().slice(0, 10)}.png`;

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

  /* proyección Mercator de una caja a un rectángulo de ancho w (alto según la caja) */
  function frame(box, w) {
    const [[S0, W0], [N0, E0]] = box, k = w / (E0 - W0), y0 = mercY(N0);
    return { w, h: Math.round((y0 - mercY(S0)) * k), k,
      xy: (lat, lon) => [(lon - W0) * k, (y0 - mercY(lat)) * k],
      lonAt: x => W0 + x / k, latAt: y => latOf(y0 - y / k) };
  }

  /* poblaciones principales de Aragón: siempre en la imagen, con su estación oficial de AEMET
     (la primera de la lista que tenga dato) */
  const TOWNS = {
    ar: [["Zaragoza-Aeropuerto", ["9434"]], ["Huesca", ["9901X", "9898"]], ["Teruel", ["8368U", "8368V"]],
         ["Calatayud", ["9394X"]], ["Barbastro", ["9866C", "9866E"]],
         ["Ejea de los Caballeros", ["9321Y", "9321X", "9321B"]], ["Alcañiz", ["9573X", "9572"]], ["Fraga", ["9924X", "9924B"]]],
  };
  // zonas donde no se pone ninguna estación (Monzón se solapa con Barbastro): [lat, lon, radio en km]
  const SKIP = { ar: [[41.91, 0.19, 7]] };

  /* estaciones de la imagen: las poblaciones principales; después, los extremos sin avisos de calidad
     y, por último, oficiales repartidas (punto más lejano a las ya elegidas) hasta N o hasta que
     queden muy juntas */
  function pickStations(pts, xy, N, minPx, towns = [], skip = []) {
    const away = p => !skip.some(([la, lo, r]) => Math.hypot((p.lat - la) * 111, (p.lon - lo) * 83) < r);
    const good = pts.filter(p => away(p) && !p.s.qc && !SOURCES[p.s.src]?.hidden && Number.isFinite(p.v)).map(p => ({ ...p, xy: xy(p.lat, p.lon) }));
    if (!good.length || N < 1) return [];
    const chosen = [];
    const byId = new Map(pts.filter(p => Number.isFinite(p.v)).map(p => [p.s.id, p]));
    for (const [town, ids] of towns) {
      const p = ids.map(id => byId.get(id)).find(Boolean);
      if (p) chosen.push({ ...p, xy: xy(p.lat, p.lon), label: town });
    }
    N += chosen.length;   // N: estaciones además de las poblaciones
    const far = q => chosen.reduce((m, c) => Math.min(m, Math.hypot(q.xy[0] - c.xy[0], q.xy[1] - c.xy[1])), Infinity);
    const hi = good.reduce((a, b) => (b.v > a.v ? b : a)), lo = good.reduce((a, b) => (b.v < a.v ? b : a));
    if (far(hi) > minPx * 0.6) chosen.push(hi);
    if (chosen.length < N && far(lo) > minPx * 0.6) chosen.push(lo);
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
    const { parts, es, def } = INTERP;
    const prov = es ? await loadProvEs().catch(() => null) : null;
    const W = es ? 1600 : 1080, P = 48;
    const main = frame(BOX[es ? "es" : "ar"], W - 2 * P);
    const headH = 170, legH = 150, footH = 86, H = P + headH + main.h + legH + footH;
    const MX = P, MY = P + headH;

    const cv = document.createElement("canvas");
    cv.width = W; cv.height = H;
    const x = cv.getContext("2d"), c = n => cssVar(n), F = (w, s) => `${w} ${s}px "Plus Jakarta Sans", system-ui, sans-serif`;
    const text = (t, X, Y, font, color, align = "left", maxW) => {
      x.font = font; x.fillStyle = color; x.textAlign = align; x.textBaseline = "alphabetic";
      t = String(t);
      if (maxW) while (x.measureText(t).width > maxW && t.length > 3) t = t.slice(0, -2) + "…";
      x.fillText(t, X, Y);
    };
    const trace = (ctx, rings, fr, ox, oy, close = true) => {
      ctx.beginPath();
      for (const ring of rings) {
        ring.forEach(([lo, la], i) => { const [px, py] = fr.xy(la, lo); i ? ctx.lineTo(ox + px, oy + py) : ctx.moveTo(ox + px, oy + py); });
        if (close) ctx.closePath();
      }
    };

    // fondo y cabecera (como el resumen del día)
    x.fillStyle = c("--bg"); x.fillRect(0, 0, W, H);
    ["#1c7ed6", "#74c0fc", "#ffd8a8", "#ff8787", "#e03131"].forEach((col, i) => { x.fillStyle = col; x.fillRect(P + i * 11, P, 12, 56); });
    text(es ? "ESTACIONES DE ARAGÓN · ESPAÑA" : "ESTACIONES DE ARAGÓN", P + 76, P + 22, F(700, 20), c("--accent"));
    text(def.label, P + 76, P + 58, F(800, 40), c("--fg"), "left", W - 2 * P - 76);
    text(when(), P, P + 108, F(600, 24), c("--muted"), "left", W - 2 * P);
    const m0 = parts[0].mod;
    text(`Interpolación por krigeado de ${INTERP.n} puntos${m0.trend ? ` · con la altitud (${m0.note})` : ""}`, P, P + 140, F(500, 20), c("--muted"), "left", W - 2 * P);

    // cada pieza en su marco: la principal ocupa el mapa; Canarias, en un recuadro abajo a la izquierda
    let vmin = Infinity, vmax = -Infinity;
    const placed = [];
    for (const part of parts) {
      let fr = main, ox = MX, oy = MY;
      if (part.key === "ic") {
        const box = Interp.ringsBox(part.rings, 0.08);
        fr = frame(box, Math.round(main.k * IC_SCALE * (box[1][1] - box[0][1])));
        ox = MX + 10; oy = MY + main.h - fr.h - 10;
        x.save(); x.beginPath(); x.roundRect(ox - 8, oy - 8, fr.w + 16, fr.h + 16, 10);
        x.fillStyle = c("--card"); x.fill(); x.strokeStyle = c("--border"); x.lineWidth = 1.5; x.stroke(); x.restore();
        text("Canarias", ox, oy + 14, F(700, 15), c("--muted"));
      }
      const mcv = document.createElement("canvas");
      mcv.width = fr.w; mcv.height = fr.h;
      const mctx = mcv.getContext("2d");
      trace(mctx, part.rings, fr, 0, 0); mctx.fillStyle = "#000"; mctx.fill();
      const mask = mctx.getImageData(0, 0, fr.w, fr.h).data;
      await new Promise(r => setTimeout(r, 0));
      const f = Interp.paint(part.mod, { w: fr.w, h: fr.h, lonAt: fr.lonAt, latAt: fr.latAt, mask });
      vmin = Math.min(vmin, f.vmin); vmax = Math.max(vmax, f.vmax);
      x.save(); trace(x, part.rings, fr, ox, oy); x.shadowColor = "rgba(0,0,0,0.25)"; x.shadowBlur = 18; x.fillStyle = c("--card-2"); x.fill(); x.restore();
      x.drawImage(f.canvas, ox, oy);
      x.lineJoin = "round";
      if (prov) {   // límites provinciales
        x.save(); x.beginPath(); x.rect(ox, oy, fr.w, fr.h); x.clip();
        trace(x, prov.features[0].geometry.coordinates, fr, ox, oy, false);
        x.strokeStyle = "rgba(20,20,20,0.45)"; x.lineWidth = 0.9; x.stroke(); x.restore();
      }
      if (es && part.key === "pen" && RINGS) { trace(x, RINGS, fr, ox, oy); x.strokeStyle = "rgba(20,20,20,0.85)"; x.lineWidth = 1.8; x.stroke(); }
      trace(x, part.rings, fr, ox, oy); x.strokeStyle = "rgba(20,20,20,0.85)"; x.lineWidth = es ? 1.3 : 2; x.stroke();
      placed.push({ part, fr, ox, oy });
    }

    // estaciones representativas
    if (withStations) {
      const boxes = [];   // rectángulos ya ocupados por etiquetas
      for (const { part, fr, ox, oy } of placed) {
        const N = part.key === "ic" ? 3 : es ? 24 : 7, minPx = part.key === "ic" ? 90 : es ? 120 : 110;
        for (const p of pickStations(part.pts, fr.xy, N, minPx, TOWNS[part.key], SKIP[part.key])) {
          const X = ox + p.xy[0], Y = oy + p.xy[1], col = colorFor(def.scale, p.v), val = fmt(p.v, def.dec);
          x.font = F(800, 19); const tw = x.measureText(val).width + 16;
          x.font = F(700, 14);
          let name = p.label || p.s.name; while (x.measureText(name).width > 170 && name.length > 4) name = name.slice(0, -2) + "…";
          const nw = x.measureText(name).width + 6;
          // colocación: valor encima y nombre debajo; si choca con otra etiqueta, valor debajo o a un lado
          const lay = [[0, -36, 0, 21], [0, 10, 0, 52], [tw / 2 + 8, -13, nw / 2 + 8, 30], [-tw / 2 - 8, -13, -nw / 2 - 8, 30]].map(([vx, vy, tx, ty]) => ({
            vx, vy, tx, ty, r: [[X + vx - tw / 2, Y + vy, tw, 26], [X + tx - nw / 2, Y + ty - 13, nw, 17]] }));
          const hit = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
          const L = lay.find(l => !l.r.some(a => boxes.some(b => hit(a, b)))) || lay[0];
          boxes.push(...L.r, [X - 6, Y - 6, 12, 12]);
          x.beginPath(); x.arc(X, Y, 4.5, 0, 2 * Math.PI); x.fillStyle = "#111"; x.fill(); x.strokeStyle = "#fff"; x.lineWidth = 1.5; x.stroke();
          x.beginPath(); x.roundRect(X + L.vx - tw / 2, Y + L.vy, tw, 26, 8); x.fillStyle = col; x.fill(); x.strokeStyle = "rgba(0,0,0,0.55)"; x.lineWidth = 1.2; x.stroke();
          text(val, X + L.vx, Y + L.vy + 20, F(800, 19), inkFor(col), "center");
          x.font = F(700, 14); x.lineWidth = 3.5; x.strokeStyle = "rgba(255,255,255,0.9)"; x.textAlign = "center";
          x.strokeText(name, X + L.tx, Y + L.ty); text(name, X + L.tx, Y + L.ty, F(700, 14), "#111", "center");
        }
      }
    }

    // leyenda: solo los tramos de color que aparecen en el mapa
    const LY = MY + main.h + 34, sc = SCALES[legendScale(def)], asc = sc.stops.slice().reverse();
    const cells = [];
    if (Number.isFinite(vmin)) {
      if (vmin < asc[0][0] && !(sc.zero && def.scale.startsWith("prec"))) cells.push([null, sc.below]);
      asc.forEach(([t, col], i) => { const nxt = asc[i + 1]?.[0] ?? Infinity; if (t <= vmax && nxt > vmin) cells.push([t, col]); });
    }
    text(`${def.label} (${def.unit})`, P, LY, F(700, 20), c("--fg"));
    if (cells.length) {
      const cw = Math.min(90, (W - 2 * P) / cells.length), by = LY + 16, every = Math.ceil(cells.length / (es ? 18 : 12));
      cells.forEach(([t, col], i) => {
        x.fillStyle = col; x.fillRect(P + i * cw, by, cw, 30);
        if (t != null && i % every === 0) text(String(t).replace(".", ","), P + i * cw, by + 56, F(600, 17), c("--muted"), i ? "center" : "left");
      });
      x.strokeStyle = c("--border"); x.lineWidth = 1; x.strokeRect(P, by, cw * cells.length, 30);
    }

    // pie
    text(`Interpolación orientativa entre estaciones · datos de AEMET, SAIH Ebro, SIAR y redes de aficionados${es ? " · límites: IGN" : ""}`,
      P, H - P - 26, F(500, 17), c("--muted"), "left", W - 2 * P);
    text("ccalvosa.github.io/AragonWX", P, H - P + 2, F(700, 24), c("--accent"));
    return new Promise(res => cv.toBlob(res, "image/png"));
  }

  let previewUrl = null;
  function open() {
    if (!INTERP) return toast("Activa la interpolación para exportarla.");
    const area = INTERP.es ? (INTERP.parts.some(p => p.key === "ic") ? "España (península, Baleares y Canarias)" : "España peninsular y Baleares") : "Aragón";
    openSide("export", `<div class="eyebrow">Exportar mapa</div>
      <h2 class="st-name">${esc(INTERP.def.label)}</h2>
      <p class="st-status">${area} · interpolación con su leyenda, como imagen PNG.</p>
      <div class="seg seg-sm sum-seg" id="exp-seg"><button data-s="0" class="${withStations ? "" : "on"}">Sin estaciones</button><button data-s="1" class="${withStations ? "on" : ""}">Estaciones representativas</button></div>
      <div class="side-actions"><button class="btn" id="exp-img">Descargar imagen</button>${navigator.share ? `<button class="btn ghost" id="exp-share">Compartir</button>` : ""}</div>
      <div class="exp-preview" id="exp-preview"><span class="muted small">Generando vista previa…</span></div>`);
    $$("#exp-seg button").forEach(b => b.addEventListener("click", () => { withStations = b.dataset.s === "1"; open(); }));
    const blobP = image();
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
