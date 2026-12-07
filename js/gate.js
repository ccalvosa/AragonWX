/* ==========================================================
   Contraseña de acceso a la web (se carga la primera, en el <head> de cada página).

   OJO: es una barrera en el navegador, no una protección real: disuade a quien llega por
   un enlace, pero el código y los datos siguen siendo públicos en GitHub.

   Solo se guarda la huella de la contraseña (PBKDF2-SHA256 con sal), nunca la contraseña.
   Para ponerla o cambiarla:  python3 scripts/set_password.py
   Con GATE.hash vacío la web queda abierta. Tras entrar, el navegador lo recuerda
   (hasta que se cambie la contraseña o se borren los datos del sitio).
   ========================================================== */
(() => {
  const GATE = {
    salt: "8958a358ea10cdbc5985f541c0d24324",
    iter: 200000,
    hash: "78a7dd6cc847c84004ca7e63c7c9becab469d8ea000bf9e42c9e86adb8c17acf",
  };
  if (!GATE.hash) return;
  const KEY = "aragonwx-gate";
  try { if (localStorage.getItem(KEY) === GATE.hash) return; } catch {}

  const root = document.documentElement;
  root.classList.add("gated");
  const css = document.createElement("style");
  css.textContent = `
    html.gated body > *:not(#gate) { display: none !important; }
    #gate { position: fixed; inset: 0; z-index: 100000; display: grid; place-items: center; background: var(--bg, #0e1116);
      font-family: "Plus Jakarta Sans", system-ui, sans-serif; color: var(--fg, #e9ecef); }
    #gate form { width: min(340px, 88vw); display: flex; flex-direction: column; gap: 0.7rem; padding: 1.6rem;
      border-radius: 16px; background: var(--card, #1a1f27); box-shadow: 0 10px 40px rgba(0,0,0,.25); }
    #gate h1 { margin: 0; font-size: 1.25rem; } #gate p { margin: 0; font-size: 0.88rem; opacity: 0.75; }
    #gate input { font: inherit; padding: 0.6rem 0.75rem; border-radius: 10px; border: 1px solid rgba(128,128,128,.4);
      background: transparent; color: inherit; }
    #gate button { font: inherit; font-weight: 700; padding: 0.6rem; border: 0; border-radius: 10px; cursor: pointer;
      background: var(--accent, #e8590c); color: #fff; }
    #gate .err { color: #e03131; opacity: 1; min-height: 1.2em; }`;
  document.head.appendChild(css);

  async function derive(pw) {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(GATE.salt), iterations: GATE.iter }, key, 256);
    return [...new Uint8Array(bits)].map(b => b.toString(16).padStart(2, "0")).join("");
  }

  function show() {
    const box = document.createElement("div");
    box.id = "gate";
    box.innerHTML = `<form autocomplete="on">
      <h1>Estaciones de Aragón</h1><p>Introduce la contraseña para entrar.</p>
      <input type="text" name="username" value="aragonwx" autocomplete="username" hidden>
      <input type="password" name="password" autocomplete="current-password" placeholder="Contraseña" required autofocus>
      <button type="submit">Entrar</button><p class="err" aria-live="polite"></p></form>`;
    document.body.appendChild(box);
    const form = box.querySelector("form"), input = box.querySelector("input[type=password]"), err = box.querySelector(".err");
    input.focus();
    form.addEventListener("submit", async e => {
      e.preventDefault();
      err.textContent = "";
      const h = await derive(input.value);
      if (h !== GATE.hash) { err.textContent = "Contraseña incorrecta."; input.select(); return; }
      try { localStorage.setItem(KEY, h); } catch {}
      box.remove();
      root.classList.remove("gated");
      window.dispatchEvent(new Event("resize"));   // el mapa se dibujó oculto: que recalcule su tamaño
    });
  }
  if (document.body) show(); else document.addEventListener("DOMContentLoaded", show);
})();
