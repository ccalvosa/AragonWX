"""
Ecowitt: estaciones del mapa público de ecowitt.net (www.ecowitt.net/home/map).

El mapa solo responde con una sesión iniciada, así que se entra con una cuenta de Ecowitt
(secretos ECOWITT_USER y ECOWITT_PASS; sin ellos la red no se descarga).

  POST /user/site/login            account, password, authorize=""  -> cookie de sesión
  POST /index/get_geojson_data     recuadro (lngsw, latsw, lngne, latne), zoom, type=1 y, por
                                   variable del mapa, "select" (la que se quiere) o "reject"

Cada respuesta trae como mucho ~384 estaciones del recuadro y solo el valor actual de la
variable elegida (una petición por variable), con la hora del dato (`t`). Por eso:
  · el recuadro de Aragón se parte en cuadrantes hasta que ninguno llega a SPLIT_AT; la
    partición se guarda en el estado y se reutiliza (unas 10 peticiones por variable);
  · temperatura en cada pasada (la máxima y la mínima del día salen de nuestras lecturas,
    cada 10 min, como en el SAIH; con un corte de más de 45 min el día queda incompleto);
  · lluvia del día y humedad cada SLOW_EVERY (la lluvia es un acumulado: no pierde nada).
No hay racha: con una lectura cada 10 min la racha máxima del día no sería fiable.

La cookie se guarda en out/.ecowitt_session (no se publica) y se reutiliza mientras valga;
si el login falla, no se reintenta hasta pasada LOGIN_BACKOFF (no insistir con la cuenta).
Las estaciones del mapa que no están en stations.csv van a ctx["ecowitt_extra"].
"""

import json
import os
import time
from pathlib import Path

from ..common import ROOT, in_aragon, log, num, session

BASE = "https://www.ecowitt.net"
VARS = ["temp", "wind", "pressure", "pm25", "humidity", "solarradiation", "hourlyrainin", "dailyrainin",
        "weeklyrainin", "monthlyrainin", "yearlyrainin", "last24hrainin", "lightning_num", "windgustmph"]
BBOX = (-2.3, 39.6, 0.9, 43.0)       # Aragón con un pequeño margen (lng/lat SO, lng/lat NE)
SPLIT_AT = 300                      # con más estaciones, el cuadrante se parte (tope del servidor ~384)
MAX_DEPTH = 6
SLOW_EVERY = 1800                   # lluvia y humedad
LOGIN_BACKOFF = 3600
PAUSE = 0.5                         # s entre peticiones
COOKIE_FILE = Path(os.environ.get("ECOWITT_SESSION_FILE") or ROOT / "out" / ".ecowitt_session")


class LoginRequired(RuntimeError):
    pass


def _login(s, mem, now):
    user, pw = os.environ.get("ECOWITT_USER"), os.environ.get("ECOWITT_PASS")
    if now - mem.get("login_fail", 0) < LOGIN_BACKOFF:
        raise RuntimeError("el último login falló hace menos de 1 h: no se reintenta")
    r = s.post(f"{BASE}/user/site/login", data={"account": user, "password": pw, "authorize": ""}, timeout=30)
    d = r.json() if "json" in r.headers.get("content-type", "") or r.text.startswith("{") else {}
    if str(d.get("errcode")) != "0":
        mem["login_fail"] = now
        raise RuntimeError(f"login rechazado: {str(d.get('errmsg') or r.status_code)[:80]}")
    mem.pop("login_fail", None)
    try:
        COOKIE_FILE.parent.mkdir(parents=True, exist_ok=True)
        COOKIE_FILE.write_text(json.dumps(s.cookies.get_dict()))
        COOKIE_FILE.chmod(0o600)
    except OSError:
        pass
    log("  Ecowitt: sesión iniciada")


def _query(s, var, box):
    data = {"deviceid": "0", "lngsw": box[0], "latsw": box[1], "lngne": box[2], "latne": box[3],
            "zoom": "8", "type": "1"}
    data.update({v: "select" if v == var else "reject" for v in VARS})
    r = s.post(f"{BASE}/index/get_geojson_data", data=data, timeout=(10, 40))
    r.raise_for_status()
    d = r.json()
    if str(d.get("errcode")) != "0":
        if str(d.get("errcode")) == "42002":   # «Session timeout, please login again!»
            raise LoginRequired()
        raise RuntimeError(f"error {d.get('errcode')}: {str(d.get('errmsg'))[:80]}")
    m = d.get("data_meter")
    return m.get("features", []) if isinstance(m, dict) else []


def _quads(b):
    mx, my = (b[0] + b[2]) / 2, (b[1] + b[3]) / 2
    return [[b[0], b[1], mx, my], [mx, b[1], b[2], my], [b[0], my, mx, b[3]], [mx, my, b[2], b[3]]]


