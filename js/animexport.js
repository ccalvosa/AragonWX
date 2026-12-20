/* ============================================================================
   Exportar la animación del radar o del satélite de la vista actual, para
   compartirla (WhatsApp…): vídeo MP4 (H.264 con WebCodecs y mp4-muxer; es lo que
   WhatsApp reproduce siempre como animación) o GIF (gifenc). Opciones, que se
   recuerdan en el navegador: velocidad, y los valores de todas las estaciones del
   mapa en el mismo momento de cada imagen (AEMET de obs10.json, el resto de
   series.json, cada 10 min), agrupadas como en el mapa.
   Un navegador no puede copiar un vídeo o un GIF al portapapeles: en el móvil,
   «Compartir» abre el menú del sistema (WhatsApp); en el ordenador, se descarga y
   se arrastra al chat.
   ============================================================================ */
const AnimExport = (() => {
  const KEY = "aragonwx-anim";
  const MUX = "https://cdn.jsdelivr.net/npm/mp4-muxer@5.1.3/build/mp4-muxer.mjs";
  const GIFENC = "https://cdn.jsdelivr.net/npm/gifenc@1.0.3/dist/gifenc.esm.js";
  const SPEEDS = { slow: [800, "Lenta"], normal: [450, "Normal"], fast: [200, "Rápida"] };
  const STV = { none: "Ninguna", ta: "Temperatura", hr: "Humedad", gust: "Racha", p1: "Lluvia 1 h", pacc: "Lluvia acumulada" };
  const FPS = 10, MAXF = 48, LEG = 46, HOLD = 1200;
  let opt = { speed: "normal", st: "none", fmt: "mp4" };
  try { opt = { ...opt, ...JSON.parse(localStorage.getItem(KEY) || "{}") }; } catch {}
  let src = "radar", result = null, busy = false;
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(opt)); } catch {} };
  if (!opt.v2) { opt.fmt = "mp4"; opt.v2 = 1; save(); }   // el GIF sale fijo en WhatsApp: se vuelve al vídeo una vez
  const REC_TYPES = ["video/mp4;codecs=avc1.42E01E", "video/mp4;codecs=avc1", "video/mp4"];
  const recType = () => typeof MediaRecorder !== "undefined" && REC_TYPES.find(t => MediaRecorder.isTypeSupported?.(t));
  const mp4able = () => (typeof VideoEncoder !== "undefined" && typeof VideoFrame !== "undefined") || !!recType();
  const pad = n => String(n).padStart(2, "0");

  /* ---------- qué se anima */
  const radarOn = () => !!(S.layers.radar && Radar.ready());
  const satOn = () => !!(S.layers.sat || S.layers.li);
  function frameList() {
    let fr = src === "radar" ? Radar.frames().map(f => ({ t: f.t, rf: f.rf })) : satTimes().map(t => ({ t }));
    const step = Math.ceil(fr.length / MAXF);   // ventanas largas: una de cada 2, 3…, terminando en la última
    if (step > 1) fr = fr.filter((_, i) => (fr.length - 1 - i) % step === 0);
    return fr;
  }
  function what() {
    if (src === "radar") { const i = Radar.animInfo(); return i ? `Radar · ${i.label}` : "Radar"; }
    return `Satélite · ${S.layers.sat ? SATNAME[S.sat] : ""}${S.layers.li ? (S.layers.sat ? " + rayos" : "Rayos") : ""}`;
  }

  /* ---------- panel */
  function open(kind) {
    src = kind === "sat" ? (satOn() ? "sat" : "radar") : (radarOn() ? "radar" : "sat");
    if (src === "radar" ? !radarOn() : !satOn()) return toast("Enciende el radar o el satélite para exportar su animación.");
    if (opt.st === "none" && ["ta", "hr", "gust", "p1"].includes(S.v) && !opt.touched) opt.st = S.v;
    result = null;
    closeMenus?.();
    const fr = frameList(), both = radarOn() && satOn();
    const span = fr.length > 1 ? Math.round((fr.at(-1).t - fr[0].t) / 36e5 * 10) / 10 : 0;
    const seg = (id, obj, cur, lab = v => v) => `<div class="seg seg-sm seg-wrap" id="${id}">${Object.entries(obj).map(([k, v]) =>
      `<button data-v="${k}" class="${k === cur ? "on" : ""}">${lab(v)}</button>`).join("")}</div>`;
    openSide("anim", `<div class="eyebrow">Exportar animación</div>
      <h2 class="st-name">${esc(what())}</h2>
      <p class="hint">${fr.length} imágenes · ${String(span).replace(".", ",")} h · la vista actual del mapa</p>
      ${both ? `<div class="tm-sub">Animar</div>${seg("ax-src", { radar: "Radar", sat: "Satélite" }, src)}` : ""}
      <div class="tm-sub">Velocidad</div>${seg("ax-speed", SPEEDS, opt.speed, v => v[1])}
      <div class="tm-sub">Estaciones en cada momento (las del mapa, agrupadas igual)</div>${seg("ax-st", STV, opt.st)}
      <div class="tm-sub">Formato</div>${seg("ax-fmt", { mp4: "Vídeo MP4 · para WhatsApp", gif: "GIF · webs y foros" }, mp4able() ? opt.fmt : "gif")}
      <p class="hint" id="ax-gifwarn" ${opt.fmt === "gif" ? "" : "hidden"}>WhatsApp envía los archivos GIF como imagen fija (solo el primer fotograma): para WhatsApp, usa el vídeo MP4.</p>
      <button class="btn" id="ax-go" style="margin-top:.9rem">Crear animación</button>
      <div class="exp-preview" id="ax-prev" hidden></div>
      <div class="chips-row" id="ax-act" hidden style="margin-top:.6rem">
        <button class="btn" id="ax-share" hidden>Compartir… (WhatsApp)</button>
        <button class="btn ghost" id="ax-dl">Descargar</button>
      </div>
      <p class="hint" id="ax-note">${mp4able() ? "" : "Este navegador no sabe crear vídeo: se hará un GIF. "}En el móvil, «Compartir» lo manda a WhatsApp; en el ordenador, descarga el vídeo y arrástralo al chat (se reproduce como vídeo; en el móvil, al enviarlo se puede marcar «GIF» para que se repita solo). Un navegador no puede copiar un vídeo ni un GIF al portapapeles.</p>`);
    const pick = (id, k, again) => $$(`#${id} button`).forEach(b => b.addEventListener("click", () => {
      if (k === "fmt" && b.dataset.v === "mp4" && !mp4able()) return toast("Este navegador no puede crear vídeo MP4.");
      if (k === "src") { src = b.dataset.v; return open(src); }
      opt[k] = b.dataset.v; if (k === "st") opt.touched = true; save();
      $$(`#${id} button`).forEach(x => x.classList.toggle("on", x === b));
      if (k === "fmt") $("#ax-gifwarn").hidden = b.dataset.v !== "gif";
      if (again) clearResult();
    }));
    pick("ax-src", "src"); pick("ax-speed", "speed", 1); pick("ax-st", "st", 1); pick("ax-fmt", "fmt", 1);
    $("#ax-go").addEventListener("click", go);
    $("#ax-dl").addEventListener("click", download);
    $("#ax-share").addEventListener("click", share);
  }
  function clearResult() {
    result = null;
    $("#ax-prev").hidden = true; $("#ax-prev").innerHTML = ""; $("#ax-act").hidden = true;
  }

  async function go() {
    if (busy) return;
    const btn = $("#ax-go"), old = btn.textContent;
    busy = true; btn.disabled = true;
    try {
      const kind = opt.fmt === "mp4" && mp4able() ? "mp4" : "gif";
      result = await build(kind, t => { if (S.side === "anim") btn.textContent = t; });
      if (S.side !== "anim") return;
      const url = URL.createObjectURL(result.blob);
      $("#ax-prev").innerHTML = result.blob.type === "video/mp4" ? `<video src="${url}" autoplay loop muted playsinline controls style="display:block;width:100%"></video>` : `<img src="${url}" alt="">`;
      $("#ax-prev").hidden = false; $("#ax-act").hidden = false;
      const file = new File([result.blob], result.name, { type: result.blob.type });
      $("#ax-share").hidden = !navigator.canShare?.({ files: [file] });
      toast(`Animación lista: ${result.n} imágenes, ${(result.blob.size / 1048576).toFixed(1).replace(".", ",")} MB`);
    } catch (e) {
      console.error(e);
      toast("No se ha podido crear la animación" + (e?.message ? `: ${e.message}` : "."));
    } finally {
      busy = false;
      if ($("#ax-go")) { $("#ax-go").disabled = false; $("#ax-go").textContent = old; }
    }
  }
  function download() {
    if (!result) return;
    const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(result.blob), download: result.name });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10e3);
  }
  async function share() {
    if (!result) return;
    const file = new File([result.blob], result.name, { type: result.blob.type });
    try { await navigator.share({ files: [file], title: what() }); }
    catch (e) { if (e?.name !== "AbortError") toast("No se ha podido compartir: descárgalo y envíalo desde WhatsApp."); }
  }

  /* ---------- codificadores */
  async function mp4Encoder(W, H) {
    const { Muxer, ArrayBufferTarget } = await import(MUX);
    let codec = null;
    for (const c of ["avc1.640028", "avc1.4d0028", "avc1.42e028", "avc1.42001f"]) {
      try { if ((await VideoEncoder.isConfigSupported({ codec: c, width: W, height: H, bitrate: 2.5e6, framerate: FPS })).supported) { codec = c; break; } } catch {}
    }
    if (!codec) return null;
    const muxer = new Muxer({ target: new ArrayBufferTarget(), video: { codec: "avc", width: W, height: H, frameRate: FPS }, fastStart: "in-memory" });
    let err = null, n = 0;
    const enc = new VideoEncoder({ output: (ch, meta) => muxer.addVideoChunk(ch, meta), error: e => (err = e) });
    enc.configure({ codec, width: W, height: H, bitrate: 2.5e6, framerate: FPS, avc: { format: "avc" } });
    return {
      type: "video/mp4", ext: "mp4",
      async add(cv, ms) {   // vídeo a 10 imágenes/s: cada fotograma se repite lo que dure
        for (let r = Math.max(1, Math.round(ms * FPS / 1000)); r > 0; r--) {
          const vf = new VideoFrame(cv, { timestamp: Math.round(n * 1e6 / FPS), duration: Math.round(1e6 / FPS) });
          enc.encode(vf, { keyFrame: n % (FPS * 3) === 0 });
          vf.close(); n++;
          while (enc.encodeQueueSize > 8) await new Promise(res => setTimeout(res, 5));
          if (err) throw err;
        }
      },
      async done() { await enc.flush(); if (err) throw err; muxer.finalize(); return new Blob([muxer.target.buffer], { type: "video/mp4" }); },
    };
  }
  /* segunda vía para el MP4 (navegadores sin codificador H.264 en WebCodecs): grabar el lienzo con
     MediaRecorder; va a tiempo real (tarda lo que dura la animación) */
  function recEncoder(cv) {
    const type = recType();
    if (!type) return null;
    const stream = cv.captureStream(0), track = stream.getVideoTracks()[0], chunks = [];
    const cx = cv.getContext("2d");
    let flip = 0;
    const touch = () => { cx.fillStyle = (flip ^= 1) ? "#fefefe" : "#fff"; cx.fillRect(cv.width - 1, cv.height - 1, 1, 1); };
    const rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 2.5e6 });
    rec.ondataavailable = e => e.data.size && chunks.push(e.data);
    rec.start();
    return {
      type: "video/mp4", ext: "mp4",
      async add(_, ms) {   // el mismo fotograma cada 100 ms mientras dure (si no, se pierde la pausa del final)
        // (Chrome no graba un fotograma si el lienzo no ha cambiado: se toca un píxel de la esquina)
        for (let r = Math.max(1, Math.round(ms / 100)); r > 0; r--) { touch(); track.requestFrame(); await new Promise(res => setTimeout(res, 100)); }
      },
      async done() {   // un último fotograma para que cuente lo que dura el anterior
        touch(); track.requestFrame(); await new Promise(r => setTimeout(r, 80));
        const end = new Promise(r => (rec.onstop = r)); rec.stop(); await end; track.stop(); return new Blob(chunks, { type: "video/mp4" }); },
    };
  }
  async function gifEncoder(W, H) {
    const { GIFEncoder, quantize, applyPalette } = await import(GIFENC);
    const gif = GIFEncoder();
    return {
      type: "image/gif", ext: "gif",
      async add(cv, ms) {
        const px = cv.getContext("2d").getImageData(0, 0, W, H).data, pal = quantize(px, 256);
        gif.writeFrame(applyPalette(px, pal), W, H, { palette: pal, delay: ms });
      },
      async done() { gif.finish(); return new Blob([gif.bytes()], { type: "image/gif" }); },
    };
  }

  /* ---------- dibujo */
  const loadImg = url => new Promise(res => { const im = new Image(); im.crossOrigin = "anonymous"; im.onload = () => res(im); im.onerror = () => res(null); im.src = url; });
  async function pool(items, fn, n = 6) {
    const out = new Array(items.length); let i = 0;
    await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
    return out;
  }
  function satUrl(layer, fmt, t, W, H) {
    const b = map.getBounds(), sw = map.options.crs.project(b.getSouthWest()), ne = map.options.crs.project(b.getNorthEast());
    const time = new Date(t).toISOString().slice(0, 19) + "Z";
    return `${EUM_WMS}?service=WMS&request=GetMap&version=1.3.0&layers=${layer}&styles=&format=${fmt}&transparent=true`
      + `&crs=EPSG:3857&bbox=${sw.x},${sw.y},${ne.x},${ne.y}&width=${W}&height=${H}&time=${time}`;
  }
  /* ---------- estaciones: todas las que se ven en el mapa (redes, filtros, repetidas), agrupadas como
     en el mapa (a menos de 20 px, hasta el zoom 15; el grupo enseña la mediana). Valores de cada
     momento: AEMET de obs10.json; el resto, de series.json (24 h de todas cada 10 min). */
  let SER = null, SER_TS = 0;
  async function ensureSeries() {
    if (SER && Date.now() - SER_TS < 5 * 60e3) return SER;
    SER = await getJSON(DATA_URL + "series.json" + bust()).catch(() => SER);
    SER_TS = Date.now();
    return SER;
  }
  function shown(s, sdef) {
    if (s.st === "na" || S.netsOff.has(s.src) || S.hidden.has(s.id) || SOURCES[s.src]?.hidden) return false;
    if (S.onlyAr && !inAragon(s)) return false;
    if (S.official && !SOURCES[s.src]?.official) return false;
    return !(qFlag(s.q, sdef.q) === "D" && !S.doubtful);
  }
  function stationGroups(k, sdef) {
    const size = map.getSize();
    let list = STATIONS.filter(s => (OBS10?.data?.[s.id] || SER?.v?.[s.id]) && shown(s, sdef));
    list = dedupe(list.map(s => [s]), x => x[0]).map(x => x[0]);
    const pts = [];
    for (const s of list) {
      const p = map.latLngToContainerPoint([s.lat, s.lon]);
      if (p.x < 0 || p.y < 0 || p.x > size.x || p.y > size.y) continue;
      pts.push({ s, p });
    }
    pts.sort((a, b) => (SOURCES[b.s.src]?.official ? 1 : 0) - (SOURCES[a.s.src]?.official ? 1 : 0));
    const R = S.cluster && map.getZoom() < 15 ? 20 : 0, groups = [];
    for (const q of pts) {
      const g = R && groups.find(g => Math.hypot(g.p.x - q.p.x, g.p.y - q.p.y) < R);
      if (g) { g.m.push(q.s); g.p = { x: (g.p.x * (g.m.length - 1) + q.p.x) / g.m.length, y: (g.p.y * (g.m.length - 1) + q.p.y) / g.m.length }; }
      else groups.push({ m: [q.s], p: { ...q.p } });
    }
    return groups.map(g => ({ m: g.m, x: g.p.x * k, y: g.p.y * k }));
  }
  /* lluvia entre las casillas a y b de una serie de acumulada del día (décimas; vuelve a 0 a medianoche) */
  function rainBetween(pr, a, b) {
    if (!pr || pr[b] == null) return null;
    let last = null;
    for (let j = a; j >= Math.max(0, a - 6) && last == null; j--) last = pr[j] ?? null;
    if (last == null) return null;
    let sum = 0;
    for (let j = a + 1; j <= b; j++) { const x = pr[j]; if (x == null) continue; sum += x >= last ? x - last : x; last = x; }
    return Math.round(sum) / 10;
  }
  function stValue(s, v, t, f0) {
    const o = OBS10?.data?.[s.id];
    if (o) {
      const k = Math.round((t - Date.parse(OBS10.t0)) / (OBS10.step * 1000));
      if (k < 0 || k >= OBS10.n) return null;
      if (v !== "pacc") return obs10Value(o, v, k);
      const k0 = Math.round((f0 - Date.parse(OBS10.t0)) / (OBS10.step * 1000)), a = o.p10 || [];
      let sum = 0, any = false;
      for (let j = Math.max(0, k0 + 1); j <= k; j++) if (a[j] != null) { sum += a[j]; any = true; }
      return any || k === k0 ? Math.round(sum * 10) / 10 : null;
    }
    const d = SER?.v?.[s.id];
    if (!d) return null;
    const k = Math.round((t / 1000 - SER.t0) / SER.step);
    if (k < 0 || k >= SER.n) return null;
    if (v === "ta") return d.ta?.[k] != null ? d.ta[k] / 10 : null;
    if (v === "hr") return d.hr?.[k] ?? null;
    if (v === "gust") return d.g?.[k] ?? null;
    if (v === "p1") return rainBetween(d.pr, k - 6, k);
    if (v === "pacc") { const k0 = Math.max(0, Math.round((f0 / 1000 - SER.t0) / SER.step)); return k === k0 ? (d.pr?.[k] != null ? 0 : null) : rainBetween(d.pr, k0, k); }
    return null;
  }
  const stDef = v => VARS[v === "pacc" ? "pr" : v];

  async function build(kind, progress) {
    const fr = frameList();
    if (!fr.length) throw new Error("no hay imágenes");
    const size = map.getSize(), k = Math.min(1, 960 / size.x, 720 / size.y);
    const W = 2 * Math.round(size.x * k / 2), H = 2 * Math.round(size.y * k / 2), HH = H + LEG;
    progress("Preparando el mapa…");
    // fondo fijo (mapa base) y encima (rótulos, contorno de Aragón y provincias)
    const under = document.createElement("canvas"); under.width = W; under.height = H;
    const uc = under.getContext("2d");
    uc.fillStyle = isDark() ? "#1e2124" : "#e9ecef"; uc.fillRect(0, 0, W, H);
    const labels = baseLayers.filter(l => l.options.pane === "labels");
    for (const l of baseLayers) if (!labels.includes(l) && l._url) await Radar.drawTiles(uc, l, k);
    const over = document.createElement("canvas"); over.width = W; over.height = H;
    const oc = over.getContext("2d");
    for (const l of labels) if (l._url) await Radar.drawTiles(oc, l, k);
    const line = (rings, w, col) => {
      oc.beginPath();
      for (const ring of rings) ring.forEach(([lon, lat], i) => { const p = map.latLngToContainerPoint([lat, lon]); oc[i ? "lineTo" : "moveTo"](p.x * k, p.y * k); });
      oc.lineJoin = "round"; oc.strokeStyle = col; oc.lineWidth = w; oc.stroke();
    };
    const provRings = (PROV?.features || []).flatMap(f => f.geometry.coordinates.map(p => p[0]));
    line(provRings, 3, "rgba(255,255,255,.6)"); line(provRings, 1.1, "rgba(30,30,30,.75)");
    if (RINGS) { line(RINGS, 3.4, "rgba(255,255,255,.6)"); line(RINGS, 1.6, "rgba(30,30,30,.85)"); }
    const info = src === "radar" ? Radar.animInfo() : null;
    if (info) {
      const p = map.latLngToContainerPoint([info.site.lat, info.site.lon]);
      oc.fillStyle = "#212529"; oc.strokeStyle = "#fff"; oc.lineWidth = 2;
      oc.beginPath(); oc.arc(p.x * k, p.y * k, 4, 0, 7); oc.fill(); oc.stroke();
    }
    // satélite: se piden antes todas las imágenes (6 a la vez)
    let satImgs = null;
    if (src === "sat") {
      let done = 0;
      satImgs = await pool(fr, async f => {
        const [a, b] = await Promise.all([
          S.layers.sat ? loadImg(satUrl(SAT_LAYERS[S.sat], "image/jpeg", f.t, W, H)) : null,
          S.layers.li ? loadImg(satUrl("mtg_fd:li_afa", "image/png", f.t, W, H)) : null]);
        progress(`Descargando ${++done}/${fr.length}…`);
        return [a, b];
      });
    }
    // estaciones
    let sts = [], sdef = null;
    if (opt.st !== "none") {
      progress("Cargando las estaciones…");
      await Promise.all([ensureObs10(), ensureSeries()]);
      sdef = stDef(opt.st);
      sts = stationGroups(k, sdef);
    }
    const cv = document.createElement("canvas"); cv.width = W; cv.height = HH;
    let enc = null;
    if (kind === "mp4") enc = (typeof VideoEncoder !== "undefined" && await mp4Encoder(W, HH).catch(() => null)) || recEncoder(cv);
    const E = enc || await gifEncoder(W, HH);
    if (kind === "mp4" && !enc) toast("Este navegador no puede crear vídeo MP4: se hace un GIF (en WhatsApp saldrá fijo).");
    const ctx = cv.getContext("2d", { willReadFrequently: !enc });
    const delay = SPEEDS[opt.speed]?.[0] || 450;
    const stops = info ? SCALES[info.scale].stops.slice().reverse() : null;
    let n = 0;
    for (let i = 0; i < fr.length; i++) {
      progress(`Grabando ${i + 1}/${fr.length}…`);
      const f = fr[i];
      ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, HH);
      ctx.drawImage(under, 0, 0);
      if (src === "radar") {
        const rc = await Radar.animFrame(f.rf, W, H, k);
        if (!rc) continue;
        ctx.globalAlpha = Math.max(0.6, info.opacity); ctx.drawImage(rc, 0, 0); ctx.globalAlpha = 1;
      } else {
        const [a, b] = satImgs[i];
        if (!a && !b) continue;
        if (a) { ctx.globalAlpha = 0.9; ctx.drawImage(a, 0, 0, W, H); ctx.globalAlpha = 1; }
        if (b) ctx.drawImage(b, 0, 0, W, H);
      }
      ctx.drawImage(over, 0, 0);
      // estaciones en ese momento
      ctx.textAlign = "center"; ctx.font = "700 12px system-ui, sans-serif";
      for (const g of sts) {
        const vals = g.m.map(s => stValue(s, opt.st, f.t, fr[0].t)).filter(v => v != null && Number.isFinite(v)).sort((a, b) => a - b);
        if (!vals.length) continue;
        const h = vals.length >> 1, v = vals.length % 2 ? vals[h] : (vals[h - 1] + vals[h]) / 2;   // grupo: la mediana
        const txt = fmt(v, sdef.dec), w = ctx.measureText(txt).width + 10, col = colorFor(sdef.scale, v);
        ctx.fillStyle = col; ctx.strokeStyle = g.m.length > 1 ? "rgba(0,0,0,.7)" : "rgba(0,0,0,.45)"; ctx.lineWidth = g.m.length > 1 ? 1.6 : 1;
        ctx.beginPath(); ctx.roundRect(g.x - w / 2, g.y - 9, w, 18, 6); ctx.fill(); ctx.stroke();
        ctx.fillStyle = inkFor(col); ctx.fillText(txt, g.x, g.y + 4.5);
      }
      ctx.textAlign = "left";
      // hora y título
      const t = new Date(f.t).toLocaleString("es-ES", { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
      const title = `${info?.acc ? "Hasta el " : ""}${t} · ${what()}`;
      ctx.font = "700 16px system-ui, sans-serif";
      ctx.fillStyle = "rgba(255,255,255,.9)"; ctx.beginPath(); ctx.roundRect(8, 8, ctx.measureText(title).width + 18, 28, 7); ctx.fill();
      ctx.fillStyle = "#212529"; ctx.fillText(title, 17, 28);
      // banda inferior: leyenda, estaciones y créditos
      ctx.fillStyle = "#fff"; ctx.fillRect(0, H, W, LEG);
      ctx.font = "11px system-ui, sans-serif"; ctx.fillStyle = "#495057";
      if (info?.fase) Radar.faseDraw(ctx, 8, H + 6, 1, "#495057");
      else if (stops) {
        const bw = Math.min(16, (W * 0.45) / stops.length);
        stops.forEach(([, c], j) => { ctx.fillStyle = c; ctx.fillRect(8 + j * bw, H + 6, bw, 10); });
        ctx.fillStyle = "#495057";
        const ev = Math.ceil(stops.length / 8);
        stops.forEach(([v], j) => { if (j % ev === 0) ctx.fillText(String(v).replace(".", ","), 8 + j * bw, H + 28); });
        ctx.fillText(info.unit, 12 + stops.length * bw, H + 15);
      }
      ctx.textAlign = "right";
      if (sdef) ctx.fillText(`Estaciones: ${STV[opt.st].toLowerCase()} (${sdef.unit})${opt.st === "pacc" ? " desde el inicio" : ""}${S.cluster ? " · agrupadas: mediana" : ""}`, W - 8, H + 15);
      ctx.fillText(`${info ? info.credit : "EUMETSAT MTG"} · ccalvosa.github.io/AragonWX`, W - 8, H + 37);
      ctx.textAlign = "left";
      await E.add(cv, i === fr.length - 1 ? delay + HOLD : delay);
      n++;
      await new Promise(r => setTimeout(r));   // deja respirar a la página
    }
    if (!n) throw new Error("no se ha podido cargar ninguna imagen");
    progress("Terminando…");
    const blob = await E.done();
    const last = new Date(fr.at(-1).t);
    const name = `${src === "radar" ? "radar-" + Radar.mode() : "satelite-" + (S.layers.sat ? S.sat : "rayos")}-${last.getFullYear()}${pad(last.getMonth() + 1)}${pad(last.getDate())}-${pad(last.getHours())}${pad(last.getMinutes())}.${E.ext}`;
    return { blob, name, n };
  }

  return { open };
})();
