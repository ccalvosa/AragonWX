/* ==========================================================
   Exportar el mapa interpolado como imagen PNG: el krigeado que se ve
   (Aragón o España, con Canarias en un recuadro), recortado al contorno,
   con límites provinciales, leyenda del rango pintado, cabecera con la
   variable y la hora, y opcionalmente las poblaciones principales (con
   su estación de AEMET) más los valores destacados de ese momento (la
   máxima ▲ y la mínima ▼ de cada provincia; en España, de cada zona) y
   una tabla a la derecha con los valores más altos y más bajos de la variable del mapa.
   Se dibuja en un lienzo aparte, sin el mapa de fondo.
   ========================================================== */

const MapExport = (() => {
  let withStations = true, withTable = true, which = "one";   // which: «one» este mapa, «cmp» los dos (comparar)
  // caja del mapa principal (la de España deja sitio abajo a la izquierda para Canarias)
  const BOX = { ar: [[39.82, -2.2], [42.97, 0.8]], es: [[35.2, -9.45], [43.85, 4.35]] };
  const IC_SCALE = 0.62;
  const mercY = lat => Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360)) * 180 / Math.PI;
  const latOf = y => (360 / Math.PI) * Math.atan(Math.exp(y * Math.PI / 180)) - 90;
  const slug = t => t.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const fileName = () => `${INTERP?.es ? "espana" : "aragon"}-${INTERP ? slug(INTERP.def.label) : "mapa"}-${new Date().toISOString().slice(0, 10)}.png`;

  function download(blob, name = fileName()) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = name; a.click();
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

  function traceRings(ctx, rings, fr, ox, oy, close = true) {
    ctx.beginPath();
    for (const ring of rings) {
      ring.forEach(([lo, la], i) => { const [px, py] = fr.xy(la, lo); i ? ctx.lineTo(ox + px, oy + py) : ctx.moveTo(ox + px, oy + py); });
      if (close) ctx.closePath();
    }
  }
  /* límites provinciales con halo claro debajo: se ven sobre cualquier fondo (España: las líneas de
     toda España; Aragón: el contorno de sus tres provincias) */
  function provLines(ctx, prov, fr, ox, oy) {
    const lines = prov ? prov.features[0].geometry.coordinates
      : (PROV?.features || []).flatMap(f => f.geometry.coordinates.map(poly => poly[0]));
    if (!lines.length) return;
    ctx.save(); ctx.beginPath(); ctx.rect(ox, oy, fr.w, fr.h); ctx.clip();
    traceRings(ctx, lines, fr, ox, oy, !prov);
    ctx.lineJoin = "round";
    ctx.strokeStyle = "rgba(255,255,255,0.7)"; ctx.lineWidth = 3.2; ctx.stroke();
    ctx.strokeStyle = "rgba(20,20,20,0.75)"; ctx.lineWidth = 1.2; ctx.stroke();
    ctx.restore();
  }
  /* tramos de color de la leyenda que aparecen entre vmin y vmax */
  function legendCells(scKey, vmin, vmax, prec) {
    const sc = SCALES[scKey], asc = sc.stops.slice().reverse(), cells = [];
    if (!Number.isFinite(vmin)) return cells;
    if (vmin < asc[0][0] && !(sc.zero && prec)) cells.push([null, sc.below]);
    asc.forEach(([t, col], i) => { const nxt = asc[i + 1]?.[0] ?? Infinity; if (t <= vmax && nxt > vmin) cells.push([t, col]); });
    return cells;
  }

  /* poblaciones principales de Aragón: siempre en la imagen, con su estación oficial de AEMET
     (la primera de la lista que tenga dato) */
  const TOWNS = {
    ar: [["Zaragoza-Aeropuerto", ["9434"]], ["Huesca", ["9901X", "9898"]], ["Teruel", ["8368U", "8368V"]],
         ["Calatayud", ["9394X"]], ["Barbastro", ["9866C", "9866E"]],
         ["Ejea de los Caballeros", ["9321Y", "9321X", "9321B"]], ["Alcañiz", ["9573X", "9572"]], ["Fraga", ["9924X", "9924B"]],
         ["Jaca", ["9201X", "9201K"]], ["Tarazona", ["9299X", "9299C"]]],
  };
  // zonas donde no se pone ninguna estación (Monzón se solapa con Barbastro): [lat, lon, radio en km]
  const SKIP = { ar: [[41.91, 0.19, 7]] };

  /* provincia de una estación de Aragón (las del CSV la traen; el resto, por el polígono) */
  const PROVS = { Huesca: "H", Zaragoza: "Z", Teruel: "T" };
  function provOf(s) {
    if (s.prov) return s.prov;
    if (s._pv !== undefined) return s._pv;
    s._pv = "";
    for (const f of PROV?.features || []) {
      for (const poly of f.geometry.coordinates) {
        const ring = poly[0];
        let inside = false;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const [xi, yi] = ring[i], [xj, yj] = ring[j];
          if ((yi > s.lat) !== (yj > s.lat) && s.lon < (xj - xi) * (s.lat - yi) / (yj - yi) + xi) inside = !inside;
        }
        if (inside) return (s._pv = PROVS[f.properties.name] || "");
      }
    }
    return s._pv;
  }
  const median = a => { const b = a.slice().sort((x, y) => x - y); return b.length ? b[b.length >> 1] : 0; };
  /* población sin dato oficial: mediana de las estaciones de la misma localidad (mismo municipio y a
     menos de TOWN_KM de la oficial, para no mezclar pedanías lejanas); null si no hay ninguna */
  const TOWN_KM = 6, STAR_NOTE = "* sin dato oficial: mediana de las estaciones de la localidad";
  function townMedian(pts, s) {
    if (!s?.mun) return null;
    const v = pts.filter(p => p.s.mun === s.mun && Number.isFinite(p.v) && !SOURCES[p.s.src]?.hidden
      && Math.hypot((p.lat - s.lat) * 111, (p.lon - s.lon) * 83) <= TOWN_KM).map(p => p.v);
    if (!v.length) return null;
    const b = v.sort((x, y) => x - y), m = b.length >> 1;
    return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2;
  }

  /* estaciones de la imagen: las poblaciones principales y después los valores destacados de este
     momento: en cada provincia (en España, en cada zona de 1,5°) la más alta ▲ y, salvo en lluvia y
     viento, la más baja ▼; se ponen primero las más alejadas de lo normal (la mediana), hasta «extra»,
     sin solaparse (si la extrema queda encima de otra etiqueta, la siguiente de su provincia) */
  function pickStations(pts, xy, minPx, { towns = [], skip = [], key, extra, both }) {
    const away = p => !skip.some(([la, lo, r]) => Math.hypot((p.lat - la) * 111, (p.lon - lo) * 83) < r);
    const good = pts.filter(p => away(p) && !SOURCES[p.s.src]?.hidden && Number.isFinite(p.v)).map(p => ({ ...p, xy: xy(p.lat, p.lon) }));
    if (!good.length) return [];
    const chosen = [];
    const byId = new Map(pts.filter(p => Number.isFinite(p.v)).map(p => [p.s.id, p]));
    for (const [town, ids] of towns) {
      const p = ids.map(id => byId.get(id)).find(Boolean);
      if (p) { chosen.push({ ...p, xy: xy(p.lat, p.lon), label: town }); continue; }
      const s = ids.map(id => BYID.get(id)).find(Boolean);   // sin dato oficial hoy (p. ej. huecos en la serie)
      if (!s) continue;
      const m = townMedian(pts, s);   // la mediana de la localidad, con asterisco; si no hay, solo el nombre
      chosen.push({ s, lat: s.lat, lon: s.lon, v: m, star: m != null, xy: xy(s.lat, s.lon), label: town });
    }
    const far = q => chosen.reduce((m, c) => Math.min(m, Math.hypot(q.xy[0] - c.xy[0], q.xy[1] - c.xy[1])), Infinity);
    const groups = new Map();
    for (const p of good) {
      const g = key === "ar" ? provOf(p.s) : Math.floor(p.lat / 1.5) + ":" + Math.floor(p.lon / 1.5);
      if (g === "") continue;
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(p);
    }
    const cands = [];
    for (const arr of groups.values()) {
      arr.sort((a, b) => b.v - a.v);
      cands.push({ list: arr.slice(0, 8), mark: "▲" });
      if (both) cands.push({ list: arr.slice(-8).reverse(), mark: "▼" });
    }
    const med = median(good.map(p => p.v));
    cands.sort((a, b) => Math.abs(b.list[0].v - med) - Math.abs(a.list[0].v - med));
    let n = 0;
    for (const c of cands) {
      if (n >= extra) break;
      for (const q of c.list) {
        const same = chosen.find(x => x.s.id === q.s.id);
        if (same) { if (!same.mark) { same.mark = c.mark; n++; } break; }   // la extrema es una de las poblaciones
        if (far(q) > minPx * 0.6) { chosen.push({ ...q, mark: c.mark }); n++; break; }
      }
    }
    return chosen;
  }

  /* tabla de la variable del mapa: los valores más altos y (salvo lluvia y viento) los más bajos
     de las estaciones que entran en la interpolación (las ocultas a mano ya no están) */
  function tableData() {
    const { parts, def } = INTERP, both = !/^prec|wind/.test(def.scale), n = both ? 10 : 18;
    const seen = new Set(), pts = [];
    for (const part of parts) for (const p of part.pts) {
      if (SOURCES[p.s.src]?.hidden || !BYID.has(p.s.id) || !Number.isFinite(p.v) || seen.has(p.s.id)) continue;
      seen.add(p.s.id); pts.push(p);
    }
    const uniq = arr => arr.filter((p, i, a) => a.findIndex(t => (t.s.base ?? t.s.name).toLowerCase() === (p.s.base ?? p.s.name).toLowerCase()) === i);   // la misma estación en dos redes
    const out = [{ title: both ? "▲ Más altas" : "▲ Valores más altos", rows: uniq(pts.slice().sort((a, b) => b.v - a.v)).slice(0, n) }];
    if (both) out.push({ title: "▼ Más bajas", rows: uniq(pts.slice().sort((a, b) => a.v - b.v)).slice(0, n) });
    return out.filter(x => x.rows.length);
  }

  async function image() {
    if (!INTERP) throw new Error("sin krigeado");
    await document.fonts?.ready;
    const { parts, es, def } = INTERP;
    const prov = es ? await loadProvEs().catch(() => null) : null;
    const table = withTable ? tableData() : [];
    const TW = table.length ? 580 : 0, MW = es ? 1504 : 984, P = 48, W = MW + 2 * P + (TW ? TW + 40 : 0);
    const main = frame(BOX[es ? "es" : "ar"], MW);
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
    text(when(), P, P + 108, F(600, 26), c("--muted"), "left", W - 2 * P);
    const m0 = parts[0].mod;
    text(`Interpolación por krigeado de ${INTERP.n} puntos${m0.trend ? ` · con la altitud (${m0.note})` : ""}`, P, P + 142, F(500, 22), c("--muted"), "left", W - 2 * P);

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
        text("Canarias", ox, oy + 14, F(700, 17), c("--muted"));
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
      provLines(x, prov, fr, ox, oy);   // límites provinciales
      if (es && part.key === "pen" && RINGS) { trace(x, RINGS, fr, ox, oy); x.strokeStyle = "rgba(20,20,20,0.85)"; x.lineWidth = 1.8; x.stroke(); }
      trace(x, part.rings, fr, ox, oy); x.strokeStyle = "rgba(20,20,20,0.85)"; x.lineWidth = es ? 1.3 : 2; x.stroke();
      placed.push({ part, fr, ox, oy, mask });
    }

    // estaciones representativas
    let starred = false;
    if (withStations) {
      const boxes = [];   // rectángulos ya ocupados por etiquetas
      for (const { part, fr, ox, oy, mask } of placed) {
        const extra = part.key === "ic" ? 3 : es ? 22 : 6, minPx = part.key === "ic" ? 90 : es ? 120 : 110;
        const both = !/^prec|wind/.test(def.scale);
        // solo estaciones que caen dentro del contorno pintado (alguna trae mal las coordenadas)
        const onMap = p => { const [px, py] = fr.xy(p.lat, p.lon), i = Math.round(py) * fr.w + Math.round(px);
          return px >= 0 && py >= 0 && px < fr.w && py < fr.h && mask[i * 4 + 3] > 0; };
        for (const p of pickStations(part.pts.filter(onMap), fr.xy, minPx, { towns: TOWNS[part.key], skip: SKIP[part.key], key: part.key, extra, both })) {
          const X = ox + p.xy[0], Y = oy + p.xy[1];
          if (p.v == null) {   // población sin dato: punto y nombre
            if (p.xy[0] < 0 || p.xy[1] < 0 || p.xy[0] > fr.w || p.xy[1] > fr.h) continue;
            x.font = F(700, 17); const nw = x.measureText(p.label).width + 6;
            boxes.push([X - nw / 2, Y + 10, nw, 20], [X - 6, Y - 6, 12, 12]);
            x.beginPath(); x.arc(X, Y, 4.5, 0, 2 * Math.PI); x.fillStyle = "#111"; x.fill(); x.strokeStyle = "#fff"; x.lineWidth = 1.5; x.stroke();
            x.lineWidth = 4; x.strokeStyle = "rgba(255,255,255,0.9)"; x.textAlign = "center";
            x.strokeText(p.label, X, Y + 25); text(p.label, X, Y + 25, F(700, 17), "#111", "center");
            continue;
          }
          const col = colorFor(def.scale, p.v), val = fmt(p.v, def.dec) + (p.star ? "*" : "");
          if (p.star) starred = true;
          x.font = F(800, 22); const tw = x.measureText(val).width + 18;
          x.font = F(700, 17);
          // localidades fijas: su nombre; el resto, el de la estación (recortado si es muy largo)
          let name = (p.mark ? p.mark + " " : "") + (p.label || placeName(p.s));
          while (x.measureText(name).width > 250 && name.length > 4) name = name.slice(0, -2) + "…";
          const nw = x.measureText(name).width + 6;
          // colocación: valor encima y nombre debajo; si choca con otra etiqueta, valor debajo o a un lado
          const lay = [[0, -41, 0, 25], [0, 10, 0, 59], [tw / 2 + 8, -15, nw / 2 + 8, 35], [-tw / 2 - 8, -15, -nw / 2 - 8, 35]].map(([vx, vy, tx, ty]) => ({
            vx, vy, tx, ty, r: [[X + vx - tw / 2, Y + vy, tw, 30], [X + tx - nw / 2, Y + ty - 15, nw, 20]] }));
          const hit = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
          const inCanvas = a => a[0] >= 4 && a[0] + a[2] <= W - 4;
          const L = lay.find(l => l.r.every(inCanvas) && !l.r.some(a => boxes.some(b => hit(a, b)))) || lay.find(l => l.r.every(inCanvas)) || lay[0];
          boxes.push(...L.r, [X - 6, Y - 6, 12, 12]);
          x.beginPath(); x.arc(X, Y, 4.5, 0, 2 * Math.PI); x.fillStyle = "#111"; x.fill(); x.strokeStyle = "#fff"; x.lineWidth = 1.5; x.stroke();
          x.beginPath(); x.roundRect(X + L.vx - tw / 2, Y + L.vy, tw, 30, 9); x.fillStyle = col; x.fill(); x.strokeStyle = "rgba(0,0,0,0.55)"; x.lineWidth = 1.2; x.stroke();
          text(val, X + L.vx, Y + L.vy + 23, F(800, 22), inkFor(col), "center");
          x.font = F(700, 17); x.lineWidth = 4; x.strokeStyle = "rgba(255,255,255,0.9)"; x.textAlign = "center";
          x.strokeText(name, X + L.tx, Y + L.ty); text(name, X + L.tx, Y + L.ty, F(700, 17), "#111", "center");
        }
      }
    }

    // tabla de la variable del mapa, a la derecha
    if (table.length) {
      const TX = MX + MW + 40, nrows = table.reduce((a, t) => a + t.rows.length, 0);
      const rowH = Math.min(40, (main.h - 80 - table.length * 46) / nrows);
      const TH = Math.min(main.h, 84 + table.length * 40 + nrows * rowH + 24);   // el recuadro, del alto de lo que lleva
      x.save(); x.beginPath(); x.roundRect(TX, MY, TW, TH, 14); x.fillStyle = c("--card"); x.fill();
      x.strokeStyle = c("--border"); x.lineWidth = 1.5; x.stroke(); x.restore();
      text(def.label, TX + 22, MY + 40, F(800, 26), c("--fg"), "left", TW - 44);
      text(`${es ? "España" : "Aragón"} · ${def.unit}`, TX + 22, MY + 68, F(600, 18), c("--muted"), "left", TW - 44);
      let y = MY + 84;
      for (const t of table) {
        y += 32;
        text(t.title, TX + 22, y, F(700, 20), c("--accent"), "left", TW - 44);
        y += 8;
        t.rows.forEach((p, i) => {
          const yy = y + i * rowH + rowH * 0.7, v = fmt(p.v, def.dec), col = colorFor(def.scale, p.v);
          text(String(i + 1), TX + 22, yy, F(600, 18), c("--muted"));
          x.font = F(800, 20); const vw = x.measureText(v).width + 18;
          text(p.s.name, TX + 52, yy, F(i ? 600 : 700, 20), c("--fg"), "left", TW - 50 - 22 - vw - 80);
          text(p.s.alt != null ? `${p.s.alt} m` : "", TX + TW - 22 - vw - 10, yy, F(500, 16), c("--muted"), "right");
          x.beginPath(); x.roundRect(TX + TW - 22 - vw, yy - rowH * 0.6, vw, Math.min(31, rowH * 0.82), 7); x.fillStyle = col; x.fill();
          x.strokeStyle = "rgba(0,0,0,0.35)"; x.lineWidth = 1; x.stroke();
          text(v, TX + TW - 22 - vw / 2, yy, F(800, 20), inkFor(col), "center");
        });
        y += t.rows.length * rowH;
      }
    }

    // leyenda: solo los tramos de color que aparecen en el mapa
    const LY = MY + main.h + 34, cells = legendCells(legendScale(def), vmin, vmax, def.scale.startsWith("prec"));
    text(`${def.label} (${def.unit})`, P, LY, F(700, 22), c("--fg"));
    if (cells.length) {
      const cw = Math.min(90, (W - 2 * P) / cells.length), by = LY + 16, every = Math.ceil(cells.length / (es ? 18 : 12));
      cells.forEach(([t, col], i) => {
        x.fillStyle = col; x.fillRect(P + i * cw, by, cw, 30);
        if (t != null && i % every === 0) text(String(t).replace(".", ","), P + i * cw, by + 57, F(600, 19), c("--muted"), i ? "center" : "left");
      });
      x.strokeStyle = c("--border"); x.lineWidth = 1; x.strokeRect(P, by, cw * cells.length, 30);
    }

    // pie
    if (withStations) text(/^prec|wind/.test(def.scale) ? `▲ la más alta de cada ${es ? "zona" : "provincia"} en este momento`
      : `▲ ▼ más alta y más baja de cada ${es ? "zona" : "provincia"} en este momento`, W - P, LY, F(600, 19), c("--muted"), "right");
    if (starred) text(STAR_NOTE, W - P, LY + 26, F(600, 19), c("--muted"), "right");
    text(`Interpolación orientativa entre estaciones · datos de AEMET, SAIH Ebro, SIAR y redes de aficionados${es ? " · SAIH Segura (CC BY-SA 4.0) · límites: IGN" : ""}`,
      P, H - P - 28, F(500, 19), c("--muted"), "left", W - 2 * P);
    text("ccalvosa.github.io/AragonWX", P, H - P + 2, F(700, 26), c("--accent"));
    return new Promise(res => cv.toBlob(res, "image/png"));
  }

  /* ---------- mapas sin interpolación y comparativa (los dos mapas lado a lado) ----------
     panel() pinta lo que se ve en ESTA ventana, sea cual sea el mapa (satélite, interpolación, AROME,
     radar, rayos, avisos y, sin interpolación, las estaciones como puntos de color), en el marco fr y
     recortado a la zona; la ventana principal lo pide también al segundo mapa (mismo origen) y compone. */
  const PEN_BOX = [[35.9, -9.4], [43.9, 4.4]];
  const RM = 6378137, mx = lon => lon * Math.PI / 180 * RM, my = lat => Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360)) * RM;
  // nombre de la estación sin «(RED, 1234 m)»; las localidades fijas llevan su propio nombre (label)
  const placeName = s => String(s.base ?? s.name).replace(/\s*\((?:[^()]*)\)\s*$/, "");
  function wmsImage(layers, fmt, time, box, fr) {
    const [[S0, W0], [N0, E0]] = box;
    const q = new URLSearchParams({ service: "WMS", request: "GetMap", version: "1.3.0", layers, styles: "", crs: "EPSG:3857",
      bbox: [mx(W0), my(S0), mx(E0), my(N0)].map(v => v.toFixed(0)).join(","), width: fr.w, height: fr.h, format: fmt,
      transparent: fmt === "image/png" ? "true" : "false", ...(time ? { time } : {}) });
    return new Promise(res => { const im = new Image(); im.crossOrigin = "anonymous"; im.onload = () => res(im); im.onerror = () => res(null); im.src = `${EUM_WMS}?${q}`; });
  }
  async function panel(es, fr, box) {
    if (es) await loadSpain();
    const rings = es ? ES_RINGS.pen : RINGS, def = currentDef();
    const maskOf = rs => {
      const c = document.createElement("canvas"); c.width = fr.w; c.height = fr.h;
      const m = c.getContext("2d"); traceRings(m, rs, fr, 0, 0); m.fillStyle = "#000"; m.fill();
      return m.getImageData(0, 0, fr.w, fr.h).data;
    };
    const mask = maskOf(rings), o = { w: fr.w, h: fr.h, lonAt: fr.lonAt, latAt: fr.latAt, mask };
    const cv = document.createElement("canvas");
    cv.width = fr.w; cv.height = fr.h;
    const x = cv.getContext("2d"), notes = [];
    let top = null;   // la capa de arriba con escala: da el título y la leyenda
    let imgTop = null;   // sin variable: la imagen que se ve (satélite o rayos) con su hora
    const imgWhen = t => {
      const d = t ? new Date(t) : new Date();
      return Number.isFinite(+d) ? d.toLocaleString("es-ES", { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }).replace(/^./, m => m.toUpperCase()) : when();
    };
    // satélite (EUMETSAT, la imagen de la hora que se ve)
    if (S.layers.sat && typeof satLayer !== "undefined" && satLayer) {
      const im = await wmsImage(SAT_LAYERS[S.sat], "image/jpeg", satLayer.wmsParams?.time, box, fr);
      if (im) {
        x.globalAlpha = 0.9; x.drawImage(im, 0, 0); x.globalAlpha = 1; notes.push("Satélite EUMETSAT");
        imgTop = { label: `Satélite · ${(typeof SATNAME !== "undefined" && SATNAME[S.sat]) || "EUMETSAT"}`, when: `${imgWhen(satLayer.wmsParams?.time)} · imagen`, note: "" };
      }
    }
    // interpolación
    if (S.layers.interp && INTERP) {
      const part = INTERP.parts.find(p => p.key !== "ic");
      const f = Interp.paint(part.mod, { ...o, mask: INTERP.es ? mask : maskOf(RINGS) });
      x.globalAlpha = 0.9; x.drawImage(f.canvas, 0, 0); x.globalAlpha = 1;
      const m0 = part.mod;
      top = { label: INTERP.def.label, unit: INTERP.def.unit, scale: INTERP.def.scale, dec: INTERP.def.dec, lscale: legendScale(INTERP.def),
              vmin: f.vmin, vmax: f.vmax, when: when(), interp: true,
              note: `Interpolación por krigeado de ${INTERP.n} estaciones${m0.trend ? ` · con la altitud (${m0.note})` : ""}` };
    }
    // AROME
    if (typeof Arome !== "undefined" && Arome.active()) {
      const inf = Arome.info(), f = inf && Arome.paint(o);
      if (f) { x.drawImage(f.canvas, 0, 0); top = { ...inf, ...f, lscale: legendScale(inf), arome: true }; }
    }
    // AROME-Aragón (modo edición): la capa que se ve, con su escala
    if (typeof Mos !== "undefined" && Mos.active()) {
      const inf = Mos.info(), f = inf && Mos.paint(o);
      if (f) { x.globalAlpha = f.opacity; x.drawImage(f.canvas, 0, 0); x.globalAlpha = 1; top = { ...inf, ...f, lscale: inf.scale, mos: true }; }
      else if (inf) {   // error sin interpolar: solo las estaciones (su rango)
        const es_ = Mos.dots().length ? Mos.errRange() : [-5, 5];
        top = { ...inf, lscale: inf.scale, vmin: es_[0], vmax: es_[1], mos: true };
      }
    }
    // radar
    if (S.layers.radar && typeof Radar !== "undefined") {
      const f = Radar.paint(o), m = Radar.meta();
      if (f && m) {
        x.globalAlpha = f.opacity; x.drawImage(f.canvas, 0, 0); x.globalAlpha = 1;
        const st = SCALES[m.scale]?.stops || [];
        top = { ...m, lscale: m.scale, vmin: st.length ? st[st.length - 1][0] - 1 : 0, vmax: st.length ? st[0][0] : 1, radar: true };
      }
    }
    // rayos (EUMETSAT MTG)
    if (S.layers.li && typeof liLayer !== "undefined" && liLayer) {
      const im = await wmsImage("mtg_fd:li_afa", "image/png", liLayer.wmsParams?.time, box, fr);
      if (im) {
        x.drawImage(im, 0, 0); notes.push("rayos EUMETSAT MTG");
        if (!imgTop) imgTop = { label: "Rayos (EUMETSAT MTG)", when: `${imgWhen(liLayer.wmsParams?.time)} · imagen`, note: "" };
        else imgTop.label += " y rayos";
      }
    }
    // avisos de AEMET
    const av = typeof Avisos !== "undefined" ? Avisos.shapes() : [];
    for (const z of av) {
      x.beginPath();
      for (const ring of z.rings) ring.forEach(([la, lo], i) => { const [px, py] = fr.xy(la, lo); i ? x.lineTo(px, py) : x.moveTo(px, py); });
      x.closePath();
      x.globalAlpha = z.active ? 0.3 : 0.12; x.fillStyle = z.color; x.fill(); x.globalAlpha = 1;
      x.setLineDash(z.active ? [] : [6, 5]); x.strokeStyle = z.color; x.lineWidth = z.active ? 2.5 : 1.6; x.stroke(); x.setLineDash([]);
    }
    if (av.length) notes.push("avisos de AEMET");
    // todo recortado a la zona
    x.globalCompositeOperation = "destination-in"; traceRings(x, rings, fr, 0, 0); x.fillStyle = "#000"; x.fill();
    x.globalCompositeOperation = "source-over";
    // estaciones: sin interpolación, cada una como punto de color (como en el mapa)
    const inside = (la, lo) => { const [px, py] = fr.xy(la, lo), i = Math.round(py) * fr.w + Math.round(px); return px >= 0 && py >= 0 && px < fr.w && py < fr.h && mask[i * 4 + 3] > 0; };
    const nv = typeof noVar === "function" && noVar();   // «Ninguna variable»: ni estaciones ni su título
    const vis = (!def.hydro && !nv ? visibleStations() : []).filter(([s, v]) => Number.isFinite(v) && inside(s.lat, s.lon));
    const pts = vis.map(([s, v]) => ({ lat: s.lat, lon: s.lon, v, s }));
    let dots = [];
    if (top?.mos) dots = Mos.dots();   // error en las estaciones
    else if (!top?.interp && !top?.arome && !top?.radar) {
      if (def.hydro && typeof hydroLayer !== "undefined" && hydroLayer) {
        hydroLayer.eachLayer(m => {
          const ll = m.getLatLng?.(), html = m.options?.icon?.options?.html || "", col = /background:\s*([^;"]+)/.exec(html)?.[1];
          if (ll && col && inside(ll.lat, ll.lng)) dots.push({ lat: ll.lat, lon: ll.lng, col: col.trim() });
        });
      } else dots = pts.map(p => ({ lat: p.lat, lon: p.lon, col: colorFor(def.scale, p.v) }));
      if (!top && pts.length) {
        const vs = pts.map(p => p.v);
        top = { label: def.label, unit: def.unit, scale: def.scale, dec: def.dec, lscale: legendScale(def), vmin: Math.min(...vs), vmax: Math.max(...vs),
                when: when(), note: `${pts.length} estaciones` };
      }
    }
    if (!top && imgTop && (nv || !pts.length)) top = imgTop;
    if (!top) top = { label: nv ? (av.length ? "Avisos de AEMET" : "Mapa") : def.hydro ? def.label : notes.length ? notes[0].replace(/^./, m => m.toUpperCase()) : def.label, when: when(), note: "" };
    if (notes.length) top.note = [top.note, ...notes].filter(Boolean).join(" · ");
    // valores en las poblaciones principales (y, para los mapas de estaciones, los destacados)
    const town = ids => ids.map(id => BYID.get(id)).find(Boolean);
    const byId = new Map(pts.map(p => [p.s.id, p]));
    let towns = [];
    if (!es && top.scale && !def.hydro) {
      towns = TOWNS.ar.map(([name, ids]) => {
        if (top.arome || top.mos) { const s = town(ids); const v = s && (top.mos ? Mos : Arome).valueAt(s.lat, s.lon); return v != null && { name, lat: s.lat, lon: s.lon, v }; }
        if (top.radar) { const s = town(ids); return s && { name, lat: s.lat, lon: s.lon, v: null }; }
        const p = ids.map(id => byId.get(id) || (INTERP && INTERP.parts[0].pts.find(q => q.s.id === id))).find(q => q && Number.isFinite(q.v));
        if (p) return { name, lat: p.lat, lon: p.lon, v: p.v };
        const s = town(ids);   // sin dato oficial hoy: mediana de la localidad (*) o solo el nombre
        const m = s && townMedian(INTERP ? INTERP.parts[0].pts : pts, s);
        return s && { name, lat: s.lat, lon: s.lon, v: m, star: m != null };
      }).filter(Boolean);
    } else if (!es && !def.hydro) {   // mapas sin valores (satélite, rayos…): solo el nombre, para orientarse
      towns = TOWNS.ar.map(([name, ids]) => { const s = town(ids); return s && { name, lat: s.lat, lon: s.lon, v: null }; }).filter(Boolean);
    }
    const both = !/^prec|wind/.test(top.scale || "");
    const picks = top.scale && !top.arome && !top.mos && !top.radar && !def.hydro
      ? pickStations(pts, fr.xy, 110, { towns: [], skip: SKIP[es ? "" : "ar"] || [], key: es ? "es" : "ar", extra: es ? 18 : 6, both })
          .map(p => ({ name: placeName(p.s), lat: p.lat, lon: p.lon, v: p.v, mark: p.mark }))
      : [];
    return { ...top, canvas: cv, dots, towns, picks };
  }

  /* compone uno o dos paneles (mismo marco) con su título, leyenda y nota */
  async function composeImage(two) {
    await document.fonts?.ready;
    const es = !S.onlyAr, MW = two ? (es ? 1100 : 900) : (es ? 1504 : 984), P = 48, G = 48;
    const box = es ? PEN_BOX : BOX.ar, fr = frame(box, MW);
    const list = [await panel(es, fr, box)];
    if (two) {
      const ex2 = $("#pane2")?.contentWindow?.MapExportApi;
      if (!ex2) throw new Error("sin segundo mapa");
      list.push(await ex2.panel(es, fr, box));
    }
    const [A, B] = list;
    if (two) {   // las mismas poblaciones en los dos; con la misma escala, la misma leyenda
      const names = new Set(A.towns.map(t => t.name).filter(n => B.towns.some(t => t.name === n)));
      for (const d of list) { d.towns = d.towns.filter(t => names.has(t.name)); d.picks = []; }
      if (A.lscale && A.lscale === B.lscale) { const lo = Math.min(A.vmin, B.vmin), hi = Math.max(A.vmax, B.vmax); for (const d of list) { d.vmin = lo; d.vmax = hi; } }
    }
    const prov = es ? await loadProvEs().catch(() => null) : null;
    const headH = two ? 110 : 20, colH = 104, legH = 156, footH = 80;
    const W = list.length * MW + (list.length - 1) * G + 2 * P, H = P + headH + colH + fr.h + legH + footH;
    const cv = document.createElement("canvas");
    cv.width = W; cv.height = H;
    const x = cv.getContext("2d"), c = n => cssVar(n), F = (w, s) => `${w} ${s}px "Plus Jakarta Sans", system-ui, sans-serif`;
    const text = (t, X, Y, font, color, align = "left", maxW) => {
      x.font = font; x.fillStyle = color; x.textAlign = align; x.textBaseline = "alphabetic";
      t = String(t);
      if (maxW) while (x.measureText(t).width > maxW && t.length > 3) t = t.slice(0, -2) + "…";
      x.fillText(t, X, Y);
    };
    x.fillStyle = c("--bg"); x.fillRect(0, 0, W, H);
    const bars = (X, Y) => ["#1c7ed6", "#74c0fc", "#ffd8a8", "#ff8787", "#e03131"].forEach((col, i) => { x.fillStyle = col; x.fillRect(X + i * 11, Y, 12, 56); });
    if (two) {
      bars(P, P);
      text(es ? "ESTACIONES DE ARAGÓN · ESPAÑA" : "ESTACIONES DE ARAGÓN", P + 76, P + 22, F(700, 20), c("--accent"));
      text("Comparativa", P + 76, P + 58, F(800, 40), c("--fg"));
    }
    const label = (t, X, Y, col, ink, mark) => {   // valor encima (si lo hay) y nombre debajo
      x.beginPath(); x.arc(X, Y, 4.5, 0, 2 * Math.PI); x.fillStyle = "#111"; x.fill(); x.strokeStyle = "#fff"; x.lineWidth = 1.5; x.stroke();
      if (t.val != null) {
        const val = (mark ? mark + " " : "") + t.val;
        x.font = F(800, 21); const tw = x.measureText(val).width + 16;
        x.beginPath(); x.roundRect(X - tw / 2, Y - 39, tw, 28, 8); x.fillStyle = col; x.fill(); x.strokeStyle = "rgba(0,0,0,0.55)"; x.lineWidth = 1.2; x.stroke();
        text(val, X, Y - 18, F(800, 21), ink, "center");
      }
      x.font = F(700, 16); x.lineWidth = 4; x.strokeStyle = "rgba(255,255,255,0.9)"; x.textAlign = "center";
      x.strokeText(t.name, X, Y + 22); text(t.name, X, Y + 22, F(700, 16), "#111", "center");
    };
    list.forEach((d, k) => {
      const ox = P + k * (MW + G), ty = P + headH, oy = ty + colH;
      if (!two) bars(ox, ty - 4);
      const tx = two ? ox : ox + 76;
      text(d.label, tx, ty + 34, F(800, 30), c("--fg"), "left", MW - (tx - ox));
      text(d.when || "", tx, ty + 68, F(600, 22), c("--muted"), "left", MW - (tx - ox));
      x.save(); traceRings(x, es ? ES_RINGS.pen : RINGS, fr, ox, oy); x.shadowColor = "rgba(0,0,0,0.25)"; x.shadowBlur = 18; x.fillStyle = c("--card-2"); x.fill(); x.restore();
      x.drawImage(d.canvas, ox, oy);
      x.lineJoin = "round";
      provLines(x, prov, fr, ox, oy);
      if (prov) { traceRings(x, RINGS, fr, ox, oy); x.strokeStyle = "rgba(20,20,20,0.85)"; x.lineWidth = 1.6; x.stroke(); }
      traceRings(x, es ? ES_RINGS.pen : RINGS, fr, ox, oy); x.strokeStyle = "rgba(20,20,20,0.85)"; x.lineWidth = es ? 1.3 : 2; x.stroke();
      // estaciones como puntos de color
      const rad = es ? 2.6 : 3.6;
      for (const p of d.dots) {
        const [px, py] = fr.xy(p.lat, p.lon);
        x.beginPath(); x.arc(ox + px, oy + py, rad, 0, 2 * Math.PI); x.fillStyle = p.col; x.fill();
        x.strokeStyle = "rgba(0,0,0,0.45)"; x.lineWidth = 0.8; x.stroke();
      }
      // rótulos: poblaciones principales y destacados, solo con el municipio
      if (withStations) {
        const placed = [];
        for (const t of [...d.towns, ...d.picks]) {
          const [px, py] = fr.xy(t.lat, t.lon);
          if (placed.some(([a, b]) => Math.hypot(a - px, b - py) < 70)) continue;
          placed.push([px, py]);
          if (t.v == null) { label({ name: t.name, val: null }, ox + px, oy + py); continue; }
          const col = colorFor(d.scale, t.v);
          label({ name: t.name, val: fmt(t.v, d.dec) + (t.star ? "*" : "") }, ox + px, oy + py, col, inkFor(col), t.mark);
        }
      }
      // leyenda: solo sus tramos
      const LY = oy + fr.h + 40, cells = d.lscale ? legendCells(d.lscale, d.vmin, d.vmax, String(d.scale).startsWith("prec")) : [];
      if (d.unit) text(`${d.label.replace(/^(AROME 1,3 km|Radar) · /, "")} (${d.unit})`, ox, LY, F(700, 20), c("--fg"), "left", MW);
      if (d.fase) Radar.faseDraw(x, ox, LY + 14, two ? 1.6 : 2.2, c("--muted"));
      else if (cells.length) {
        const cw = Math.min(70, MW / cells.length), by = LY + 14, every = Math.ceil(cells.length / (two ? 10 : 12));
        cells.forEach(([t, col], i) => {
          x.fillStyle = col; x.fillRect(ox + i * cw, by, cw, 26);
          if (t != null && i % every === 0) text(String(t).replace(".", ","), ox + i * cw, by + 50, F(600, 17), c("--muted"), i ? "center" : "left");
        });
        x.strokeStyle = c("--border"); x.lineWidth = 1; x.strokeRect(ox, by, cw * cells.length, 26);
      }
      if (d.note) text(d.note, ox, LY + 98, F(500, 17), c("--muted"), "left", MW);
      if (d.towns.some(t => t.star)) text(STAR_NOTE, ox, LY + (d.note ? 124 : 98), F(500, 17), c("--muted"), "left", MW);
    });
    text("ccalvosa.github.io/AragonWX", P, H - P + 2, F(700, 26), c("--accent"));
    const blob = await new Promise(res => cv.toBlob(res, "image/png"));
    const day = new Date().toISOString().slice(0, 10), zone = es ? "espana" : "aragon";
    return { blob, name: two ? `comparativa-${zone}-${slug(A.label)}-${slug(B.label)}-${day}.png` : `${zone}-${slug(A.label)}-${day}.png` };
  }

  function openPanels(two) {
    which = two ? "cmp" : "one";
    const es = !S.onlyAr;
    openSide("export", `<div class="eyebrow">${two ? "Exportar comparativa" : "Exportar mapa"}</div>
      <h2 class="st-name">${two ? "Los dos mapas" : esc((typeof Mos !== "undefined" && Mos.info()?.label) || currentDef().label)}</h2>
      ${comparing() ? `<div class="seg seg-sm sum-seg" id="exp-which"><button data-w="one" class="${two ? "" : "on"}">Solo este mapa</button><button data-w="cmp" class="${two ? "on" : ""}">Los dos mapas</button></div>` : ""}
      <p class="st-status">${es ? "España peninsular y Baleares" : "Aragón"} · ${two ? "lo que se ve en cada mapa, recortado a la misma zona" : "lo que se ve en el mapa, recortado"} y con su leyenda, como imagen PNG.</p>
      <div class="seg seg-sm sum-seg" id="exp-seg"><button data-s="0" class="${withStations ? "" : "on"}">Sin rótulos</button><button data-s="1" class="${withStations ? "on" : ""}">${two ? "Poblaciones principales" : "Poblaciones y destacados"}</button></div>
      <div class="side-actions"><button class="btn" id="exp-img">Descargar imagen</button>${navigator.share ? `<button class="btn ghost" id="exp-share">Compartir</button>` : ""}</div>
      <div class="exp-preview" id="exp-preview"><span class="muted small">Generando vista previa…</span></div>`);
    $$("#exp-which button").forEach(b => b.addEventListener("click", () => { which = b.dataset.w; open(); }));
    $$("#exp-seg button").forEach(b => b.addEventListener("click", () => { withStations = b.dataset.s === "1"; openPanels(two); }));
    const p = composeImage(two);
    $("#exp-img").addEventListener("click", () => p.then(r => download(r.blob, r.name)).catch(failCmp));
    $("#exp-share")?.addEventListener("click", () => p.then(r => {
      const f = new File([r.blob], r.name, { type: "image/png" });
      return (navigator.canShare?.({ files: [f] }) ? navigator.share({ files: [f], title: two ? "Comparativa" : currentDef().label }) : Promise.reject()).catch(() => download(r.blob, r.name));
    }).catch(failCmp));
    p.then(r => {
      const el = $("#exp-preview");
      if (!el || S.side !== "export" || which !== (two ? "cmp" : "one")) return;
      previewUrl && URL.revokeObjectURL(previewUrl);
      previewUrl = URL.createObjectURL(r.blob);
      el.innerHTML = `<img src="${previewUrl}" alt="Vista previa">`;
    }).catch(failCmp);
  }
  const failCmp = e => {
    console.warn("exportar", e);
    const msg = e.message === "sin segundo mapa" ? "El segundo mapa todavía no está listo." : "No se pudo generar la imagen.";
    const el = $("#exp-preview"); if (el) el.innerHTML = `<span class="muted small">${msg}</span>`;
    toast(msg);
  };
  const comparing = () => !EMBED && document.body.classList.contains("compare") && !!$("#pane2");

  let previewUrl = null;
  function open() {
    if (comparing() && which === "cmp") return openPanels(true);
    if (!INTERP || !S.layers.interp) return openPanels(false);   // cualquier otro mapa: lo que se ve

    const area = INTERP.es ? (INTERP.parts.some(p => p.key === "ic") ? "España (península, Baleares y Canarias)" : "España peninsular y Baleares") : "Aragón";
    openSide("export", `<div class="eyebrow">Exportar mapa</div>
      <h2 class="st-name">${esc(INTERP.def.label)}</h2>
      ${comparing() ? `<div class="seg seg-sm sum-seg" id="exp-which"><button data-w="one" class="on">Solo este mapa</button><button data-w="cmp">Los dos mapas</button></div>` : ""}
      <p class="st-status">${area} · interpolación con su leyenda, como imagen PNG.</p>
      <div class="seg seg-sm sum-seg" id="exp-seg"><button data-s="0" class="${withStations ? "" : "on"}">Sin estaciones</button><button data-s="1" class="${withStations ? "on" : ""}">Estaciones representativas</button></div>
      <div class="seg seg-sm sum-seg" id="exp-tab"><button data-t="0" class="${withTable ? "" : "on"}">Sin tabla</button><button data-t="1" class="${withTable ? "on" : ""}">Tabla de valores</button></div>
      <div class="side-actions"><button class="btn" id="exp-img">Descargar imagen</button>${navigator.share ? `<button class="btn ghost" id="exp-share">Compartir</button>` : ""}</div>
      <div class="exp-preview" id="exp-preview"><span class="muted small">Generando vista previa…</span></div>
      <p class="st-status">¿Algún valor erróneo? Clic derecho (o ×) en su fila para quitarlo del mapa, de la interpolación y de la imagen (hasta que recargues la página).</p>
      ${tableData().map(t => `<h3 class="block-title">${t.title}</h3><table class="rank-table">${t.rows.map((p, i) => {
        const col = colorFor(INTERP.def.scale, p.v), qc = (p.s.qc || []).length;
        return `<tr data-id="${esc(p.s.id)}"><td class="muted num">${i + 1}</td><td><span class="r-name">${esc(p.s.name)}${qc ? ` <span class="qc-warn" title="El control de calidad automático duda de esta estación">⚠</span>` : ""}</span>
          <span class="r-meta">${SOURCES[p.s.src]?.name || p.s.src}</span></td>
          <td class="num rv"><span class="rv-pill" style="background:${col};color:${inkFor(col)}">${fmt(p.v, INTERP.def.dec)}</span></td>${HIDE_TD}</tr>`;
      }).join("")}</table>`).join("")}`);
    $$("#exp-which button").forEach(b => b.addEventListener("click", () => { which = b.dataset.w; open(); }));
    $$("#exp-seg button").forEach(b => b.addEventListener("click", () => { withStations = b.dataset.s === "1"; open(); }));
    $$("#exp-tab button").forEach(b => b.addEventListener("click", () => { withTable = b.dataset.t === "1"; open(); }));
    $$("#side-body tr[data-id]").forEach(tr => tr.addEventListener("click", () => { const s = BYID.get(tr.dataset.id); if (s) map.flyTo([s.lat, s.lon], 12); }));
    // al ocultar una estación se rehace la interpolación (asíncrona): se espera a que esté para rehacer la imagen
    bindRowHide(() => { const again = (n = 0) => INTERP ? open() : n < 100 && setTimeout(() => again(n + 1), 150); again(); });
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

  return { open, image, panel, compare: () => { which = "cmp"; open(); } };
})();
window.MapExportApi = MapExport;

/* vista previa ampliada: clic en la imagen del panel de exportar -> a pantalla completa, ajustada;
   un clic en ella la pone a tamaño real (con desplazamiento) y otro la vuelve a ajustar;
   × , Esc o clic fuera la cierran */
document.addEventListener("click", e => {
  const im = e.target.closest?.(".exp-preview img");
  if (!im) return;
  const box = document.createElement("div");
  box.className = "lbox";
  box.innerHTML = `<button class="lbox-x" aria-label="Cerrar">×</button><div class="lbox-in"><img src="${im.src}" alt="${im.alt}"></div>
    <div class="lbox-hint">Clic en la imagen: tamaño real · Esc o clic fuera: cerrar</div>`;
  const close = () => { box.remove(); document.removeEventListener("keydown", key); };
  const key = ev => { if (ev.key === "Escape") close(); };
  box.addEventListener("click", ev => {
    if (ev.target.tagName === "IMG") {
      const big = box.classList.toggle("full");
      if (big) {   // a tamaño real, centrado en donde se ha pulsado
        const r = ev.target.getBoundingClientRect(), fx = (ev.clientX - r.left) / r.width, fy = (ev.clientY - r.top) / r.height;
        requestAnimationFrame(() => { const inn = box.querySelector(".lbox-in"), img = ev.target;
          inn.scrollLeft = fx * img.offsetWidth - inn.clientWidth / 2; inn.scrollTop = fy * img.offsetHeight - inn.clientHeight / 2; });
      }
    } else close();
  });
  document.addEventListener("keydown", key);
  document.body.appendChild(box);
});   // la ventana principal se lo pide al segundo mapa (comparar)
