/* ==========================================================
   «¿Cómo de raro es hoy?»: compara la máxima y la mínima de hoy de
   las estaciones de AEMET de Aragón con serie larga con lo que ha
   pasado en estas mismas fechas (±15 días) en toda su serie.
   Datos: assets/rarity.json (scripts/make_rarity.py), anomalías
   respecto a la normal de assets/normals.json (s.xa, s.na).

   Como la máxima y la mínima de hoy aún pueden cambiar, solo se
   juzga el lado que ya no puede ir a menos: una máxima alta vale
   desde que se alcanza, una máxima baja solo a partir de las 17 h;
   una mínima baja vale siempre, una mínima alta desde las 10 h.
   ========================================================== */

const Rarity = (() => {
  let R = null, P = null;
  const LV = [
    { name: "Normal", col: "var(--muted)" },
    { name: "Poco habitual", col: "#4c9a2a" },
    { name: "Raro", col: "#e0a000" },
    { name: "Muy raro", col: "#f76707" },
    { name: "Excepcional", col: "#c92a2a" },
  ];
  const WHAT = { x: ["máxima", "tx", "xa", "xn"], n: ["mínima", "tn", "na", "nn"] };

  function load() {
    return (P ||= getJSON("assets/rarity.json?v=1", { cache: "default" }).then(d => (R = d)).catch(e => { P = null; console.warn("rareza", e); }));
  }

  // hora local y día del año (0 = 1 de enero, en un año de 365 días) de los datos
  function when() {
    const d = new Date((NOW?.ts || Date.now() / 1000) * 1000);
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Madrid", hour: "numeric", hourCycle: "h23", month: "numeric", day: "numeric" })
      .formatToParts(d).map(p => [p.type, +p.value]));
    const doy = Math.round((Date.UTC(2001, parts.month - 1, parts.day) - Date.UTC(2001, 0, 1)) / 864e5);
    return { hour: parts.hour, doy };
  }

  // percentiles interpolados entre las dos ventanas más cercanas (ciclo anual)
  function ladder(st, doy) {
    const C = R.centers, n = C.length;
    let i = 0;
    for (let k = 0; k < n; k++) if (C[k] <= doy) i = k;
    const j = (i + 1) % n;
    const a = C[i], b = j === 0 ? C[0] + 365 : C[j];
    const t = (doy - a) / (b - a);
    const wa = st.w[i], wb = st.w[j];
    const near = t < 0.5 ? wa : wb;
    return { q: wa.q.map((v, k) => ((1 - t) * v + t * wb.q[k]) / 10), hi: near.hi, lo: near.lo };
  }

  // percentil (0–100) de la anomalía a en la escalera de percentiles
  function pct(q, a) {
    const L = R.levels;
    if (a <= q[0]) return L[0] / 2;
    if (a >= q[q.length - 1]) return 100 - (100 - L[L.length - 1]) / 2;
    for (let k = 1; k < q.length; k++) {
      if (a <= q[k]) return q[k] === q[k - 1] ? L[k] : L[k - 1] + (L[k] - L[k - 1]) * (a - q[k - 1]) / (q[k] - q[k - 1]);
    }
    return 50;
  }

  const nice = n => (n < 10 ? Math.round(n) : n < 30 ? Math.round(n / 5) * 5 : Math.round(n / 10) * 10);

  /* rareza de la máxima (k = "x") o la mínima (k = "n") de hoy en la estación s, o null */
  function judge(s, k) {
    if (!R || !s || s.st !== "ok") return null;
    const st = R.stations[s.id]?.[k];
    const [word, vk, ak] = WHAT[k];
    const v = s[vk], a = s[ak];
    if (!st || v == null || a == null) return null;
    if ((s.qc || []).some(c => c.startsWith(vk + "_"))) return null;
    const { hour, doy } = when();
    const L = ladder(st, doy);
    const p = pct(L.q, a);
    const side = p >= 50 ? "hi" : "lo";
    if (k === "x" && side === "lo" && hour < 17) return null;
    if (k === "n" && side === "hi" && hour < 10) return null;
    const adj = side === "hi" ? "alta" : "baja";
    const rec = side === "hi" ? a * 10 > L.hi[0] : a * 10 < L.lo[0];
    const prob = side === "hi" ? (100 - p) / 100 : p / 100;
    const days = prob * (2 * R.half + 1);       // días al año con algo así en estas fechas
    const years = days > 0 ? 1 / days : Infinity;  // una vez cada … años
    const r = { k, word, v, a, p, side, years, nyears: st.y, y0: st.y0, rec: rec ? L[side] : null };
    if (rec) { r.level = 4; r.text = `Récord: ninguna ${word} se había alejado tanto de lo normal ${side === "hi" ? "por arriba" : "por abajo"} en estas fechas (±${R.half} días) desde ${st.y0}. La más extrema hasta ahora: ${fmt(L[side][1])} °C en ${L[side][2]} (${signed(L[side][0] / 10)} °C).`; }
    else if (years >= 15) { r.level = 4; r.text = years > st.y ? `Una ${word} tan ${adj} en estas fechas se ha visto menos de una vez en los ${st.y} años de datos.` : `Una ${word} así de ${adj} se ve en estas fechas más o menos una vez cada ${nice(years)} años.`; }
    else if (years >= 5) { r.level = 3; r.text = `Una ${word} así de ${adj} se ve en estas fechas más o menos una vez cada ${nice(years)} años.`; }
    else if (days <= 0.62) { r.level = 2; r.text = years >= 1.5 ? `Una ${word} así de ${adj} se ve en estas fechas más o menos una vez cada ${nice(years)} años.` : `Una ${word} así de ${adj} se ve en estas fechas más o menos una vez al año.`; }
    else if (days <= 3.2) { r.level = 1; r.text = (Math.round(days) <= 1 ? `Una ${word} así de ${adj} se ve en estas fechas más o menos un día al año.` : `Una ${word} así de ${adj} se ve en estas fechas unos ${Math.round(days)} días al año.`); }
    else { r.level = 0; r.text = `Normal para estas fechas (percentil ${Math.round(p)}).`; }
    r.score = r.level * 1000 + Math.min(999, rec ? 999 : years);
    return r;
  }

  // etiqueta corta para la ficha
  function badge(r) {
    const l = LV[r.level];
    return `<div class="rare-line"><span class="badge rare-b" style="--c:${l.col}">${l.name}</span> ${r.text}</div>`;
  }
  function stationHTML(s) {
    if (!R) return "";
    const out = ["x", "n"].map(k => judge(s, k)).filter(Boolean);
    if (!out.length) return "";
    return `<div class="rare-box"><h3 class="block-title">¿Cómo de raro es hoy?</h3>
      ${out.map(r => `<p class="small"><b>${r.word[0].toUpperCase() + r.word.slice(1)} ${fmt(r.v)} °C</b> (${signed(r.a)} °C sobre la normal)</p>${badge(r)}`).join("")}
      <p class="hint">Comparado con los ${out[0].nyears} años de la serie de AEMET (desde ${out[0].y0}), ±${R.half} días alrededor de hoy. Máxima y mínima de hoy hasta ahora.</p></div>`;
  }

  /* lo más raro de hoy en Aragón (estaciones no ocultas), ordenado */
  function ranking(minLevel = 1) {
    if (!R) return [];
    const out = [];
    for (const id of Object.keys(R.stations)) {
      const s = BYID.get(id);
      if (!s || S.hidden.has(id)) continue;
      for (const k of ["x", "n"]) { const r = judge(s, k); if (r && r.level >= minLevel) out.push({ s, ...r }); }
    }
    return out.sort((a, b) => b.score - a.score);
  }

  function pill() {
    const b = $("#btn-rare");
    if (!b) return;
    const top = EMBED ? null : ranking(2)[0];
    if (!top) { b.hidden = true; return; }
    b.hidden = false;
    b.style.setProperty("--c", LV[top.level].col);
    b.dataset.id = top.s.id;
    b.querySelector(".tl-txt").textContent = `Lo más raro hoy: ${top.word} de ${top.s.name.replace(/,.*$/, "")}, ${fmt(top.v)} °C`;
    b.title = `${top.s.name}: ${top.text}`;
  }

  function summaryHTML() {
    const list = ranking(1).slice(0, 6);
    return `<h3 class="block-title">Lo más raro de hoy</h3>
      ${list.length ? `<table class="rank-table">${list.map(r => `<tr data-id="${esc(r.s.id)}"><td><span class="r-name">${esc(r.s.name)}</span>
        <span class="r-meta">${r.word} ${fmt(r.v)} °C · ${signed(r.a)} °C · ${esc(r.text)}</span></td>
        <td class="num rv"><span class="badge rare-b" style="--c:${LV[r.level].col}">${LV[r.level].name}</span></td>${HIDE_TD}</tr>`).join("")}</table>`
        : `<p class="st-status">Nada fuera de lo normal en las estaciones de AEMET con serie larga.</p>`}`;
  }

  $("#btn-rare")?.addEventListener("click", e => {
    const s = BYID.get(e.currentTarget.dataset.id);
    if (s) { map.flyTo([s.lat, s.lon], 10); openStation(s.id, false); }
  });

  return { load, judge, stationHTML, summaryHTML, ranking, pill, ready: () => !!R };
})();
