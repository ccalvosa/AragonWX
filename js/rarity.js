/* ==========================================================
   «¿Cómo de raro es hoy?»: compara la máxima y la mínima de hoy de
   las estaciones de AEMET con serie larga (≥ 15 años) con lo que ha
   pasado en estas mismas fechas (±15 días) en toda su serie.
   También en conjunto: la media de las anomalías de todas las
   estaciones de Aragón o de España (península y Baleares) frente a la
   misma media en cada día de la serie.
   Datos: assets/rarity.json (Aragón y los índices generales) y
   assets/rarity-es.json (el resto, se carga en el modo España o al
   abrir una de esas estaciones); scripts/make_rarity.py.
   Anomalías respecto a la normal de assets/normals.json (s.xa, s.na).

   Como la máxima y la mínima de hoy aún pueden cambiar, solo se
   juzga el lado que ya no puede ir a menos: una máxima alta vale
   desde que se alcanza, una máxima baja solo a partir de las 17 h;
   una mínima baja vale siempre, una mínima alta desde las 10 h.
   ========================================================== */

const Rarity = (() => {
  let R = null, P = null, PES = null, ES = false;
  const LV = [
    { name: "Normal", col: "#868e96" },
    { name: "Poco habitual", col: "#4c9a2a" },
    { name: "Raro", col: "#e0a000" },
    { name: "Muy raro", col: "#f76707" },
    { name: "Excepcional", col: "#c92a2a" },
  ];
  const WHAT = { x: ["máxima", "tx", "xa"], n: ["mínima", "tn", "na"] };
  const REG = { ar: "Aragón", es: "España" };
  const MES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
  const fdate = d => { const [y, m, dd] = d.split("-").map(Number); return `${dd} de ${MES[m - 1]} de ${y}`; };

  function load() {
    return (P ||= getJSON("assets/rarity.json?v=2", { cache: "default" }).then(d => { R = d; }).catch(e => { P = null; console.warn("rareza", e); }));
  }
  // el resto de España, solo cuando hace falta
  function loadES() {
    return (PES ||= load().then(() => getJSON("assets/rarity-es.json?v=2", { cache: "default" }))
      .then(d => { if (R && d) { Object.assign(R.stations, d.stations); ES = true; } })
      .catch(e => { PES = null; console.warn("rareza España", e); }));
  }

  // hora local y día del año (0 = 1 de enero, año de 365 días) de los datos
  function when() {
    const d = new Date((NOW?.ts || Date.now() / 1000) * 1000);
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Madrid", hour: "numeric", hourCycle: "h23", month: "numeric", day: "numeric" })
      .formatToParts(d).map(x => [x.type, +x.value]));
    const day = p.month === 2 && p.day === 29 ? 28 : p.day;
    return { hour: p.hour, doy: Math.round((Date.UTC(2001, p.month - 1, day) - Date.UTC(2001, 0, 1)) / 864e5) };
  }

  // percentiles interpolados entre las dos ventanas más cercanas; récords de la más cercana
  function ladder(st, doy) {
    const C = R.centers, n = C.length;
    let i = 0;
    for (let k = 0; k < n; k++) if (C[k] <= doy) i = k;
    const j = (i + 1) % n;
    const a = C[i], b = j === 0 ? C[0] + 365 : C[j];
    const t = (doy - a) / (b - a);
    const wa = st.w[i], wb = st.w[j], near = t < 0.5 ? wa : wb;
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

  // nivel y días al año a partir del percentil
  function grade(p, nyears) {
    const side = p >= 50 ? "hi" : "lo";
    const prob = side === "hi" ? (100 - p) / 100 : p / 100;
    const days = prob * (2 * R.half + 1);          // días al año con algo así en estas fechas
    const years = days > 0 ? 1 / days : Infinity;   // una vez cada … años
    const level = years >= 15 ? 4 : years >= 5 ? 3 : days <= 0.62 ? 2 : days <= 3.2 ? 1 : 0;
    let freq;
    if (years > nyears) freq = `menos de una vez en los ${nyears} años de datos`;
    else if (years >= 1.5) freq = `más o menos una vez cada ${nice(years)} años`;
    else if (Math.round(days) <= 1) freq = "más o menos un día al año";
    else freq = `unos ${Math.round(days)} días al año`;
    return { side, days, years, level, freq };
  }

  // ¿se puede juzgar ya este lado? (la máxima y la mínima de hoy aún pueden cambiar)
  function settled(k, side) {
    const { hour } = when();
    return !((k === "x" && side === "lo" && hour < 17) || (k === "n" && side === "hi" && hour < 10));
  }

  /* rareza de la máxima (k = "x") o la mínima (k = "n") de hoy en la estación s, o null */
  function judge(s, k) {
    if (!R || !s || s.st !== "ok") return null;
    const st = R.stations[s.id]?.[k];
    const [word, vk, ak] = WHAT[k];
    const v = s[vk], a = s[ak];
    if (!st || v == null || a == null) return null;
    if ((s.qc || []).some(c => c.startsWith(vk + "_"))) return null;
    const L = ladder(st, when().doy);
    const p = pct(L.q, a);
    const g = grade(p, st.y);
    if (!settled(k, g.side)) return null;
    const adj = g.side === "hi" ? "alta" : "baja";
    const rec = g.side === "hi" ? a * 10 > L.hi[0] : a * 10 < L.lo[0];
    const r = { k, word, v, a, p, ...g, nyears: st.y, y0: st.y0 };
    if (rec) {
      r.level = 4;
      r.text = `Récord: ninguna ${word} se había alejado tanto de lo normal ${g.side === "hi" ? "por arriba" : "por abajo"} en estas fechas (±${R.half} días) desde ${st.y0}. La más extrema hasta ahora: ${fmt(L[g.side][1])} °C en ${L[g.side][2]} (${signed(L[g.side][0] / 10)} °C).`;
    } else if (r.level === 0) r.text = `Normal para estas fechas (percentil ${Math.round(p)}).`;
    else r.text = `Una ${word} así de ${adj} se ve en estas fechas ${g.freq}.`;
    r.score = r.level * 1000 + Math.min(999, rec ? 999 : g.years);
    return r;
  }

  /* índice general: media de las anomalías de hoy en la región (ar | es) */
  function general(reg, k) {
    const G = R?.general?.[reg], st = G?.[k];
    if (!st) return null;
    const [word, vk, ak] = WHAT[k];
    const an = [];
    for (const id of G.ids) {
      const s = BYID.get(id);
      if (!s || s.st !== "ok" || s[ak] == null || (s.qc || []).some(c => c.startsWith(vk + "_"))) continue;
      an.push(s[ak]);
    }
    if (an.length < Math.max(3, G.ids.length * G.min)) return null;
    const a = an.reduce((x, y) => x + y, 0) / an.length;
    const L = ladder(st, when().doy);
    const p = pct(L.q, a);
    const g = grade(p, st.y);
    if (!settled(k, g.side)) return null;
    const words = word === "máxima" ? "máximas" : "mínimas";
    const adj = g.side === "hi" ? "altas" : "bajas";
    // puesto entre los días más extremos de la serie en estas fechas
    const top = L[g.side];
    const more = top.filter(([x]) => (g.side === "hi" ? x > a * 10 : x < a * 10));
    const r = { reg, k, word: words, a, n: an.length, p, ...g, nyears: st.y, y0: st.y0 };
    if (more.length === 0) {
      r.level = 4;
      r.text = `Récord: las ${words} más ${adj} para estas fechas (±${R.half} días) de toda la serie, que empieza en ${st.y0}. Hasta hoy, el día más extremo: ${fdate(top[0][1])} (${signed(top[0][0] / 10)} °C).`;
    } else if (more.length < top.length) {
      const last = more.map(([, d]) => d).sort().pop();
      r.level = Math.max(g.level, 3);
      r.text = `Las ${words} más ${adj} para estas fechas desde el ${fdate(last)}; solo ${more.length === 1 ? "un día ha estado" : `${more.length} días han estado`} más ${g.side === "hi" ? "por encima" : "por debajo"} desde ${st.y0}.`;
    } else if (g.level === 0) r.text = `Normal para estas fechas (percentil ${Math.round(p)}).`;
    else r.text = `Unas ${words} así de ${adj} de media se ven en estas fechas ${g.freq}.`;
    r.score = r.level * 1000 + Math.min(999, more.length === 0 ? 999 : more.length < top.length ? 500 : g.years);
    return r;
  }

  /* «1,9 °C por debajo de lo normal» */
  const rel = a => (Math.abs(a) < 0.05 ? "en lo normal" : `${fmt(Math.abs(a))} °C por ${a > 0 ? "encima" : "debajo"} de lo normal`);
  const badge = r => `<span class="badge rare-b" style="--c:${LV[r.level].col}">${LV[r.level].name}</span>`;

  function stationHTML(s) {
    if (!R) return "";
    if (!R.stations[s.id] && !ES && s.src === "AEMET" && !inAragon(s)) {   // estación de fuera: se carga y se repinta
      loadES().then(() => { if (S.side === "station" && S.sel === s.id && R.stations[s.id]) openStation(s.id, false); });
      return "";
    }
    const out = ["x", "n"].map(k => judge(s, k)).filter(Boolean);
    if (!out.length) return "";
    return `<div class="rare-box"><h3 class="block-title">¿Cómo de raro es hoy?</h3>
      ${out.map(r => `<p class="small"><b>${r.word[0].toUpperCase() + r.word.slice(1)} ${fmt(r.v)} °C</b> (${rel(r.a)})</p>
        <div class="rare-line">${badge(r)} ${r.text}</div>`).join("")}
      <p class="hint">Comparado con los ${out[0].nyears} años de la serie de AEMET (desde ${out[0].y0}), ±${R.half} días alrededor de hoy. Máxima y mínima de hoy hasta ahora.</p></div>`;
  }

  /* lo más raro de hoy entre las estaciones de la región (no ocultas), ordenado */
  function ranking(reg = "ar", minLevel = 1) {
    if (!R) return [];
    const out = [];
    for (const id of Object.keys(R.stations)) {
      const s = BYID.get(id);
      if (!s || S.hidden.has(id) || (reg === "ar" && !inAragon(s))) continue;
      for (const k of ["x", "n"]) { const r = judge(s, k); if (r && r.level >= minLevel) out.push({ s, ...r }); }
    }
    return out.sort((a, b) => b.score - a.score);
  }

  function pill() {
    const b = $("#btn-rare");
    if (!b || !R || EMBED) { if (b) b.hidden = true; return; }
    const reg = S.onlyAr ? "ar" : "es";
    if (reg === "es" && !ES) { loadES().then(pill); }
    const gen = ["x", "n"].map(k => general(reg, k)).filter(r => r && r.level >= 2).sort((x, y) => y.score - x.score)[0];
    const top = ranking(reg, 2)[0];
    b.hidden = !gen && !top;
    if (b.hidden) return;
    if (gen && (!top || gen.level >= top.level)) {
      b.style.setProperty("--c", LV[gen.level].col);
      b.dataset.id = ""; b.dataset.reg = reg;
      b.querySelector(".tl-txt").textContent = `${REG[reg]} hoy: ${gen.word} ${rel(gen.a)} · ${LV[gen.level].name.toLowerCase()}`;
      b.title = `${REG[reg]} en conjunto (${gen.n} estaciones de AEMET): ${gen.text}`;
    } else {
      b.style.setProperty("--c", LV[top.level].col);
      b.dataset.id = top.s.id;
      b.querySelector(".tl-txt").textContent = `Lo más raro hoy: ${top.word} de ${(top.s.base ?? top.s.name).replace(/,.*$/, "")}, ${fmt(top.v)} °C`;
      b.title = `${top.s.name}: ${top.text}`;
    }
  }

  function genHTML(reg) {
    const rs = ["x", "n"].map(k => general(reg, k)).filter(Boolean);
    if (!rs.length) return "";
    return `<div class="rare-gen"><b>${REG[reg]} en conjunto</b> <span class="muted small">(media de ${rs[0].n} estaciones de AEMET)</span>
      ${rs.map(r => `<div class="rare-line">${badge(r)} <b>${r.word[0].toUpperCase() + r.word.slice(1)} ${rel(r.a)}</b>. ${r.text}</div>`).join("")}</div>`;
  }

  function summaryHTML() {
    const list = ranking("ar", 1).slice(0, 6);
    return `<h3 class="block-title">¿Cómo de raro es hoy?</h3>
      ${genHTML("ar")}${genHTML("es")}
      ${list.length ? `<table class="rank-table">${list.map((r, i) => `<tr data-id="${esc(r.s.id)}"><td class="muted num">${i + 1}</td><td><span class="r-name">${esc(r.s.name)}</span>
        <span class="r-meta">${r.word} ${fmt(r.v)} °C · ${signed(r.a)} °C · ${esc(r.text)}</span></td>
        <td class="num rv">${badge(r)}</td>${HIDE_TD}</tr>`).join("")}</table>`
        : `<p class="st-status">Ninguna estación de AEMET de Aragón con serie larga está fuera de lo normal.</p>`}`;
  }

  $("#btn-rare")?.addEventListener("click", e => {
    const id = e.currentTarget.dataset.id;
    if (!id) return Summary.open();
    const s = BYID.get(id);
    if (s) { map.flyTo([s.lat, s.lon], 10); openStation(s.id, false); }
  });

  return { load, loadES, judge, general, stationHTML, summaryHTML, ranking, pill, ready: () => !!R };
})();
