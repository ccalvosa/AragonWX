"""
WeatherLink (estaciones Davis) en Aragón.

No se descarga aquí: lo hace su propio workflow (weatherlink.yml, aragonwx/weatherlink.py)
y lo publica en la rama «weatherlink». Esto solo lee ese JSON, así que si WeatherLink
falla o nos bloquea, update-data sigue igual y la red sale «caída» en estado.html.

Las estaciones no están en config/stations.csv: salen del propio JSON (ctx["wl_extra"]).
Se descartan las que están a menos de DUP_M de una estación activa que ya tenemos (casi
siempre la misma Davis subiendo también a WU, Meteoclimatic o WeatherCloud, que dan décimas).
"""

import math
import os
import time

from ..common import load_stations, log, province_of, session

URL = "https://raw.githubusercontent.com/{repo}/weatherlink/weatherlink.json"
MAX_AGE = 40 * 60     # el JSON se publica cada 10 min: más viejo, el bucle está parado
DUP_M = 150
KEEP = 7 * 86400      # una estación que deja de dar datos se sigue listando 7 días
NOT_DUP = {"CYNP", "REFUGIO", "WL"}   # ocultas o solo con un parte diario: no cuentan como duplicado


def sid(uuid):
    return "WL_" + uuid.replace("-", "")[:12]


def _near(lat, lon, others):
    for la, lo in others:
        if abs(la - lat) < 0.003 and math.hypot((la - lat) * 111.2, (lo - lon) * 111.2 * math.cos(math.radians(lat))) * 1000 < DUP_M:
            return True
    return False


def fetch(stations, ctx):
    repo = os.environ.get("GITHUB_REPOSITORY", "ccalvosa/AragonWX")
    r = session().get(URL.format(repo=repo), params={"t": int(time.time() // 60)}, timeout=(6, 30))
    r.raise_for_status()
    doc = r.json()
    age = time.time() - doc.get("ts", 0)
    if age > MAX_AGE:
        log(f"  WeatherLink: el JSON tiene {age / 60:.0f} min; ¿está parado weatherlink.yml?")
        ctx["wl_extra"] = ctx["state"].get("wl_meta", {})   # se siguen listando, como «sin datos»
        return {}
    others = [(s["lat"], s["lon"]) for s in load_stations() if s["active"] and s["source"] not in NOT_DUP]
    now = int(time.time())
    # las que no han dado datos en esta pasada siguen en la lista («sin datos») hasta KEEP
    meta = {k: v for k, v in ctx["state"].get("wl_meta", {}).items() if now - v[4] < KEEP}
    out, dup = {}, 0
    for uuid, o in doc.get("obs", {}).items():
        if _near(o["lat"], o["lon"], others):
            dup += 1
            continue
        k = sid(uuid)
        prov = meta[k][5] if k in meta and len(meta[k]) > 5 else province_of(o["lat"], o["lon"])
        meta[k] = [o.get("name") or k, o["lat"], o["lon"], uuid, now, prov]
        out[k] = {x: o[x] for x in ("t", "ta", "hr", "ws", "wd", "pres", "pr") if o.get(x) is not None}
    ctx["wl_extra"] = meta
    ctx["state"]["wl_meta"] = meta
    log(f"  WeatherLink: {len(out)} estaciones ({dup} descartadas por repetidas; JSON de hace {age / 60:.0f} min)")
    return out
