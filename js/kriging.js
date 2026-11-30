/* ==========================================================
   Interpolación por krigeado ordinario (variograma exponencial).
   En temperatura, krigeado con tendencia en altitud: recta (o dos tramos,
   para inversiones) ajustada cada vez a las estaciones, krigeado de los
   residuos y, en cada píxel, la altitud del modelo del terreno.
   en su forma dual: se resuelve un único sistema (n+1)×(n+1) y cada
   punto de la rejilla cuesta O(n). Antes se desagrupan las estaciones
   en celdas de ~8 km (mediana) para que las ciudades con decenas de
   estaciones no dominen y el sistema sea pequeño.
   ========================================================== */

const Interp = (() => {
  const LAT0 = 41.4, KX = 111.32 * Math.cos(LAT0 * Math.PI / 180), KY = 110.57;
  const proj = (lat, lon) => [lon * KX, lat * KY];

  function median(a) {
    const s = a.slice().sort((x, y) => x - y), m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  /* desagrupado: mediana por celda */
  function decluster(points, cell) {
    const cells = new Map();
    for (const p of points) {
      const k = Math.floor(p.lat / cell) + ":" + Math.floor(p.lon / cell);
      if (!cells.has(k)) cells.set(k, []);
      cells.get(k).push(p);
    }
    const out = [];
    for (const arr of cells.values()) {
      const o = { lat: median(arr.map(p => p.lat)), lon: median(arr.map(p => p.lon)), v: median(arr.map(p => p.v)) };
      if (arr[0].z != null) o.z = median(arr.map(p => p.z));
      out.push(o);
    }
    return out;
  }

  /* quita celdas muy distintas de sus vecinas (estaciones mal situadas o averiadas) */
  function despike(pts, radiusKm, tol) {
    const xy = pts.map(p => proj(p.lat, p.lon));
    return pts.filter((p, i) => {
      const nb = [];
      for (let j = 0; j < pts.length; j++) {
        if (i === j) continue;
        const dx = xy[i][0] - xy[j][0], dy = xy[i][1] - xy[j][1];
        if (dx * dx + dy * dy < radiusKm * radiusKm) nb.push(pts[j].v);
      }
      if (nb.length < 3) return true;
      return Math.abs(p.v - median(nb)) <= tol;
    });
  }

  function solve(A, b) {   // eliminación gaussiana con pivoteo parcial (A se modifica)
    const n = b.length;
    for (let c = 0; c < n; c++) {
      let p = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
      if (Math.abs(A[p][c]) < 1e-12) return null;
      [A[c], A[p]] = [A[p], A[c]]; [b[c], b[p]] = [b[p], b[c]];
      for (let r = c + 1; r < n; r++) {
        const f = A[r][c] / A[c][c];
        if (!f) continue;
        for (let k = c; k < n; k++) A[r][k] -= f * A[c][k];
        b[r] -= f * b[c];
      }
    }
    const x = new Array(n);
    for (let r = n - 1; r >= 0; r--) {
      let s = b[r];
      for (let k = r + 1; k < n; k++) s -= A[r][k] * x[k];
      x[r] = s / A[r][r];
    }
    return x;
  }

  function train(pts, rangeKm, nuggetFrac) {
    const n = pts.length;
    const xy = pts.map(p => proj(p.lat, p.lon));
    const mean = pts.reduce((s, p) => s + p.v, 0) / n;
    let sill = pts.reduce((s, p) => s + (p.v - mean) ** 2, 0) / n;
    if (sill < 1e-6) sill = 1;
    const nug = nuggetFrac * sill;
    const cov = h => (h === 0 ? sill : (sill - nug) * Math.exp(-3 * h / rangeKm));
    const A = [];
    for (let i = 0; i <= n; i++) A.push(new Float64Array(n + 1));
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        A[i][j] = cov(Math.hypot(xy[i][0] - xy[j][0], xy[i][1] - xy[j][1]));
      }
      A[i][n] = 1; A[n][i] = 1;
    }
    A[n][n] = 0;
    const b = pts.map(p => p.v); b.push(0);
    const sol = solve(A.map(r => Array.from(r)), b);
    if (!sol) return null;
    const a = sol.slice(0, n);
    // forma rápida para predecir: coordenadas planas y pesos ya multiplicados por la covarianza
    const X = Float64Array.from(xy, p => p[0]), Y = Float64Array.from(xy, p => p[1]);
    const Wc = Float64Array.from(a, v => v * (sill - nug)), W0 = Float64Array.from(a, v => v * sill);
    return { xy, a, mu: sol[n], cov, X, Y, Wc, W0, k: -3 / rangeKm };
  }

  function predict(m, lat, lon) {
    const x = lon * KX, y = lat * KY, { X, Y, Wc, W0, k } = m, n = X.length;
    let s = m.mu;
    for (let i = 0; i < n; i++) {
      const dx = x - X[i], dy = y - Y[i], d2 = dx * dx + dy * dy;
      s += d2 === 0 ? W0[i] : Wc[i] * Math.exp(k * Math.sqrt(d2));
    }
    return s;
  }


  /* ---------- modelo digital del terreno (assets/dem.png: altitud + 500 en R·256 + G)
     "" = Aragón (paso 0,0025°), "es" = península y Baleares (paso 0,01°) */
  const DEMS = {}, demP = {};
  function loadDEM(zone = "") {
    const f = zone ? "dem_" + zone : "dem";
    return demP[zone] ||= (async () => {
      const meta = await (await fetch(`assets/${f}.json`)).json();
      const blob = await (await fetch(`assets/${f}.png`)).blob();
      const bmp = await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
      const cv = document.createElement("canvas");
      cv.width = bmp.width; cv.height = bmp.height;
      const ctx = cv.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(bmp, 0, 0);
      const px = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
      const z = new Int16Array(meta.cols * meta.rows);
      for (let i = 0; i < z.length; i++) z[i] = px[i * 4] * 256 + px[i * 4 + 1] - meta.offset;
      return (DEMS[zone] = { ...meta, z });
    })().catch(e => { delete demP[zone]; throw e; });
  }
  const demCol = (D, lon) => D ? Math.floor((lon - D.bbox[1]) / D.step) : -1;
  const demRow = (D, lat) => D ? Math.floor((D.bbox[2] - lat) / D.step) : -1;
  function demAt(D, lat, lon) {
    const c = demCol(D, lon), r = demRow(D, lat);
    return c < 0 || r < 0 || c >= D.cols || r >= D.rows ? null : D.z[r * D.cols + c];
  }

  /* ---------- tendencia con la altitud: recta, o dos tramos si hay inversión o cambio de gradiente */
  function lsq(X, y) {
    const k = X[0].length, A = Array.from({ length: k }, () => new Array(k).fill(0)), b = new Array(k).fill(0);
    X.forEach((r, i) => { for (let p = 0; p < k; p++) { b[p] += r[p] * y[i]; for (let q = 0; q < k; q++) A[p][q] += r[p] * r[q]; } });
    return solve(A, b);
  }
  const trendAt = (t, zkm) => t.a + t.b1 * Math.min(zkm, t.zb) + t.b2 * Math.max(zkm - t.zb, 0);
  const clampSlope = b => Math.max(-10, Math.min(12, b));   // °C/km, por si hay pocos datos en altura
  function fitTrend(pts) {
    const zs = pts.map(p => p.z / 1000), y = pts.map(p => p.v);
    const sd = Math.sqrt(zs.reduce((s, z) => s + z * z, 0) / zs.length - (zs.reduce((s, z) => s + z, 0) / zs.length) ** 2);
    if (pts.length < 12 || sd < 0.15) return null;   // poco desnivel entre estaciones: sin tendencia
    const sse = t => pts.reduce((s, p, i) => s + (y[i] - trendAt(t, zs[i])) ** 2, 0);
    const lin = lsq(zs.map(z => [1, z]), y);
    if (!lin) return null;
    let best = { a: lin[0], b1: lin[1], b2: lin[1], zb: 99 };
    const sLin = sse(best);
    let sBest = sLin;
    for (let zb = 0.5; zb <= 1.5001; zb += 0.1) {
      const below = zs.filter(z => z < zb).length;
      if (below < 8 || zs.length - below < 8) continue;
      const c = lsq(zs.map(z => [1, Math.min(z, zb), Math.max(z - zb, 0)]), y);
      if (!c) continue;
      const t = { a: c[0], b1: c[1], b2: c[2], zb }, s = sse(t);
      if (s < sBest) { sBest = s; best = t; }
    }
    if (best.zb < 99 && sBest > 0.85 * sLin) best = { a: lin[0], b1: lin[1], b2: lin[1], zb: 99 };   // dos tramos solo si mejora claro
    best.b1 = clampSlope(best.b1); best.b2 = clampSlope(best.b2);
    best.a = pts.reduce((s, p, i) => s + y[i] - (trendAt(best, zs[i]) - best.a), 0) / pts.length;
    return best;
  }
  function describeTrend(t) {
    const f = b => (b > 0 ? "+" : "−") + Math.abs(b).toFixed(1).replace(".", ",");
    if (t.zb >= 99) return `${f(t.b1)} °C/km`;
    const zb = Math.round(t.zb * 1000);
    return `${f(t.b1)} °C/km hasta ${zb} m · ${f(t.b2)} °C/km por encima`;
  }

  /** Ajusta el modelo a las estaciones. Devuelve {m, n, kind, scale, trend, note} o null si hay pocas.
      Temperatura con terreno cargado: tendencia con la altitud + krigeado de los residuos. */
  /* desagrupado con la celda que haga falta para no pasar de MAXPTS (toda España: ~0,15°) */
  const MAXPTS = 420;   // límite para que el sistema se resuelva en < 1 s
  function thin(pts, cell) {
    let out = decluster(pts, cell);
    while (out.length > MAXPTS * 0.9 && cell < 1) out = decluster(pts, (cell *= 1.2));
    return out;
  }

  function fit(points, opts) {
    const kind = opts.kind || "temp", DEM = opts.dem !== undefined ? opts.dem : DEMS[""];
    let pts = points.filter(p => Number.isFinite(p.v));
    let trend = null;
    if (kind === "temp" && DEM && opts.alt !== false) {
      // altitud del terreno en cada estación (la declarada solo si cae fuera del modelo)
      pts = pts.map(p => ({ ...p, z: demAt(DEM, p.lat, p.lon) ?? p.alt })).filter(p => Number.isFinite(p.z));
      pts = thin(pts, opts.cell || 0.07);
      trend = fitTrend(pts);
      if (trend) {
        // fuera las que quedan muy lejos de la recta (estaciones mal situadas o averiadas) y se reajusta
        const res = pts.map(p => p.v - trendAt(trend, p.z / 1000));
        const mad = median(res.map(r => Math.abs(r - median(res)))) * 1.4826;
        pts = pts.filter((p, i) => Math.abs(res[i]) <= Math.max(3 * mad, 2.5));
        trend = fitTrend(pts) || trend;
        pts = pts.map(p => ({ ...p, v: p.v - trendAt(trend, p.z / 1000) }));
        pts = despike(pts, 25, 4);
      }
    } else {
      pts = thin(pts, opts.cell || 0.07);
    }
    if (!trend) {
      if (kind === "temp") pts = despike(pts, 25, 6);
      else if (kind === "wind") pts = despike(pts, 25, 35);
    }
    if (pts.length < 5) return null;
    if (pts.length > MAXPTS) {
      pts.sort(() => Math.random() - 0.5);
      pts = pts.slice(0, MAXPTS);
    }
    const m = train(pts, opts.rangeKm || (kind === "prec" ? 35 : 60), opts.nugget ?? 0.08);
    return m ? { m, n: pts.length, kind, scale: opts.scale, trend, dem: trend ? DEM : null,
                 note: trend ? describeTrend(trend) : "" } : null;
  }

  /* Capa que evalúa el krigeado sobre la zona visible en cada zoom o desplazamiento:
     rejilla de pantalla de unos 22 000 nodos como máximo (≥ 6 px; el campo es suave),
     interpolación bilineal del valor hasta cada píxel, más la tendencia con la altitud
     del terreno en ese píxel, color por tramos y recorte exacto con el contorno (Aragón o España). */
  const MAXNODES = 22000;
  const Layer = L.Layer.extend({
    initialize(model, rings, opts = {}) {
      this._mod = model; this._rings = rings; this._opacity = opts.opacity ?? 0.62;
      this._unit = opts.unit || ""; this._dec = opts.dec ?? 1;
      // la rejilla solo cubre el contorno (más un margen), no toda la caja de la zona
      this._bbox = ringsBox(rings) || opts.bbox || [[39.84, -2.18], [42.94, 0.78]];
    },
    onAdd(map) {
      this._map = map;
      this._cv = L.DomUtil.create("canvas", "interp-canvas leaflet-zoom-hide");
      this._cv.style.opacity = this._opacity;
      map.getPane("interp").appendChild(this._cv);
      map.on("moveend zoomend resize viewreset", this._draw, this);
      map.on("zoomstart", this._hide, this);
      map.on("mousemove", this._move, this);
      map.on("mouseout", this._out, this);
      this._tip = L.DomUtil.create("div", "arome-tip");
      this._tip.hidden = true;
      document.querySelector(".mapapp").appendChild(this._tip);
      this._draw();
    },
    onRemove(map) {
      map.off("moveend zoomend resize viewreset", this._draw, this);
      map.off("zoomstart", this._hide, this);
      map.off("mousemove", this._move, this);
      map.off("mouseout", this._out, this);
      this._cv.remove();
      this._tip.remove();
    },
    _out() { this._tip.hidden = true; },
    /* valor bajo el ratón: el mismo cálculo que el dibujo (sin la interpolación de la rejilla) */
    _move(e) {
      const tip = this._tip;
      // solo donde hay color pintado (dentro de Aragón y con valor)
      const lp = this._map.containerPointToLayerPoint(e.containerPoint), pos = L.DomUtil.getPosition(this._cv), dpr = this._dpr || 1;
      const x = Math.round((lp.x - pos.x) * dpr), y = Math.round((lp.y - pos.y) * dpr);
      if (this._cv.style.visibility === "hidden" || x < 0 || y < 0 || x >= this._cv.width || y >= this._cv.height
          || !this._cv.getContext("2d").getImageData(x, y, 1, 1).data[3]) { tip.hidden = true; return; }
      const { m, kind, trend, dem: DEM } = this._mod, { lat, lng } = e.latlng;
      let v = predict(m, lat, lng);
      if (kind === "prec" || kind === "wind" || kind === "hum") v = Math.max(0, v);
      let alt = "";
      if (trend && DEM) {
        const z = demAt(DEM, lat, lng);
        if (z == null) { tip.hidden = true; return; }
        v += trendAt(trend, z / 1000);
        alt = ` · ${Math.round(z).toLocaleString("es-ES")} m`;
      }
      tip.textContent = `Krigeado ${fmt(v, this._dec)} ${this._unit}${alt}`;
      tip.style.left = e.containerPoint.x + 14 + "px";
      tip.style.top = e.containerPoint.y - 10 + "px";
      tip.hidden = false;
    },
    _hide() { this._cv.style.visibility = "hidden"; },
    _draw() {
      const map = this._map, cv = this._cv, { m, kind, scale, trend, dem: DEM } = this._mod;
      const size = map.getSize(), pad = 0.15;
      const px = Math.round(size.x * pad), py = Math.round(size.y * pad);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const W = size.x + 2 * px, H = size.y + 2 * py, cw = Math.round(W * dpr), ch = Math.round(H * dpr);
      cv.width = cw; cv.height = ch; cv.style.width = W + "px"; cv.style.height = H + "px";
      this._dpr = dpr;
      L.DomUtil.setPosition(cv, map.containerPointToLayerPoint([-px, -py]));
      // rejilla gruesa (en píxeles de pantalla) sobre la vista ∩ la zona
      const [[S0, W0], [N0, E0]] = this._bbox;
      const p0 = map.latLngToContainerPoint([N0, W0]), p1 = map.latLngToContainerPoint([S0, E0]);
      const gx0 = Math.max(-px, Math.floor(p0.x)), gy0 = Math.max(-py, Math.floor(p0.y));
      const gx1 = Math.min(size.x + px, Math.ceil(p1.x)), gy1 = Math.min(size.y + py, Math.ceil(p1.y));
      const ctx = cv.getContext("2d", { willReadFrequently: true });
      // sin contorno no se pinta nada (un recorte con un trazado vacío no borraría el exterior)
      if (gx1 <= gx0 || gy1 <= gy0 || (this._rings && !this._rings.length)) { cv.style.visibility = "visible"; return; }
      const CELL = Math.max(6, Math.ceil(Math.sqrt((gx1 - gx0) * (gy1 - gy0) / MAXNODES)));
      const nx = Math.ceil((gx1 - gx0) / CELL) + 1, ny = Math.ceil((gy1 - gy0) / CELL) + 1;
      const G = new Float32Array(nx * ny);
      let vmin = Infinity, vmax = -Infinity;
      for (let j = 0; j < ny; j++) {
        const lat = map.containerPointToLatLng([gx0, gy0 + j * CELL]).lat;
        for (let i = 0; i < nx; i++) {
          const lon = map.containerPointToLatLng([gx0 + i * CELL, gy0 + j * CELL]).lng;
          let v = predict(m, lat, lon);
          if (kind === "prec" || kind === "wind" || kind === "hum") v = Math.max(0, v);
          G[j * nx + i] = v;
          if (v < vmin) vmin = v;
          if (v > vmax) vmax = v;
        }
      }
      // con tendencia: el rango de color abarca los residuos más la tendencia entre 0 y 3500 m
      if (trend) {
        const tv = [0, Math.min(trend.zb, 3.5), 3.5].map(z => trendAt(trend, z));
        vmin += Math.min(...tv); vmax += Math.max(...tv);
      }
      // tabla de color por valor (por tramos, como la leyenda)
      const NL = 4096, span = Math.max(vmax - vmin, 1e-6), lut = new Uint8ClampedArray(NL * 4);
      for (let k = 0; k < NL; k++) {
        const v = vmin + span * k / (NL - 1);
        if (kind === "prec" && v < 0.1) continue;
        const h = colorFor(scale, v);
        lut[k * 4] = parseInt(h.slice(1, 3), 16); lut[k * 4 + 1] = parseInt(h.slice(3, 5), 16);
        lut[k * 4 + 2] = parseInt(h.slice(5, 7), 16); lut[k * 4 + 3] = 255;
      }
      const img = ctx.createImageData(cw, ch), out = img.data;
      const X0 = (gx0 + px) * dpr, Y0 = (gy0 + py) * dpr, X1 = (gx1 + px) * dpr, Y1 = (gy1 + py) * dpr, cell = CELL * dpr;
      const xa = Math.max(0, Math.floor(X0)), xb = Math.min(cw, Math.ceil(X1));
      const ya = Math.max(0, Math.floor(Y0)), yb = Math.min(ch, Math.ceil(Y1));
      // índices del terreno por columna y fila de píxeles (la proyección es separable)
      let dcol = null, drow = null;
      if (trend && DEM) {
        dcol = new Int32Array(cw).fill(-1); drow = new Int32Array(ch).fill(-1);
        for (let x = xa; x < xb; x++) {
          const c = demCol(DEM, map.containerPointToLatLng([(x + 0.5) / dpr - px, 0]).lng);
          dcol[x] = c >= 0 && c < DEM.cols ? c : -1;
        }
        for (let y = ya; y < yb; y++) {
          const r = demRow(DEM, map.containerPointToLatLng([0, (y + 0.5) / dpr - py]).lat);
          drow[y] = r >= 0 && r < DEM.rows ? r * DEM.cols : -1;
        }
      }
      const Z = DEM?.z, ta = trend?.a, tb1 = trend?.b1, tb2 = trend?.b2, tzb = trend?.zb * 1000;
      for (let y = ya; y < yb; y++) {
        const fy = (y + 0.5 - Y0) / cell, j0 = Math.min(ny - 2, Math.max(0, Math.floor(fy))), ty = Math.min(1, Math.max(0, fy - j0));
        const rb = drow ? drow[y] : 0;
        if (drow && rb < 0) continue;
        let o = (y * cw + xa) * 4;
        for (let x = xa; x < xb; x++, o += 4) {
          const fx = (x + 0.5 - X0) / cell, i0 = Math.min(nx - 2, Math.max(0, Math.floor(fx))), tx = Math.min(1, Math.max(0, fx - i0));
          const a = G[j0 * nx + i0], b = G[j0 * nx + i0 + 1], c = G[(j0 + 1) * nx + i0], d = G[(j0 + 1) * nx + i0 + 1];
          let v = (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
          if (dcol) {
            const cc = dcol[x];
            if (cc < 0) continue;
            const z = Z[rb + cc];
            v += ta + (z < tzb ? tb1 * z : tb1 * tzb + tb2 * (z - tzb)) * 0.001;
          }
          const k = Math.max(0, Math.min(NL - 1, Math.round((v - vmin) / span * (NL - 1)))) * 4;
          if (!lut[k + 3]) continue;
          out[o] = lut[k]; out[o + 1] = lut[k + 1]; out[o + 2] = lut[k + 2]; out[o + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
      // recorte exacto con el contorno de Aragón (en coordenadas de pantalla)
      if (this._rings) {
        ctx.globalCompositeOperation = "destination-in";
        ctx.beginPath();
        for (const ring of this._rings) {
          ring.forEach(([lo, la], k) => {
            const p = map.latLngToContainerPoint([la, lo]);
            const X = (p.x + px) * dpr, Y = (p.y + py) * dpr;
            k ? ctx.lineTo(X, Y) : ctx.moveTo(X, Y);
          });
          ctx.closePath();
        }
        ctx.fillStyle = "#000";
        ctx.fill();
        ctx.globalCompositeOperation = "source-over";
      }
      cv.style.visibility = "visible";
    },
  });

  /* caja [[S, W], [N, E]] de unos contornos, con un pequeño margen; null si no hay */
  function ringsBox(rings, margin = 0.05) {
    if (!rings?.length) return null;
    let S = 90, W = 180, N = -90, E = -180;
    for (const r of rings) for (const [lo, la] of r) { if (la < S) S = la; if (la > N) N = la; if (lo < W) W = lo; if (lo > E) E = lo; }
    return [[S - margin, W - margin], [N + margin, E + margin]];
  }

  /* Pinta el modelo en un lienzo fuera de pantalla (exportar imagen): rejilla de 6 px con
     interpolación bilineal, tendencia con el terreno en cada píxel y solo donde mask (alfa) > 0.
     o = {w, h, lonAt(x), latAt(y), mask}. Devuelve el lienzo y el rango de valores pintados. */
  function paint(mod, o) {
    const { m, kind, scale, trend, dem: D } = mod, { w, h, mask } = o, CELL = 6;
    const pos = kind === "prec" || kind === "wind" || kind === "hum";
    const nx = Math.ceil(w / CELL) + 2, ny = Math.ceil(h / CELL) + 2, G = new Float32Array(nx * ny);
    for (let j = 0; j < ny; j++) {
      const lat = o.latAt(j * CELL);
      for (let i = 0; i < nx; i++) {
        const v = predict(m, lat, o.lonAt(i * CELL));
        G[j * nx + i] = pos ? Math.max(0, v) : v;
      }
    }
    let dcol = null, drow = null;
    if (trend && D) {
      dcol = Int32Array.from({ length: w }, (_, x) => { const c = demCol(D, o.lonAt(x + 0.5)); return c >= 0 && c < D.cols ? c : -1; });
      drow = Int32Array.from({ length: h }, (_, y) => { const r = demRow(D, o.latAt(y + 0.5)); return r >= 0 && r < D.rows ? r * D.cols : -1; });
    }
    const cv = document.createElement("canvas");
    cv.width = w; cv.height = h;
    const ctx = cv.getContext("2d"), img = ctx.createImageData(w, h), out = img.data, cache = new Map();
    let vmin = Infinity, vmax = -Infinity;
    for (let y = 0; y < h; y++) {
      const fy = (y + 0.5) / CELL, j0 = Math.floor(fy), ty = fy - j0;
      for (let x = 0; x < w; x++) {
        const o4 = (y * w + x) * 4;
        if (mask && !mask[o4 + 3]) continue;
        const fx = (x + 0.5) / CELL, i0 = Math.floor(fx), tx = fx - i0;
        const a = G[j0 * nx + i0], b = G[j0 * nx + i0 + 1], c = G[(j0 + 1) * nx + i0], d = G[(j0 + 1) * nx + i0 + 1];
        let v = (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
        if (dcol) {
          if (dcol[x] < 0 || drow[y] < 0) continue;
          v += trendAt(trend, D.z[drow[y] + dcol[x]] / 1000);
        }
        if (kind === "prec" && v < 0.1) continue;
        if (v < vmin) vmin = v;
        if (v > vmax) vmax = v;
        const k = Math.round(v * 20);
        let col = cache.get(k);
        if (!col) {
          const hx = colorFor(scale, k / 20);
          cache.set(k, (col = [parseInt(hx.slice(1, 3), 16), parseInt(hx.slice(3, 5), 16), parseInt(hx.slice(5, 7), 16)]));
        }
        out[o4] = col[0]; out[o4 + 1] = col[1]; out[o4 + 2] = col[2]; out[o4 + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return { canvas: cv, vmin, vmax };
  }

  return { fit, Layer, loadDEM, paint, ringsBox };
})();
