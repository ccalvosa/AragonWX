"""
AVAMET en el resto de España («AVAMETES»: Comunitat Valenciana y alrededores), desde la API de
climatoclab (CSIC), sin clave. Las 3 de Aragón siguen en pws.avamet (ficha de cada estación).

  GET estaciones_avamet?start_date=…&end_date=…&limit=N   lecturas de todas las estaciones (cada 5-10 min)

Campos: data_ini en UTC; viento en km/h; prec_tot_sum = lluvia desde la medianoche local. Un sensor
sin dato llega como 0 (temperatura y humedad a 0 a la vez; presión 0).
La máxima, la mínima y la racha del día salen de todas las lecturas: en cada pasada se piden los últimos
RECENT minutos y, si falta algo desde la medianoche (arranque o cortes), un tramo atrasado de BACK horas.
Las estaciones están en config/espana/avamet.csv (sin las que ya llegan por otra red) y solo se ven en «España».
"""

import calendar
import time
from datetime import datetime

from ..common import CURRENT_MAX_AGE, ROOT, TZ, log, num, read_csv, session

URL = "https://climatoclabteam.csic.es/climatoc_database_api/api/estaciones_avamet"
CSV = ROOT / "config" / "espana" / "avamet.csv"
LINK = "https://www.avamet.org/mxo_i.php?id={}"
RECENT, BACK = 40 * 60, 3 * 3600
AHEAD = 15 * 60       # algunas estaciones llevan el reloj unos minutos adelantado
SPIKE = 5             # °C: una lectura suelta que se aparta esto de la anterior y la siguiente no cuenta
TIMEOUT = (6, 25)


def _ts(s):
    return calendar.timegm(time.strptime(s[:19], "%Y-%m-%dT%H:%M:%S"))


def _temp(x):
    t, h = num(x.get("temp_mit_mit")), num(x.get("hrel_mit_mit"))
    return None if t is None or (t == 0 and not h) else t


def extremes(rows, rec, midnight):
    """Acumula en rec la máxima, la mínima y la racha de hoy (rows: [(ts, lectura)] en orden)."""
    T = [(t, v) for t, x in rows if (v := _temp(x)) is not None]
    for i, (t, v) in enumerate(T):
        near = [T[j][1] for j in (i - 1, i + 1) if 0 <= j < len(T) and abs(T[j][0] - t) <= 1800]
        if t < midnight or not near or all(abs(v - w) > SPIKE for w in near):
            continue   # aislada: si es buena, contará en la pasada siguiente, ya con vecinas
        rec["tx"], rec["tn"] = max(rec.get("tx", v), v), min(rec.get("tn", v), v)
    for t, x in rows:
        g = num(x.get("vent_vel_max"))
        if t >= midnight and g is not None:
            rec["gust"] = max(rec.get("gust", g), g)


def fetch(stations, ctx):
    known = {st["id"] for st in stations}
    meta = {r["id"]: r for r in read_csv(CSV)}
    ctx["avamet_es_extra"] = {i: [r["name"], float(r["lat"]), float(r["lon"]), int(r["alt"]) if r["alt"] else None, LINK.format(i)]
                              for i, r in meta.items() if i not in known}
    s, now = session(), ctx["now"]
    midnight = int(datetime.fromtimestamp(now, TZ).replace(hour=0, minute=0, second=0, microsecond=0).timestamp())
    mem = ctx["state"].setdefault("avamet_es", {})
    if mem.get("day") != midnight:
        mem.clear()
        mem.update(day=midnight, upto=midnight, st={})

    def ask(a, b):
        f = lambda t: time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(t))   # noqa: E731
        r = s.get(URL, params={"start_date": f(a), "end_date": f(b), "limit": 100000}, timeout=TIMEOUT)
        r.raise_for_status()
        by = {}
        for x in r.json():
            if x.get("codi") in meta and x.get("autoritza", 1) == 1:
                by.setdefault(x["codi"], []).append((_ts(x["data_ini"]), x))
        for v in by.values():
            v.sort(key=lambda p: p[0])
        return by

    recent = ask(now - RECENT, now + AHEAD)
    for i, rows in recent.items():
        extremes(rows, mem["st"].setdefault(i, {}), midnight)
    if mem["upto"] >= now - RECENT + 600:
        mem["upto"] = now
    else:
        end = min(now, mem["upto"] + BACK)
        try:
            for i, rows in ask(mem["upto"] - 900, end).items():
                extremes(rows, mem["st"].setdefault(i, {}), midnight)
            mem["upto"] = end
        except Exception as e:   # noqa: BLE001  (se reintenta en la pasada siguiente)
            log(f"  AVAMET España: tramo atrasado: {type(e).__name__}: {e}")

    out = {}
    for i, rows in recent.items():
        t, x = rows[-1]
        o = {"t": min(t, now)}
        rec = mem["st"].get(i, {})
        if now - t <= CURRENT_MAX_AGE:
            ta, hr, p = _temp(x), num(x.get("hrel_mit_mit")), num(x.get("pres_mit_mit"))
            prev = [v for u, y in rows[:-1] if t - u <= 1800 and (v := _temp(y)) is not None]
            if ta is not None and not (prev and abs(ta - prev[-1]) > SPIKE):
                o["ta"] = ta
                if "tx" in rec:   # la última lectura puede no haber contado aún
                    rec["tx"], rec["tn"] = max(rec["tx"], ta), min(rec["tn"], ta)
            if hr:
                o["hr"] = hr
            if p:
                o["pres"] = p
            o["ws"], o["wg"], o["wd"] = num(x.get("vent_vel_mit")), num(x.get("vent_vel_max")), num(x.get("vent_gra_mit"))
        if t >= midnight:
            o["pr"] = num(x.get("prec_tot_sum"))
            o.update({k: rec[k] for k in ("tx", "tn", "gust") if k in rec})
        out[i] = {k: v for k, v in o.items() if v is not None}
        if t >= midnight:
            rec.update(t=o["t"], **({"pr": o["pr"]} if o["pr"] is not None else {}))
    for i, rec in mem["st"].items():   # sin lecturas recientes: lo que se sabe del día
        if i in meta and i not in out and rec.get("t"):
            out[i] = {k: rec[k] for k in ("t", "tx", "tn", "gust", "pr") if k in rec}
    if not out:
        raise RuntimeError("sin datos")
    log(f"  AVAMET España: {len(out)}/{len(meta)} estaciones · {sum('ta' in o for o in out.values())} con temperatura"
        f" · día completo hasta hace {(now - mem['upto']) / 60:.0f} min")
    return out
