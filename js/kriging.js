/* ==========================================================
   Interpolación por krigeado ordinario (variograma exponencial).

   Temperatura con modelo del terreno («3D»): las inversiones son locales (nieblas del Ebro,
   charcas de aire frío en los valles), así que no se usa un único perfil vertical para todo:
     1. perfil vertical LOCAL: en cada punto y altitud, regresión lineal ponderada de la
        temperatura con la altitud usando las estaciones cercanas (núcleo gaussiano de Lh km)
        y de altitud parecida (Lz m), con la pendiente atraída hacia −6,5 °C/km cuando hay
        pocos datos; una pasada robusta quita peso a las estaciones que no casan con su entorno;
     2. krigeado de los residuos en 3D: 1 km de desnivel cuenta como KZ km de distancia
        (covarianza separable), para que una estación de ladera no «caliente» el fondo del
        valle de al lado;
     3. todo se precalcula en una rejilla geográfica con niveles de altitud cada DZ m; cada
        píxel interpola en esa rejilla a la altitud del terreno (assets/dem*.png).
   Validación cruzada con el histórico (2025-2026): error medio un 6-10 % menor en las
   mínimas y un 1-3 % en las máximas que el método anterior (una recta global), hasta un
   16 % en días de inversión.

   Resto de variables: krigeado 2D en su forma dual (un sistema (n+1)×(n+1), O(n) por punto),
   con las estaciones desagrupadas en celdas para que las ciudades no dominen.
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

  /* desagrupado con la celda que haga falta para no pasar de MAXPTS (toda España: ~0,15°) */
  const MAXPTS = 420;   // límite para que el sistema se resuelva en < 1 s
  function thin(pts, cell) {
    let out = decluster(pts, cell);
    while (out.length > MAXPTS * 0.9 && cell < 1) out = decluster(pts, (cell *= 1.2));
    return { pts: out, cell };
  }

  /* ---------- temperatura en 3D (ver la cabecera) */
  const LH = 20, LZ = 250, PRIOR = -6.5, RANGE3 = 30, NUG3 = 0.15, KZ = 50, DZ = 150, MAXNODES3 = 12000;

  /* perfil vertical local en (x, y, z): v = a + b·(z_i − z)/1000, ponderado; devuelve a */
  function profileFit(P, x, y, z, Lh, Lz, skip = -1) {
    const { X, Y, Z, V, rw } = P, n = V.length;
    for (let pass = 0; pass < 2; pass++) {
      const h2 = 2 * (Lh * (pass ? 3 : 1)) ** 2, z2 = 2 * (Lz * (pass ? 3 : 1)) ** 2;
      let Sw = 0, Sz = 0, Szz = 0, Sv = 0, Szv = 0;
      for (let i = 0; i < n; i++) {
        if (i === skip || !rw[i]) continue;
        const dx = X[i] - x, dy = Y[i] - y, d2 = dx * dx + dy * dy;
        if (d2 > 9 * h2) continue;
        const e = Z[i] - z, w = rw[i] * Math.exp(-d2 / h2 - e * e / z2);
        const dz = e * 0.001;
        Sw += w; Sz += w * dz; Szz += w * dz * dz; Sv += w * V[i]; Szv += w * dz * V[i];
      }
      if (Sw < 1e-3 && !pass) continue;
      if (Sw <= 0) return null;
      const l = 0.05 * Sw, A = Sz, B = Szz + l, det = Sw * B - A * A;   // pendiente atraída hacia PRIOR
      return Math.abs(det) < 1e-12 ? Sv / Sw : ((Szv + l * PRIOR) * -A + Sv * B) / det;
    }
    return null;
  }

  function fit3D(points, opts, DEM) {
    // altitud del terreno en cada estación (la declarada solo si cae fuera del modelo)
    let pts = points.map(p => ({ ...p, z: demAt(DEM, p.lat, p.lon) ?? p.alt })).filter(p => Number.isFinite(p.z) && Number.isFinite(p.v));
    const th = thin(pts, opts.cell || 0.02);   // fino: no mezcla fondos de valle con laderas
    pts = th.pts;
    if (pts.length < 8) return null;
    const cellKm = th.cell * 111, Lh = Math.max(LH, 2.5 * cellKm), Lz = LZ;
    const P = { X: Float64Array.from(pts, p => p.lon * KX), Y: Float64Array.from(pts, p => p.lat * KY),
                Z: Float64Array.from(pts, p => p.z), V: Float64Array.from(pts, p => p.v), rw: new Float64Array(pts.length).fill(1) };
    // pasada robusta: residuo de cada estación frente a su entorno (sin ella) y pesos bicuadrados
    const n = pts.length, r0 = new Float64Array(n);
    for (let i = 0; i < n; i++) r0[i] = P.V[i] - (profileFit(P, P.X[i], P.Y[i], P.Z[i], Lh, Lz, i) ?? P.V[i]);
    const s = 1.4826 * median(Array.from(r0, Math.abs)) + 0.3;
    for (let i = 0; i < n; i++) { const u = r0[i] / (4.685 * s); P.rw[i] = Math.abs(u) < 1 ? (1 - u * u) ** 2 : 0; }
    // residuos frente al perfil y krigeado 3D de los residuos (fuera los que difieren > 6 °C de sus vecinas)
    let res = pts.map((p, i) => ({ ...p, v: P.V[i] - (profileFit(P, P.X[i], P.Y[i], P.Z[i], Lh, Lz) ?? P.V[i]) }));
    res = despike(res, 15, 6);
    const K = train3(res, Math.max(RANGE3, 1.5 * cellKm));
    if (!K) return null;
    // rejilla geográfica × niveles de altitud sobre el modelo del terreno
    const [S0, W0, N0, E0] = DEM.bbox;
    const step = Math.max(0.04, Math.sqrt((N0 - S0) * (E0 - W0) / MAXNODES3));
    const nx = Math.ceil((E0 - W0) / step) + 1, ny = Math.ceil((N0 - S0) / step) + 1;
    let zmin = Infinity, zmax = -Infinity;
    for (const v of DEM.z) { if (v > -200 && v < zmin) zmin = v; if (v > zmax) zmax = v; }
    const z0 = Math.floor(Math.max(zmin, -100) / DZ) * DZ, nl = Math.ceil((Math.min(zmax, 4000) - z0) / DZ) + 1;
    const T = new Float32Array(nx * ny * nl);
    const lev = Float64Array.from({ length: nl }, (_, l) => z0 + l * DZ);
    // términos verticales precalculados por nivel y estación
    const zw = Array.from(lev, (_, l) => Float64Array.from(P.Z, z => Math.exp(-((z - lev[l]) ** 2) / (2 * Lz * Lz))));
    const zwW = Array.from(lev, (_, l) => Float64Array.from(P.Z, z => Math.exp(-((z - lev[l]) ** 2) / (18 * Lz * Lz))));   // núcleo ×3
    const zdz = Array.from(lev, (_, l) => Float64Array.from(P.Z, z => (z - lev[l]) * 0.001));
    const kzC = Array.from(lev, (_, l) => Float64Array.from(K.Z, z => Math.exp(K.k * KZ * Math.abs(z - lev[l]) * 0.001)));
    const meanV = P.V.reduce((s, v) => s + v, 0) / n;
    const nP = n, nK = K.X.length, wh = new Float64Array(nP), whW = new Float64Array(nP), ch = new Float64Array(nK), h2 = 2 * Lh * Lh;
    let vmin = Infinity, vmax = -Infinity;
    for (let j = 0; j < ny; j++) {
      const lat = N0 - j * step, y = lat * KY;
      for (let i = 0; i < nx; i++) {
        const lon = W0 + i * step, x = lon * KX, o = (j * nx + i) * nl;
        for (let q = 0; q < nP; q++) {
          const dx = P.X[q] - x, dy = P.Y[q] - y, d2 = dx * dx + dy * dy;
          wh[q] = d2 > 9 * h2 ? 0 : P.rw[q] * Math.exp(-d2 / h2);
          whW[q] = d2 > 81 * h2 ? 0 : P.rw[q] * Math.exp(-d2 / (9 * h2));
        }
        for (let q = 0; q < nK; q++) {
          const dx = K.X[q] - x, dy = K.Y[q] - y, d = Math.sqrt(dx * dx + dy * dy);
          ch[q] = d > 4 * K.range ? 0 : K.Wc[q] * Math.exp(K.k * d);
        }
        for (let l = 0; l < nl; l++) {
          // perfil local; si no hay nada parecido cerca, con los núcleos ×3
          let a = null;
          for (const [WH, ZW] of [[wh, zw[l]], [whW, zwW[l]]]) {
            const dl = zdz[l];
            let Sw = 0, Sz = 0, Szz = 0, Sv = 0, Szv = 0;
            for (let q = 0; q < nP; q++) {
              const w0 = WH[q];
              if (!w0) continue;
              const w = w0 * ZW[q], dz = dl[q];
              Sw += w; Sz += w * dz; Szz += w * dz * dz; Sv += w * P.V[q]; Szv += w * dz * P.V[q];
            }
            if (Sw >= 1e-3 || (WH === whW && Sw > 0)) {
              const L2 = 0.05 * Sw, B = Szz + L2, det = Sw * B - Sz * Sz;
              a = Math.abs(det) < 1e-12 ? Sv / Sw : ((Szv + L2 * PRIOR) * -Sz + Sv * B) / det;
              break;
            }
          }
          if (a == null) a = meanV;   // muy lejos de todo (mar): la media
          let r = K.mu;
          const kc = kzC[l];
          for (let q = 0; q < nK; q++) if (ch[q]) r += ch[q] * kc[q];
          const v = a + r;
          T[o + l] = v;
          if (v < vmin) vmin = v;
          if (v > vmax) vmax = v;
        }
      }
    }
    const grid = { N0, W0, step, nx, ny, z0, dz: DZ, nl, T, vmin, vmax };
    return { grid, n: pts.length, kind: "temp", scale: opts.scale, dem: DEM, trend: true,
             note: "perfil vertical local y krigeado 3D (inversiones incluidas)" };
  }

  /* krigeado ordinario de residuos con covarianza separable exp(−3(dh + KZ·dz)/R) */
  function train3(pts, rangeKm) {
    const n = pts.length;
    if (n < 5) return null;
    const X = Float64Array.from(pts, p => p.lon * KX), Y = Float64Array.from(pts, p => p.lat * KY), Z = Float64Array.from(pts, p => p.z);
    const mean = pts.reduce((s, p) => s + p.v, 0) / n;
    let sill = pts.reduce((s, p) => s + (p.v - mean) ** 2, 0) / n;
    if (sill < 1e-6) sill = 1;
    const nug = NUG3 * sill, k = -3 / rangeKm;
    const A = [];
    for (let i = 0; i <= n; i++) A.push(new Array(n + 1).fill(0));
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        A[i][j] = i === j ? sill : (sill - nug) * Math.exp(k * (Math.hypot(X[i] - X[j], Y[i] - Y[j]) + KZ * Math.abs(Z[i] - Z[j]) * 0.001));
      }
      A[i][i] += 1e-9;
      A[i][n] = 1; A[n][i] = 1;
    }
    const sol = solve(A, [...pts.map(p => p.v), 0]);
    if (!sol) return null;
    return { X, Y, Z, k, range: rangeKm, mu: sol[n], Wc: Float64Array.from(sol.slice(0, n), a => a * (sill - nug)) };
  }

  /* valor de un modelo 3D en (lat, lon, z): bilineal en la rejilla y lineal entre niveles */
  function value3(g, lat, lon, z) {
    const fx = (lon - g.W0) / g.step, fy = (g.N0 - lat) / g.step;
    if (fx < 0 || fy < 0 || fx > g.nx - 1 || fy > g.ny - 1) return null;
    const i0 = Math.min(g.nx - 2, Math.floor(fx)), j0 = Math.min(g.ny - 2, Math.floor(fy)), tx = fx - i0, ty = fy - j0;
    const fl = Math.max(0, Math.min(g.nl - 1.0001, (z - g.z0) / g.dz)), l0 = Math.floor(fl), tl = fl - l0, T = g.T, nl = g.nl;
    const at = (i, j) => { const o = (j * g.nx + i) * nl + l0; return T[o] + (T[o + 1] - T[o]) * tl; };
    const a = at(i0, j0), b = at(i0 + 1, j0), c = at(i0, j0 + 1), d = at(i0 + 1, j0 + 1);
    return (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
  }

  /** Ajusta el modelo a las estaciones. Devuelve {m | grid, n, kind, scale, trend, note} o null si hay pocas. */
  function fit(points, opts) {
    const kind = opts.kind || "temp", DEM = opts.dem !== undefined ? opts.dem : DEMS[""];
    let pts = points.filter(p => Number.isFinite(p.v));
    if (kind === "temp" && DEM && opts.alt !== false) {
      const m3 = fit3D(pts, opts, DEM);
      if (m3) return m3;
    }
    pts = thin(pts, opts.cell || 0.07).pts;
    if (kind === "temp") pts = despike(pts, 25, 6);
    else if (kind === "wind") pts = despike(pts, 25, 35);
    if (pts.length < 5) return null;
    if (pts.length > MAXPTS) {
      pts.sort(() => Math.random() - 0.5);
      pts = pts.slice(0, MAXPTS);
    }
    const m = train(pts, opts.rangeKm || (kind === "prec" ? 35 : 60), opts.nugget ?? 0.08);
    return m ? { m, n: pts.length, kind, scale: opts.scale, trend: null, dem: null, note: "" } : null;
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
      const { m, kind, grid, dem: DEM } = this._mod, { lat, lng } = e.latlng;
      let v, alt = "";
      if (grid) {
        const z = demAt(DEM, lat, lng);
        v = z == null ? null : value3(grid, lat, lng, z);
        if (v == null) { tip.hidden = true; return; }
        alt = ` · ${Math.round(z).toLocaleString("es-ES")} m`;
      } else {
        v = predict(m, lat, lng);
        if (kind === "prec" || kind === "wind" || kind === "hum") v = Math.max(0, v);
      }
      tip.textContent = `Krigeado ${fmt(v, this._dec)} ${this._unit}${alt}`;
      tip.style.left = e.containerPoint.x + 14 + "px";
      tip.style.top = e.containerPoint.y - 10 + "px";
      tip.hidden = false;
    },
    _hide() { this._cv.style.visibility = "hidden"; },
    _draw() {
      const map = this._map, cv = this._cv, { m, kind, scale } = this._mod;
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
      if (this._mod.grid) { this._draw3(ctx, cw, ch, dpr, px, py, gx0, gy0, gx1, gy1); this._clip(ctx, dpr, px, py); cv.style.visibility = "visible"; return; }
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
      for (let y = ya; y < yb; y++) {
        const fy = (y + 0.5 - Y0) / cell, j0 = Math.min(ny - 2, Math.max(0, Math.floor(fy))), ty = Math.min(1, Math.max(0, fy - j0));
        let o = (y * cw + xa) * 4;
        for (let x = xa; x < xb; x++, o += 4) {
          const fx = (x + 0.5 - X0) / cell, i0 = Math.min(nx - 2, Math.max(0, Math.floor(fx))), tx = Math.min(1, Math.max(0, fx - i0));
          const a = G[j0 * nx + i0], b = G[j0 * nx + i0 + 1], c = G[(j0 + 1) * nx + i0], d = G[(j0 + 1) * nx + i0 + 1];
          const v = (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
          const k = Math.max(0, Math.min(NL - 1, Math.round((v - vmin) / span * (NL - 1)))) * 4;
          if (!lut[k + 3]) continue;
          out[o] = lut[k]; out[o + 1] = lut[k + 1]; out[o + 2] = lut[k + 2]; out[o + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
      this._clip(ctx, dpr, px, py);
      cv.style.visibility = "visible";
    },
    /* modelo 3D: en cada píxel, la rejilla a la altitud del terreno (índices separables por fila y columna) */
    _draw3(ctx, cw, ch, dpr, px, py, gx0, gy0, gx1, gy1) {
      const map = this._map, { grid: g, scale, dem: D } = this._mod;
      const NL = 4096, vmin = g.vmin, span = Math.max(g.vmax - g.vmin, 1e-6), lut = new Uint8ClampedArray(NL * 4);
      for (let k = 0; k < NL; k++) {
        const h = colorFor(scale, vmin + span * k / (NL - 1));
        lut[k * 4] = parseInt(h.slice(1, 3), 16); lut[k * 4 + 1] = parseInt(h.slice(3, 5), 16);
        lut[k * 4 + 2] = parseInt(h.slice(5, 7), 16); lut[k * 4 + 3] = 255;
      }
      const xa = Math.max(0, Math.floor((gx0 + px) * dpr)), xb = Math.min(cw, Math.ceil((gx1 + px) * dpr));
      const ya = Math.max(0, Math.floor((gy0 + py) * dpr)), yb = Math.min(ch, Math.ceil((gy1 + py) * dpr));
      const dcol = new Int32Array(cw).fill(-1), gi = new Int32Array(cw).fill(-1), gtx = new Float32Array(cw);
      for (let x = xa; x < xb; x++) {
        const lon = map.containerPointToLatLng([(x + 0.5) / dpr - px, 0]).lng, c = demCol(D, lon), fx = (lon - g.W0) / g.step;
        dcol[x] = c >= 0 && c < D.cols ? c : -1;
        if (fx >= 0 && fx <= g.nx - 1) { gi[x] = Math.min(g.nx - 2, Math.floor(fx)); gtx[x] = fx - gi[x]; }
      }
      const { T, nl, nx, z0, dz } = g, img = ctx.createImageData(cw, ch), out = img.data;
      for (let y = ya; y < yb; y++) {
        const lat = map.containerPointToLatLng([0, (y + 0.5) / dpr - py]).lat, r = demRow(D, lat), fy = (g.N0 - lat) / g.step;
        if (r < 0 || r >= D.rows || fy < 0 || fy > g.ny - 1) continue;
        const rb = r * D.cols, j0 = Math.min(g.ny - 2, Math.floor(fy)), ty = fy - j0, row0 = j0 * nx, row1 = row0 + nx;
        let o = (y * cw + xa) * 4;
        for (let x = xa; x < xb; x++, o += 4) {
          const cc = dcol[x], i0 = gi[x];
          if (cc < 0 || i0 < 0) continue;
          const fl = Math.max(0, Math.min(nl - 1.0001, (D.z[rb + cc] - z0) / dz)), l0 = fl | 0, tl = fl - l0, tx = gtx[x];
          const p00 = (row0 + i0) * nl + l0, p10 = p00 + nl, p01 = (row1 + i0) * nl + l0, p11 = p01 + nl;
          const a = T[p00] + (T[p00 + 1] - T[p00]) * tl, b = T[p10] + (T[p10 + 1] - T[p10]) * tl;
          const c = T[p01] + (T[p01 + 1] - T[p01]) * tl, d = T[p11] + (T[p11 + 1] - T[p11]) * tl;
          const v = (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
          const k = Math.max(0, Math.min(NL - 1, Math.round((v - vmin) / span * (NL - 1)))) * 4;
          out[o] = lut[k]; out[o + 1] = lut[k + 1]; out[o + 2] = lut[k + 2]; out[o + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
    },
    /* recorte exacto con el contorno de Aragón (en coordenadas de pantalla) */
    _clip(ctx, dpr, px, py) {
      const map = this._map;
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
    const { m, kind, scale, grid, dem: D } = mod, { w, h, mask } = o, CELL = 6;
    const pos = kind === "prec" || kind === "wind" || kind === "hum";
    const nx = Math.ceil(w / CELL) + 2, ny = Math.ceil(h / CELL) + 2, G = new Float32Array(nx * ny);
    if (!grid) for (let j = 0; j < ny; j++) {
      const lat = o.latAt(j * CELL);
      for (let i = 0; i < nx; i++) {
        const v = predict(m, lat, o.lonAt(i * CELL));
        G[j * nx + i] = pos ? Math.max(0, v) : v;
      }
    }
    let dcol = null, drow = null;
    if (grid) {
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
        let v;
        if (grid) {
          if (dcol[x] < 0 || drow[y] < 0) continue;
          v = value3(grid, o.latAt(y + 0.5), o.lonAt(x + 0.5), D.z[drow[y] + dcol[x]]);
          if (v == null) continue;
        } else {
          const fx = (x + 0.5) / CELL, i0 = Math.floor(fx), tx = fx - i0;
          const a = G[j0 * nx + i0], b = G[j0 * nx + i0 + 1], c = G[(j0 + 1) * nx + i0], d = G[(j0 + 1) * nx + i0 + 1];
          v = (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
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

  /* valor del modelo en un punto (a la altitud del terreno, si el modelo es 3D) */
  function valueAt(mod, lat, lon) {
    if (mod.grid) { const z = demAt(mod.dem, lat, lon); return z == null ? null : value3(mod.grid, lat, lon, z); }
    return predict(mod.m, lat, lon);
  }

  return { fit, Layer, loadDEM, paint, ringsBox, valueAt };
})();
