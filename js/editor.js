/* ==========================================================
   Editor de la red de estaciones (altas, bajas y calidad).

   Habla con el Worker de Cloudflare «aragonwx-admin» (cloudflare/admin.js),
   que guarda el token de GitHub y hace el commit en config/stations.csv.
   Los cambios se acumulan en el navegador y se guardan juntos en un
   único commit; entran en el mapa en la siguiente vuelta del bucle.
   ========================================================== */

const Editor = (() => {
  const ADMIN_URL = (() => { try { return localStorage.getItem("aragonwx-admin-url"); } catch { return null; } })()
    || "https://aragonwx-admin.ccalvosancho.workers.dev";
  const DISCOVER_URL = LOCAL ? "out/discover.json" : `https://raw.githubusercontent.com/${REPO}/discover/discover.json`;
  const COLS = ["id", "source", "name", "prov", "lat", "lon", "alt", "link", "model", "notes",
                "q_tmax", "q_tmin", "q_prec", "q_wind", "tz_shift", "kind", "active"];
  const NETS = { WU: "Weather Underground", WUES: "Weather Underground (España)", WC: "WeatherCloud", MC: "Meteoclimatic", HOLFUY: "Holfuy",
                 AVAMET: "AVAMET", AVAMETES: "AVAMET (España)", IBERICAM: "Ibericam", WL: "WeatherLink", SAIH: "SAIH Ebro", SEGURA: "SAIH Segura", SIAR: "SIAR", AEMET: "AEMET" };
  const LINKS = { WU: id => `https://www.wunderground.com/dashboard/pws/${id}`, WUES: id => `https://www.wunderground.com/dashboard/pws/${id}`, WC: id => `https://app.weathercloud.net/d${id}#current`,
                  MC: id => `https://www.meteoclimatic.net/perfil/${id}`, HOLFUY: id => `https://holfuy.com/es/weather/${id}`,
                  AVAMET: id => `https://www.avamet.org/mxo_i.php?id=${id}`, AVAMETES: id => `https://www.avamet.org/mxo_i.php?id=${id}` };
  const QOPT = [["", "Sin valorar"], ["Contrastada", "Contrastada"], ["Deficiente", "Deficiente"]];
  const PEND_KEY = "aragonwx-pending", DONE_KEY = "aragonwx-done";
  const QNAME = { q_tmax: "máxima", q_tmin: "mínima", q_prec: "lluvia", q_wind: "viento" };

  let pw = null, csv = null, pending = [], tab = "changes", picking = null, sugg = null, suggLayer = null, pin = null;
  let done = {};   // "id:campo" -> hora en que se guardó (los avisos tardan ≤ 10 min en desaparecer)
  // «Recordar en este navegador» (opcional): localStorage; si no, solo durante la sesión
  try { pw = sessionStorage.getItem("aragonwx-pw") || localStorage.getItem("aragonwx-pw-keep"); pending = JSON.parse(localStorage.getItem(PEND_KEY) || "[]"); } catch {}
  try {
    done = JSON.parse(localStorage.getItem(DONE_KEY) || "{}");
    for (const [k, t] of Object.entries(done)) if (Date.now() - t > 40 * 60e3) delete done[k];
  } catch {}

  /* ---------- CSV ---------- */
  function parseCSV(text) {
    const rows = []; let row = [], f = "", q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
      else if (c === '"') q = true;
      else if (c === ",") { row.push(f); f = ""; }
      else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(f); rows.push(row); row = []; f = ""; }
      else f += c;
    }
    if (f || row.length) { row.push(f); rows.push(row); }
    const head = rows.shift();
    return rows.filter(r => r.length > 1).map(r => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
  }
  const cell = v => { v = v == null ? "" : String(v); return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; };
  const toCSV = (rows, eol = "\n") => [COLS.join(","), ...rows.map(r => COLS.map(c => cell(r[c])).join(","))].join(eol) + eol;

  /* ---------- Worker ---------- */
  async function api(path, init = {}) {
    const r = await fetch(ADMIN_URL + path, { ...init, headers: { "Content-Type": "application/json", "X-Admin-Password": pw || "", ...(init.headers || {}) } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(j.error || `error ${r.status}`); e.status = r.status; throw e; }
    return j;
  }
  async function loadCSV() {
    const d = await api("/stations");
    csv = { sha: d.sha, rows: parseCSV(d.content), eol: d.content.includes("\r\n") ? "\r\n" : "\n" };
    return csv;
  }

  /* ---------- cambios pendientes ---------- */
  function savePending() { try { localStorage.setItem(PEND_KEY, JSON.stringify(pending)); } catch {} updateBadge(); }
  function addChange(ch, quiet = false) {
    // un único cambio por estación: los campos se acumulan
    const prev = pending.find(p => p.id === ch.id && p.type === ch.type);
    if (prev) Object.assign(prev.fields, ch.fields), prev.label = ch.label;
    else pending.push(ch);
    savePending();
    if (!quiet) toast(`Anotado. Guárdalo con «Guardar», abajo del panel (${pending.length} pendiente${pending.length > 1 ? "s" : ""}).`);
  }
  const rowOf = id => csv?.rows.find(r => r.id === id);
  const ignored = notes => (notes.match(/qc-ignore=([\w,]+)/)?.[1] || "").split(",").filter(Boolean);
  /* quita un campo de un cambio pendiente (y el cambio entero si se queda vacío) */
  function unsetField(id, k) {
    const p = pending.find(x => x.id === id && x.type === "update");
    if (!p) return;
    delete p.fields[k];
    if (!Object.keys(p.fields).length) pending.splice(pending.indexOf(p), 1);
    savePending();
  }
  /* texto de un cambio (lista y mensaje del commit), sacado de los campos para que siga valiendo al deshacer */
  function describe(p) {
    if (p.type !== "update") return p.label;
    const row = rowOf(p.id) || {}, name = BYID.get(p.id)?.base || row.name || p.id;
    const parts = Object.entries(p.fields).map(([k, v]) => {
      if (QNAME[k]) return `${QNAME[k]} ${v === "Deficiente" ? "deficiente" : v === "Contrastada" ? "contrastada" : "sin marca"}`;
      if (k === "active") return v === "0" ? "baja" : "reactivación";
      if (k === "tz_shift") return v === "1" ? "problema de hora" : "sin problema de hora";
      if (k === "notes") {
        const was = ignored(row.notes ?? BYID.get(p.id)?.notes ?? ""), add = ignored(v).filter(x => !was.includes(x));
        return add.length ? `no avisar de ${add.map(x => VNAME[x] || x).join(", ")}` : "notas";
      }
      return { name: "nombre", lat: "latitud", lon: "longitud", alt: "altitud", model: "modelo" }[k] || k;
    });
    return `${name}: ${parts.join(", ")}`;
  }
  function applyChanges(rows) {
    const byId = new Map(rows.map(r => [r.id, r]));
    for (const ch of pending) {
      if (ch.type === "add") {
        if (byId.has(ch.id)) throw new Error(`la estación ${ch.id} ya existe`);
        const r = Object.fromEntries(COLS.map(c => [c, ""]));
        Object.assign(r, ch.fields, { id: ch.id });
        rows.push(r); byId.set(ch.id, r);
      } else {
        let r = byId.get(ch.id);
        if (!r) {   // estación AEMET que entra sola desde la API: se crea su fila
          const s = BYID.get(ch.id);
          if (!s) throw new Error(`no encuentro ${ch.id}`);
          r = Object.fromEntries(COLS.map(c => [c, ""]));
          Object.assign(r, { id: s.id, source: s.src, name: s.base ?? s.name, lat: s.lat.toFixed(5), lon: s.lon.toFixed(5), alt: s.ae ? "" : s.alt ?? "", link: s.link || "", active: "1" });
          rows.push(r); byId.set(ch.id, r);
        }
        Object.assign(r, ch.fields);
      }
    }
    return rows;
  }
  let saving = false;
  async function saveAll() {
    if (!pending.length || saving) return;
    saving = true; updateBadge();
    try {
      await loadCSV();
      const rows = applyChanges(csv.rows.map(r => ({ ...r })));
      const msg = pending.map(describe).join("; ");
      await api("/stations", { method: "PUT", body: JSON.stringify({ content: toCSV(rows, csv.eol), sha: csv.sha, message: msg }) });
      // se recuerda lo guardado para no volver a proponerlo mientras el bucle no lo recoge
      const t = Date.now();
      for (const p of pending) for (const [k, v] of Object.entries(p.fields)) {
        if (k === "notes") for (const x of ignored(v)) done[`${p.id}:ign:${x}`] = t;
        else done[`${p.id}:${k}`] = t;
      }
      try { localStorage.setItem(DONE_KEY, JSON.stringify(done)); } catch {}
      const n = pending.length;
      pending = []; saving = false; savePending();
      await loadCSV().catch(() => {});
      toast(`Guardado${n > 1 ? ` (${n} estaciones)` : ""}. Entra en el mapa en la próxima actualización (≤ 10 min).`, 6000);
      refreshView();
    } catch (e) {
      saving = false; updateBadge();
      toast("No se ha podido guardar: " + e.message, 6000);
    }
  }
  /* vuelve a pintar lo que esté abierto (el editor o la ficha de una estación) */
  function refreshView() {
    if (S.side === "editor") render();
    else if (S.side === "station" && S.sel) openStation(S.sel, false);
  }

  /* ---------- acceso ---------- */
  /* la contraseña, en el gestor de contraseñas del navegador (Chrome: Credential Management API).
     Así no hay que escribirla cada vez y no se guarda en la web (ni en localStorage) */
  const CRED_ID = "editor-aragonwx";
  const canCred = () => "PasswordCredential" in window && !!navigator.credentials;
  async function credFromBrowser() {
    if (!canCred()) return null;
    try { const c = await navigator.credentials.get({ password: true, mediation: "optional" }); return c?.password || null; } catch { return null; }
  }
  function credToBrowser() {
    if (!canCred()) return;
    try { navigator.credentials.store(new PasswordCredential({ id: CRED_ID, password: pw, name: "Editor de la red (AragonWX)" })).catch(() => {}); } catch {}
  }
  async function enter(keep) {
    await loadCSV();
    try { sessionStorage.setItem("aragonwx-pw", pw); if (keep) localStorage.setItem("aragonwx-pw-keep", pw); } catch {}
    document.body.classList.add("editing"); updateBadge(); render();
    remap();
  }
  const remap = () => setTimeout(() => window.render?.(), 0);   // estaciones arrastrables (o ya no)

  async function open(t) {
    tab = t || tab;
    if (pw) return render();
    const saved = await credFromBrowser();   // guardada en el navegador: se entra sin escribirla
    if (saved) {
      pw = saved;
      try { return await enter(); } catch (err) { pw = null; if (err.status !== 401) return showLogin("No se puede conectar con el editor: " + err.message); }
    }
    showLogin();
  }
  function showLogin(msg) {
    openSide("editor", `<div class="eyebrow">Editor de la red</div><h2 class="st-name">Acceso</h2>
      <p class="st-status">Altas, bajas y calidad de las estaciones. Los cambios se guardan en el repositorio.</p>
      <form id="ed-login" class="ed-form" action="#" method="post">
      <input type="text" name="username" autocomplete="username" value="${CRED_ID}" tabindex="-1" aria-hidden="true" style="position:absolute;width:1px;height:1px;opacity:0;pointer-events:none">
      <label class="field">Contraseña<input type="password" name="password" id="ed-pw" autocomplete="current-password" required></label>
      <label class="check small"><input type="checkbox" id="ed-keep"> Recordar en este navegador (no la vuelve a pedir hasta que pulses «salir»; solo en un ordenador tuyo)</label>
      ${msg ? `<p class="bad-txt small">${esc(msg)}</p>` : ""}<button class="btn" type="submit">Entrar</button></form>`);
    $("#ed-pw").focus();
    $("#ed-login").addEventListener("submit", async e => {
      e.preventDefault();
      pw = $("#ed-pw").value;
      try { await enter($("#ed-keep").checked); credToBrowser(); }   // Chrome ofrece guardarla
      catch (err) { pw = null; showLogin(err.status === 401 ? "Contraseña incorrecta." : "No se puede conectar con el editor: " + err.message); }
    });
  }
  function logout() {
    pw = null; try { sessionStorage.removeItem("aragonwx-pw"); localStorage.removeItem("aragonwx-pw-keep"); } catch {}
    try { navigator.credentials?.preventSilentAccess?.(); } catch {}   // al salir, no volver a entrar solo
    document.body.classList.remove("editing"); clearSugg(); clearQC(); closeSide(); updateBadge();
    remap();
  }

  /* ---------- panel del editor ---------- */
  function render() {
    document.body.classList.add("editing");
    openSide("editor", `<div class="eyebrow">Editor de la red <button class="link-btn small" id="ed-out">salir</button></div>
      <h2 class="st-name">Estaciones</h2>
      <div class="seg seg-sm seg-wrap ed-tabs" id="ed-tabs">
        <button data-t="changes">Cambios${pending.length ? ` (${pending.length})` : ""}</button>
        <button data-t="qc">Sospechosas</button><button data-t="rehab">Deficientes</button><button data-t="add">Alta</button><button data-t="sugg">Sugerencias</button></div>
      <div id="ed-body"></div>`);
    $("#ed-out").addEventListener("click", logout);
    $$("#ed-tabs button").forEach(b => { b.classList.toggle("on", b.dataset.t === tab); b.addEventListener("click", () => { tab = b.dataset.t; render(); }); });
    if (tab !== "sugg") clearSugg();
    ({ changes: renderChanges, qc: renderQC, rehab: renderRehab, add: () => renderAdd(), sugg: renderSugg })[tab]();
    if (tab === "qc" && !ringsOn()) setRings(true);   // revisando sospechosas: hacen falta
    if (tab !== "qc") drawQC();   // con la capa encendida, los anillos se ven en cualquier pestaña
  }

  function renderChanges() {
    $("#ed-body").innerHTML = `
      <p class="hint">Abre cualquier estación para cambiar su calidad, el problema de hora, sus notas o darla de baja.
        Para una estación nueva, usa <b>Alta</b> o haz clic en el mapa y «Añadir una estación aquí».</p>
      ${pending.length ? `<ul class="ed-list">${pending.map((p, i) => `<li><span>${esc(describe(p))}</span>
        <button class="link-btn small" data-i="${i}">quitar</button></li>`).join("")}</ul>
        <div class="side-actions"><button class="btn ghost" id="ed-clear">Descartar todo</button></div>`
      : `<p class="st-status">No hay cambios pendientes.</p>`}`;
    $$("#ed-body .ed-list button").forEach(b => b.addEventListener("click", () => { pending.splice(+b.dataset.i, 1); savePending(); render(); }));
    $("#ed-clear")?.addEventListener("click", () => { if (confirm("¿Descartar todos los cambios pendientes?")) { pending = []; savePending(); render(); } });
  }

  /* ---------- alta ---------- */
  function renderAdd(pre = {}) {
    tab = "add";
    $$("#ed-tabs button").forEach(b => b.classList.toggle("on", b.dataset.t === "add"));
    $("#ed-body").innerHTML = `<form id="ed-add" class="ed-form">
      <div class="ed-row"><label class="field">Red<select id="ea-src">${Object.entries(NETS).filter(([k]) => k !== "AEMET")
        .map(([k, n]) => `<option value="${k}" ${pre.src === k ? "selected" : ""}>${n}</option>`).join("")}</select></label>
        <label class="field">Identificador<input id="ea-id" value="${esc(pre.id || "")}" placeholder="p. ej. IZARAG123" required></label></div>
      <button type="button" class="btn ghost" id="ea-probe">Comprobar en la red</button> <span class="hint" id="ea-status"></span>
      <label class="field">Nombre<input id="ea-name" value="${esc(pre.name || "")}" required></label>
      <div class="ed-row"><label class="field">Latitud<input id="ea-lat" value="${pre.lat ?? ""}" required></label>
        <label class="field">Longitud<input id="ea-lon" value="${pre.lon ?? ""}" required></label>
        <label class="field">Altitud (m)<input id="ea-alt" value="${pre.alt ?? ""}"></label></div>
      <button type="button" class="link-btn small" id="ea-pick">◎ Elegir la posición en el mapa</button>
      <label class="field">Enlace<input id="ea-link" value="${esc(pre.link || "")}"></label>
      <div class="ed-row"><label class="field">Modelo<input id="ea-model" value=""></label>
        <label class="field">Notas<input id="ea-notes" value=""></label></div>
      <label class="check"><input type="checkbox" id="ea-tz"> El contador de lluvia se reinicia a otra hora («problema de hora»)</label>
      <div class="side-actions"><button class="btn" type="submit">Añadir a los cambios</button></div></form>`;
    const set = (id, v) => { if (v != null && v !== "") $(id).value = v; };
    const probe = async () => {
      const src = $("#ea-src").value, id = $("#ea-id").value.trim();
      if (!id) return;
      $("#ea-status").textContent = "Comprobando…";
      try {
        const p = await api(`/probe?src=${src}&id=${encodeURIComponent(id)}`);
        if (!p.ok) { $("#ea-status").innerHTML = `<span class="bad-txt">${esc(p.error)}</span>`; return; }
        set("#ea-name", p.name); set("#ea-lat", p.lat != null ? (+p.lat).toFixed(5) : ""); set("#ea-lon", p.lon != null ? (+p.lon).toFixed(5) : "");
        set("#ea-alt", p.alt != null ? Math.round(p.alt) : ""); set("#ea-link", p.link);
        $("#ea-status").innerHTML = `<span class="ok-txt">✓ responde</span>${p.ta != null ? ` · ${fmt(p.ta)} °C` : ""}${p.t ? ` · ${ago(p.t)}` : ""}${p.note ? ` · ${esc(p.note)}` : ""}`;
        if (!$("#ea-alt").value && $("#ea-lat").value) fillAlt();
        showPin();
      } catch (e) { $("#ea-status").innerHTML = `<span class="bad-txt">${esc(e.message)}</span>`; }
    };
    $("#ea-probe").addEventListener("click", probe);
    $("#ea-src").addEventListener("change", () => { const f = LINKS[$("#ea-src").value], id = $("#ea-id").value.trim(); if (f && id) $("#ea-link").value = f(id); });
    $("#ea-id").addEventListener("change", () => { const f = LINKS[$("#ea-src").value], id = $("#ea-id").value.trim(); if (f && id && !$("#ea-link").value) $("#ea-link").value = f(id); });
    $("#ea-pick").addEventListener("click", () => { picking = ll => { $("#ea-lat").value = ll.lat.toFixed(5); $("#ea-lon").value = ll.lng.toFixed(5); fillAlt(); showPin(); }; toast("Haz clic en el mapa para situar la estación."); });
    for (const k of ["#ea-lat", "#ea-lon"]) $(k).addEventListener("change", showPin);
    $("#ed-add").addEventListener("submit", e => {
      e.preventDefault();
      const src = $("#ea-src").value, id = $("#ea-id").value.trim(), lat = +$("#ea-lat").value, lon = +$("#ea-lon").value;
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return toast("Faltan las coordenadas.");
      if (BYID.has(id) || csv?.rows.some(r => r.id === id) || pending.some(p => p.id === id)) return toast(`La estación ${id} ya está en la red.`);
      addChange({ type: "add", id, label: `alta ${NETS[src]} ${id} (${$("#ea-name").value.trim()})`, fields: {
        source: src, name: $("#ea-name").value.trim(), prov: provinceOf(lat, lon), lat: lat.toFixed(5), lon: lon.toFixed(5),
        alt: $("#ea-alt").value.trim(), link: $("#ea-link").value.trim() || (LINKS[src] ? LINKS[src](id) : ""),
        model: $("#ea-model").value.trim(), notes: $("#ea-notes").value.trim(), tz_shift: $("#ea-tz").checked ? "1" : "", active: "1" } });
      tab = "changes"; render();
    });
    if (pre.id && pre.autoprobe) probe();
    else if (pre.lat != null) { showPin(); if (!pre.alt) fillAlt(); }
  }
  async function fillAlt() {
    const lat = +$("#ea-lat")?.value, lon = +$("#ea-lon")?.value;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    try {
      const d = await (await fetch(`https://api.open-meteo.com/v1/elevation?latitude=${lat}&longitude=${lon}`)).json();
      if (d.elevation?.[0] != null && $("#ea-alt") && !$("#ea-alt").value) $("#ea-alt").value = Math.round(d.elevation[0]);
    } catch {}
  }
  function showPin() {
    const lat = +$("#ea-lat")?.value, lon = +$("#ea-lon")?.value;
    pin && map.removeLayer(pin);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || (!lat && !lon)) return;
    pin = L.marker([lat, lon], { icon: L.divIcon({ className: "pin-icon new", html: "<span></span>", iconSize: [22, 22], iconAnchor: [11, 21] }) }).addTo(map);
    if (!map.getBounds().contains([lat, lon])) map.flyTo([lat, lon], Math.max(map.getZoom(), 11));
  }
  function provinceOf(lat, lon) {
    if (!PROV) return "";
    for (const f of PROV.features) {
      const g = f.geometry;
      for (const poly of (g.type === "MultiPolygon" ? g.coordinates : [g.coordinates])) {
        const ring = poly[0]; let inside = false;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const [xi, yi] = ring[i], [xj, yj] = ring[j];
          if ((yi > lat) !== (yj > lat) && lon < (xj - xi) * (lat - yi) / (yj - yi) + xi) inside = !inside;
        }
        if (inside) return f.properties.name;
      }
    }
    return "";
  }

  /* ---------- sospechosas (control de calidad automático) ---------- */
  const VNAME = { ta: "temperatura", tx: "máxima", tn: "mínima", pr: "lluvia", gust: "racha", hr: "humedad" };
  function notesOf(id) {
    const p = pending.find(x => x.id === id && x.type === "update");
    if (p && p.fields.notes != null) return p.fields.notes;
    return csv?.rows.find(r => r.id === id)?.notes ?? (BYID.get(id)?.notes || "");
  }
  function withIgnore(notes, v) {
    const m = notes.match(/qc-ignore=([\w,]+)/);
    const set = new Set(m ? m[1].split(",") : []);
    set.add(v);
    const tok = "qc-ignore=" + [...set].join(",");
    return m ? notes.replace(m[0], tok) : (notes ? notes + " " : "") + tok;
  }
  function withoutIgnore(notes, v) {
    const m = notes.match(/qc-ignore=([\w,]+)/);
    if (!m) return notes;
    const rest = m[1].split(",").filter(x => x && x !== v);
    return (rest.length ? notes.replace(m[0], "qc-ignore=" + rest.join(",")) : notes.replace(m[0], "")).replace(/\s+/g, " ").trim();
  }
  /* estado de un aviso: "bad"/"skip" anotado sin guardar, "saved" ya guardado, o null */
  function flagState(id, f) {
    const p = pending.find(x => x.id === id && x.type === "update")?.fields || {};
    if (f.qcol && p[f.qcol] === "Deficiente") return "bad";
    if (p.notes != null && ignored(p.notes).includes(f.var)) return "skip";
    if ((f.qcol && done[`${id}:${f.qcol}`]) || done[`${id}:ign:${f.var}`]) return "saved";
    return null;
  }
  function undoFlag(id, f, st) {
    if (st === "bad") return unsetField(id, f.qcol);
    const orig = rowOf(id)?.notes ?? (BYID.get(id)?.notes || ""), now = withoutIgnore(notesOf(id), f.var);
    if (now === orig) unsetField(id, "notes");
    else addChange({ type: "update", id, label: "", fields: { notes: now } }, true);
  }
  const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
  /* Las sospechosas van con la variable del mapa: mientras se edita la red, el mapa marca con un anillo las
     de la variable que se está viendo (rojo: por encima de sus vecinas; azul: por debajo). Clic en el anillo:
     marcar Deficiente / Descartar, informe de 30 días frente a las vecinas y salto a la siguiente. */
  let qcData = null, qcTs = 0, qcLayer = null, qcRings = new Map(), qcOrder = [];
  const QVARS = ["tx", "tn", "ta", "pr", "gust", "hr"];
  const QLAB = { tx: "Máxima", tn: "Mínima", ta: "Actual", pr: "Lluvia", gust: "Racha", hr: "Humedad" };
  const MAPQ = { ta: "ta", tx: "tx", xa: "tx", tn: "tn", na: "tn", pr: "pr", p1: "pr", p24: "pr", gust: "gust", hr: "hr" };
  const qVar = () => MAPQ[S.v] || null;
  async function ensureQC(force = false) {
    if (force || !qcData || Date.now() - qcTs > 9 * 60e3) {
      try { qcData = await getJSON(DATA_URL + "qc.json" + bust()); qcTs = Date.now(); } catch { if (!qcData) return null; }
    }
    return qcData;
  }
  const devOf = f => (f.dev != null ? f.dev : f.value != null && f.ref != null ? f.value - f.ref : null);
  const devTxt = (f, v) => { const d = devOf(f); return d == null ? "" : `${d > 0 ? "+" : ""}${fmt(d, v === "gust" || v === "hr" ? 0 : 1)} ${VARS[v]?.unit || ""}`; };
  /* avisos abiertos (sin guardar todavía) de una variable, el más desviado primero */
  function qcItems(v) {
    const out = [];
    for (const [id, e] of Object.entries(qcData?.stations || {}))
      e.flags.forEach((f, i) => { if (f.var === v && flagState(id, f) !== "saved") out.push({ id, e, f, i }); });
    return out.sort((a, b) => Math.abs(devOf(b.f) ?? 0) - Math.abs(devOf(a.f) ?? 0)
      || (b.f.daily ? 1e4 + b.f.n : b.f.days * 100 + b.f.today) - (a.f.daily ? 1e4 + a.f.n : a.f.days * 100 + a.f.today));
  }
  function clearQC() { qcLayer && map.removeLayer(qcLayer); qcLayer = null; qcRings = new Map(); qcOrder = []; }

  /* ---- informe: la estación frente a sus vecinas en los últimos 30 días cerrados (history/) ---- */
  const HKEY = { tx: "x", tn: "n", pr: "p", gust: "w" }, QPOSV = { tx: 0, ta: [0, 1], tn: 1, pr: 2, gust: 3 };
  const km = (a, b) => Math.hypot((a.lat - b.lat) * 111.2, (a.lon - b.lon) * 111.2 * Math.cos(a.lat * Math.PI / 180));
  const median = a => { const s = a.filter(x => x != null).sort((x, y) => x - y), m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : null; };
  function neighbours(s, v, n = 8) {
    const q = QPOSV[v];
    const twins = new Set(DUP.get(s.id)?.[2] || []);   // la misma estación en otra red no es una vecina
    return STATIONS.filter(o => o.id !== s.id && !twins.has(o.id) && o.st !== "na" && km(s, o) <= 25
        && !(s.alt != null && o.alt != null && Math.abs(s.alt - o.alt) >= 300)
        && qFlag(o.q, q) !== "D")
      .map(o => ({ o, d: km(s, o) })).sort((a, b) => a.d - b.d).slice(0, n * 3);
  }
  function spark(diffs, lim) {
    const w = 6, h = 34, mid = h / 2, sc = mid / Math.max(lim, ...diffs.map(d => Math.abs(d ?? 0)));
    return `<svg class="eq-spark" width="${diffs.length * w}" height="${h}" viewBox="0 0 ${diffs.length * w} ${h}">
      <line x1="0" y1="${mid}" x2="${diffs.length * w}" y2="${mid}" stroke="currentColor" stroke-opacity=".3"/>
      ${diffs.map((d, i) => d == null ? "" : `<rect x="${i * w + 1}" y="${d > 0 ? mid - d * sc : mid}" width="${w - 2}" height="${Math.max(1, Math.abs(d) * sc)}" fill="${d > 0 ? "#e03131" : "#1c7ed6"}"/>`).join("")}</svg>`;
  }
  async function report(id, v) {
    const s = BYID.get(id);
    if (!s) return `<p class="small">La estación no está ahora en el mapa.</p>`;
    const nb = neighbours(s, v);
    if (!HKEY[v]) {   // actual y humedad: no hay histórico, se compara con las vecinas ahora
      const live = nb.filter(x => x.o.st === "ok" && x.o[v] != null).slice(0, 8);
      if (!live.length) return `<p class="small">Sin vecinas con dato ahora (≤ 25 km, altitud parecida).</p>`;
      const ref = median(live.map(x => x.o[v]));
      return `<p class="small"><b>Ahora</b>: ${fmt(s[v], v === "hr" ? 0 : 1)} frente a la mediana de ${live.length} vecinas, ${fmt(ref, v === "hr" ? 0 : 1)} ${VARS[v].unit}.
        Esta variable no se guarda en el histórico: para los últimos 30 días mira su máxima y su mínima.</p>
        <table class="eq-nb">${live.slice(0, 6).map(x => `<tr><td>${esc(x.o.name)}</td><td>${fmt(x.d, 0)} km</td><td>${fmt(x.o[v], v === "hr" ? 0 : 1)}</td></tr>`).join("")}</table>`;
    }
    const key = HKEY[v], days = [];
    for (let k = 30; k >= 1; k--) days.push(new Date(Date.now() - k * 864e5).toLocaleDateString("sv-SE", { timeZone: "Europe/Madrid" }));
    const docs = new Map();
    for (const mon of [...new Set(days.map(d => d.slice(0, 7)))]) docs.set(mon, await loadMonth(mon));
    const val = (sid, day) => { const d = docs.get(day.slice(0, 7)); const k = d?.days.indexOf(day); return k >= 0 ? d.data[sid]?.[key]?.[k] ?? null : null; };
    const mine = days.map(d => val(id, d));
    if (mine.filter(x => x != null).length < 5)
      return `<p class="small">Pocos días en el histórico (${mine.filter(x => x != null).length} de 30)${s.src === "AEMET" ? ": AEMET se guarda aparte (aemet-explorer)" : ""}.</p>`;
    const used = nb.filter(x => days.filter(d => val(x.o.id, d) != null).length >= 10).slice(0, 8);
    if (used.length < 2) return `<p class="small">Menos de 2 vecinas con histórico suficiente (≤ 25 km, altitud parecida).</p>`;
    const ref = days.map(d => { const vs = used.map(x => val(x.o.id, d)).filter(x => x != null); return vs.length >= 2 ? median(vs) : null; });
    const pairs = days.map((d, i) => (mine[i] != null && ref[i] != null ? [mine[i], ref[i]] : null));
    // tabla: cada una en los mismos días comparados (los que tiene la estación)
    const cmp = days.filter((d, i) => pairs[i]);
    const agg = sid => { const vs = cmp.map(d => val(sid, d)).filter(y => y != null);
      return vs.length ? (v === "pr" ? vs.reduce((a, b) => a + b, 0) : vs.reduce((a, b) => a + b, 0) / vs.length) : null; };
    const dec = v === "gust" ? 0 : 1;
    const n = cmp.length, nbTxt = `<tr class="eq-me"><td>${esc(s.name)} (esta)</td><td></td><td>${s.alt != null ? s.alt + " m" : ""}</td><td>${fmt(agg(id), dec)}</td></tr>`
      + used.slice(0, 6).map(x => `<tr><td>${esc(x.o.name)}</td><td>${fmt(x.d, 0)} km</td><td>${x.o.alt != null ? x.o.alt + " m" : ""}</td><td>${fmt(agg(x.o.id), dec)}</td></tr>`).join("");
    let head;
    if (v === "pr") {
      const tot = pairs.reduce((a, p) => a + (p ? p[0] : 0), 0), tref = pairs.reduce((a, p) => a + (p ? p[1] : 0), 0);
      const solo = pairs.filter(p => p && p[0] >= 1 && p[1] < 0.2).length, dry = pairs.filter(p => p && p[0] < 0.2 && p[1] >= 1).length;
      head = `<p class="small"><b>${n} días</b> comparados con ${used.length} vecinas: ha acumulado <b>${fmt(tot)} mm</b> frente a ${fmt(tref)} mm de la mediana
        (${tref > 0.5 ? `${fmt(100 * tot / tref, 0)} %` : "las vecinas casi sin lluvia"}).
        ${solo ? `<b>${solo}</b> ${solo === 1 ? "día" : "días"} con lluvia que las vecinas no marcan. ` : ""}${dry ? `<b>${dry}</b> ${dry === 1 ? "día" : "días"} seca con las vecinas mojadas.` : ""}</p>
        ${spark(pairs.map(p => (p ? p[0] - p[1] : null)), 5)}`;
    } else {
      const diffs = pairs.map(p => (p ? p[0] - p[1] : null)), dd = diffs.filter(x => x != null);
      const lim = v === "gust" ? 20 : 2, mean = dd.reduce((a, b) => a + b, 0) / dd.length;
      const over = dd.filter(x => x > lim).length, under = dd.filter(x => x < -lim).length, u = VARS[v].unit;
      head = `<p class="small"><b>${n} días</b> comparados con la mediana de ${used.length} vecinas: de media <b>${mean > 0 ? "+" : ""}${fmt(mean, v === "gust" ? 0 : 1)} ${u}</b>.
        ${over ? `<b>${over}</b> ${over === 1 ? "día" : "días"} más de ${lim} ${u} por encima. ` : ""}${under ? `<b>${under}</b> ${under === 1 ? "día" : "días"} más de ${lim} ${u} por debajo.` : ""}
        ${Math.abs(mean) > lim && over + under >= n * 0.7 ? "<br>Desviación constante: apunta a sensor mal situado o mal calibrado." : ""}</p>
        ${spark(diffs, lim)}`;
    }
    return `${head}<p class="r-meta">${days[0].slice(8)}/${days[0].slice(5, 7)} – ${days[29].slice(8)}/${days[29].slice(5, 7)} · barras: diferencia diaria con sus vecinas</p>
      <table class="eq-nb"><tr><th>Vecina</th><th></th><th></th><th>${v === "pr" ? "Total" : "Media"}</th></tr>${nbTxt}</table>`;
  }

  /* ---- acciones sobre un aviso ---- */
  function markBad(id, f) { addChange({ type: "update", id, label: "", fields: { [f.qcol]: "Deficiente" } }, true); }
  function markSkip(id, f) { addChange({ type: "update", id, label: "", fields: { notes: withIgnore(notesOf(id), f.var) } }, true); }
  const STXT = { bad: "Deficiente · sin guardar", skip: "Descartado · sin guardar", saved: "Guardado" };
  function actionsHTML(id, f, withNext) {
    const st = flagState(id, f);
    return `<div class="ed-btns">${st
      ? `<span class="badge ${st === "saved" ? "ok" : "warn"}">✓ ${STXT[st]}</span>${st !== "saved" ? `<button class="link-btn small" data-a="undo">deshacer</button>` : ""}`
      : `${f.qcol ? `<button class="btn sm" data-a="bad">${cap(VNAME[f.var])} deficiente</button>` : ""}<button class="btn ghost sm" data-a="skip">Descartar</button>`}
      <button class="btn ghost sm" data-a="rep">Informe 30 días</button><button class="link-btn small" data-a="card">ficha</button>
      ${withNext ? `<button class="link-btn small" data-a="next">siguiente →</button>` : ""}</div><div class="eq-rep" hidden></div>`;
  }
  /* engancha los botones de un bloque (popup o fila de la lista) */
  function bindActions(root, id, f, after) {
    root.querySelector("[data-a=bad]")?.addEventListener("click", () => { markBad(id, f); after(true); });
    root.querySelector("[data-a=skip]")?.addEventListener("click", () => { markSkip(id, f); after(true); });
    root.querySelector("[data-a=undo]")?.addEventListener("click", () => { undoFlag(id, f, flagState(id, f)); after(false); });
    root.querySelector("[data-a=card]")?.addEventListener("click", () => { if (BYID.get(id)) openStation(id, false); });
    root.querySelector("[data-a=next]")?.addEventListener("click", () => goNext(id));
    const rb = root.querySelector("[data-a=rep]"), box = root.querySelector(".eq-rep");
    rb?.addEventListener("click", async () => {
      if (!box.hidden) { box.hidden = true; return; }
      box.hidden = false; box.innerHTML = `<p class="small">Calculando…</p>`;
      try { box.innerHTML = await report(id, f.var); } catch (e) { box.innerHTML = `<p class="small">No se pudo calcular: ${esc(e.message)}</p>`; }
      qcRings.get(id)?.getPopup()?.update();
    });
  }
  function openRing(id, fly = true) {
    const r = qcRings.get(id);
    if (!r) return;
    if (fly) map.flyTo(r.getLatLng(), Math.max(map.getZoom(), 11), { duration: 0.5 });
    setTimeout(() => r.openPopup(), fly ? 550 : 0);
  }
  function goNext(id) {
    const k = qcOrder.indexOf(id);
    const nxt = qcOrder.slice(k + 1).concat(qcOrder.slice(0, k)).find(x => { const it = qcItems(qVar()).find(y => y.id === x); return it && !flagState(it.id, it.f); });
    if (nxt) openRing(nxt); else toast("No quedan sospechosas sin revisar en esta variable.");
  }
  /* tras marcar: se repintan anillos y lista, y se pasa a la siguiente sin revisar */
  async function afterAction(id, advance) {
    map.closePopup();
    if (S.side === "editor" && tab === "qc") await renderQC(false);   // repinta también los anillos
    else await drawQC();
    if (advance) goNext(id); else openRing(id, false);
  }

  /* ---- anillos en el mapa (con la capa «Anillos de estaciones sospechosas»; se enciende sola en la
     pestaña «Sospechosas» y se recuerda) ---- */
  const RINGS_KEY = "aragonwx-qcrings";
  const ringsOn = () => !!$("#lyr-qcrings")?.checked;
  function setRings(on) {
    const cb = $("#lyr-qcrings");
    if (!cb) return;
    cb.checked = on;
    try { localStorage.setItem(RINGS_KEY, on ? "1" : "0"); } catch {}
  }
  queueMicrotask(() => {
    const cb = $("#lyr-qcrings");
    if (!cb) return;
    try { cb.checked = localStorage.getItem(RINGS_KEY) === "1"; } catch {}
    cb.addEventListener("change", () => { setRings(cb.checked); drawQC(); });
  });
  async function drawQC() {
    if (!pw || !document.body.classList.contains("editing") || !ringsOn()) return clearQC();
    await ensureQC();
    clearQC();
    const v = qVar();
    if (!v || S.mode !== "now") return;
    const items = qcItems(v);
    qcLayer = L.layerGroup().addTo(map);
    for (const { id, e, f } of items) {
      const s = BYID.get(id);
      if (!s) continue;
      const st = flagState(id, f), d = devOf(f);
      const col = st ? "#868e96" : d == null ? "#f08c00" : d > 0 ? "#e03131" : "#1c7ed6";
      const r = L.circleMarker([s.lat, s.lon], { radius: 17, weight: 3, color: col, dashArray: st ? "4 4" : null,
        fill: true, fillOpacity: 0, bubblingMouseEvents: false });
      r.bindTooltip(`${esc(e.name)}${d != null ? ` · ${devTxt(f, v)}` : ""}`, { direction: "top", offset: [0, -14], opacity: 0.95 });
      r.bindPopup(() => {
        const div = document.createElement("div");
        div.className = "eq-pop";
        div.innerHTML = `<b>${esc(e.name)}</b> ${d != null ? `<span class="eq-dev ${d > 0 ? "up" : "down"}">${devTxt(f, v)}</span>` : ""}
          <div class="r-meta">${NETS[e.src] || e.src} · ${esc(id)}</div>
          <p class="small">${esc(f.msg)}</p>
          <div class="r-meta">${f.daily ? `<span class="eq-tag">Sesgo</span> ${esc(f.meta)}` : `${f.today} pasadas hoy · ${f.days} ${f.days === 1 ? "día" : "días"} esta semana`}</div>
          ${actionsHTML(id, f, true)}`;
        bindActions(div, id, f, adv => afterAction(id, adv));
        return div;
      }, { maxWidth: 360, minWidth: 280, autoPanPadding: [40, 40] });
      r.on("click", () => {
        const li = $(`#eq-list li[data-id="${CSS.escape(id)}"]`);
        $$("#eq-list li.eq-hot").forEach(x => x.classList.remove("eq-hot"));
        if (li) { li.classList.add("eq-hot"); li.scrollIntoView({ block: "center", behavior: "smooth" }); }
      });
      qcLayer.addLayer(r); qcRings.set(id, r); qcOrder.push(id);
    }
  }

  /* ---- pestaña «Sospechosas»: la lista de la variable del mapa ---- */
  async function renderQC(reload = true) {
    if (reload || !qcData) {
      $("#ed-body").innerHTML = `<p class="hint">Estaciones que se apartan de sus vecinas de forma repetida (en directo o con
        <b>sesgo</b> en los últimos 14 días cerrados). Van con la variable del mapa: cambia a mínimas, lluvia… y verás las
        de esa variable con un anillo (<b style="color:#e03131">rojo</b>: por encima de sus vecinas; <b style="color:#1c7ed6">azul</b>: por debajo).
        Clic en un anillo para marcarla, ver el <b>informe de 30 días</b> y saltar a la siguiente. Guárdalo todo junto con «Guardar».</p>
        <div class="seg seg-sm seg-wrap" id="eq-vars"></div>
        <p class="st-status" id="eq-info">Cargando…</p><ul class="ed-sugg" id="eq-list"></ul>`;
      if (!(await ensureQC(reload))) { $("#eq-info").textContent = "Todavía no hay resultados del control de calidad."; return; }
      if (tab !== "qc" || S.side !== "editor") return;
    }
    const v = qVar();
    $("#eq-vars").innerHTML = QVARS.map(x => `<button data-v="${x}" class="${x === v ? "on" : ""}">${QLAB[x]} (${qcItems(x).filter(it => !flagState(it.id, it.f)).length})</button>`).join("");
    $$("#eq-vars button").forEach(b => b.addEventListener("click", () => { if (S.mode !== "now") setMode("now"); setVar(b.dataset.v); }));
    if (!v) {
      $("#eq-info").textContent = "Pon en el mapa una de estas variables para ver sus sospechosas.";
      $("#eq-list").innerHTML = ""; return;
    }
    const items = qcItems(v);
    const left = items.filter(it => !flagState(it.id, it.f)).length;
    $("#eq-info").textContent = items.length
      ? `${left} por revisar en ${QLAB[v].toLowerCase()}${items.length > left ? ` · ${items.length - left} marcadas sin guardar` : ""} · ${new Date(qcData.generated).toLocaleString("es-ES", { hour: "2-digit", minute: "2-digit", day: "numeric", month: "short" })}`
      : `Ninguna sospechosa en ${QLAB[v].toLowerCase()}.`;
    $("#eq-list").innerHTML = items.map(({ id, e, f, i }) => {
      const d = devOf(f);
      return `<li data-id="${esc(id)}" data-i="${i}" class="eq-item"><div style="flex:1">
        <span class="r-name">${esc(e.name)}</span> ${d != null ? `<span class="eq-dev ${d > 0 ? "up" : "down"}">${devTxt(f, v)}</span>` : ""}
        <span class="r-meta">${NETS[e.src] || e.src} · ${esc(id)}</span>
        <div class="eq-flag${flagState(id, f) ? " eq-done" : ""}"><span class="small">${esc(f.msg)}</span>
          <span class="r-meta">${f.daily ? `<span class="eq-tag">Sesgo</span> ${esc(f.meta)}` : `${f.today} pasadas hoy · ${f.days} ${f.days === 1 ? "día" : "días"} esta semana`}</span>
          ${actionsHTML(id, f, false)}</div>
      </div><button class="btn ghost sm" data-a="see" title="Centrar el mapa en ella y sus vecinas">Ver</button></li>`;
    }).join("");
    $$("#eq-list li").forEach(li => {
      const id = li.dataset.id, f = qcData.stations[id].flags[+li.dataset.i];
      li.querySelector("[data-a=see]").addEventListener("click", () => {
        if (!qcRings.has(id)) return toast("Esta estación no está ahora en el mapa.");
        $$("#eq-list li.eq-hot").forEach(x => x.classList.remove("eq-hot"));
        li.classList.add("eq-hot"); openRing(id);
      });
      bindActions(li, id, f, () => { const y = $("#side-body").scrollTop; renderQC(false).then(() => { $("#side-body").scrollTop = y; }); });
    });
    await drawQC();
  }

  /* ---------- deficientes: ¿vuelven a dar datos buenos? (rehab.json, una vez al día) ---------- */
  const RVAR = { x: ["máxima", "°C"], n: ["mínima", "°C"], p: ["lluvia", "mm"], w: ["racha", "km/h"] };
  const RVERD = {
    ok: ["Parece recuperada", "ok"], mixed: ["Dudosa: unos días bien y otros no", "warn"], bad: ["Sigue mal", "bad"],
    few: ["Pocos días para comparar", ""], nonb: ["Sin vecinas fiables cerca", ""], nodata: ["Sin datos estos días", ""],
  };
  const REST = ["few", "nonb", "nodata"];
  let rehabFilter = "ok";
  async function renderRehab() {
    $("#ed-body").innerHTML = `<p class="hint">Variables marcadas como <b>Deficiente</b>, comparadas día a día con la mediana
      de sus vecinas fiables en los últimos 14 días cerrados. Si una estación se ha arreglado, aquí se ve y puedes quitarle la marca.
      Ojo en invierno con la máxima: un sensor al sol apenas se pasa con el sol bajo.</p>
      <div class="seg seg-sm seg-wrap" id="er-f"><button data-f="ok">Recuperadas</button><button data-f="mixed">Dudosas</button>
        <button data-f="bad">Siguen mal</button><button data-f="rest">Sin comparar</button><button data-f="all">Todas</button></div>
      <p class="st-status" id="er-info">Cargando…</p><ul class="ed-sugg" id="er-list"></ul>`;
    let q;
    try { q = await getJSON(DATA_URL + "rehab.json" + bust()); }
    catch { $("#er-info").textContent = "Todavía no hay revisión de las deficientes (la hace el bucle una vez al día)."; return; }
    const pend = (id, k) => pending.find(p => p.id === id && p.type === "update")?.fields[k] === "";
    const all = Object.entries(q.stations).flatMap(([id, st]) => st.vars.map(e => ({ id, st, e })))
      .filter(({ id, e }) => !done[`${id}:${e.qcol}`]);
    const inF = (f, v) => f === "all" || (f === "rest" ? REST.includes(v) : v === f);
    $$("#er-f button").forEach(b => {
      b.textContent += ` (${all.filter(({ e }) => inF(b.dataset.f, e.verdict)).length})`;
      b.classList.toggle("on", b.dataset.f === rehabFilter);
      b.addEventListener("click", () => { rehabFilter = b.dataset.f; renderRehab(); });
    });
    const order = { ok: 0, mixed: 1, bad: 2, few: 3, nonb: 4, nodata: 5 };
    const share = e => e.good / (e.n || 1);
    const items = all.filter(({ e }) => inF(rehabFilter, e.verdict))
      .sort((a, b) => order[a.e.verdict] - order[b.e.verdict] || share(b.e) - share(a.e) || a.st.name.localeCompare(b.st.name));
    const d = s => new Date(s + "T12:00").toLocaleDateString("es-ES", { day: "numeric", month: "short" });
    $("#er-info").textContent = `${items.length} variables · del ${d(q.days[0])} al ${d(q.days[1])}`;
    const num = (v, dd = 1) => (v == null ? "–" : fmt(v, dd));
    const stats = e => {
      const u = RVAR[e.var][1];
      const b = e.var === "w" ? `racha ×${num(e.bias, 2)} la de sus vecinas`
        : `sesgo ${signed(e.bias)} ${u}${e.mad != null ? ` · error medio ${num(e.mad)} ${u}` : ""}${e.peak != null ? ` · peor día ${signed(e.peak)} ${u}` : ""}`;
      return `${e.good} de ${e.n} días bien · ${b} · ${e.nb} vecinas`;
    };
    const dots = e => (e.series || []).map(s => s
      ? `<span class="er-d ${s[3] ? "ok" : "bad"}" title="${s[0].split("-").reverse().join("/")}: ${num(s[1])} frente a ${num(s[2])} ${RVAR[e.var][1]} de sus vecinas"></span>`
      : `<span class="er-d" title="sin comparar"></span>`).join("");
    $("#er-list").innerHTML = items.slice(0, 400).map(({ id, st, e }, i) => {
      const [txt, cls] = RVERD[e.verdict] || [e.verdict, ""];
      return `<li data-i="${i}" class="eq-item"><div style="flex:1">
        <span class="r-name">${esc(st.name)}</span><span class="r-meta">${NETS[st.src] || st.src} · ${esc(id)} · ${RVAR[e.var][0]} deficiente</span>
        <div class="eq-flag er-${cls || "none"}"><span class="small"><span class="badge ${cls}">${txt}</span>${e.frozen ? " · serie congelada" : ""}</span>
          ${e.n ? `<span class="r-meta">${stats(e)}</span><span class="er-dots">${dots(e)}</span>` : ""}
          <div class="ed-btns">${pend(id, e.qcol)
            ? `<span class="badge warn">✓ Sin «Deficiente» · sin guardar</span><button class="link-btn small" data-a="undo">deshacer</button>`
            : `<button class="btn sm${e.verdict === "ok" ? "" : " ghost"}" data-a="clear">Quitar «Deficiente» de la ${RVAR[e.var][0]}</button>`}</div></div>
      </div><button class="btn ghost sm" data-a="see">Ver</button></li>`;
    }).join("");
    $$("#er-list li").forEach(li => {
      const { id, st, e } = items[+li.dataset.i];
      li.querySelector("[data-a=see]").addEventListener("click", () => {
        const s = BYID.get(id);
        if (s) { map.flyTo([s.lat, s.lon], 12); openStation(id, false); }
      });
      const keep = () => { const y = $("#side-body").scrollTop; renderRehab().then(() => { $("#side-body").scrollTop = y; }); };
      li.querySelector("[data-a=clear]")?.addEventListener("click", () => {
        addChange({ type: "update", id, label: "", fields: { [e.qcol]: "" } }, true);
        keep();
      });
      li.querySelector("[data-a=undo]")?.addEventListener("click", () => { unsetField(id, e.qcol); keep(); });
    });
  }

  /* ---------- sugerencias ---------- */
  async function renderSugg() {
    $("#ed-body").innerHTML = `<p class="hint">Estaciones de aficionados en Aragón que no están en la red. Se buscan cada día
      en Wunderground, Meteoclimatic y Holfuy (WeatherCloud no publica un listado).</p>
      <div class="ed-row"><select id="es-src"><option value="">Todas las redes</option><option>WU</option><option>MC</option><option>HOLFUY</option></select>
      <label class="check"><input type="checkbox" id="es-dup"> Incluir posibles duplicados</label></div>
      <p class="st-status" id="es-info">Cargando…</p><ul class="ed-sugg" id="es-list"></ul>`;
    try { sugg ||= await getJSON(DISCOVER_URL + bust()); }
    catch { $("#es-info").textContent = "Todavía no hay sugerencias: lanza el workflow discover-stations."; return; }
    const draw = () => {
      const src = $("#es-src").value, dup = $("#es-dup").checked;
      const items = sugg.candidates.filter(c => (!src || c.src === src) && (dup || !c.dup) && !BYID.has(c.id) && !pending.some(p => p.id === c.id));
      $("#es-info").textContent = `${items.length} sugerencias · búsqueda del ${new Date(sugg.generated).toLocaleDateString("es-ES")}`;
      $("#es-list").innerHTML = items.slice(0, 300).map(c => `<li data-id="${esc(c.id)}">
        <div><span class="r-name">${esc(c.name || c.id)}</span>
        <span class="r-meta">${NETS[c.src]} · ${esc(c.id)}${c.last ? ` · ${ago(c.last)}` : ""}${c.near ? ` · a ${fmt(c.near.km, 1)} km de ${esc(c.near.name)}` : ""}</span>
        ${c.dup ? `<span class="badge warn">posible duplicado de ${esc(c.near.name)} (${NETS[c.near.src] || c.near.src})</span>` : ""}</div>
        <div class="ed-btns"><button class="btn ghost sm" data-a="see">Ver</button><button class="btn sm" data-a="add">Añadir</button></div></li>`).join("");
      $$("#es-list li").forEach(li => {
        const c = sugg.candidates.find(x => x.id === li.dataset.id);
        li.querySelector("[data-a=see]").addEventListener("click", () => map.flyTo([c.lat, c.lon], 12));
        li.querySelector("[data-a=add]").addEventListener("click", () => renderAdd({ ...c, autoprobe: c.src !== "HOLFUY" }));
      });
      clearSugg();
      suggLayer = L.layerGroup(items.map(c => L.circleMarker([c.lat, c.lon], { radius: 6, weight: 2, color: c.dup ? "#f08c00" : "#e8590c", fillOpacity: 0.1 })
        .bindTooltip(`${esc(c.name || c.id)} · ${NETS[c.src]} (sugerencia)`).on("click", () => renderAdd({ ...c, autoprobe: c.src !== "HOLFUY" })))).addTo(map);
    };
    $("#es-src").addEventListener("change", draw);
    $("#es-dup").addEventListener("change", draw);
    draw();
  }
  function clearSugg() { suggLayer && map.removeLayer(suggLayer); suggLayer = null; }

  /* ---------- formulario dentro de la ficha de una estación ---------- */
  function stationForm(st) {
    if (!pw) return;
    if (!csv) { loadCSV().then(() => { if (S.sel === st.id) stationForm(st); }).catch(() => {}); return; }
    const row = csv?.rows.find(r => r.id === st.id) || {};
    const pend = pending.find(p => p.id === st.id && p.type === "update")?.fields || {};
    const val = k => pend[k] ?? row[k] ?? "";
    const qsel = (k, label) => `<label class="field">${label}<select data-k="${k}">${QOPT.map(([v, t]) => `<option value="${v}" ${val(k) === v ? "selected" : ""}>${t}</option>`).join("")}</select></label>`;
    const active = (val("active") || "1") === "1";
    const box = document.createElement("section");
    box.className = "ed-box";
    box.innerHTML = `<h3 class="block-title">Editar ${pend && Object.keys(pend).length ? `<span class="badge warn">cambios sin guardar</span>` : ""}</h3>
      <form class="ed-form" id="es-form">
      <label class="field">Nombre<input data-k="name" value="${esc(val("name") || st.base || st.name)}"></label>
      <div class="ed-row">${qsel("q_tmax", "Calidad máx.")}${qsel("q_tmin", "Calidad mín.")}</div>
      <div class="ed-row">${qsel("q_prec", "Calidad lluvia")}${qsel("q_wind", "Calidad viento")}</div>
      <label class="check"><input type="checkbox" data-k="tz_shift" ${val("tz_shift") === "1" || (!row.id && st.tzs) ? "checked" : ""}> Problema de hora (contador de lluvia desfasado)</label>
      <div class="ed-row"><label class="field">Modelo<input data-k="model" value="${esc(val("model"))}"></label>
        <label class="field">Notas<input data-k="notes" value="${esc(val("notes"))}"></label></div>
      <div class="ed-row"><label class="field">Latitud<input data-k="lat" value="${esc(val("lat") || st.lat)}"></label>
        <label class="field">Longitud<input data-k="lon" value="${esc(val("lon") || st.lon)}"></label>
        <label class="field">Altitud<input data-k="alt" value="${esc(val("alt") || (st.ae ? "" : st.alt ?? ""))}"${st.ae && st.alt != null ? ` placeholder="≈ ${Math.round(st.alt)} (MDT)"` : ""}></label></div>
      <div class="side-actions"><button class="btn" type="submit">Anotar el cambio</button>
        <button class="btn ghost" type="button" id="es-active">${active ? "Dar de baja" : "Reactivar"}</button></div></form>`;
    $("#side-body").appendChild(box);
    $("#es-form").addEventListener("submit", e => {
      e.preventDefault();
      const fields = {};
      $$("#es-form [data-k]").forEach(el => {
        const k = el.dataset.k, v = el.type === "checkbox" ? (el.checked ? "1" : "") : el.value.trim();
        if (v !== (row[k] ?? "") || !row.id) fields[k] = v;
      });
      if (!Object.keys(fields).length) return toast("No has cambiado nada.");
      addChange({ type: "update", id: st.id, label: "", fields });
      openStation(st.id, false);
    });
    $("#es-active").addEventListener("click", () => {
      addChange({ type: "update", id: st.id, label: "", fields: { active: active ? "0" : "1" } });
      openStation(st.id, false);
    });
  }

  /* estación arrastrada en el mapa (modo edición): aviso con lo que cambia y confirmación; si se
     cancela, vuelve a su sitio (back) */
  let movePop = null;
  function dragged(st, ll, back) {
    if (!pw) return back();
    const lat = +ll.lat.toFixed(5), lon = +ll.lng.toFixed(5);
    const d = map.distance([st.lat, st.lon], [lat, lon]);
    const dist = d >= 1000 ? `${(d / 1000).toFixed(2).replace(".", ",")} km` : `${Math.round(d)} m`;
    let ok = false;
    movePop?.remove();
    movePop = L.popup({ closeOnClick: false, autoClose: true, className: "move-pop", maxWidth: 300 })
      .setLatLng([lat, lon])
      .setContent(`<div class="move-q"><b>⚠ ¿Mover «${esc(st.base || st.name)}» aquí?</b>
        <p>Se desplaza <b>${dist}</b>: de ${st.lat.toFixed(5)}, ${st.lon.toFixed(5)} a <b>${lat.toFixed(5)}, ${lon.toFixed(5)}</b>.
        Se anota como cambio pendiente (guárdalo con «Guardar» en el editor).${st.ae ? " La altitud se recalcula sola con el relieve." : " La altitud no cambia: si hace falta, cámbiala en su ficha."}</p>
        <div class="side-actions"><button class="btn" id="mv-ok">Mover aquí</button><button class="btn ghost" id="mv-no">Cancelar</button></div></div>`)
      .on("remove", () => { if (!ok) back(); movePop = null; })
      .openOn(map);
    $("#mv-ok").addEventListener("click", () => {
      ok = true;
      const fields = { lat: lat.toFixed(5), lon: lon.toFixed(5) };
      const prov = provinceOf(lat, lon);
      if (prov && prov !== (rowOf(st.id)?.prov ?? st.prov)) fields.prov = prov;
      addChange({ type: "update", id: st.id, label: "", fields });
      st.lat = lat; st.lon = lon; delete st._ar;   // en el mapa ya en su sitio nuevo
      map.closePopup(movePop);
      window.render?.();
    });
    $("#mv-no").addEventListener("click", () => map.closePopup(movePop));
  }

  function pointButton(lat, lon) {
    if (!pw) return "";
    return `<button class="btn ghost" id="ed-here">＋ Añadir una estación aquí</button>`;
  }
  function bindPoint(lat, lon) {
    $("#ed-here")?.addEventListener("click", () => { render(); tab = "add"; renderAdd({ lat: lat.toFixed(5), lon: lon.toFixed(5) }); });
  }

  /* barra fija al pie del panel lateral (editor y fichas): guardar sin cambiar de pestaña */
  function updateBadge() {
    const b = $("#btn-editor");
    if (b) b.textContent = pending.length ? `Editar la red (${pending.length})` : "Editar la red";
    let bar = $("#ed-savebar");
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "ed-savebar"; bar.className = "ed-savebar";
      $("#side").appendChild(bar);
      bar.addEventListener("click", e => {
        const a = e.target.closest("[data-a]")?.dataset.a;
        if (a === "save") saveAll();
        if (a === "list") { tab = "changes"; render(); }
      });
    }
    bar.hidden = !pw || !pending.length;
    const n = pending.length;
    bar.innerHTML = `<span>${n} ${n === 1 ? "cambio" : "cambios"} sin guardar</span>
      <button class="link-btn small" data-a="list">ver</button>
      <button class="btn sm" data-a="save" ${saving ? "disabled" : ""}>${saving ? "Guardando…" : "Guardar"}</button>`;
  }

  // si ya había sesión, se recarga el CSV en segundo plano
  if (pw) loadCSV().then(() => { document.body.classList.add("editing"); remap(); }).catch(() => { pw = null; });
  setTimeout(updateBadge, 0);

  return {
    open, stationForm, pointButton, bindPoint, dragged,
    /* el mapa ha cambiado de variable o de datos: anillos (y lista) de la nueva */
    varChanged() { if (!pw || !document.body.classList.contains("editing")) return; drawQC(); if (S.side === "editor" && tab === "qc") renderQC(false); },
    get on() { return !!pw; },
    pick(ll) { if (!picking) return false; const f = picking; picking = null; f(ll); return true; },
  };
})();
