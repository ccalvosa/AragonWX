#!/usr/bin/env python3
"""
Estaciones Davis de WeatherLink en Aragón, desde el mapa público de weatherlink.com.

Va en su propio workflow (weatherlink.yml), aparte de update-data: si WeatherLink cambia
o nos bloquea, solo se para esta red. Publica en la rama «weatherlink»:

  weatherlink.json  {"ts", "n", "obs": {uuid: {name, lat, lon, t, ta, hr, ws, pres, pr}}}
  wl_state.json     lista de estaciones de Aragón y cuáles están muertas (entre pasadas)

que lee sources/weatherlink.py en cada pasada de update-data.

  · /map/data (8 MB, todas las del mundo: posición e id) una vez al día; nos quedamos con
    las que caen dentro de Aragón
  · /map/data/station/<uuid>: una petición por estación, pocas a la vez. Las que llevan
    más de 7 días sin datos se miran solo una vez al día
  · el mapa sirve a los invitados unidades imperiales y redondeadas (°F enteros, mph, inHg,
    pulgadas): se convierten según la unidad que venga en cada respuesta. No da racha ni
    máxima/mínima (las calcula build.py con nuestras lecturas)

    python -m aragonwx.weatherlink --out ../out/weatherlink.json --state ../out/wl_state.json
"""

import argparse
import html
import time
from pathlib import Path

from .common import dump_json, in_aragon, load_json, log, num, pmap, session

BASE = "https://www.weatherlink.com"
LIST_EVERY = 24 * 3600
DEAD_AFTER = 7 * 86400     # sin datos en 7 días: muerta, se vuelve a mirar una vez al día
DEAD_RECHECK = 24 * 3600
WORKERS = 4
DASH = 32767               # valor «sin dato» del mapa de WeatherLink


def _session():
    return session(Accept="application/json", **{"X-Requested-With": "XMLHttpRequest", "Referer": f"{BASE}/map"})


def station_list(s):
    """{uuid: [lat, lon]} de las estaciones del mapa dentro de Aragón."""
    r = s.get(f"{BASE}/map/data", timeout=120)
    r.raise_for_status()
    out = {}
    for d in r.json():
        lat, lon = d.get("lat"), d.get("lng")
        if isinstance(lat, (int, float)) and isinstance(lon, (int, float)) and d.get("id") and in_aragon(lat, lon):
            out[d["id"]] = [round(lat, 5), round(lon, 5)]
    return out


def _val(d, key):
    v = num(d.get(key), 2)
    return None if v is None or abs(v) >= DASH else v


def convert(d):
    """Respuesta de /map/data/station -> observación con las claves de common.py (unidades SI)."""
    o = {"t": int(d["lastTimestamp"])} if d.get("lastTimestamp") else {}
    unit = lambda k: html.unescape(str(d.get(k) or "")).lower()
    ta = _val(d, "temperature")
    if ta is not None:
        o["ta"] = round((ta - 32) / 1.8 if "f" in unit("temperatureUnit") else ta, 1)
    hr = _val(d, "humidity")
    if hr is not None:
        o["hr"] = round(hr)
    ws = _val(d, "windSpeed")
    if ws is not None:
        u = unit("windSpeedUnit")
        f = 1.609344 if "mph" in u else 3.6 if "m/s" in u else 1.852 if "kn" in u or "kt" in u else 1
        o["ws"] = round(ws * f, 1)
    wd = next((_val(d, k) for k in ("windDirection", "windDir") if _val(d, k) is not None), None)
    if wd is not None and 0 <= wd <= 360:
        o["wd"] = round(wd)
    p = _val(d, "barometer")
    if p is not None:
        u = unit("barometerUnit")
        f = 33.8639 if "in" in u else 1.33322 if "mm" in u else 1
        o["pres"] = round(p * f, 1)
    pr = _val(d, "dailyRain")
    if pr is not None:
        o["pr"] = round(pr * (25.4 if unit("rainUnit").strip() == "in" else 1), 1)
    return o


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--state", type=Path, required=True)
    a = ap.parse_args()
    now = int(time.time())
    state = load_json(a.state, {}) or {}
    s = _session()

    if now - state.get("list_ts", 0) > LIST_EVERY or not state.get("stations"):
        try:
            lst = station_list(s)
            old = state.get("stations", {})
            state["stations"] = {k: {**old.get(k, {}), "ll": v} for k, v in lst.items()}
            state["list_ts"] = now
            log(f"WeatherLink: {len(lst)} estaciones en Aragón en el mapa")
        except Exception as e:
            log(f"WeatherLink: no se pudo leer la lista ({type(e).__name__}: {e}); sigo con la anterior")
    sts = state.get("stations", {})
    todo = [k for k, v in sts.items() if not v.get("dead") or now - v.get("chk", 0) > DEAD_RECHECK]

    def one(uuid):
        r = s.get(f"{BASE}/map/data/station/{uuid}", params={"aqiSchemeId": 10, "woodsmokeEnabled": "false"}, timeout=20)
        r.raise_for_status()
        return r.json()

    obs, errors = {}, 0
    for uuid, d in pmap(one, todo, workers=WORKERS):
        v = sts[uuid]
        v["chk"] = now
        if not isinstance(d, dict):
            errors += 1
            continue
        o = convert(d)
        v["dead"] = not o.get("t") or now - o["t"] > DEAD_AFTER
        if v["dead"]:
            continue
        lat, lon = v["ll"]
        obs[uuid] = {"name": " ".join(str(d.get("sStation") or "").split()), "lat": lat, "lon": lon, **o}
    log(f"WeatherLink: {len(obs)} con datos de {len(todo)} consultadas ({errors} errores; "
        f"{sum(1 for v in sts.values() if v.get('dead'))} muertas)")
    if todo and errors == len(todo):
        raise SystemExit("WeatherLink no responde: no se publica nada")
    dump_json(a.state, state)
    dump_json(a.out, {"ts": now, "n": len(sts), "obs": obs})


if __name__ == "__main__":
    main()
