/* ==========================================================
   Interpolación por krigeado ordinario (variograma exponencial).

   Temperatura con modelo del terreno («3D»): las inversiones son locales (nieblas del Ebro,
   charcas de aire frío en los valles), así que no se usa un único perfil vertical para todo:
     1. perfil vertical LOCAL: en cada punto y altitud, regresión lineal ponderada de la
        temperatura con la altitud y con la posición topográfica (altitud menos la media del
        terreno a ±3 km: negativa en fondos de valle, donde se estanca el aire frío) usando las
        estaciones cercanas (núcleo gaussiano de Lh km) y de altitud parecida (Lz m), con la
        pendiente atraída hacia −6,5 °C/km y el efecto del relieve hacia 0 cuando hay pocos
        datos; una pasada robusta quita peso a las estaciones que no casan con su entorno.
        Las estaciones se agrupan solo en celdas de ~2 km (las de fuera de la zona, ~6 km);
     2. krigeado de los residuos en 3D: 1 km de desnivel cuenta como KZ km de distancia
        (covarianza separable), para que una estación de ladera no «caliente» el fondo del
        valle de al lado;
     3. todo se precalcula en una rejilla geográfica con niveles de altitud cada DZ m (valor y
        coeficiente del relieve); cada píxel interpola en esa rejilla a la altitud del terreno
        (assets/dem*.png) y suma el efecto de su posición topográfica: las heladas de fondo de
        valle salen aunque el valle mida 1 km de ancho.
     4. corrección local: parte de lo que le falta al modelo en cada estación (el 30 %, como
        mucho ±1 °C) se reparte solo a su alrededor (~1,5 km, ~120 m de desnivel): el mapa se
        acerca a lo que mide cada estación sin que una sola dibuje su propia «isla» de color.
        Una estación más fría que su entorno en un fondo de valle no se trata como averiada.
   Validación cruzada con el histórico (2025-2026): error medio un 6-10 % menor en las
   mínimas y un 1-3 % en las máximas que el método anterior (una recta global), hasta un
   16 % en días de inversión.

   Resto de variables (lluvia, racha, humedad…): krigeado ordinario 2D LOCAL, cada punto con sus
   NB estaciones más cercanas (solo se juntan las que están en el mismo km).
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
    for (let arr of cells.values()) {
      if (arr.some(p => p.off) && arr.some(p => !p.off)) arr = arr.filter(p => p.off);   // en la misma celda, mandan las oficiales
      if (arr.some(p => p.urb) && arr.some(p => !p.urb)) arr = arr.filter(p => !p.urb);   // y las no urbanas a las urbanas
      const o = { off: !!arr[0].off, urb: arr.every(p => p.urb), err: median(arr.map(p => p.err || 0)), lat: median(arr.map(p => p.lat)), lon: median(arr.map(p => p.lon)), v: median(arr.map(p => p.v)) };
      if (arr[0].z != null) o.z = median(arr.map(p => p.z));
      if (arr[0].t != null) o.t = median(arr.map(p => p.t));
      out.push(o);
    }
    return out;
  }

  /* quita celdas muy distintas de sus vecinas (estaciones mal situadas o averiadas) */
  function despike(pts, radiusKm, tol, keepOff = false) {
    const xy = pts.map(p => proj(p.lat, p.lon));
    return pts.filter((p, i) => {
      if (keepOff && p.off) return true;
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

  /* krigeado ordinario LOCAL: cada punto con sus NB estaciones más cercanas (sin agrupar en celdas
     grandes ni descartar estaciones: con miles de pluviómetros, la lluvia de una tormenta de 10 km
     no se diluye). Covarianza exponencial normalizada (1 − nugget)·exp(−3h/R); los pesos del
     krigeado ordinario no dependen de la meseta. */
  const WIND_ERR = 3, WIND_URB_ERR = 15, WIND_URB_W = 0.2;   // urbanas de aficionados (p.urb): ~5 veces menos que una aficionada normal   // varianza del error de una racha de aficionado (en fracciones de la meseta): a igual distancia, una oficial pesa ~4-5 veces más
  const NB = 20, HCELL = 10, RANGE_PREC = 35, NUG_PREC = 0.08;   // vecinas por punto; celda del índice espacial (km)
  /* ---------- viento: anisotropía según la dirección
     El viento cambia despacio a lo largo de su dirección (si sopla del NO a 100 km/h en Zaragoza y en Quinto,
     aguas abajo, a 70, entre medias va bajando poco a poco) y más deprisa en perpendicular. Con las
     direcciones de las estaciones (p.dir: de dónde viene; la de la racha máxima o la del viento medio) se
     hace un campo del eje del flujo en una rejilla de 0,1°: media de ángulos dobles (el eje NO-SE es el
     mismo sople del NO o del SE), ponderada por la velocidad, la distancia (gaussiana de AN_KM) y, las
     oficiales, AN_WOFF veces. Coherencia R (0 si se contradicen, 1 si todas igual) y velocidad media dan la
     razón de anisotropía ra = 1 + (AN_MAX − 1)·R²·min(1, vel/AN_V). En el krigeado la distancia se mide
     a lo largo del eje dividida por √ra y en perpendicular multiplicada por √ra (misma área): menos ojos
     de buey, que se alargan en la dirección del viento. */
  const AN_MAX = 2.5, AN_KM = 35, AN_V = 30, AN_WOFF = 3, AN_STEP = 0.1;
  function dirField(points) {
    const P = points.filter(p => Number.isFinite(p.dir) && Number.isFinite(p.v) && p.v > 0);
    if (P.length < 5) return null;
    let S = Infinity, N = -Infinity, W = Infinity, E = -Infinity;
    for (const p of P) { S = Math.min(S, p.lat); N = Math.max(N, p.lat); W = Math.min(W, p.lon); E = Math.max(E, p.lon); }
    S -= 0.5; N += 0.5; W -= 0.5; E += 0.5;
    const nx = Math.ceil((E - W) / AN_STEP) + 1, ny = Math.ceil((N - S) / AN_STEP) + 1;
    const U = new Float32Array(nx * ny), V = new Float32Array(nx * ny), R = new Float32Array(nx * ny).fill(1);
    const px = P.map(p => p.lon * KX), py = P.map(p => p.lat * KY);
    const c2 = P.map(p => Math.cos(2 * p.dir * Math.PI / 180)), s2 = P.map(p => Math.sin(2 * p.dir * Math.PI / 180));
    const w0 = P.map(p => (p.off ? AN_WOFF : p.urb ? 0.2 : 1)), sp = P.map(p => Math.max(p.v, 5));
    const lim = (3 * AN_KM) ** 2, h2 = 2 * AN_KM * AN_KM;
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const x = (W + i * AN_STEP) * KX, y = (S + j * AN_STEP) * KY;
      let sw = 0, sc = 0, ss = 0, sv = 0;
      for (let k = 0; k < P.length; k++) {
        const d2 = (px[k] - x) ** 2 + (py[k] - y) ** 2;
        if (d2 > lim) continue;
        const w = w0[k] * Math.exp(-d2 / h2);
        sw += w; sc += w * sp[k] * c2[k]; ss += w * sp[k] * s2[k]; sv += w * sp[k];
      }
      const o = j * nx + i;
      if (sw < 0.05 || sv <= 0) continue;   // sin direcciones cerca: isótropo
      const coh = Math.hypot(sc, ss) / sv, vel = sv / sw, ax = Math.atan2(ss, sc) / 2;   // eje (rumbo, rad)
      U[o] = Math.sin(ax); V[o] = Math.cos(ax);   // vector del eje en (este, norte)
      R[o] = 1 + (AN_MAX - 1) * coh * coh * Math.min(1, vel / AN_V);
    }
    return { S, W, nx, ny, U, V, R,
             at(x, y) {   // celda más cercana (en km del krigeado): [ux, uy, √ra]
               const i = Math.round(x / KX / AN_STEP - W / AN_STEP), j = Math.round(y / KY / AN_STEP - S / AN_STEP);
               if (i < 0 || j < 0 || i >= nx || j >= ny) return null;
               const o = j * nx + i;
               return R[o] > 1.01 ? [U[o], V[o], Math.sqrt(R[o])] : null;
             } };
  }
  function train(pts, rangeKm, nuggetFrac, af = null) {
    const n = pts.length;
    if (n < 3) return null;
    const X = Float64Array.from(pts, p => p.lon * KX), Y = Float64Array.from(pts, p => p.lat * KY);
    const V = Float64Array.from(pts, p => p.v), E = Float64Array.from(pts, p => p.err || 0);
    const hash = new Map();
    for (let i = 0; i < n; i++) {
      const k = Math.floor(X[i] / HCELL) + ":" + Math.floor(Y[i] / HCELL);
      if (!hash.has(k)) hash.set(k, []);
      hash.get(k).push(i);
    }
    const nb = Math.min(NB, n), m1 = nb + 1;
    return { X, Y, V, E, hash, n, nb, k: -3 / rangeKm, c1: 1 - nuggetFrac, af,
             A: new Float64Array(m1 * m1), b: new Float64Array(m1), id: new Int32Array(nb), dd: new Float64Array(nb) };
  }

  /* las nb estaciones más cercanas a (x, y), buscando por anillos de celdas del índice */
  function nearest(m, x, y) {
    const cx = Math.floor(x / HCELL), cy = Math.floor(y / HCELL), { id, dd, nb } = m;
    let found = 0;
    for (let r = 0; r < 400; r++) {
      for (let i = cx - r; i <= cx + r; i++) {
        for (let j = cy - r; j <= cy + r; j++) {
          if (r && i !== cx - r && i !== cx + r && j !== cy - r && j !== cy + r) continue;   // solo el borde del anillo
          const L = m.hash.get(i + ":" + j);
          if (!L) continue;
          for (const q of L) {
            const dx = m.X[q] - x, dy = m.Y[q] - y, d = dx * dx + dy * dy;
            if (found < nb) { let p = found++; while (p && dd[p - 1] > d) { dd[p] = dd[p - 1]; id[p] = id[p - 1]; p--; } dd[p] = d; id[p] = q; }
            else if (d < dd[nb - 1]) { let p = nb - 1; while (p && dd[p - 1] > d) { dd[p] = dd[p - 1]; id[p] = id[p - 1]; p--; } dd[p] = d; id[p] = q; }
          }
        }
      }
      // ya no puede haber nada más cerca que la última encontrada
      if (found === nb && dd[nb - 1] <= (r * HCELL) ** 2) break;
    }
    return found;
  }

  function predict(m, lat, lon) {
    const x = lon * KX, y = lat * KY, nf = nearest(m, x, y);
    if (!nf) return null;
    const { A, b, id, X, Y, V, E, k, c1 } = m, N = nf + 1;
    // distancia: euclídea o, con el campo del viento, anisótropa (más larga a través del flujo)
    const an = m.af && m.af.at(x, y);
    const dist = an ? (dx, dy) => Math.hypot((dx * an[0] + dy * an[1]) / an[2], (dy * an[0] - dx * an[1]) * an[2]) : Math.hypot;
    // sistema del krigeado ordinario (N × N, el último es el multiplicador de Lagrange)
    for (let i = 0; i < nf; i++) {
      const qi = id[i];
      for (let j = 0; j < i; j++) {
        const qj = id[j], c = c1 * Math.exp(k * dist(X[qi] - X[qj], Y[qi] - Y[qj]));
        A[i * N + j] = c; A[j * N + i] = c;
      }
      A[i * N + i] = 1 + E[qi]; A[i * N + nf] = 1; A[nf * N + i] = 1;   // E: error de medida propio de la estación (pesa menos)
      b[i] = c1 * Math.exp(k * dist(X[qi] - x, Y[qi] - y));
    }
    A[nf * N + nf] = 0; b[nf] = 1;
    // eliminación gaussiana con pivoteo parcial, en el sitio
    for (let c = 0; c < N; c++) {
      let p = c;
      for (let r = c + 1; r < N; r++) if (Math.abs(A[r * N + c]) > Math.abs(A[p * N + c])) p = r;
      if (Math.abs(A[p * N + c]) < 1e-12) return V[id[0]];
      if (p !== c) {
        for (let q = 0; q < N; q++) { const t = A[c * N + q]; A[c * N + q] = A[p * N + q]; A[p * N + q] = t; }
        const t = b[c]; b[c] = b[p]; b[p] = t;
      }
      for (let r = c + 1; r < N; r++) {
        const f = A[r * N + c] / A[c * N + c];
        if (!f) continue;
        for (let q = c; q < N; q++) A[r * N + q] -= f * A[c * N + q];
        b[r] -= f * b[c];
      }
    }
    let s = 0;
    for (let r = N - 1; r >= 0; r--) {
      let t = b[r];
      for (let q = r + 1; q < N; q++) t -= A[r * N + q] * b[q];
      b[r] = t / A[r * N + r];
      if (r < nf) s += b[r] * V[id[r]];
    }
    return s;
  }


  /* ---------- modelo digital del terreno (assets/dem.png: altitud + 500 en R·256 + G)
     "" = Aragón (paso 0,0025°), "es" = península y Baleares (paso 0,01°; de cerca, teselas a 0,0025°: ver refiner) */
  const DEMS = {}, demP = {};
  function loadDEM(zone = "") {
    const f = zone ? "dem_" + zone : "dem";
    return demP[zone] ||= (async () => {
      const meta = await (await fetch(`assets/${f}.json?v=2`)).json();
      const blob = await (await fetch(`assets/${f}.png?v=2`)).blob();
      const bmp = await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
      const cv = document.createElement("canvas");
      cv.width = bmp.width; cv.height = bmp.height;
      const ctx = cv.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(bmp, 0, 0);
      const px = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
      const z = new Int16Array(meta.cols * meta.rows);
      for (let i = 0; i < z.length; i++) z[i] = px[i * 4] * 256 + px[i * 4 + 1] - meta.offset;
      return (DEMS[zone] = makeDEM(z, meta));
    })().catch(e => { delete demP[zone]; throw e; });
  }
  const makeDEM = (z, meta) => ({ ...meta, z, t: tpiOf(z, meta) });
  /* posición topográfica: altitud menos la media del terreno en un cuadrado de ±TPI_KM (m).
     Negativa en fondos de valle y cubetas (donde se estanca el aire frío), positiva en lomas. */
  const TPI_KM = 3;
  function tpiOf(z, meta, km = TPI_KM) {
    const { cols: W, rows: H, step } = meta, lat = (meta.bbox[0] + meta.bbox[2]) / 2;
    const ry = Math.max(1, Math.round(km / (step * KY))), rx = Math.max(1, Math.round(km / (step * 111.32 * Math.cos(lat * Math.PI / 180))));
    const S = new Float64Array((W + 1) * (H + 1));   // tabla de sumas acumuladas
    for (let r = 0; r < H; r++) {
      let acc = 0;
      for (let c = 0; c < W; c++) { acc += z[r * W + c]; S[(r + 1) * (W + 1) + c + 1] = S[r * (W + 1) + c + 1] + acc; }
    }
    const t = new Int16Array(W * H);
    for (let r = 0; r < H; r++) {
      const r0 = Math.max(0, r - ry), r1 = Math.min(H, r + ry + 1);
      for (let c = 0; c < W; c++) {
        const c0 = Math.max(0, c - rx), c1 = Math.min(W, c + rx + 1);
        const sum = S[r1 * (W + 1) + c1] - S[r0 * (W + 1) + c1] - S[r1 * (W + 1) + c0] + S[r0 * (W + 1) + c0];
        t[r * W + c] = Math.round(z[r * W + c] - sum / ((r1 - r0) * (c1 - c0)));
      }
    }
    return t;
  }
  const demCol = (D, lon) => D ? Math.floor((lon - D.bbox[1]) / D.step) : -1;
  const demRow = (D, lat) => D ? Math.floor((D.bbox[2] - lat) / D.step) : -1;
  function demAt(D, lat, lon) {
    const c = demCol(D, lon), r = demRow(D, lat);
    return c < 0 || r < 0 || c >= D.cols || r >= D.rows ? null : D.z[r * D.cols + c];
  }
  function corrAt(g, D, lat, lon) {
    const c = demCol(D, lon), r = demRow(D, lat);
    return !g.corr || c < 0 || r < 0 || c >= D.cols || r >= D.rows ? 0 : g.corr[r * D.cols + c];
  }
  function tpiAt(D, lat, lon, key = "t") {
    const c = demCol(D, lon), r = demRow(D, lat);
    return c < 0 || r < 0 || c >= D.cols || r >= D.rows ? 0 : D[key][r * D.cols + c];
  }


  /* ---------- temperatura en 3D (ver la cabecera) */
  const LH = 20, LZ = 250, PRIOR = -6.5, RIDGE_Z = 0.05, RIDGE_T = 0.02, RANGE3 = 30, NUG3 = 0.15, KZ = 50, DZ = 150,
        MAXNODES3 = 12000, MAXPTS3 = 1300;

  /* mínimos cuadrados ponderados v = a + b·dz + c·t (dz: desnivel en km respecto al punto, t: posición
     topográfica en km), con b atraída hacia PRIOR y c hacia 0 cuando hay pocos datos. Devuelve [a, c]. */
  function solve3(Sw, Sz, St, Szz, Stt, Szt, Sv, Szv, Stv) {
    const lz = RIDGE_Z * Sw, lt = RIDGE_T * Sw;
    const m00 = Sw, m01 = Sz, m02 = St, m11 = Szz + lz, m12 = Szt, m22 = Stt + lt;
    const r0 = Sv, r1 = Szv + lz * PRIOR, r2 = Stv;
    const c00 = m11 * m22 - m12 * m12, c01 = m02 * m12 - m01 * m22, c02 = m01 * m12 - m02 * m11;
    const det = m00 * c00 + m01 * c01 + m02 * c02;
    if (Math.abs(det) < 1e-12 * Math.max(1, Sw ** 3)) return [Sv / Sw, 0];
    const a = (c00 * r0 + c01 * r1 + c02 * r2) / det;
    const c = (c02 * r0 + (m01 * m02 - m00 * m12) * r1 + (m00 * m11 - m01 * m01) * r2) / det;
    return [a, c];
  }

  /* perfil local en (x, y, z) para posición topográfica t (km); skip: estación que no cuenta */
  function profileFit(P, x, y, z, t, Lh, Lz, skip = -1) {
    const { X, Y, Z, T, V, rw } = P, n = V.length;
    for (let pass = 0; pass < 2; pass++) {
      const h2 = 2 * (Lh * (pass ? 3 : 1)) ** 2, z2 = 2 * (Lz * (pass ? 3 : 1)) ** 2;
      let Sw = 0, Sz = 0, St = 0, Szz = 0, Stt = 0, Szt = 0, Sv = 0, Szv = 0, Stv = 0;
      for (let i = 0; i < n; i++) {
        if (i === skip || !rw[i]) continue;
        const dx = X[i] - x, dy = Y[i] - y, d2 = dx * dx + dy * dy;
        if (d2 > 9 * h2) continue;
        const e = Z[i] - z, w = rw[i] * Math.exp(-d2 / h2 - e * e / z2);
        const dz = e * 0.001, dt = T[i] - t, v = V[i];
        Sw += w; Sz += w * dz; St += w * dt; Szz += w * dz * dz; Stt += w * dt * dt; Szt += w * dz * dt;
        Sv += w * v; Szv += w * dz * v; Stv += w * dt * v;
      }
      if (Sw < 1e-3 && !pass) continue;
      if (Sw <= 0) return null;
      return solve3(Sw, Sz, St, Szz, Stt, Szt, Sv, Szv, Stv)[0];
    }
    return null;
  }

  function fit3D(points, opts, DEM) {
    // altitud y posición topográfica del terreno en cada estación (la altitud declarada solo si cae fuera del modelo)
    let pts = points.map(p => ({ ...p, z: demAt(DEM, p.lat, p.lon) ?? p.alt, t: tpiAt(DEM, p.lat, p.lon) * 0.001 }))
      .filter(p => Number.isFinite(p.z) && Number.isFinite(p.v));
    // desagrupado fino (≈2 km) para no mezclar fondos de valle con laderas dentro de la zona pintada
    // (opts.box, con 0,15° de margen); fuera, solo sirven de borde y van en celdas 3 veces mayores.
    // Con muchísimas estaciones (toda España) se agranda todo lo necesario.
    const box = opts.box, inBox = p => !box || (p.lat > box[0][0] - 0.15 && p.lat < box[1][0] + 0.15 && p.lon > box[0][1] - 0.15 && p.lon < box[1][1] + 0.15);
    const pin = pts.filter(inBox), pout = pts.filter(p => !inBox(p));
    let cell = opts.cell || 0.02;
    const th = { cell };
    for (;;) {
      pts = decluster(pin, cell).concat(decluster(pout, cell * 3));
      if (pts.length <= (opts.maxPts || MAXPTS3) || cell > 0.5) break;
      cell *= 1.2;
    }
    th.cell = cell;
    if (pts.length < 8) return null;
    const cellKm = th.cell * 111, Lh = Math.max(LH, 2.5 * cellKm), Lz = LZ;
    const P = { X: Float64Array.from(pts, p => p.lon * KX), Y: Float64Array.from(pts, p => p.lat * KY), Z: Float64Array.from(pts, p => p.z),
                T: Float64Array.from(pts, p => p.t), V: Float64Array.from(pts, p => p.v), rw: new Float64Array(pts.length).fill(1) };
    // pasada robusta: residuo de cada estación frente a su entorno (sin ella) y pesos bicuadrados
    const n = pts.length, r0 = new Float64Array(n);
    for (let i = 0; i < n; i++) r0[i] = P.V[i] - (profileFit(P, P.X[i], P.Y[i], P.Z[i], P.T[i], Lh, Lz, i) ?? P.V[i]);
    const s = 1.4826 * median(Array.from(r0, Math.abs)) + 0.3;
    // una estación más fría que su entorno en un fondo de valle (charca de aire frío) es lo esperable,
    // no una avería: su margen es el triple
    for (let i = 0; i < n; i++) {
      const u = r0[i] / (4.685 * s * (r0[i] < 0 && P.T[i] < -0.1 ? 3 : 1));
      P.rw[i] = (Math.abs(u) < 1 ? (1 - u * u) ** 2 : 0) / (1 + (pts[i].err || 0));   // err: estación que pesa menos
    }
    // residuos frente al perfil y krigeado 3D de los residuos (fuera los que difieren > 6 °C de sus vecinas)
    let res = pts.map((p, i) => ({ ...p, v: P.V[i] - (profileFit(P, P.X[i], P.Y[i], P.Z[i], P.T[i], Lh, Lz) ?? P.V[i]) }));
    res = despike(res, 15, 6);
    const K = train3(res, Math.max(RANGE3, 1.5 * cellKm));
    if (!K) return null;
    // rejilla geográfica × niveles de altitud sobre el modelo del terreno: en cada nodo y nivel,
    // A = perfil + residuo krigeado (a posición topográfica 0) y C = °C por km de posición topográfica
    const [S0, W0, N0, E0] = DEM.bbox;
    const step = opts.fine ? 0.04 : Math.max(0.04, Math.sqrt((N0 - S0) * (E0 - W0) / MAXNODES3));
    const nx = Math.ceil((E0 - W0) / step) + 1, ny = Math.ceil((N0 - S0) / step) + 1;
    let zmin = Infinity, zmax = -Infinity;
    for (const v of DEM.z) { if (v > -200 && v < zmin) zmin = v; if (v > zmax) zmax = v; }
    let tmin = 0, tmax = 0;
    for (const v of DEM.t) { if (v < tmin) tmin = v; if (v > tmax) tmax = v; }
    const z0 = Math.floor(Math.max(zmin, -100) / DZ) * DZ, nl = Math.ceil((Math.min(zmax, 4000) - z0) / DZ) + 1;
    const TA = new Float32Array(nx * ny * nl), TC = new Float32Array(nx * ny * nl);
    const lev = Float64Array.from({ length: nl }, (_, l) => z0 + l * DZ);
    // términos verticales precalculados por nivel y estación
    const zw = Array.from(lev, (_, l) => Float64Array.from(P.Z, z => Math.exp(-((z - lev[l]) ** 2) / (2 * Lz * Lz))));
    const zwW = Array.from(lev, (_, l) => Float64Array.from(P.Z, z => Math.exp(-((z - lev[l]) ** 2) / (18 * Lz * Lz))));   // núcleo ×3
    const zdz = Array.from(lev, (_, l) => Float64Array.from(P.Z, z => (z - lev[l]) * 0.001));
    const kzC = Array.from(lev, (_, l) => Float64Array.from(K.Z, z => Math.exp(K.k * KZ * Math.abs(z - lev[l]) * 0.001)));
    const meanV = P.V.reduce((s, v) => s + v, 0) / n;
    const nK = K.X.length, h2 = 2 * Lh * Lh, kcut = 2.5 * K.range;
    // estaciones con peso en cada nodo (listas compactas: la mayoría están lejos)
    const iN = new Int32Array(n), wN = new Float64Array(n), iW = new Int32Array(n), wW = new Float64Array(n);
    const iK = new Int32Array(nK), cK = new Float64Array(nK);
    let vmin = Infinity, vmax = -Infinity;
    for (let j = 0; j < ny; j++) {
      const lat = N0 - j * step, y = lat * KY;
      for (let i = 0; i < nx; i++) {
        const lon = W0 + i * step, x = lon * KX, o = (j * nx + i) * nl;
        let nN = 0, nW = 0, nk = 0;
        for (let q = 0; q < n; q++) {
          if (!P.rw[q]) continue;
          const dx = P.X[q] - x, dy = P.Y[q] - y, d2 = dx * dx + dy * dy;
          if (d2 <= 9 * h2) { iN[nN] = q; wN[nN++] = P.rw[q] * Math.exp(-d2 / h2); }
          if (d2 <= 81 * h2) { iW[nW] = q; wW[nW++] = P.rw[q] * Math.exp(-d2 / (9 * h2)); }
        }
        for (let q = 0; q < nK; q++) {
          const dx = K.X[q] - x, dy = K.Y[q] - y, d = Math.sqrt(dx * dx + dy * dy);
          if (d <= kcut) { iK[nk] = q; cK[nk++] = K.Wc[q] * Math.exp(K.k * d); }
        }
        for (let l = 0; l < nl; l++) {
          // perfil local; si no hay nada parecido cerca, con los núcleos ×3
          let a = meanV, c = 0;   // muy lejos de todo (mar): la media
          const dl = zdz[l];
          for (let pass = 0; pass < 2; pass++) {
            const I = pass ? iW : iN, Wh = pass ? wW : wN, ZW = pass ? zwW[l] : zw[l], m = pass ? nW : nN;
            let Sw = 0, Sz = 0, St = 0, Szz = 0, Stt = 0, Szt = 0, Sv = 0, Szv = 0, Stv = 0;
            for (let k = 0; k < m; k++) {
              const q = I[k], w = Wh[k] * ZW[q];
              const dz = dl[q], dt = P.T[q], v = P.V[q];
              Sw += w; Sz += w * dz; St += w * dt; Szz += w * dz * dz; Stt += w * dt * dt; Szt += w * dz * dt;
              Sv += w * v; Szv += w * dz * v; Stv += w * dt * v;
            }
            if (Sw >= 1e-3 || (pass && Sw > 0)) { [a, c] = solve3(Sw, Sz, St, Szz, Stt, Szt, Sv, Szv, Stv); break; }
          }
          let r = K.mu;
          const kc = kzC[l];
          for (let k = 0; k < nk; k++) r += cK[k] * kc[iK[k]];
          const v = a + r;
          TA[o + l] = v; TC[o + l] = c;
          const lo = v + Math.min(c * tmin, c * tmax) * 0.001, hi = v + Math.max(c * tmin, c * tmax) * 0.001;
          if (lo < vmin) vmin = lo;
          if (hi > vmax) vmax = hi;
        }
      }
    }
    const grid = { N0, W0, step, nx, ny, z0, dz: DZ, nl, T: TA, C: TC, vmin, vmax };
    grid.corr = localCorrection(pts, P.rw, grid, DEM);
    let cmin = 0, cmax = 0;   // la escala de color también tiene que abarcar lo corregido
    for (const v of grid.corr) { if (v < cmin) cmin = v; else if (v > cmax) cmax = v; }
    grid.vmin += cmin; grid.vmax += cmax;
    return { grid, n: pts.length, kind: "temp", scale: opts.scale, dem: DEM, trend: true,
             note: "perfil local, fondos de valle y krigeado 3D" };
  }

  /* corrección local: lo que le falta al modelo en cada estación (medida − modelo) se reparte solo
     a su alrededor (núcleo gaussiano de CH km y CZ m de desnivel, en la malla del modelo del terreno),
     para que el mapa dé en cada estación lo que mide sin arrastrar las laderas ni los valles vecinos.
     Pesa según la pasada robusta: una estación que no casa con nada apenas corrige. */
  const CH = 1.5, CZ = 120;
  const CFRAC = 0.3, CMAX = 1.0;   // parte de la diferencia que se corrige y tope (°C): sin islas de una sola estación
  function localCorrection(pts, rw, g, D) {
    const { cols, rows, step } = D, c = new Float32Array(cols * rows), wsum = new Float32Array(cols * rows);
    const lat0 = (D.bbox[0] + D.bbox[2]) / 2, kx = 111.32 * Math.cos(lat0 * Math.PI / 180), ky = 110.57;
    const h = Math.max(CH, 1.2 * step * ky), rr = 3 * h;   // con la malla de 1 km (España), al menos una celda
    const ri = Math.ceil(rr / (step * ky)), ci = Math.ceil(rr / (step * kx));
    pts.forEach((p, k) => {
      if (rw[k] < 0.05) return;
      const r = demRow(D, p.lat), q = demCol(D, p.lon);
      if (r < 0 || q < 0 || r >= rows || q >= cols) return;
      const e0 = p.v - value3(g, p.lat, p.lon, D.z[r * cols + q], D.t[r * cols + q]);
      if (!Number.isFinite(e0)) return;
      const e = Math.max(-CMAX, Math.min(CMAX, CFRAC * e0));
      if (Math.abs(e) < 0.05) return;
      for (let i = Math.max(0, r - ri); i <= Math.min(rows - 1, r + ri); i++) {
        const dy = (i - r) * step * ky;
        for (let j = Math.max(0, q - ci); j <= Math.min(cols - 1, q + ci); j++) {
          const dx = (j - q) * step * kx, d2 = dx * dx + dy * dy;
          if (d2 > rr * rr) continue;
          const o = i * cols + j, dz = D.z[o] - p.z, w = rw[k] * Math.exp(-d2 / (2 * h * h) - dz * dz / (2 * CZ * CZ));
          if (w < 0.01) continue;
          c[o] += w * e; wsum[o] += w;
        }
      }
    });
    for (let o = 0; o < c.length; o++) if (wsum[o] > 1) c[o] /= wsum[o];
    return c;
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
    for (let i = 0; i <= n; i++) A.push(new Float64Array(n + 1));
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        A[i][j] = i === j ? sill : (sill - nug) * Math.exp(k * (Math.hypot(X[i] - X[j], Y[i] - Y[j]) + KZ * Math.abs(Z[i] - Z[j]) * 0.001));
      }
      A[i][i] += 1e-9 + (pts[i].err || 0) * sill;   // error de medida propio (pesa menos)
      A[i][n] = 1; A[n][i] = 1;
    }
    const sol = solve(A, [...pts.map(p => p.v), 0]);
    if (!sol) return null;
    return { X, Y, Z, k, range: rangeKm, mu: sol[n], Wc: Float64Array.from(sol.slice(0, n), a => a * (sill - nug)) };
  }

  /* valor de un modelo 3D en (lat, lon) a la altitud z y posición topográfica t (m) del terreno:
     bilineal en la rejilla y lineal entre niveles */
  function value3(g, lat, lon, z, t) {
    const fx = (lon - g.W0) / g.step, fy = (g.N0 - lat) / g.step;
    if (fx < 0 || fy < 0 || fx > g.nx - 1 || fy > g.ny - 1) return null;
    const i0 = Math.min(g.nx - 2, Math.floor(fx)), j0 = Math.min(g.ny - 2, Math.floor(fy)), tx = fx - i0, ty = fy - j0;
    const fl = Math.max(0, Math.min(g.nl - 1.0001, (z - g.z0) / g.dz)), l0 = Math.floor(fl), tl = fl - l0, nl = g.nl, tk = t * 0.001;
    const at = (i, j) => {
      const o = (j * g.nx + i) * nl + l0;
      return g.T[o] + (g.T[o + 1] - g.T[o]) * tl + tk * (g.C[o] + (g.C[o + 1] - g.C[o]) * tl);
    };
    const a = at(i0, j0), b = at(i0 + 1, j0), c = at(i0, j0 + 1), d = at(i0 + 1, j0 + 1);
    const v = (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
    return g.floor != null ? Math.max(g.floor, v) : v;
  }

  /* ---------- rachas con el relieve
     Tendencia LOCAL: en cada sitio, mínimos cuadrados ponderados de la racha frente a la altitud (z) y
     la exposición (t10: altitud menos la media del terreno a ±10 km; positiva en crestas y lomas,
     negativa en fondos de valle) con las estaciones a unos WL km (las oficiales pesan WOFF veces más),
     con las pendientes atraídas hacia las de todo el día donde hay pocas. Así, si en un valle que
     canaliza el viento (el Ebro con cierzo) el fondo registra más, la pendiente local sale negativa;
     en el Pirineo, positiva. Lo que la tendencia no explica se kriga (con el error de las aficionadas)
     y se suma. Límites: pendientes acotadas y sin extrapolar más de WZUP m por encima de la estación
     más alta del entorno (ni WZDN por debajo de la más baja). Histórico oct-dic 2026 en Aragón
     (109 días, dejando una fuera): de 3,88 a 3,75 km/h de error en las oficiales; lo que gana de verdad
     es entre estaciones (cumbres y crestas sin estación). */
  const WL = 25, WLAM = 0.5, WOFF = 4, WZ = [-15, 25], WT = [-10, 30], WZG = [-5, 20], WZUP = 300, WZDN = 200, WCELL = 0.03;
  const clampTo = (v, [a, b]) => Math.max(a, Math.min(b, v));
  /* pendientes locales en (x, y): [km/h por km de altitud, km/h por km de exposición, z mín y máx del entorno (km)] */
  function windSlopes(P, x, y, glob) {
    const { X, Y, Z, T, W, V, cells } = P, h2 = 2 * WL * WL, cut = 9 * WL * WL, near = 4 * WL * WL;
    const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], r = [0, 0, 0];
    let Sw = 0, zlo = Infinity, zhi = -Infinity;
    const cx = Math.floor(x / (3 * WL)), cy = Math.floor(y / (3 * WL));
    for (let gx = cx - 1; gx <= cx + 1; gx++) for (let gy = cy - 1; gy <= cy + 1; gy++) for (const i of cells.get(gx + ":" + gy) || []) {
      const dx = X[i] - x, dy = Y[i] - y, d2 = dx * dx + dy * dy;
      if (d2 > cut) continue;
      if (d2 < near) { if (Z[i] < zlo) zlo = Z[i]; if (Z[i] > zhi) zhi = Z[i]; }
      const w = W[i] * Math.exp(-d2 / h2), f1 = Z[i], f2 = T[i];
      Sw += w;
      M[0][0] += w; M[0][1] += w * f1; M[0][2] += w * f2; M[1][1] += w * f1 * f1; M[1][2] += w * f1 * f2; M[2][2] += w * f2 * f2;
      r[0] += w * V[i]; r[1] += w * f1 * V[i]; r[2] += w * f2 * V[i];
    }
    if (Sw < 1e-3) return [glob[0], glob[1], zlo, zhi];
    const lam = WLAM * Sw;
    M[1][0] = M[0][1]; M[2][0] = M[0][2]; M[2][1] = M[1][2];
    M[1][1] += lam; M[2][2] += lam; r[1] += lam * glob[0]; r[2] += lam * glob[1];
    const c = solve(M, r);
    return c ? [clampTo(c[1], WZ), clampTo(c[2], WT), zlo, zhi] : [glob[0], glob[1], zlo, zhi];
  }

  /* realce por pequeñas elevaciones: una estación en lo alto de una muela o un cerro (Andorra-Horcallana,
     Caspe…) mide más racha que la llanura de alrededor. «Prominencia» = altitud − media del terreno en
     PR_KM (en la estación, con su altitud real si la hay), solo la positiva y hasta PR_MAX. Se ajusta su
     efecto b2 (km/h por km) con los residuos de la tendencia (oficiales ×WOFF), entre 0 y PR_B; se quita
     a las estaciones antes de krigear (no se reparte por la llanura) y se suma en cada píxel del MDT según
     su propia prominencia (sí en lo alto de la muela). */
  const PR_KM = 2, PR_MAX = 0.06, PR_B = 250, PR_MIN_N = 6;
  const promF = t => Math.min(PR_MAX, Math.max(0, t * 0.001));
  function fitWind(points, opts, DEM) {
    const T10 = (DEM.t10 ||= tpiOf(DEM.z, DEM, 10)), T2 = (DEM.t2 ||= tpiOf(DEM.z, DEM, PR_KM));
    const pts = points.map(p => {
      const c = demCol(DEM, p.lon), r = demRow(DEM, p.lat), ok = c >= 0 && r >= 0 && c < DEM.cols && r < DEM.rows;
      const o = r * DEM.cols + c, z = ok ? DEM.z[o] : p.alt;
      const pr = ok ? (Number.isFinite(p.alt) && p.alt > -100 ? p.alt - (z - T2[o]) : T2[o]) : 0;   // prominencia (m)
      return { ...p, z, t: ok ? T10[o] : 0, f2: promF(pr) };
    }).filter(p => Number.isFinite(p.z));
    if (pts.length < 8) return null;
    const P = { X: Float64Array.from(pts, p => p.lon * KX), Y: Float64Array.from(pts, p => p.lat * KY),
                Z: Float64Array.from(pts, p => p.z * 0.001), T: Float64Array.from(pts, p => p.t * 0.001),
                V: Float64Array.from(pts, p => p.v), W: Float64Array.from(pts, p => p.off ? WOFF : p.urb ? WIND_URB_W : 1), cells: new Map() };
    for (let i = 0; i < pts.length; i++) {   // índice espacial en celdas de 3·WL (todo lo que pesa está en las 3 × 3 vecinas)
      const k = Math.floor(P.X[i] / (3 * WL)) + ":" + Math.floor(P.Y[i] / (3 * WL));
      if (!P.cells.has(k)) P.cells.set(k, []);
      P.cells.get(k).push(i);
    }
    // pendientes de todo el día (con una pizca de cresta para que no se disparen)
    const G = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], gr = [0, 0, 0];
    for (let i = 0; i < pts.length; i++) {
      const f = [1, P.Z[i], P.T[i]], w = P.W[i];
      for (let a = 0; a < 3; a++) { gr[a] += w * f[a] * P.V[i]; for (let b = 0; b < 3; b++) G[a][b] += w * f[a] * f[b]; }
    }
    const sw = G[0][0]; G[1][1] += 0.01 * sw; G[2][2] += 0.01 * sw;
    const g0 = solve(G, gr) || [0, 0, 0], glob = [clampTo(g0[1], WZG), clampTo(g0[2], WT)];
    // residuos frente a la tendencia local de cada estación, krigeados
    let res = pts.map((p, i) => { const [bz, bt] = windSlopes(P, P.X[i], P.Y[i], glob); return { ...p, v: p.v - bz * P.Z[i] - bt * P.T[i] }; });
    // efecto de la prominencia: mínimos cuadrados ponderados residuo = a + b2·f2
    let b2 = 0;
    if (res.filter(p => p.f2 > 0.02).length >= PR_MIN_N) {
      let sw = 0, sf = 0, sv = 0, sff = 0, sfv = 0;
      res.forEach((p, i) => { const w = P.W[i]; sw += w; sf += w * p.f2; sv += w * p.v; sff += w * p.f2 * p.f2; sfv += w * p.f2 * p.v; });
      const den = sw * sff - sf * sf;
      if (den > 1e-9) b2 = clampTo((sw * sfv - sf * sv) / den, [0, PR_B]);
    }
    if (b2) res = res.map(p => ({ ...p, v: p.v - b2 * p.f2 }));
    const m = train(res, opts.rangeKm || 60, opts.nugget ?? 0.15, opts.af || null);
    if (!m) return null;
    // rejilla geográfica × niveles de altitud (como la temperatura): A = residuo + bz·z (con z acotada), C = bt
    const [S0, W0, N0, E0] = DEM.bbox;
    const step = opts.fine ? WCELL : Math.max(WCELL, Math.sqrt((N0 - S0) * (E0 - W0) / MAXNODES3));
    const nx = Math.ceil((E0 - W0) / step) + 1, ny = Math.ceil((N0 - S0) / step) + 1;
    let zmin = Infinity, zmax = -Infinity, tmin = 0, tmax = 0;
    for (const v of DEM.z) { if (v > -200 && v < zmin) zmin = v; if (v > zmax) zmax = v; }
    for (const v of T10) { if (v < tmin) tmin = v; if (v > tmax) tmax = v; }
    const z0 = Math.floor(Math.max(zmin, -100) / DZ) * DZ, nl = Math.ceil((Math.min(zmax, 4000) - z0) / DZ) + 1;
    const TA = new Float32Array(nx * ny * nl), TC = new Float32Array(nx * ny * nl);
    let vmin = Infinity, vmax = -Infinity;
    for (let j = 0; j < ny; j++) {
      const lat = N0 - j * step;
      for (let i = 0; i < nx; i++) {
        const lon = W0 + i * step, o = (j * nx + i) * nl;
        const [bz, bt, zlo, zhi] = windSlopes(P, lon * KX, lat * KY, glob), r0 = predict(m, lat, lon) ?? 0;
        const lo = Number.isFinite(zlo) ? zlo - WZDN * 0.001 : -Infinity, hi = Number.isFinite(zhi) ? zhi + WZUP * 0.001 : Infinity;
        for (let l = 0; l < nl; l++) {
          const zl = Math.max(lo, Math.min(hi, (z0 + l * DZ) * 0.001)), v = r0 + bz * zl;
          TA[o + l] = v; TC[o + l] = bt;
          const a = v + Math.min(bt * tmin, bt * tmax) * 0.001, b = v + Math.max(bt * tmin, bt * tmax) * 0.001;
          if (a < vmin) vmin = a;
          if (b > vmax) vmax = b;
        }
      }
    }
    const grid = { N0, W0, step, nx, ny, z0, dz: DZ, nl, T: TA, C: TC, vmin: Math.max(0, vmin), vmax: Math.max(1, vmax), tk: "t10", floor: 0 };
    if (b2) {   // realce en cada píxel por su prominencia
      const corr = grid.corr = new Float32Array(T2.length);
      for (let k = 0; k < T2.length; k++) corr[k] = b2 * promF(T2[k]);
      grid.vmax += b2 * PR_MAX;
    }
    return { grid, n: pts.length, kind: "wind", scale: opts.scale, dem: DEM, trend: true, b2,
             note: `tendencia local con la altitud y la exposición${b2 ? `; realce en cerros y muelas (+${Math.round(b2 * 0.01)} km/h por cada 10 m sobre el entorno)` : ""}` };
  }

  /* lluvia: ¿puede haber nevado aquí? terreno (MDT) por encima de la cota de nieve más baja de AROME
     en el periodo, menos 100 m. sn = {cota: Arome.cotaField(), dem} (lo pone la web en mod.snow) */
  function snowAt(sn, lat, lon) {
    const z = demAt(sn.dem, lat, lon), c = sn.cota;
    if (z == null) return false;
    const ix = Math.round((lon - c.W0) / c.step), iy = Math.round((c.N0 - lat) / c.step);
    return ix >= 0 && iy >= 0 && ix < c.w && iy < c.h && z >= c.min[iy * c.w + ix] - 100;
  }
  /* trama diagonal gris pizarra sobre lo pintado donde puede haber nevado (out: RGBA de cw de ancho) */
  function hatch(out, cw, sn, lonOf, latOf, xa, xb, ya, yb, k = 1) {
    const P = Math.max(6, Math.round(9 * k)), Wd = Math.max(2, Math.round(2.2 * k));
    const lons = new Float64Array(xb);
    for (let x = xa; x < xb; x++) lons[x] = lonOf(x);
    for (let y = ya; y < yb; y++) {
      const lat = latOf(y);
      for (let x = xa; x < xb; x++) {
        if ((x + y) % P >= Wd) continue;
        const o = (y * cw + x) * 4;
        if (!out[o + 3] || !snowAt(sn, lat, lons[x])) continue;
        out[o] = out[o] * 0.45 + 33; out[o + 1] = out[o + 1] * 0.45 + 44; out[o + 2] = out[o + 2] * 0.45 + 66;
      }
    }
  }

  /** Ajusta el modelo a las estaciones. Devuelve {m | grid, n, kind, scale, trend, note} o null si hay pocas. */
  function fit(points, opts) {
    const kind = opts.kind || "temp", DEM = opts.dem !== undefined ? opts.dem : DEMS[""];
    let pts = points.filter(p => Number.isFinite(p.v));
    if (kind === "temp" && DEM && opts.alt !== false) {
      const m3 = fit3D(pts, opts, DEM);
      if (m3) return m3;
    }
    // rachas: muchos anemómetros de aficionado están mal expuestos (tejados, patios, ciudad) y miden
    // de menos o de más; se les da un error de medida propio para que pesen menos que AEMET, SAIH y
    // SIAR. Donde solo hay aficionadas, entre ellas pesan igual que antes.
    // las urbanas (sin mástil, entre edificios) pesan mucho menos aún, también en la tendencia con el relieve
    if (kind === "wind") pts = pts.map(p => ({ ...p, err: p.off ? 0 : p.urb ? WIND_URB_ERR : WIND_ERR }));
    const af = kind === "wind" ? dirField(pts) : null;   // eje del viento (antes de juntar estaciones)
    pts = decluster(pts, opts.cell || 0.01);   // solo junta las que están en el mismo sitio (~1 km)
    if (kind === "temp") pts = despike(pts, 25, 6);
    else if (kind === "wind") pts = despike(pts, 25, 35, true);   // una racha oficial alta no se quita por sus vecinas aficionadas
    if (pts.length < 5) return null;
    if (kind === "wind" && DEM && opts.alt !== false) {
      const mw = fitWind(pts, { ...opts, af }, DEM);
      if (mw) return mw;
    }
    const m = train(pts, opts.rangeKm || (kind === "prec" ? RANGE_PREC : 60), opts.nugget ?? (kind === "wind" ? 0.15 : kind === "hum" ? 0.3 : kind === "prec" ? NUG_PREC : 0.08), af);
    return m ? { m, n: pts.length, kind, scale: opts.scale, trend: null, dem: null, note: "" } : null;
  }

  /* Capa que evalúa el krigeado sobre la zona visible en cada zoom o desplazamiento:
     rejilla de pantalla de unos 22 000 nodos como máximo (≥ 6 px; el campo es suave),
     interpolación bilineal del valor hasta cada píxel, más la tendencia con la altitud
     del terreno en ese píxel, color por tramos y recorte exacto con el contorno (Aragón o España). */
  const MAXNODES = 22000;
  const Layer = typeof L === "undefined" ? null : L.Layer.extend({   // sin Leaflet: en interp-worker.js
    initialize(model, rings, opts = {}) {
      this._mod = this._base = model; this._refine = opts.refine || null; this._rings = rings; this._opacity = opts.opacity ?? 0.62;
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
      this._gone = true;
      this._refine?.stop();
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
        v = z == null ? null : value3(grid, lat, lng, z, tpiAt(DEM, lat, lng, grid.tk)) + corrAt(grid, DEM, lat, lng);
        if (v == null) { tip.hidden = true; return; }
        alt = ` · ${Math.round(z).toLocaleString("es-ES")} m`;
      } else {
        v = predict(m, lat, lng);
        if (kind === "prec" || kind === "wind" || kind === "hum") v = Math.max(0, v);
      }
      const snow = this._mod.snow && snowAt(this._mod.snow, lat, lng) ? " · puede haber nevado: quizá más" : "";
      tip.textContent = `Krigeado ${fmt(v, this._dec)} ${this._unit}${alt}${snow}`;
      tip.style.left = e.containerPoint.x + 14 + "px";
      tip.style.top = e.containerPoint.y - 10 + "px";
      tip.hidden = false;
    },
    _hide() { this._cv.style.visibility = "hidden"; },
    /* de cerca, el modelo fino de la zona visible (refiner): si ya cubre la vista se dibuja con él; si no,
       se dibuja el general y se pide el fino, que lo sustituye al llegar */
    _pick() {
      if (!this._refine) return;
      const b = this._map.getBounds().pad(0.15), v = [b.getSouth(), b.getWest(), b.getNorth(), b.getEast()];
      const f = this._refine(v, this._map.getZoom(), () => { if (!this._gone) this._draw(); });
      this._mod = f || this._base;
    },
    _draw() {
      this._pick();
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
      if (this._mod.snow) hatch(out, cw, this._mod.snow, x => map.containerPointToLatLng([(x + 0.5) / dpr - px, 0]).lng,
        y => map.containerPointToLatLng([0, (y + 0.5) / dpr - py]).lat, xa, xb, ya, yb, dpr);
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
      const { T, C, nl, nx, z0, dz, corr, floor } = g, TP = D[g.tk || "t"], img = ctx.createImageData(cw, ch), out = img.data;
      for (let y = ya; y < yb; y++) {
        const lat = map.containerPointToLatLng([0, (y + 0.5) / dpr - py]).lat, r = demRow(D, lat), fy = (g.N0 - lat) / g.step;
        if (r < 0 || r >= D.rows || fy < 0 || fy > g.ny - 1) continue;
        const rb = r * D.cols, j0 = Math.min(g.ny - 2, Math.floor(fy)), ty = fy - j0, row0 = j0 * nx, row1 = row0 + nx;
        let o = (y * cw + xa) * 4;
        for (let x = xa; x < xb; x++, o += 4) {
          const cc = dcol[x], i0 = gi[x];
          if (cc < 0 || i0 < 0) continue;
          const fl = Math.max(0, Math.min(nl - 1.0001, (D.z[rb + cc] - z0) / dz)), l0 = fl | 0, tl = fl - l0, tx = gtx[x];
          const tk = TP[rb + cc] * 0.001;
          const p00 = (row0 + i0) * nl + l0, p10 = p00 + nl, p01 = (row1 + i0) * nl + l0, p11 = p01 + nl;
          const f = p => T[p] + (T[p + 1] - T[p]) * tl + tk * (C[p] + (C[p + 1] - C[p]) * tl);
          const a = f(p00), b = f(p10), c = f(p01), d = f(p11);
          let v = (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty + (corr ? corr[rb + cc] : 0);
          if (floor != null && v < floor) v = floor;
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
          v = value3(grid, o.latAt(y + 0.5), o.lonAt(x + 0.5), D.z[drow[y] + dcol[x]], D[grid.tk || "t"][drow[y] + dcol[x]]);
          if (v == null) continue;
          if (grid.corr) v += grid.corr[drow[y] + dcol[x]];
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
    if (mod.snow) hatch(out, w, mod.snow, x => o.lonAt(x + 0.5), y => o.latAt(y + 0.5), 0, w, 0, h, 1.4);
    ctx.putImageData(img, 0, 0);
    return { canvas: cv, vmin, vmax };
  }

  /* valor del modelo en un punto (a la altitud del terreno, si el modelo es 3D) */
  function valueAt(mod, lat, lon) {
    if (mod.grid) {
      const z = demAt(mod.dem, lat, lon);
      const v = z == null ? null : value3(mod.grid, lat, lon, z, tpiAt(mod.dem, lat, lon, mod.grid.tk));
      return v == null ? null : v + corrAt(mod.grid, mod.dem, lat, lon);
    }
    return predict(mod.m, lat, lon);
  }

  /* ---------- España de cerca con la resolución de Aragón
     El modelo de toda España usa un terreno de ~1 km, nodos cada ~0,1° y estaciones más agrupadas (hacerlo
     fino entero bloquearía el navegador). Al acercarse, la zona visible (más un margen) se recalcula con los
     parámetros de Aragón: terreno a 0,0025° (assets/dem_es/, teselas de 1°), nodos cada 0,04° (rachas 0,03°)
     y las estaciones hasta FAR grados alrededor, para que el borde no influya. Lo hace interp-worker.js.
     refiner(pts, opts, box) -> f([S, O, N, E], zoom, listo): el modelo fino si cubre esa vista, o null (y lo pide). */
  const FINE_ZOOM = 7.5, FINE_AREA = 75, FAR = 1.2, EDGE = 0.12;   // EDGE: borde del recorte donde el relieve no es fiable
  const FT = {};
  let fineIdx = null, WK = null, wkId = 0, wkDem = "";
  const wkWait = new Map();
  const fineVer = () => (document.querySelector('script[src*="js/kriging.js"]')?.src.split("?")[1] || "");
  function worker() {
    if (WK) return WK;
    WK = new Worker("js/interp-worker.js?" + fineVer());
    WK.onmessage = e => { const p = wkWait.get(e.data.id); wkWait.delete(e.data.id); e.data.error ? p?.[1](new Error(e.data.error)) : p?.[0](e.data); };
    WK.onerror = e => { for (const p of wkWait.values()) p[1](new Error(e.message || "worker")); wkWait.clear(); WK = null; wkDem = ""; };
    return WK;
  }
  function fineTile(key, idx) {
    return FT[key] ||= (async () => {
      const r = await fetch(`assets/dem_es/${key}.png?v=1`);
      if (!r.ok) throw new Error("MDT " + key);
      const bmp = await createImageBitmap(await r.blob(), { colorSpaceConversion: "none", premultiplyAlpha: "none" });
      const cv = document.createElement("canvas"), n = idx.n;
      cv.width = cv.height = n;
      const ctx = cv.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(bmp, 0, 0);
      const px = ctx.getImageData(0, 0, n, n).data, z = new Int16Array(n * n);
      for (let i = 0; i < z.length; i++) z[i] = px[i * 4] * 256 + px[i * 4 + 1] - idx.offset;
      return z;
    })().catch(e => { delete FT[key]; throw e; });
  }
  /* terreno fino de la caja [S, O, N, E] (múltiplos de 0,2°); el mar y lo que no hay, a 0 */
  async function fineDEM([S, W, N, E]) {
    const idx = await (fineIdx ||= fetch("assets/dem_es/index.json?v=1").then(r => r.json()).catch(e => { fineIdx = null; throw e; }));
    const { step, n } = idx, cols = Math.round((E - W) / step), rows = Math.round((N - S) / step), z = new Int16Array(cols * rows);
    const have = new Set(idx.tiles), jobs = [];
    for (let la = Math.ceil(N - 1e-9); la > S + 1e-9; la--) for (let lo = Math.floor(W + 1e-9); lo < E - 1e-9; lo++) {
      const key = la + "_" + lo;
      if (!have.has(key)) continue;
      jobs.push(fineTile(key, idx).then(T => {
        const r0 = Math.round((N - la) / step), c0 = Math.round((lo - W) / step);   // esquina de la tesela en la caja
        const ca = Math.max(0, c0), cb = Math.min(cols, c0 + n);
        for (let r = Math.max(0, r0); r < Math.min(rows, r0 + n); r++) z.set(T.subarray((r - r0) * n + ca - c0, (r - r0) * n + cb - c0), r * cols + ca);
      }));
    }
    await Promise.all(jobs);
    return { z, meta: { bbox: [S, W, N, E], step, cols, rows } };
  }
  function refiner(points, opts, box) {
    if (typeof Worker === "undefined") return null;
    const pts = points.filter(p => Number.isFinite(p.v)).map(({ lat, lon, alt, v, off, err, urb, dir }) => ({ lat, lon, alt, v, off, err, urb, dir }));
    let have = null, busy = null, want = null, bad = 0, dead = false;
    const covers = (b, v) => b && b[0] + EDGE <= v[0] && b[1] + EDGE <= v[1] && b[2] - EDGE >= v[2] && b[3] - EDGE >= v[3];
    const area = b => (b[2] - b[0]) * (b[3] - b[1]);
    async function run() {
      const b = busy, key = b.box.join();
      try {
        const D = await fineDEM(b.box);
        if (want || dead) return;   // la vista (o la variable) ya es otra
        const near = pts.filter(p => p.lat > b.box[0] - FAR && p.lat < b.box[2] + FAR && p.lon > b.box[1] - FAR && p.lon < b.box[3] + FAR);
        const id = ++wkId, w = worker(), send = wkDem !== key, t0 = performance.now();
        const res = await new Promise((ok, ko) => {
          wkWait.set(id, [ok, ko]);
          w.postMessage({ id, key, dem: send ? D : null, pts: near, opts: { ...opts, fine: true, maxPts: 1800, box: [[b.box[0], b.box[1]], [b.box[2], b.box[3]]] } });
          wkDem = key;
        });
        if (!res.mod?.grid) { bad++; return; }
        res.mod.dem = { ...D.meta, z: D.z, [res.tk]: res.t };
        have = { box: b.box, mod: res.mod };
        console.info(`krigeado fino: ${res.mod.n} puntos en ${Math.round(performance.now() - t0)} ms`);
      } catch (e) { if (!dead) { bad++; wkDem = ""; console.warn("krigeado fino", e); } }
      finally {
        busy = dead ? null : want; want = null;
        if (busy) run(); else if (!dead) b.done();
      }
    }
    const ask = (view, zoom, done) => {
      if (dead || zoom < FINE_ZOOM || bad > 2) return null;
      const v = [Math.max(view[0], box[0][0]), Math.max(view[1], box[0][1]), Math.min(view[2], box[1][0]), Math.min(view[3], box[1][1])];
      if (v[0] >= v[2] || v[1] >= v[3]) return null;
      if (covers(have?.box, v)) return have.mod;
      const mk = k => { const h = (v[2] - v[0]) * k + EDGE, w = (v[3] - v[1]) * k + EDGE, f = (x, g) => Math.round(g(x * 5)) / 5;
        return [f(v[0] - h, Math.floor), f(v[1] - w, Math.floor), f(v[2] + h, Math.ceil), f(v[3] + w, Math.ceil)]; };
      let b = mk(0.2);
      if (area(b) > FINE_AREA) b = mk(0);
      if (area(b) > FINE_AREA) return null;   // pantalla enorme de lejos: el general
      const job = { box: b, done };
      if (!busy) { busy = job; run(); }
      else if (!covers(busy.box, v)) want = job;
      else { busy.done = done; want = null; }
      return null;
    };
    /* la capa se ha quitado: se corta el cálculo en marcha para no retrasar el siguiente */
    ask.stop = () => {
      dead = true;
      if (busy && wkWait.size) { WK?.terminate(); WK = null; wkDem = ""; for (const p of wkWait.values()) p[1](new Error("cancelado")); wkWait.clear(); }
    };
    return ask;
  }

  /* altitud del MDT en un punto (Aragón a 0,0025°; si no, península o Canarias) o null */
  async function altAt(lat, lon) {
    for (const z of ["", "es", "ic"]) {
      const D = await loadDEM(z).catch(() => null), v = demAt(D, lat, lon);
      if (v != null) return v;
    }
    return null;
  }
  return { fit, Layer, loadDEM, makeDEM, refiner, paint, ringsBox, valueAt, altAt };
})();