def _collect(s, var, tiles):
    """Pide `var` en cada cuadrante; parte los que llegan al tope. Devuelve (features, cuadrantes)."""
    feats, final, todo = {}, [], [(list(t), 0) for t in tiles]
    while todo:
        box, depth = todo.pop(0)
        f = _query(s, var, box)
        time.sleep(PAUSE)
        if len(f) >= SPLIT_AT and depth < MAX_DEPTH:
            todo += [(q, depth + 1) for q in _quads(box)]
            continue
        final.append([round(x, 4) for x in box])
        for x in f:
            feats[str(x["properties"]["id"])] = x
    return feats, final


def _val(p, var):
    v = num(p.get(f"{var}_v"), 2)
    if v is None:
        return None
    u = (p.get(f"{var}_u") or "").strip()
    if var == "temp" and ("F" in u):
        v = (v - 32) / 1.8
    elif var == "dailyrainin" and u == "in":
        v *= 25.4
    return round(v, 1)


def fetch(stations, ctx):
    """None si no hay cuenta configurada (la red no cuenta para la salud ni los avisos)."""
    if not (os.environ.get("ECOWITT_USER") and os.environ.get("ECOWITT_PASS")):
        log("  Ecowitt: sin ECOWITT_USER / ECOWITT_PASS, no se descarga")
        return None
    now, state = ctx["now"], ctx["state"]
    mem = state.setdefault("ecowitt", {})
    s = session(Accept="application/json, text/plain, */*", Origin=BASE, Referer=f"{BASE}/home/map")
    try:
        s.cookies.update(json.loads(COOKIE_FILE.read_text()))
    except (OSError, ValueError):
        pass
    tiles = mem.get("tiles") or [list(BBOX)]
    slow = now - mem.get("slow_ts", 0) >= SLOW_EVERY - 60
    want = ["temp"] + (["dailyrainin", "humidity"] if slow else [])
    got = {}
    try:
        for attempt in (0, 1):
            try:
                if attempt or not s.cookies:
                    _login(s, mem, now)
                for var in want:
                    if var not in got:
                        got[var], new_tiles = _collect(s, var, tiles)
                        if var == "temp":
                            tiles = mem["tiles"] = new_tiles
                break
            except LoginRequired:
                if attempt:
                    raise RuntimeError("la sesión no se acepta ni tras el login")
    except Exception as e:
        log(f"  Ecowitt: ERROR {type(e).__name__}: {e}")
        if "temp" not in got:
            return {}

    # lluvia y humedad: se guardan y se usan mientras no tengan más de SLOW_EVERY
    if slow and "dailyrainin" in got:
        mem["slow_ts"] = now
        rain, hum = got["dailyrainin"], got.get("humidity", {})
        mem["slow"] = {sid: [_val(rain[sid]["properties"], "dailyrainin") if sid in rain else None,
                             num(hum[sid]["properties"].get("humidity_v"), 0) if sid in hum else None,
                             (rain.get(sid) or hum.get(sid))["properties"].get("t")]
                       for sid in set(rain) | set(hum)}
    slow_vals = mem.get("slow") or {}

    ids = {st["id"] for st in stations}
    out, extra = {}, {}
    for sid, f in got["temp"].items():
        p = f["properties"]
        try:
            lon, lat = float(f["geometry"]["coordinates"][0]), float(f["geometry"]["coordinates"][1])
        except (KeyError, TypeError, ValueError, IndexError):
            continue
        if not p.get("isdata") or not p.get("t"):
            continue
        o = {"t": int(p["t"])}
        ta = _val(p, "temp")
        if ta is not None:
            o["ta"] = ta
        sv = slow_vals.get(sid)
        if sv and sv[2] and now - sv[2] <= SLOW_EVERY + 600:
            if sv[0] is not None:
                o["pr"] = sv[0]
            if sv[1] is not None:
                o["hr"] = sv[1]
        out[sid] = o
        if sid not in ids and in_aragon(lat, lon, margin=0.3):
            extra[sid] = [" ".join(str(p.get("name") or sid).split()), round(lat, 5), round(lon, 5)]
    ctx["ecowitt_extra"] = extra
    for k in [k for k in slow_vals if k not in out]:
        del slow_vals[k]
    n_csv = sum(1 for sid in out if sid in ids)
    log(f"  Ecowitt: {len(out)} estaciones en el mapa ({n_csv}/{len(ids)} de la lista, {len(extra)} más en Aragón)"
        f" · {len(tiles)} cuadrantes · {'+'.join(want)}")
    return {sid: o for sid, o in out.items() if sid in ids or sid in extra}
