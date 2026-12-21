/* ==========================================================
   Visita guiada para quien entra por primera vez.
   Resalta cada parte de la web con una tarjeta explicativa.
   Se muestra sola una vez (localStorage) y se puede repetir
   desde el pie del panel («Visita guiada»).
   Los pasos cuyo elemento no se ve (p. ej. el panel plegado
   en el móvil) se saltan.
   ========================================================== */

const Tour = (() => {
  const KEY = "awx-tour-done";
  const STEPS = [
    { title: "Bienvenido a Estaciones de Aragón",
      text: "Un mapa con los datos en directo de cientos de estaciones meteorológicas: AEMET, SAIH Ebro, SIAR y redes de aficionados (Meteoclimatic, Weather Underground, Ibericam…). Se actualiza cada 10 minutos. En un minuto te enseño lo principal." },
    { el: "#map", pad: -60, title: "Cada número es una estación",
      text: "El color sigue la escala de la leyenda. <b>Haz clic en una estación</b> para ver su ficha: gráficas de las últimas 24 h, máximas y mínimas, histórico y previsión. Si haces clic en un punto vacío del mapa, verás la previsión de ese lugar." },
    { el: "#legend", title: "Leyenda", text: "La escala de colores de la variable que estás viendo." },
    { el: "#var-groups", title: "Elige qué ver",
      text: "Temperatura actual, máxima y mínima del día, anomalías respecto a lo normal, lluvia, racha, humedad, ríos y embalses." },
    { el: "#mode-seg", title: "Ahora o histórico",
      text: "<b>Histórico</b> muestra máximas, mínimas, lluvia acumulada o rachas de cualquier día o periodo desde 2024." },
    { el: () => $("#flt-min")?.closest("section"), title: "Filtros",
      text: "Muestra solo los valores entre un mínimo y un máximo (p. ej. mínimas por debajo de −5), solo las redes oficiales, o también los datos que el control de calidad considera dudosos." },
    { el: () => $("#nets")?.closest("section"), title: "Redes",
      text: "Activa o desactiva cada red de estaciones. Las oficiales (AEMET, SAIH, SIAR) aparecen con borde y por encima del resto." },
    { el: "#region-seg", title: "Aragón o toda España",
      text: "Por defecto ves Aragón; con <b>España</b> se añaden las estaciones de AEMET y Meteoclimatic de todo el país." },
    { el: () => $(innerWidth <= 820 ? "#btn-search" : ".top-search"), title: "Buscar",
      text: "Escribe el nombre de una estación, un municipio o una comarca. Atajo: tecla <kbd>/</kbd>." },
    { el: () => $("#btn-radar")?.parentElement, title: "Radar, satélite y modelos",
      text: "Superpón el radar de lluvia, el satélite y los rayos, o la previsión del modelo AROME, con animación." },
    { el: "#btn-sum", title: "Resumen del día",
      text: "Los diez valores más altos y más bajos de Aragón, ríos en aviso, embalses y avisos de AEMET. Se puede descargar como imagen para redes sociales." },
    { el: "#btn-rank", title: "Clasificación",
      text: "Ordena las estaciones de la zona visible del mapa por la variable elegida. Si ves un valor raro, <b>clic derecho</b> en la fila (o la ×) para ocultar esa estación." },
    { el: "#btn-compare", title: "Comparar",
      text: "Divide la pantalla en dos mapas sincronizados, por ejemplo la temperatura de ahora junto a la de ayer, o junto al radar." },
    { el: () => $(innerWidth <= 820 ? "#btn-vars" : "#btn-panel"), title: "Panel de controles",
      text: innerWidth <= 820 ? "Elige la variable, el histórico, los filtros, las redes y las capas. También para comparar dos mapas y cambiar el tema." : "Muestra u oculta el panel de la izquierda (tecla <kbd>P</kbd>) para ver el mapa entero." },
    { title: "¡Listo!",
      text: "Puedes repetir esta visita cuando quieras desde <b>«Visita guiada»</b>, al pie del panel. En <a href=\"acerca.html\">Acerca de</a> se explica de dónde salen los datos y cómo se controlan." },
  ];

  let i = 0, steps = [], root = null, spot = null, card = null;

  const target = s => {
    const el = typeof s.el === "function" ? s.el() : s.el ? $(s.el) : null;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) return null;
    if (getComputedStyle(el).visibility === "hidden") return null;
    return el;
  };

  function place() {
    const s = steps[i], el = target(s);
    card.innerHTML = `<div class="tour-step">${i + 1} / ${steps.length}</div>
      <h3>${s.title}</h3><p>${s.text}</p>
      <div class="tour-btns">
        ${i < steps.length - 1 ? `<button class="link-btn small" data-a="end">Saltar</button>` : "<span></span>"}
        <span>${i ? `<button class="btn ghost sm" data-a="prev">Atrás</button>` : ""}
        <button class="btn sm" data-a="next">${i < steps.length - 1 ? "Siguiente" : "Empezar"}</button></span>
      </div>`;
    card.querySelectorAll("button[data-a]").forEach(b => b.addEventListener("click", () => act(b.dataset.a)));
    const M = 12, cw = card.offsetWidth, ch = card.offsetHeight;
    if (!el) {
      spot.style.cssText = `left:50%;top:50%;width:0;height:0`;
      card.style.left = Math.max(M, (innerWidth - cw) / 2) + "px";
      card.style.top = Math.max(M, (innerHeight - ch) / 2) + "px";
    } else {
      const r = el.getBoundingClientRect(), p = s.pad ?? 6;
      const box = { l: Math.max(2, r.left - p), t: Math.max(2, r.top - p), r: Math.min(innerWidth - 2, r.right + p), b: Math.min(innerHeight - 2, r.bottom + p) };
      spot.style.cssText = `left:${box.l}px;top:${box.t}px;width:${box.r - box.l}px;height:${box.b - box.t}px`;
      // posición de la tarjeta: debajo, encima, a la derecha, a la izquierda; si no cabe, centrada abajo
      const opts = [
        [box.l, box.b + M, innerHeight - box.b - M >= ch],
        [box.l, box.t - M - ch, box.t - M >= ch],
        [box.r + M, box.t, innerWidth - box.r - M >= cw],
        [box.l - M - cw, box.t, box.l - M >= cw],
      ];
      let [x, y] = opts.find(o => o[2]) || [(innerWidth - cw) / 2, innerHeight - ch - M];
      card.style.left = Math.min(Math.max(M, x), innerWidth - cw - M) + "px";
      card.style.top = Math.min(Math.max(M, y), innerHeight - ch - M) + "px";
    }
    card.querySelector("[data-a=next]").focus({ preventScroll: true });
  }

  function act(a) {
    if (a === "next") { if (i < steps.length - 1) { i++; place(); } else end(); }
    else if (a === "prev") { if (i > 0) { i--; place(); } }
    else end();
  }
  const onKey = e => {
    if (e.key === "Escape") { e.stopPropagation(); end(); }
    else if (e.key === "ArrowRight" || e.key === "Enter") { e.preventDefault(); act("next"); }
    else if (e.key === "ArrowLeft") act("prev");
  };
  const onResize = () => root && place();

  function start() {
    if (root) return;
    if (S.side) closeSide();
    steps = STEPS.filter(s => !s.el || target(s));
    i = 0;
    root = document.createElement("div");
    root.className = "tour";
    root.innerHTML = `<div class="tour-spot"></div><div class="tour-card" role="dialog" aria-modal="true" aria-label="Visita guiada"></div>`;
    document.body.appendChild(root);
    spot = root.querySelector(".tour-spot"); card = root.querySelector(".tour-card");
    root.addEventListener("click", e => { if (e.target === root) act("next"); });
    document.addEventListener("keydown", onKey, true);
    addEventListener("resize", onResize);
    place();
  }
  function end() {
    try { localStorage.setItem(KEY, "1"); } catch {}
    document.removeEventListener("keydown", onKey, true);
    removeEventListener("resize", onResize);
    root?.remove(); root = null;
  }
  function maybeStart() {
    let done = false;
    try { done = !!localStorage.getItem(KEY); } catch { done = true; }   // sin almacenamiento: no molestar en cada visita
    if (!done && !/[?&]notour\b/.test(location.search)) setTimeout(start, 600);
  }
  return { start, maybeStart };
})();
