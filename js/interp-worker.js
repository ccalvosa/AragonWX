/* Krigeado de una zona en segundo plano (Web Worker), para la vista de cerca de España: el mismo cálculo
   que Aragón (kriging.js) sin parar la página. Lo usa Interp.refiner(). */
importScripts("kriging.js" + self.location.search);

let DEM = null, KEY = "";
self.onmessage = e => {
  const { id, key, dem, pts, opts } = e.data;
  try {
    if (dem) { DEM = Interp.makeDEM(dem.z, dem.meta); KEY = key; }
    if (key !== KEY) throw new Error("falta el terreno");
    const mod = Interp.fit(pts, { ...opts, dem: DEM });
    if (mod) mod.dem = null;   // vuelve aparte: solo la posición topográfica que use el dibujo
    self.postMessage({ id, mod, tk: mod?.grid?.tk || "t", t: mod ? DEM[mod.grid?.tk || "t"] : null });
  } catch (err) { self.postMessage({ id, error: String(err?.message || err) }); }
};
