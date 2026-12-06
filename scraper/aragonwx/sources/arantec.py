"""
Arantec Cloud (plataforma Ubidots): estación del Aneto, desde su panel público.

El panel (columna `link` de stations.csv) lleva en su HTML una clave pública de corta
duración (`public_token`, ~1 h). Con ella se leen SOLO las variables del dispositivo de la
estación (en `notes`: tag=<id del dispositivo>):
  · los últimos valores (temperatura, humedad, viento), una petición;
  · la serie desde la medianoche local de temperatura, lluvia y racha (máxima, mínima, lluvia
    y racha del día), una petición por variable.
Datos horarios: se piden como mucho cada 20 min y, entre medias, se repite la última lectura.
"""

import re
import time
from datetime import datetime

from ..common import TZ, log, series_gap, session

API = "https://iot.arantec.com/api"
EVERY = 1200
LAST = {"temperature": "ta", "humidity": "hr", "wind_speed": "ws", "wind_gust": "wg", "depth": "snow"}
SERIES = ("temperature", "rain", "wind_gust")


def _token(s, link):
    html = s.get(link, timeout=20).text
    m = re.search(r"public_token\s*=\s*'([^']+)'", html)
    if not m:
        raise RuntimeError("el panel no trae public_token")
    return m.group(1)


def one(s, st):
    device = re.search(r"tag=(\w+)", st.get("notes") or "")
    if not device or not st.get("link"):
        return {"off": True}
    s.headers["Authorization"] = "Bearer " + _token(s, st["link"])
    r = s.get(f"{API}/v2.0/devices/{device.group(1)}/variables/",
              params={"fields": "id,label,lastValue", "page_size": 100}, timeout=20)
    r.raise_for_status()
    var = {v["label"]: v for v in r.json().get("results", [])}
    o, t = {}, 0
    for label, key in LAST.items():
        lv = (var.get(label) or {}).get("lastValue") or {}
        if lv.get("value") is not None and lv.get("timestamp"):
            o[key] = round(float(lv["value"]), 1)
            t = max(t, int(lv["timestamp"] // 1000))
    midnight = int(datetime.now(TZ).replace(hour=0, minute=0, second=0, microsecond=0).timestamp() * 1000)
    vals = {}
    for label in SERIES:
        if label not in var:
            continue
        r = s.get(f"{API}/v1.6/variables/{var[label]['id']}/values/",
                  params={"start": midnight, "page_size": 200}, timeout=20)
        r.raise_for_status()
        vals[label] = [(x["timestamp"] // 1000, float(x["value"])) for x in r.json().get("results", [])
                       if x.get("value") is not None]
    if vals.get("temperature"):
        ts = [v for _, v in vals["temperature"]]
        o["tx"], o["tn"] = round(max(ts), 1), round(min(ts), 1)
        if series_gap([x for x, _ in vals["temperature"]], midnight // 1000, 3600):   # serie horaria con huecos
            o["gap"] = True
        t = max(t, max(x for x, _ in vals["temperature"]))
    if vals.get("rain"):   # lluvia de cada hora
        o["pr"] = round(sum(v for _, v in vals["rain"]), 1)
        last = max(vals["rain"])
        if last[0] >= time.time() - 5400:
            o["p1"] = round(last[1], 1)
    if vals.get("wind_gust"):
        o["gust"] = round(max(v for _, v in vals["wind_gust"]), 1)
        o["wg"] = round(max(vals["wind_gust"])[1], 1)   # la última hora (lastValue va con retraso)
    if not t:
        return {"off": True}
    o["t"] = t
    return o


def fetch(stations, ctx):
    cache = ctx["state"].setdefault("arantec", {})
    now = ctx["now"]
    res = {}
    for st in stations:
        c = cache.get(st["id"])
        if c and now - c["ts"] < EVERY:
            res[st["id"]] = c["obs"]
            continue
        try:
            o = one(session(), st)
        except Exception as e:
            log(f"  Arantec {st['id']}: ERROR {type(e).__name__}: {e}")
            o = c["obs"] if c else {"off": True}
        else:
            cache[st["id"]] = {"ts": now, "obs": o}
        res[st["id"]] = o
    for k in [k for k in cache if k not in {st["id"] for st in stations}]:
        del cache[k]
    return res
