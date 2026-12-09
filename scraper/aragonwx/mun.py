"""
Municipio de cada estación (límite administrativo de OpenStreetMap, admin_level 8: municipio en
España, commune en Francia), para rotular la web y las imágenes solo con el municipio.

config/municipios.csv guarda los ya conocidos (id,mun; «-» = fuera de todo municipio). Las
estaciones nuevas se preguntan a Overpass (is_in) unas pocas por pasada y se guardan en
state["mun"]; scripts/municipios.py rehace el CSV entero.
"""

import time

from .common import ROOT, UA_BOT, log, read_csv, session

CSV = ROOT / "config" / "municipios.csv"
URL = "https://overpass-api.de/api/interpreter"
MULTI = "< multiple values found >"


def load():
    try:
        return {r["id"]: r["mun"] for r in read_csv(CSV)}
    except FileNotFoundError:
        return {}


def _clean(es, name):
    for v in (es, name):
        v = (v or "").strip()
        if v and v != MULTI:
            return v.split(" / ")[0].split("/")[0].strip() or None
    return None


def lookup(points, batch=100, timeout=180, attempts=4):
    """points: [(id, lat, lon)] -> {id: municipio o "-"}; lo que falle se queda sin respuesta."""
    s = session(UA_BOT)
    out = {}
    for i in range(0, len(points), batch):
        part = points[i:i + batch]
        q = "[out:json][timeout:%d];\n" % timeout + "".join(
            f'is_in({lat:.5f},{lon:.5f})->.a;area.a["admin_level"="8"]->.m;'
            f'make x sid="{sid}",es=m.u(t["name:es"]),name=m.u(t["name"]);out;\n'
            for sid, lat, lon in part)
        for attempt in range(attempts):
            try:
                r = s.post(URL, data={"data": q}, timeout=timeout + 30)
                if r.status_code in (429, 502, 503, 504):
                    raise RuntimeError(f"HTTP {r.status_code}")
                r.raise_for_status()
                for el in r.json().get("elements", []):
                    t = el.get("tags", {})
                    out[t.get("sid")] = _clean(t.get("es"), t.get("name")) or "-"
                break
            except Exception as e:   # noqa: BLE001
                log(f"  Municipios: lote {i // batch + 1}: {type(e).__name__}: {e}")
                if attempt + 1 < attempts:
                    time.sleep(10 * (attempt + 1))
        if i + batch < len(points):
            time.sleep(2)
    return out


def fill(stations, state, budget=60):
    """Municipio de cada estación activa: CSV, luego state["mun"]; pregunta como mucho «budget» nuevas."""
    known = load()
    extra = state.setdefault("mun", {})
    miss = [(st["id"], st["lat"], st["lon"]) for st in stations
            if st.get("active") and st["id"] not in known and st["id"] not in extra and st.get("lat") is not None]
    if miss:
        got = lookup(miss[:budget], batch=budget, timeout=40, attempts=1)   # sin reintentos: no frena la pasada
        extra.update(got)
        log(f"  Municipios: {len(got)} de {min(len(miss), budget)} nuevas ({len(miss)} sin municipio)")
    res = {**known, **extra}
    return {k: v for k, v in res.items() if v and v != "-"}
