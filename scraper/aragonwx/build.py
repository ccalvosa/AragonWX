#!/usr/bin/env python3
"""
Una pasada completa: descarga todas las fuentes, valida, calcula y escribe los
ficheros que lee la web.

    python -m aragonwx.build --out out --history-dir history

Entrada:  config/*.csv  ·  out/state.json, out/obs10.json, out/series.json, out/hydro.json (pasada anterior)
Salida (out/):
  now.json      estaciones con los valores actuales y del día
  obs10.json    serie de 24 h de AEMET cada 10 min (solo Aragón)
  series.json   serie de 24 h de todas las estaciones de Aragón cada 10 min (animaciones)
  hydro.json    embalses y aforos con su serie de 72 h
  webcams.json  webcams propias + DGT
  state.json    estado interno entre pasadas (lluvias, extremos, claves…)
y, al cambiar de día, cierra el día anterior en history/AAAA-MM.json.
"""

import math
import argparse
import calendar
import re
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from pathlib import Path

from .common import (CURRENT_MAX_AGE, OFFLINE_AFTER, ROOT, TZ, dump_json, in_aragon, iso, load_json,
                     load_stations, log, read_csv)
from . import elev, names
from .sources import aemet, arantec, avamet_es, avisos, cynp, dgt, ecowitt, pws, refugios, saih, segura, siar, weatherlink, wu, wu_es

FETCHERS = {
    "AEMET": aemet.fetch,
    "SAIH": saih.fetch,
    "WU": wu.fetch,
    "WC": pws.weathercloud,
    "MC": pws.meteoclimatic,
    "IBERICAM": pws.ibericam,
    "HOLFUY": pws.holfuy,
    "AVAMET": pws.avamet,
    "SIAR": siar.fetch,
    "CYNP": cynp.fetch,         # Clima y Nieve Pirineos: solo para el krigeado, la web no enseña sus datos
    "REFUGIO": refugios.fetch,  # partes diarios de los refugios (solo histórico, ver refugios.py)
    "ARANTEC": arantec.fetch,   # Aneto, desde el panel público de Arantec (datos horarios)
    "WL": weatherlink.fetch,    # WeatherLink: lo descarga weatherlink.yml; sus estaciones no están en el CSV
    "SEGURA": segura.fetch,     # SAIH Segura: fuera de Aragón, solo se ve en «España» (config/espana/segura.csv)
    "WUES": wu_es.fetch,        # Weather Underground del resto de España: lo descarga wu-es.yml (config/espana/wunderground.csv)
    "AVAMETES": avamet_es.fetch,   # AVAMET fuera de Aragón: solo en «España» (config/espana/avamet.csv)
    "ECOWITT": ecowitt.fetch,   # mapa de ecowitt.net con una cuenta (ECOWITT_USER / ECOWITT_PASS)
}
NO_CSV = {"WL", "ECOWITT", "SEGURA", "WUES", "AVAMETES"}   # redes cuyas estaciones salen de la propia descarga: se lanzan aunque el CSV no tenga ninguna
# redes del resto de España (config/espana/): solo se ven en «España» y nunca cuentan como Aragón, ni en su
# franja exterior (ni krigeado, ni control de calidad, ni histórico)
ES_SOURCES = {"SEGURA", "WUES", "AVAMETES"}

COLS = ["id", "src", "name", "prov", "lat", "lon", "alt", "link", "q", "tzs", "model", "notes", "ar",
        "st", "t", "ta", "tx", "tn", "pr", "p1", "p24", "gust", "wg", "ws", "hr", "pres", "qc", "snow", "gap", "ae", "n0", "mun", "xn", "xq", "nn", "nq", "rq", "pj", "rqv", "gt", "gq", "gqv", "xt", "nt", "hq", "hqv", "tqv", "wd", "gd", "sq", "sqv"]
QMAP = {"Contrastada": "C", "Deficiente": "D"}
PROV = {"Huesca": "H", "Zaragoza": "Z", "Teruel": "T",
        "Soria": "S"}   # de fuera de Aragón: se ve en «Aragón», pero no entra en su krigeado (OUTSIDE en js/app.js)

LIMITS = {"ta": (-39.9, 50), "tx": (-39.9, 50), "tn": (-39.9, 50), "pr": (0, 600), "p1": (0, 200), "p24": (0, 800),
          "gust": (0, 250), "wg": (0, 250), "ws": (0, 200), "wd": (0, 360), "gd": (0, 360), "hr": (0, 100), "pres": (500, 1100), "snow": (0, 1500)}

# Temperatura actual: como mucho CURRENT_MAX_AGE (30 min) en todas las redes, sin excepciones.

# ---- días con cortes: la máxima, la mínima, la lluvia y la racha del día solo se publican si la
# estación no ha tenido ninguna interrupción desde la medianoche local.
DAILY_KEYS = ("tx", "tn", "pr", "gust")
# Redes con la serie del día completa en cada descarga: la propia fuente marca los huecos («gap»);
# aquí solo se vigila que no deje de llegar (antigüedad máxima normal de su último dato; None: no
# se vigila, p. ej. las fotos del SIAR, que llegan 3 veces al día con toda la serie).
SERIES_SOURCES = {"AEMET": 7200, "SIAR": None, "ARANTEC": 6 * 3600}
# En estas redes el retraso no es un corte (la serie del día llega completa cuando llega): si el
# último dato es más viejo de lo normal se ocultan los datos del día mientras tanto, pero no queda
# marcado el día entero; los huecos de verdad los marca la propia serie («gap»).
# Aneto (ARANTEC): Arantec publica con 2-5 h de retraso. Nunca sale en temperatura actual (regla de
# 30 min), pero sí su máxima, mínima, racha y lluvia hasta la hora de su último dato.
# Redes que solo dan el último dato: corte = una pasada en la que su dato tiene más de esto
# (cada red publica a su ritmo; por encima es que la estación ha dejado de transmitir)
GAP_AGE = {"MC": 3600, "SAIH": 3600, "CYNP": 3600}
GAP_AGE_DEFAULT = 45 * 60
# Estación que transmite pero sin temperatura (sensor cortado: p. ej. Víu, WU, 9/12/2026): si dura más
# de esto, su máxima y su mínima del día no se publican (alcance "temp")
TEMP_MISS_MAX = 45 * 60
INTV_K, INTV_MAX = 2.5, 3 * 3600   # límite de retraso: 2,5 veces el ritmo habitual de la estación (≤ 3 h)
# corte de nuestras lecturas: la máxima/mínima calculada se publica si queda al menos esto por encima/
# debajo de la temperatura de antes y de después del corte (en ~1 h no se sale tanto de ese tramo)
GAP_TMARGIN = 1.5
NO_GAP_CHECK = {"REFUGIO"}
NO_CURRENT = {"ARANTEC"}     # redes que no salen en temperatura actual (Aneto: datos horarios con retraso)   # partes diarios
# refugios: un parte al día (a las 10:00); sigue siendo el último hasta el del día siguiente
OFFLINE_BY_SOURCE = {"REFUGIO": 2 * 86400, "SIAR": 10 * 3600, "ARANTEC": 8 * 3600}   # SIAR: casi todas, solo 3 fotos al día (siar.py)

AEMET_LINK = "https://www.aemet.es/es/eltiempo/observacion/ultimosdatos?k=&l={}&w=1&datos=img"
SMALL = {"de", "del", "la", "las", "el", "los", "y", "en"}


def nice_name(s):
    """'ZARAGOZA  AEROPUERTO' -> 'Zaragoza Aeropuerto'."""
    words = " ".join(str(s).split()).lower().split(" ")
    return " ".join(w if (i and w in SMALL) else w[:1].upper() + w[1:] for i, w in enumerate(words))


HYDRO_EVERY = 1800
HYDRO_KEEP = 72 * 3600


def clean(o):
    """Quita valores imposibles y la temperatura actual incoherente con máx/mín."""
    for k, (lo, hi) in LIMITS.items():
        v = o.get(k)
        if v is not None and not (lo <= v <= hi):
            o.pop(k, None)
    if o.get("tx") is not None and o.get("tn") is not None and o["tx"] < o["tn"]:
        o.pop("tx"), o.pop("tn")
    ta = o.get("ta")
    if ta is not None and o.get("tx") is not None and o.get("tn") is not None:
        if ta > o["tx"] + 0.5 or ta < o["tn"] - 0.5:
            o.pop("ta")
    return o


def process(st, o, state, now, today):
    """Aplica antigüedad, extremos acumulados y lluvias derivadas a una observación."""
    sid = st["id"]
    o = dict(o or {})
    if o.pop("off", False) and not any(k in o for k in ("ta", "tx", "pr")):
        return {"st": "off"}
    t = o.get("t")
    age = now - t if t else 0
    if t and age > OFFLINE_BY_SOURCE.get(st["source"], OFFLINE_AFTER):
        return {"st": "off", "t": t}
    if t and age > CURRENT_MAX_AGE:
        for k in ("ta", "hr", "ws", "wg", "wd", "pres"):
            o.pop(k, None)
    if st["source"] in NO_CURRENT:   # Aneto: nunca en temperatura actual (aunque llegue a tiempo)
        o.pop("ta", None)
    if t and t < int(datetime.now(TZ).replace(hour=0, minute=0, second=0).timestamp()):
        # último dato de ayer: los valores "del día" no son de hoy
        for k in ("tx", "tn", "pr", "gust", "gd"):
            o.pop(k, None)
    clean(o)
    if o.get("wd") is not None and not o.get("ws"):
        o.pop("wd")   # en calma la dirección no significa nada

    # extremos acumulados con nuestras propias lecturas (fuentes sin máx/mín, p. ej. SAIH)
    ext = state.setdefault("ext", {})
    e = ext.get(sid)
    if not e or e.get("day") != today:
        e = ext[sid] = {"day": today}
    if o.get("ta") is not None:
        # salto de más de SPIKE °C desde la lectura anterior (típico: un 0,0 = 32 °F de un sensor que falla):
        # no entra en la máxima ni en la mínima hasta que la siguiente lectura lo confirme (a ≤ 3 °C; un 0,0
        # exacto no lo confirma otro 0,0), y tampoco se publica como temperatura actual mientras tanto
        ta, lt, pend = o["ta"], e.get("lt"), e.pop("pend", None)
        use = [ta]
        if pend is not None:
            if abs(ta - pend) <= 3 and not (pend == 0 and ta == 0):
                use.append(pend)
        elif lt is not None and abs(ta - lt) > SPIKE:
            e["pend"], use = ta, []
            o.pop("ta")
        if use:
            e["pt"], e["lt"] = lt, ta   # lectura anterior y actual (para acotar los cortes)
            e["tx"] = max([e.get("tx", ta)] + use)
            e["tn"] = min([e.get("tn", ta)] + use)
    if o.get("wg") is not None:
        e["gust"] = max(e.get("gust", o["wg"]), o["wg"])
    for k in ("tx", "tn", "gust"):
        if o.get(k) is None and e.get(k) is not None:
            o[k] = e[k]
            o.setdefault("derived", []).append(k)
    # hora de la racha máxima, la máxima y la mínima del día (columnas «gt», «xt», «nt»): la de la
    # lectura en que la vimos subir (o bajar); la primera vez que se ve la estación hoy, solo si el valor
    # del momento es ese extremo (si no, la busca fill_times en las series de 10 min)
    tt = o.get("t") or now
    gust_now = False   # la racha máxima del día se ha visto en esta lectura
    for key, cur, mk, tk, sign, tol in (("gust", "wg", "gmax", "gt", 1, 0.5), ("tx", "ta", "xmax", "xt", 1, 0.15),
                                       ("tn", "ta", "nmin", "nt", -1, 0.15)):
        v = o.get(key)
        if v is None:
            continue
        if mk not in e:
            e[mk] = v
            e[tk] = tt if o.get(cur) is not None and abs(o[cur] - v) < tol else None
            gust_now |= key == "gust" and e[tk] == tt
        elif sign * (v - e[mk]) > 0.05:
            e[mk], e[tk] = v, tt
            gust_now |= key == "gust"
        if e.get(tk):
            o[tk] = e[tk]
    # dirección de la racha máxima («gd»): la que da la red (AEMET) o, si no, una estimación con la dirección
    # del viento medio de nuestras lecturas de la última hora cuando vemos subir la racha máxima (entre la
    # lectura anterior y esta): media vectorial ponderada por la velocidad, solo si hay al menos GD_N
    # lecturas con viento (≥ GD_V km/h) y son coherentes (R ≥ GD_R: todas de un mismo lado). Si no, la racha
    # nueva queda sin dirección (no se deja la de la racha anterior).
    wh = [x for x in e.get("wh", []) if tt - x[0] <= GD_WIN]
    if o.get("wd") is not None and (o.get("ws") or 0) >= GD_V and not any(x[0] == tt for x in wh):
        wh.append([tt, o["wd"], o["ws"]])
    e["wh"] = wh
    if o.get("gust") is not None:
        if o.get("gd") is not None:
            e["gd"] = o["gd"]
        elif gust_now:
            e.pop("gd", None)
            if len(wh) >= GD_N:
                sx = sum(w * math.sin(math.radians(d)) for _, d, w in wh)
                cy = sum(w * math.cos(math.radians(d)) for _, d, w in wh)
                if math.hypot(sx, cy) / sum(w for *_, w in wh) >= GD_R:
                    e["gd"] = round(math.degrees(math.atan2(sx, cy))) % 360
        if e.get("gd") is not None:
            o["gd"] = e["gd"]

    # lluvia del día: estaciones que reinician el contador a otra hora (tz_shift)
    pr_raw = o.get("pr")
    if st["tz_shift"] and pr_raw is not None:
        acc = state.setdefault("pacc", {})
        a = acc.get(sid)
        if a is None:   # primera lectura: pasadas las 2:00 el contador ya se ha reiniciado hoy
            a = acc[sid] = {"day": today, "acc": pr_raw if datetime.now(TZ).hour >= 2 else 0.0, "raw": pr_raw}
        if a["day"] != today:
            a["day"], a["acc"] = today, 0.0
        inc = pr_raw - a["raw"] if pr_raw >= a["raw"] - 0.05 else pr_raw   # caída = reinicio del contador
        a["acc"] = round(a["acc"] + max(inc, 0.0), 1)
        a["raw"] = pr_raw
        o["pr"] = a["acc"]

    # lluvia en 1 h y 24 h a partir de los incrementos entre pasadas (si la fuente no la da)
    if o.get("pr") is not None:
        hist = state.setdefault("pinc", {})
        h = hist.get(sid)
        if h is None:   # primera lectura: solo fija la referencia
            h = hist[sid] = {"day": today, "last": o["pr"], "inc": [], "since": now}
        else:
            inc = o["pr"] if h["day"] != today else o["pr"] - h["last"]
            if inc > 0.05:
                h["inc"].append([now, round(inc, 1)])
            h["day"], h["last"] = today, o["pr"]
            h["inc"] = [x for x in h["inc"] if x[0] > now - 86400]
        if o.get("p1") is None and h["since"] <= now - 3300:
            o["p1"] = round(sum(x[1] for x in h["inc"] if x[0] > now - 3600), 1)
        if o.get("p24") is None and h["since"] <= now - 86100:
            o["p24"] = round(sum(x[1] for x in h["inc"]), 1)
    o["st"] = "ok"
    return o


def day_gap(st, o, state, now, today, src_alive):
    """Lleva la cuenta de los cortes del día de cada estación (state["gaps"]) y devuelve
    (motivo, alcance) si hoy ha tenido alguno, o (None, None).

    Alcance "all" (corte de la propia estación: no se publica nada del día):
      la fuente marca huecos en su serie del día · la estación no llega o está offline mientras
      su red sí responde · su último dato es más viejo de lo normal para su red.
    Alcance "derived" (corte en NUESTRAS lecturas, también si el que se paró fue nuestro bucle):
      solo afecta a lo que calculamos nosotros (máxima, mínima y racha sin dato propio de la
      estación, y la lluvia que reconstruimos sumando incrementos); lo que da la estación, como su
      lluvia del día acumulada, sigue valiendo. Si después hay un corte de la estación, sube a "all"."""
    src, sid = st["source"], st["id"]
    if src in NO_GAP_CHECK:
        return None, None
    g = state.setdefault("gaps", {})
    if g.get("day") != today:
        g.clear()
        g.update(day=today, ids={})
    ids, seen = g["ids"], state.setdefault("seen", {})
    prev = ids.get(sid)
    if isinstance(prev, str):   # formato anterior: solo el motivo
        prev = ids[sid] = [prev, "derived" if "sin lecturas" in prev else "all"]
    if prev and src in SERIES_SOURCES and (prev[0].startswith("último dato") or prev[0] == "huecos en la serie del día"):
        # retraso, o huecos que la fuente vuelve a juzgar con la serie entera en cada descarga: no se arrastra
        del ids[sid]
        prev = None
    if prev and prev[0] == "sin datos":   # regla anterior (un fallo suelto): se vuelve a juzgar
        del ids[sid]
        prev = None
    tmiss = g.setdefault("tmiss", {})
    midnight = int(datetime.now(TZ).replace(hour=0, minute=0, second=0, microsecond=0).timestamp())
    thr = SERIES_SOURCES[src] if src in SERIES_SOURCES else GAP_AGE.get(src, GAP_AGE_DEFAULT)
    # ritmo habitual de envío de cada estación (media móvil de los intervalos entre datos nuevos): una que
    # sube cada 30-60 min no tiene un corte por llegar con 50 min (antes se perdía el día entero: Rasal)
    iv = state.setdefault("intv", {})
    if o.get("t"):
        rec = iv.get(sid)
        if not rec:
            iv[sid] = rec = [o["t"], None]
        elif o["t"] > rec[0]:
            dt = o["t"] - rec[0]
            if dt < 6 * 3600:
                rec[1] = dt if rec[1] is None else round(0.8 * rec[1] + 0.2 * dt)
            rec[0] = o["t"]
    if thr and src not in SERIES_SOURCES and iv.get(sid) and iv[sid][1]:
        thr = max(thr, min(INTV_MAX, INTV_K * iv[sid][1]))
    # la estación da su propia máxima y mínima (las calcula el aparato): un retraso en la entrega no las
    # estropea, solo se oculta en esa pasada (Rasal, WeatherCloud, perdía el día por un retraso de 50 min)
    own_ext = not any(k in (o.get("derived") or []) for k in ("tx", "tn"))
    if prev and prev[0].startswith("último dato de hace") and src not in SERIES_SOURCES:
        m = re.search(r"(\d+) min", prev[0])   # marcado con el límite de la red: se vuelve a juzgar con el suyo
        if own_ext or (m and int(m.group(1)) * 60 <= thr):
            del ids[sid]
            prev = None
    if prev and prev[1] == "all":
        return tuple(prev)
    hit = None
    nmiss = g.setdefault("nmiss", {})
    if o.get("st") != "ok":
        # la estación no llega mientras su red sí: corte solo si dura más de lo normal en su red (un fallo
        # suelto de una descarga no quita el día; antes se perdía la mitad de WU y WeatherCloud)
        if src_alive:
            t0 = nmiss.setdefault(sid, now)
            if now - t0 >= (thr or GAP_AGE_DEFAULT):
                hit = [f"sin datos durante {(now - t0) // 60} min", "all"]
    else:
        nmiss.pop(sid, None)
        age = now - o["t"] if o.get("t") else 0
        if o.get("gap"):
            hit = ["huecos en la serie del día", "all"]
        elif thr and age > thr:
            if src in SERIES_SOURCES or own_ext:   # retraso, no corte: se oculta en esta pasada, sin marcar el día
                return f"último dato de hace {age // 60} min", "all"
            hit = [f"último dato de hace {age // 60} min", "all"]
        elif (not prev or prev[1] == "derived") and thr and (st.get("tz_shift") or any(k in (o.get("derived") or []) for k in ("tx", "tn", "gust"))):
            ref = max(seen.get(sid, 0), midnight)
            if now - ref > thr:
                hit = [f"{(now - ref) // 60} min sin lecturas nuestras", "derived"]
                # temperatura justo antes y justo después del corte: acota lo que pudo pasar en medio
                ex = state.get("ext", {}).get(sid) or {}
                g.setdefault("bounds", {}).setdefault(sid, []).append(
                    [ex.get("pt"), o.get("ta")] if ref > midnight else [None, None])
        if thr and age <= thr:
            seen[sid] = now
        # llega, pero sin temperatura (y con máxima o mínima del día): corte del termómetro
        if (src not in SERIES_SOURCES and src not in NO_CURRENT and age <= CURRENT_MAX_AGE
                and o.get("ta") is None and (o.get("tx") is not None or o.get("tn") is not None)):
            t0 = tmiss.setdefault(sid, now)
            if now - t0 >= TEMP_MISS_MAX and not (prev and "temp" in prev[1]):
                why = f"sin temperatura durante {(now - t0) // 60} min"
                hit = [why, "temp"] if not hit else hit
        elif o.get("ta") is not None:
            tmiss.pop(sid, None)
    if hit:
        if prev and hit[1] != "all" and hit[1] not in prev[1].split(","):   # se suman los alcances parciales
            hit = [f"{prev[0]}; {hit[0]}", f"{prev[1]},{hit[1]}"]
        ids[sid] = prev = hit
    return tuple(prev) if prev else (None, None)


def _rain_series(rainqc, rq, live, by, dead, judge, I, ses, now, month):
    """Serie del día de la lluvia de cada estación, saltos aislados y columna «pj» (ver rain_qc)."""
    ser = rq.setdefault("ser", {})
    rainqc.track(ser, {r[I["id"]]: r[I["pr"]] for r in live if r[I["pr"]] is not None and r[I["id"]] not in dead}, now)
    coords = {r[I["id"]]: (r[I["lat"]], r[I["lon"]]) for r in live}
    for k, why in rainqc.jumps(ser, coords, now, month, rainqc.radar_sampler(ses, hours=1),
                               {r[I["id"]]: r[I["src"]] for r in live}).items():
        if judge(k):
            rq["ids"].setdefault(k, why)
    for sid in list(ser):   # estaciones que ya no llegan
        if sid not in by:
            del ser[sid]
    for r in live:   # cuándo ha sumado lluvia hoy: [[hora (epoch), mm sumados], ...]
        e = ser.get(r[I["id"]])
        if e and e["c"]:
            base, pj = e["f"][1], []
            for t0, t1, v in e["c"]:
                if v - base >= 0.1:
                    pj.append([t1, round(v - base, 1)])
                base = v
            r[I["pj"]] = pj[-30:] or None


def fill_times(rows, state, obs10, series, day0):
    """Hora de la racha máxima, la máxima y la mínima que no se vio subir/bajar en directo (estación
    que aparece a media mañana, o el día en que se puso esto): se busca en la serie de hoy de cada 10
    min, la de AEMET (obs10: tamax, tamin, vmax) o la de todas (series.json: ta y la racha del día).
    Se guarda en state.ext para no volver a buscarla."""
    I = {k: COLS.index(k) for k in ("id", "src", "tx", "tn", "gust", "gt", "xt", "nt")}
    ext = state.get("ext") or {}
    o10 = (obs10 or {}).get("data") or {}
    ser = (series or {}).get("v") or {}
    n = 0

    def slots(t0, step, nn):
        k0 = max(0, int((day0 - t0) // step) + (1 if (day0 - t0) % step else 0))
        return range(k0, nn)

    for r in rows:
        sid = r[I["id"]]
        e = ext.get(sid)
        if e is None:
            continue
        for key, tk in (("gust", "gt"), ("tx", "xt"), ("tn", "nt")):
            v = r[I[key]]
            if v is None or r[I[tk]]:
                continue
            found = None
            a = o10.get(sid)
            if a and obs10.get("t0"):
                t0 = datetime.fromisoformat(obs10["t0"].replace("Z", "+00:00")).timestamp()
                st, nn = obs10["step"], obs10["n"]
                col, mul = {"gust": ("vmax", 3.6), "tx": ("tamax", 1), "tn": ("tamin", 1)}[key]
                vals = [(k, a[col][k] * mul) for k in slots(t0, st, nn) if a.get(col) and k < len(a[col]) and a[col][k] is not None]
                if vals:
                    k, x = (min if key == "tn" else max)(vals, key=lambda kv: kv[1])
                    if abs(x - v) <= (2 if key == "gust" else 0.5):
                        found = t0 + k * st
            b = ser.get(sid)
            if found is None and b and series.get("t0"):
                t0, st, nn = series["t0"], series["step"], series["n"]
                if key == "gust" and b.get("g"):   # racha del día (ya acumulada): primera casilla en que llega
                    for k in slots(t0, st, nn):
                        if b["g"][k] is not None and b["g"][k] >= v - 0.5:
                            found = t0 + k * st
                            break
                elif key != "gust" and b.get("ta"):
                    vals = [(k, b["ta"][k] / 10) for k in slots(t0, st, nn) if b["ta"][k] is not None]
                    if vals:
                        k, x = (min if key == "tn" else max)(vals, key=lambda kv: kv[1])
                        if abs(x - v) <= 1.0:
                            found = t0 + k * st
            if found:
                r[I[tk]] = e[tk] = int(found)
                n += 1
    log(f"  Horas de los extremos: {n} recuperadas de las series de 10 min")


GD_WIN, GD_N, GD_V, GD_R = 3600, 2, 3, 0.8   # dirección estimada de la racha (ventana, lecturas, km/h, coherencia)
STUCK_H = 48 * 3600
STUCK_KEYS = ("gust", "ws", "wg", "hr")   # la lluvia a 0 y la nieve fija son normales; la temperatura: «congelada»
STUCK_OTHERS = ("gust", "ws", "wg", "wd", "gd", "hr", "pr", "p1", "p24", "pres")


def stuck_qc(rows, state, now, frozen, snap):
    """Valores fijos. frozen: estaciones con la temperatura congelada hoy (todo lo demás fuera). Para el
    resto, state["stuck"] = {id: {var: [valor, desde]}}: si el valor no cambia en STUCK_H se oculta (la
    humedad de 98-100 % no: con niebla persistente puede durar días). Columnas «sq» (motivo) y «sqv»."""
    I = {k: COLS.index(k) for k in ("id", "st", "sq", "sqv") + STUCK_OTHERS}
    mem = state.setdefault("stuck", {})
    seen, n = set(), 0
    for r in rows:
        sid = r[I["id"]]
        if r[I["st"]] != "ok":
            continue
        hide, why = {}, None
        if sid in frozen:
            hide = {k: r[I[k]] for k in STUCK_OTHERS if r[I[k]] is not None}
            why = "estación parada (temperatura congelada): no se usa nada de lo que da"
        else:
            m = mem.setdefault(sid, {})
            seen.add(sid)
            for k in STUCK_KEYS:
                v = r[I[k]]
                if v is None:
                    continue
                e = m.get(k)
                if not e or abs(e[0] - v) > 1e-6:
                    m[k] = [v, now]
                elif now - e[1] >= STUCK_H and not (k == "hr" and v >= 98):
                    hide[k] = v
            if hide:
                h = max(now - m[k][1] for k in hide) // 3600
                why = f"valor fijo desde hace {h} h ({', '.join(f'{k} = {v:g}' for k, v in hide.items())})"
                if "gust" in hide and r[I["gd"]] is not None:
                    hide["gd"] = r[I["gd"]]
                if any(k in hide for k in ("ws", "wg")) and r[I["wd"]] is not None:
                    hide["wd"] = r[I["wd"]]
        if hide:
            r[I["sqv"]], r[I["sq"]] = hide, why
            for k in hide:
                r[I[k]] = None
            if sid in snap:
                for k in hide:
                    snap[sid].pop(k, None)
                if not snap[sid]:
                    del snap[sid]
            n += 1
    ids = {r[I["id"]] for r in rows}
    for sid in list(mem):   # estaciones que ya no están
        if sid not in ids:
            del mem[sid]
    if n:
        log(f"  Valores fijos: {n} estaciones con datos ocultos")


COVER_TN, COVER_TX = 9, 14   # hora local antes de la que tiene que haber datos para dar la mínima / la máxima


def cover_qc(rows, first_seen, day0, now, snap):
    """Una estación que hoy no ha dado datos hasta la tarde (apagada por la mañana: Loporzano, solo de 17
    a 18 h) no tiene la mínima del día (la de la madrugada), ni la máxima si empieza después de las 14 h:
    se ocultan («tqv», motivo en «gap») y no van al histórico. Solo en las redes que sí seguíamos esa
    mañana (≥ 50 % de sus estaciones vistas antes de las 9 h): si el parado fue nuestro bucle, no se toca.
    No en AEMET (serie horaria propia)."""
    I = {k: COLS.index(k) for k in ("id", "src", "st", "tx", "tn", "tqv", "gap")}
    t_tn, t_tx = day0 + COVER_TN * 3600, day0 + COVER_TX * 3600
    if now < t_tn:
        return
    tot, early = {}, {}
    for r in rows:
        if r[I["st"]] == "ok":
            tot[r[I["src"]]] = tot.get(r[I["src"]], 0) + 1
            if first_seen.get(r[I["id"]], 9e18) <= t_tn:
                early[r[I["src"]]] = early.get(r[I["src"]], 0) + 1
    n = 0
    for r in rows:
        src, sid = r[I["src"]], r[I["id"]]
        if r[I["st"]] != "ok" or src in SERIES_SOURCES or early.get(src, 0) < 0.5 * tot.get(src, 1):
            continue
        fs = first_seen.get(sid)
        if fs is None:
            continue
        drop = [k for k, lim in (("tn", t_tn), ("tx", t_tx)) if fs > lim and now >= lim and r[I[k]] is not None]
        if not drop:
            continue
        r[I["tqv"]] = {**(r[I["tqv"]] or {}), **{k: r[I[k]] for k in drop}}
        for k in drop:
            r[I[k]] = None
            if sid in snap:
                snap[sid].pop(k, None)
        hh = datetime.fromtimestamp(fs, TZ).strftime("%H:%M")
        r[I["gap"]] = r[I["gap"]] or f"sin datos hoy hasta las {hh}: {'la mínima y la máxima no son' if len(drop) > 1 else ('la mínima no es' if drop[0] == 'tn' else 'la máxima no es')} las del día"
        n += 1
    if n:
        log(f"  Cobertura: {n} estaciones sin datos por la mañana (mínima/máxima ocultas)")


SPIKE = 6.0   # °C de salto entre dos lecturas seguidas: hay que confirmarlo
TN_KM, TN_DZ, TN_NB, TN_GAP = 15, 200, 4, 6.0   # mínima calculada por nosotros muy por debajo de sus vecinas


def tn_qc(rows, derived, snap):
    """Mínima del día calculada con nuestras lecturas (fuentes sin mínima propia, p. ej. Ecowitt) más de
    TN_GAP °C por debajo de la mediana de sus vecinas a ≤ TN_KM km con altitud parecida (≥ TN_NB):
    lectura errónea suelta. Las que dan su propia mínima (dolinas, fondos de valle de verdad) no se tocan.
    Se oculta (columna «tqv») y no va al histórico."""
    import numpy as np
    I = {k: COLS.index(k) for k in ("id", "lat", "lon", "alt", "st", "tn", "tqv", "gap")}
    live = [r for r in rows if r[I["st"]] == "ok" and r[I["tn"]] is not None and r[I["lat"]] is not None]
    if len(live) < 10:
        return
    lat = np.array([r[I["lat"]] for r in live], float)
    lon = np.array([r[I["lon"]] for r in live], float)
    alt = np.array([r[I["alt"]] if r[I["alt"]] is not None else np.nan for r in live], float)
    t = np.array([r[I["tn"]] for r in live], float)
    x, y = lon * 111.32 * np.cos(np.radians(41.5)), lat * 110.57
    n = 0
    for i, r in enumerate(live):
        if r[I["id"]] not in derived:
            continue
        d = np.hypot(x - x[i], y - y[i])
        ok = (d <= TN_KM) & (d > 0.05)
        if not np.isnan(alt[i]):
            ok &= ~(np.abs(alt - alt[i]) >= TN_DZ)
        nb = np.where(ok)[0]
        if len(nb) < TN_NB:
            continue
        med = float(np.median(t[nb]))
        if t[i] < med - TN_GAP:
            r[I["tqv"]] = {**(r[I["tqv"]] or {}), "tn": r[I["tn"]]}
            r[I["tn"]] = None
            r[I["gap"]] = r[I["gap"]] or f"mínima de {t[i]:.1f} °C frente a {med:.1f} de mediana en sus {len(nb)} vecinas: lectura errónea"
            if r[I["id"]] in snap:
                snap[r[I["id"]]].pop("tn", None)
            n += 1
    if n:
        log(f"  Mínima QC: {n} mínimas calculadas por nosotros ocultas (muy por debajo de sus vecinas)")


HUM_MIN, HUM_KM, HUM_DZ, HUM_NB, HUM_GAP = 3, 15, 400, 4, 45


def hum_qc(rows):
    """Oculta la humedad relativa irreal (en cada pasada; es un valor del momento): ≤ 3 % (en Aragón,
    ni con viento del sur baja de un 5-8 %), o más de 45 puntos por debajo de la mediana de sus vecinas
    a ≤ 15 km y con altitud parecida (|Δz| < 400 m, ≥ 4); esto último no en AEMET (por encima de una
    inversión, con los valles en niebla, el aire puede estar muy seco de verdad). Columnas «hq»: el
    motivo; «hqv»: el valor."""
    import numpy as np
    I = {k: COLS.index(k) for k in ("id", "src", "lat", "lon", "alt", "ar", "st", "hr", "hq", "hqv")}
    live = [r for r in rows if r[I["ar"]] and r[I["st"]] == "ok" and r[I["hr"]] is not None and r[I["lat"]] is not None]
    if len(live) < 10:
        return
    lat = np.array([r[I["lat"]] for r in live], float)
    lon = np.array([r[I["lon"]] for r in live], float)
    alt = np.array([r[I["alt"]] if r[I["alt"]] is not None else np.nan for r in live], float)
    h = np.array([r[I["hr"]] for r in live], float)
    x, y = lon * 111.32 * np.cos(np.radians(41.5)), lat * 110.57
    hide = {}
    for i, r in enumerate(live):
        v = h[i]
        if v <= HUM_MIN:
            hide[i] = f"humedad del {v:.0f} %: imposible aquí (sensor averiado)"
            continue
        if r[I["src"]] == "AEMET":
            continue
        d = np.hypot(x - x[i], y - y[i])
        ok = (d <= HUM_KM) & (d > 0.05)
        if not np.isnan(alt[i]):
            ok &= ~(np.abs(alt - alt[i]) >= HUM_DZ)
        nb = np.where(ok)[0]
        nb = [j for j in nb if h[j] > HUM_MIN]
        if len(nb) < HUM_NB:
            continue
        med = float(np.median(h[nb]))
        if v < med - HUM_GAP:
            hide[i] = f"humedad del {v:.0f} % frente al {med:.0f} % de mediana en sus {len(nb)} vecinas a menos de {HUM_KM} km"
    for i, why in hide.items():
        r = live[i]
        r[I["hqv"]] = {"hr": r[I["hr"]]}
        r[I["hr"]] = None
        r[I["hq"]] = why
    log(f"  Humedad QC: {len(hide)} estaciones con la humedad oculta")


GUST_MIN, GUST_KM, GUST_NB = 60, 25, 4      # km/h; vecinas a ≤ 25 km (≥ 4)
GUST_ABS, GUST_ABS_LOW, GUST_LOW_ALT = 200, 160, 1500
GUST_TRUST = {"AEMET"}                      # anemómetros oficiales bien expuestos: no se tocan
GUST_SENTINEL = 239.8                       # valor de error de Weather Underground (66,6 m/s)
STORM_MM, STORM_DEG = 5.0, 0.09             # tormenta: ≥ 5 mm en 24 h en el radar a ≤ ~10 km
GUST_WARM = {5, 6, 7, 8, 9, 10}


def gust_qc(rows, snap, state, today, radar24=None, month=None):
    """Oculta las rachas groseramente erróneas (en directo y en el histórico). Una tormenta (reventón,
    tornado) puede dar una racha altísima en una sola estación con las vecinas en calma, así que si el
    radar ve tormenta cerca (≥ 5 mm en 24 h a ≤ ~10 km) no se oculta nada; en mayo-octubre, sin radar
    al día, tampoco. Si no hay tormenta: más de 200 km/h (160 por debajo de 1500 m) sin que ninguna
    vecina llegue al 60 % de eso, o ≥ 60 km/h y a la
    vez > 2,5 veces la mediana de sus vecinas + 25 y > 1,5 veces la mayor de ellas + 15 (así una cumbre
    o un sitio expuesto con rachas algo más altas que las de alrededor no salta). El 239,8 de Weather
    Underground (su valor de error) se oculta siempre. Lo marcado hoy sigue oculto todo el día.
    Columnas «gq»: el motivo; «gqv»: el valor ocultado ({gust}), para compararlo en la web."""
    import numpy as np

    def storm(la, lo):
        """mm de radar en 24 h alrededor (máximo en ~10 km) o None si el radar no llega"""
        if not radar24:
            return None
        vals = [radar24(la + a * STORM_DEG, lo + b * STORM_DEG * 1.33) for a in (-1, 0, 1) for b in (-1, 0, 1)]
        vals = [v for v in vals if v is not None]
        return max(vals) if vals else None
    I = {k: COLS.index(k) for k in ("id", "src", "lat", "lon", "alt", "ar", "st", "gust", "gq", "gqv")}
    gq = state.get("gustqc") or {}
    if gq.get("day") != today:
        gq = state["gustqc"] = {"day": today, "ids": {}}
    live = [r for r in rows if r[I["ar"]] and r[I["st"]] == "ok" and r[I["gust"]] is not None and r[I["lat"]] is not None]
    if len(live) < 10:
        return
    lat = np.array([r[I["lat"]] for r in live], float)
    lon = np.array([r[I["lon"]] for r in live], float)
    g = np.array([r[I["gust"]] for r in live], float)
    x, y = lon * 111.32 * np.cos(np.radians(41.5)), lat * 110.57
    for i, r in enumerate(live):
        sid, v = r[I["id"]], g[i]
        if r[I["src"]] in GUST_TRUST or sid in gq["ids"] or v < GUST_MIN:
            continue
        if abs(v - GUST_SENTINEL) < 0.15:
            gq["ids"][sid] = f"racha de {v:.1f} km/h: el valor de error de Weather Underground"
            continue
        alt = r[I["alt"]] or 0
        d = np.hypot(x - x[i], y - y[i])
        nb = np.where((d <= GUST_KM) & (d > 0.05))[0]
        med = float(np.median(g[nb])) if len(nb) else None
        mx = float(np.max(g[nb])) if len(nb) else None
        alone = len(nb) >= GUST_NB and v > 2.5 * med + 25 and v > 1.5 * mx + 15
        # altísima, pero si alguna vecina también ha medido mucho (temporal general) se deja
        hi = (v > GUST_ABS or (v > GUST_ABS_LOW and alt < GUST_LOW_ALT)) and not (mx is not None and mx >= 0.6 * v)
        if not (hi or alone):
            continue
        sm = storm(r[I["lat"]], r[I["lon"]])
        if (sm is not None and sm >= STORM_MM) or (sm is None and month in GUST_WARM):
            continue   # tormenta cerca (o verano sin radar): puede ser un reventón de verdad
        rad = f" y sin tormenta en el radar ({sm:.1f} mm en 24 h alrededor)" if sm is not None else ""
        if alone:
            gq["ids"][sid] = (f"racha de {v:.0f} km/h frente a {med:.0f} km/h de mediana y {mx:.0f} km/h como mucho "
                              f"en sus {len(nb)} vecinas a menos de {GUST_KM} km{rad}")
        else:
            gq["ids"][sid] = f"racha de {v:.0f} km/h, muy por encima de lo que se ha medido alrededor{rad}"
    by = {r[I["id"]]: r for r in rows}
    n = 0
    for sid, why in gq["ids"].items():
        r = by.get(sid)
        if not r or r[I["gust"]] is None:
            continue
        r[I["gqv"]] = {"gust": r[I["gust"]]}
        r[I["gust"]] = None
        r[I["gq"]] = why
        n += 1
        if sid in snap:
            snap[sid].pop("gust", None)
            if not snap[sid]:
                del snap[sid]
    log(f"  Rachas QC: {n} estaciones con la racha oculta ({len(gq['ids'])} marcadas hoy)")


def rain_qc(rows, snap, state, history_dir, now, today):
    """Oculta la lluvia groseramente errónea (ver rainqc.py): pluviómetros muertos (lista diaria con el
    histórico, hasta que vuelvan a recoger) y valores de hoy muy altos o secos frente a los vecinos y
    al radar. Lo marcado hoy sigue oculto todo el día y no llega al histórico. Columna «rq»: el motivo;
    «rqv»: los valores ocultados ({pr, p1, p24}), para compararlos en la web."""
    from . import rainqc
    from .common import session as _ses
    I = {k: COLS.index(k) for k in ("id", "src", "lat", "lon", "ar", "st", "pr", "p1", "p24", "rq", "pj", "rqv")}
    rq = state.get("rainqc") or {}
    if rq.get("day") != today:
        rq = state["rainqc"] = {"day": today, "ids": {}, "p24": {}}
    dead = state.setdefault("rain_dead", {})
    if state.get("rain_dead_day") != today:
        meta = {r[I["id"]]: (r[I["lat"]], r[I["lon"]]) for r in rows if r[I["ar"]] and r[I["src"]] != "REFUGIO"}
        new = rainqc.dead_gauges(history_dir, meta, today)
        for k, why in new.items():
            dead.setdefault(k, why)
        state["rain_dead_day"] = today
        log(f"  Lluvia QC: {len(dead)} pluviómetros muertos ({len(new)} vistos en el histórico)")
    dead.update(rainqc.RAIN_OFF)   # error sistemático: siempre ocultos
    live = [r for r in rows if r[I["ar"]] and r[I["st"]] == "ok"]
    for r in live:   # vuelve a recoger: deja de estar muerto
        if r[I["id"]] in dead and (r[I["pr"]] or 0) >= 0.5 and r[I["id"]] not in rq["ids"] and r[I["id"]] not in rainqc.RAIN_OFF:
            del dead[r[I["id"]]]
    ses = _ses()
    loc = datetime.now(TZ)
    h_day = loc.hour + loc.minute / 60
    period = next(h for h in (1, 3, 6, 12, 24) if h >= h_day)
    month = loc.month
    judge = lambda sid: not sid.startswith("ref-")   # partes de los refugios: a mano, no se tocan
    by = {r[I["id"]]: r for r in live}
    pts = lambda key: [{"id": r[I["id"]], "lat": r[I["lat"]], "lon": r[I["lon"]], "v": r[I[key]]}
                       for r in live if r[I[key]] is not None]
    fl = rainqc.flags(pts("pr"), rainqc.radar_sampler(ses, hours=period), month, skip=dead, judge=judge)
    for k, (code, why) in fl.items():
        rq["ids"].setdefault(k, why)
    # serie de la lluvia del día (cuándo sube y cuánto de golpe) y saltos aislados; si algo de esto
    # falla, lo demás se sigue ocultando
    try:
        _rain_series(rainqc, rq, live, by, dead, judge, I, ses, now, month)
    except Exception as e:   # noqa: BLE001
        log(f"  Lluvia QC (serie del día): ERROR {type(e).__name__}: {e}")
    hide = set(rq["ids"]) | set(dead)
    fl24 = rainqc.flags(pts("p24"), rainqc.radar_sampler(ses, hours=24), month, skip=hide, judge=judge)
    for k, (code, why) in fl24.items():
        rq["p24"].setdefault(k, why)
    n = 0
    raw = rq.setdefault("raw", {})
    for sid in hide | set(rq["p24"]):
        r = by.get(sid)
        if not r:
            continue
        whole = sid in hide
        if whole and r[I["pr"]] is not None:
            raw[sid] = [r[I["pr"]], rq["ids"].get(sid) or dead.get(sid)]
        keys = ("pr", "p1", "p24") if whole else ("p24",)
        if any(r[I[k]] is not None for k in keys):
            n += 1
        # lo ocultado, aparte (columna «rqv»): la web lo enseña si se desactiva el control de calidad
        orig = {k: r[I[k]] for k in keys if r[I[k]] is not None}
        r[I["rqv"]] = orig or None
        for k in keys:
            r[I[k]] = None
        r[I["rq"]] = (rq["ids"].get(sid) or dead.get(sid)) if whole else "24 h: " + rq["p24"][sid]
        if whole and sid in snap:
            snap[sid].pop("pr", None)
            if not snap[sid]:
                del snap[sid]
    log(f"  Lluvia QC: {n} estaciones con la lluvia oculta ({len(rq['ids'])} hoy, {len(dead)} muertos, "
        f"{len(rq['p24'])} en 24 h)")


def update_health(state, stats, results, now, ctx):
    """Estado de cada red: ok / degradada (menos de la mitad de lo habitual) / caída (ninguna)."""
    hs = state.setdefault("health", {})
    out = {}
    for src, st in stats.items():
        if src not in results:      # red no descargada (inactiva o --only)
            continue
        n, ok = st.get("n", 0) - st.get("na", 0), st.get("ok", 0)
        h = hs.setdefault(src, {"series": []})
        h["series"] = [x for x in h["series"] if x[0] > now - 86400] + [[now, ok]]
        past = sorted(x[1] for x in h["series"][:-1] if x[1] > 0)
        typical = past[len(past) // 2] if past else ok
        status = "down" if n and ok == 0 else "degraded" if typical and ok < 0.5 * typical else "ok"
        if status != h.get("status"):
            h["since"] = now
        h["status"] = status
        if status == "ok":
            h["last_ok"] = now
        out[src] = {"n": n, "ok": ok, "typical": typical, "status": status, "since": h.get("since"),
                    "last_ok": h.get("last_ok"), "series": [x[1] for x in h["series"]],
                    "t0": h["series"][0][0], "via": ctx.get(f"{src.lower()}_via")}
    return out


def close_day(day, snapshot, history_dir):
    """Escribe los valores finales de `day` en history/AAAA-MM.json."""
    mon = day[:7]
    path = Path(history_dir) / f"{mon}.json"
    y, m = map(int, mon.split("-"))
    days = [f"{mon}-{d:02d}" for d in range(1, calendar.monthrange(y, m)[1] + 1)]
    doc = load_json(path) or {"month": mon, "days": days, "vars": ["x", "n", "p", "w"], "data": {}}
    k = days.index(day)
    n = 0
    for sid, v in snapshot.items():
        row = doc["data"].setdefault(sid, {})
        for key, src in (("x", "tx"), ("n", "tn"), ("p", "pr"), ("w", "gust")):
            if v.get(src) is None:
                continue
            row.setdefault(key, [None] * len(days))[k] = v[src]
            n += 1
    dump_json(path, doc)
    log(f"  histórico: cerrado {day} ({len(snapshot)} estaciones, {n} valores) -> {path}")
    return path


def patch_history(patch, history_dir, today, clear=False):
    """Corrige días ya cerrados con datos que llegan después (diarios oficiales del SIAR).
    patch = {día: {id: {tx, tn, pr, gust}}}. Con clear=True, una clave con None borra el valor guardado
    (partes de los refugios: asignaciones que se corrigen). Devuelve los ficheros modificados."""
    changed = []
    for mon in sorted({d[:7] for d in patch}):
        path = Path(history_dir) / f"{mon}.json"
        y, m = map(int, mon.split("-"))
        days = [f"{mon}-{d:02d}" for d in range(1, calendar.monthrange(y, m)[1] + 1)]
        doc = load_json(path) or {"month": mon, "days": days, "vars": ["x", "n", "p", "w"], "data": {}}
        n = 0
        for day, recs in patch.items():
            if day[:7] != mon or day >= today:
                continue
            k = days.index(day)
            for sid, v in recs.items():
                row = doc["data"].setdefault(sid, {})
                for key, src in (("x", "tx"), ("n", "tn"), ("p", "pr"), ("w", "gust")):
                    if v.get(src) is None and not (clear and src in v and key in row):
                        continue
                    col = row.setdefault(key, [None] * len(days))
                    if col[k] != v[src]:
                        col[k] = v[src]
                        n += 1
        if n:
            dump_json(path, doc)
            changed.append(str(path))
            log(f"  histórico: {n} valores corregidos con datos diarios -> {path}")
    return changed


def update_hydro(prev, reservoirs, gauges, res_now, gau_now, now, seed=None):
    out = {"generated": iso(now), "reservoirs": {}, "gauges": {}}
    prev = prev or {}
    for kind, cfg, cur, fields in (("reservoirs", reservoirs, res_now, ("vol", "pct")),
                                   ("gauges", gauges, gau_now, ("q", "h"))):
        old = (prev.get(kind) or {})
        for c in cfg:
            sid = c["id"]
            p = old.get(sid) or {}
            series = p.get("s")
            if series is None and seed:
                series = seed.get(kind, {}).get(sid, [])
            series = [x for x in (series or []) if x[0] > now - HYDRO_KEEP]
            v = cur.get(sid)
            if v:
                if not series or now - series[-1][0] >= HYDRO_EVERY - 60:
                    series.append([now, v.get(fields[0]), v.get(fields[1])])
                rec = dict(v)
            else:
                rec = {k: p.get(k) for k in (*fields, "lvl", "t") if p.get(k) is not None}
                rec["stale"] = True
            # tendencia: frente al dato de hace ~3 h (aforos) o ~24 h (embalses)
            lag = 3 * 3600 if kind == "gauges" else 24 * 3600
            ref = [x for x in series if x[0] <= now - lag + HYDRO_EVERY and x[1] is not None]
            curv = rec.get(fields[0])
            if ref and curv is not None:
                d = curv - ref[-1][1]
                eps = 0.01 if kind == "reservoirs" else max(0.02 * abs(ref[-1][1]), 0.05)
                rec["tr"] = 1 if d > eps else -1 if d < -eps else 0
                rec["dv"] = round(d, 3)
            rec["s"] = series
            out[kind][sid] = rec
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", type=Path, default=ROOT / "out")
    ap.add_argument("--history-dir", type=Path, default=ROOT / "history")
    ap.add_argument("--only", default="", help="fuentes separadas por comas (pruebas)")
    a = ap.parse_args()
    t_start = time.time()
    out = a.out
    now = int(time.time())
    today = datetime.now(TZ).strftime("%Y-%m-%d")

    state = load_json(out / "state.json", {}) or {}
    ctx = {"now": now, "state": state, "obs10": load_json(out / "obs10.json")}
    stations = load_stations()
    only = {x.strip().upper() for x in a.only.split(",") if x.strip()}
    groups = {}
    for st in stations:
        if st["active"] and st["source"] in FETCHERS and (not only or st["source"] in only):
            groups.setdefault(st["source"], []).append(st)
    for src in NO_CSV:
        if not only or src in only:
            groups.setdefault(src, [])

    results, timings = {}, {}

    def run(src):
        t0 = time.time()
        try:
            r = FETCHERS[src](groups[src], ctx)
        except Exception as e:
            log(f"  {src}: ERROR {type(e).__name__}: {e}")
            r = {}
        timings[src] = round(time.time() - t0, 1)
        return src, r

    with ThreadPoolExecutor(max_workers=len(groups) or 1) as ex:
        for src, r in ex.map(run, list(groups)):
            if r is not None:   # None: fuente sin configurar (p. ej. falta su clave)
                results[src] = r

    # ---- cierre del día anterior (primera pasada tras medianoche)
    closed = []
    prev_day = state.get("day")
    if prev_day and prev_day != today and state.get("today"):
        closed.append(str(close_day(prev_day, state["today"], a.history_dir)))
        state["today"] = {}
        rq = state.get("rainqc") or {}
        if rq.get("day") == prev_day and rq.get("raw"):   # lluvia oculta ese día: su valor real, aparte
            try:
                from . import rainqc
                closed.append(str(rainqc.log_hidden(a.history_dir, prev_day, rq["raw"])))
            except Exception as e:   # noqa: BLE001
                log(f"  Lluvia QC: no se pudo apuntar lo oculto ({e})")
    state["day"] = today
    snap = state.setdefault("today", {})
    for key in ("hist_patch", "hist_patch_ref"):   # diarios oficiales del SIAR y partes de los refugios
        if ctx.get(key):
            closed += patch_history(ctx[key], a.history_dir, today, clear=key == "hist_patch_ref")

    # ---- estaciones
    rows, stats = [], {}
    day0 = int(datetime.now(TZ).replace(hour=0, minute=0, second=0, microsecond=0).timestamp())
    fsd = state.setdefault("first_seen", {})
    if fsd.get("day") != today:
        fsd.clear()
        fsd.update(day=today, ids={})
    first_seen = fsd["ids"]
    tn_derived = set()   # estaciones con la mínima calculada con nuestras lecturas
    # estaciones que no están en config/stations.csv; las que sí están (aunque estén desactivadas o
    # marcadas como deficientes) nunca entran por aquí: se respeta lo decidido en la lista
    known = {st["id"] for st in stations}
    extra = {k: v for k, v in (ctx.get("aemet_extra") or {}).items() if k not in known}
    for sid, m in extra.items():   # AEMET del resto de España (y altas nuevas en Aragón)
        stations.append({"id": sid, "source": "AEMET", "name": nice_name(m[0]), "prov": "", "lat": m[1],
                         "lon": m[2], "alt": m[3], "link": AEMET_LINK.format(sid), "model": "", "notes": "",
                         "q_tmax": "", "q_tmin": "", "q_prec": "", "q_wind": "", "tz_shift": False,
                         "kind": "", "active": True, "extra": True})
    for sid, (name, lat, lon) in (ctx.get("mc_extra") or {}).items():   # Meteoclimatic fuera de la lista
        if sid in known:
            continue
        stations.append({"id": sid, "source": "MC", "name": " ".join(name.split()) or sid, "prov": "", "lat": lat,
                         "lon": lon, "alt": None, "link": f"https://www.meteoclimatic.net/perfil/{sid}", "model": "",
                         "notes": "", "q_tmax": "", "q_tmin": "", "q_prec": "", "q_wind": "", "tz_shift": False,
                         "kind": "", "active": True, "extra": True})
    for sid, (name, lat, lon) in (ctx.get("ecowitt_extra") or {}).items():   # Ecowitt fuera de la lista
        if sid in known:
            continue
        stations.append({"id": sid, "source": "ECOWITT", "name": name or sid, "prov": "", "lat": lat, "lon": lon,
                         "alt": None, "link": f"https://www.ecowitt.net/home/index?id={sid}", "model": "",
                         "notes": "", "q_tmax": "", "q_tmin": "", "q_prec": "", "q_wind": "", "tz_shift": False,
                         "kind": "", "active": True, "extra": True})
    # redes de config/espana/ (ES_SOURCES)
    for src, sid, (name, lat, lon, alt, link) in [(s, k, m) for s, x in (("SEGURA", "segura_extra"), ("WUES", "wu_es_extra"),
                                                                         ("AVAMETES", "avamet_es_extra"))
                                                  for k, m in (ctx.get(x) or {}).items()]:
        if sid in known:
            continue
        stations.append({"id": sid, "source": src, "name": name, "prov": "", "lat": lat, "lon": lon,
                         "alt": alt, "link": link, "model": "",
                         "notes": "", "q_tmax": "", "q_tmin": "", "q_prec": "", "q_wind": "", "tz_shift": False,
                         "kind": "", "active": True, "extra": True})
    # WeatherLink: Aragón, con histórico (no son «extra»); si su JSON no se pudo leer, la lista anterior
    # una WeatherLink editada en el editor ya tiene fila en la lista: manda esa (calidad, nombre…), sin duplicarla
    by_id = {st["id"]: st for st in stations}
    for sid, m in (ctx.get("wl_extra") or state.get("wl_meta") or {}).items():
        if sid in known:
            st = by_id[sid]
            if not st.get("prov") and len(m) > 5:
                st["prov"] = m[5]
            st["model"] = st.get("model") or "Davis"
            continue
        stations.append({"id": sid, "source": "WL", "name": m[0], "prov": m[5] if len(m) > 5 else "", "lat": m[1], "lon": m[2],
                         "alt": None, "link": f"https://www.weatherlink.com/bulletin/{m[3]}", "model": "Davis",
                         "notes": "", "q_tmax": "", "q_tmin": "", "q_prec": "", "q_wind": "", "tz_shift": False,
                         "kind": "", "active": True})
    try:   # municipio de cada estación (rótulos de la web): CSV + las nuevas, preguntadas a OSM
        from . import mun
        muns = mun.fill(stations, state)
    except Exception as e:   # noqa: BLE001
        log(f"  Municipios: ERROR {type(e).__name__}: {e}")
        muns = {}
    for st in stations:
        src = st["source"]
        q = "".join(QMAP.get(st.get(k, ""), "-") for k in ("q_tmax", "q_tmin", "q_prec", "q_wind"))
        alt_est = st["alt"] is None and st["active"]
        if alt_est:   # sin altitud en la fuente: la del MDT en sus coordenadas («ae» = altitud estimada)
            st["alt"] = elev.alt_at(st["lat"], st["lon"])
            alt_est = st["alt"] is not None
        # nombre de aparato («EasyWeatherPro-C27EBF»…) -> lo legible que quede o la población más cercana
        shown = names.readable(st["name"], st["lat"], st["lon"]) if st["active"] else st["name"]
        base = [st["id"], src, shown, PROV.get(st["prov"], ""), round(st["lat"], 5), round(st["lon"], 5),
                st["alt"], st["link"] or None, q, 1 if st["tz_shift"] else 0, st.get("model") or None,
                st.get("notes") or None,
                1 if src not in ES_SOURCES and (not st.get("extra") or in_aragon(st["lat"], st["lon"], margin=0.3)) else 0]
        if not st["active"] or (only and src not in only):
            o = {"st": "na"}
        elif src in results and st["id"] in results[src]:
            o = process(st, results[src][st["id"]], state, now, today)
        else:
            o = {"st": "off"}
        why, scope = (day_gap(st, o, state, now, today, bool(results[src]))
                      if o["st"] != "na" and src in results else (None, None))
        o.pop("gap", None)
        if why:
            # día con cortes (ni en el mapa ni en el histórico): de la estación -> nada del día;
            # de nuestras lecturas -> solo lo que calculamos nosotros
            scopes = scope.split(",")
            drop = DAILY_KEYS if "all" in scopes else \
                ([k for k in ("tx", "tn", "gust") if k in (o.get("derived") or [])] + (["pr"] if st["tz_shift"] else [])
                 if "derived" in scopes else []) + (["tx", "tn"] if "temp" in scopes else [])
            if "all" not in scopes and "temp" not in scopes:
                # corte nuestro: la máxima (mínima) calculada vale si queda ≥ GAP_TMARGIN por encima (debajo)
                # de la temperatura de antes y de después de cada corte: el extremo no pudo estar en medio
                bd = (state.get("gaps") or {}).get("bounds", {}).get(st["id"]) or []
                okb = bd and all(a is not None and b is not None for a, b in bd)
                if okb and o.get("tx") is not None and all(o["tx"] >= max(a, b) + GAP_TMARGIN for a, b in bd):
                    drop = [k for k in drop if k != "tx"]
                if okb and o.get("tn") is not None and all(o["tn"] <= min(a, b) - GAP_TMARGIN for a, b in bd):
                    drop = [k for k in drop if k != "tn"]
            if drop:
                tq = {k: o[k] for k in drop if k in ("tx", "tn") and o.get(k) is not None}
                if tq:
                    o["tqv"] = tq   # lo que se oculta (para «Sin control de calidad» en la página)
                for k in drop:
                    o.pop(k, None)
                o["gap"] = why
                snap.pop(st["id"], None)   # se rehace abajo con lo que quede
        s = stats.setdefault(src, {"n": 0, "ok": 0, "off": 0})
        s["n"] += 1
        s[o["st"]] = s.get(o["st"], 0) + 1
        # AEMET: su histórico oficial está en aemet-explorer. Las «extra» (descubiertas solas: Ecowitt y
        # Meteoclimatic fuera de la lista) también se guardan si están en Aragón o su franja
        if o["st"] == "ok" and src != "AEMET" and src not in ES_SOURCES and (not st.get("extra") or in_aragon(st["lat"], st["lon"], margin=0.3)):
            daily = {k: o[k] for k in ("tx", "tn", "pr", "gust") if o.get(k) is not None}
            if daily:
                snap[st["id"]] = daily
        if alt_est:
            o["ae"] = 1
        if shown != st["name"]:
            o["n0"] = st["name"]
        if muns.get(st["id"]):
            o["mun"] = muns[st["id"]]
        if "tn" in (o.get("derived") or []):
            tn_derived.add(st["id"])
        # primer dato fresco de hoy de cada estación (para la cobertura del día: cover_qc)
        if o.get("st") == "ok" and o.get("t") and o["t"] >= day0 and now - o["t"] <= 3600:
            fs = first_seen.setdefault(st["id"], o["t"])
            if o["t"] < fs:
                first_seen[st["id"]] = o["t"]
        rows.append(base + [o.get("st"), o.get("t")] + [o.get(k) for k in COLS[15:]])
    # temperatura observada de las estaciones de referencia de los refugios (tag=ref:<id> en sus notas):
    # serie de ~60 h para saber a qué hora fueron la máxima y la mínima de cada parte (refugios.py)
    tref = state.setdefault("tref", {})
    want = {m.group(1) for st in stations if st["source"] == "REFUGIO"
            for m in [re.search(r"tag=ref:(\S+)", st.get("notes") or "")] if m}
    it, ita = COLS.index("t"), COLS.index("ta")
    for r in rows:
        if r[0] in want and r[ita] is not None and r[it]:
            s = tref.setdefault(r[0], [])
            if not s or r[it] > s[-1][0]:
                s.append([r[it], r[ita]])
    for k in list(tref):
        tref[k] = [x for x in tref[k] if x[0] > now - 60 * 3600] if k in want else None
        if not tref[k]:
            del tref[k]
    # limpia estados de estaciones que ya no existen
    ids = {st["id"] for st in stations}
    for key in ("ext", "pinc", "pacc", "seen"):
        for k in [k for k in state.get(key, {}) if k not in ids]:
            del state[key][k]

    # ---- control de calidad automático (sugerencias para el editor)
    iq = COLS.index("qc")
    qc_rows = [d for d in (dict(zip(COLS, r)) for r in rows) if d["ar"]]   # Aragón y su franja exterior
    state["qc_frozen"] = []   # si el control de calidad falla, no se arrastra la lista anterior
    try:
        from . import qc   # aquí y no arriba: si falla (p. ej. falta numpy) no tumba la pasada
        qc_doc, qc_flags = qc.run(qc_rows, state, now, today)
    except Exception as e:
        log(f"  QC: ERROR {type(e).__name__}: {e}")
        qc_doc, qc_flags = {"n": 0, "stations": {}}, {}
    for r in rows:
        r[iq] = qc_flags.get(r[0])
    # temperatura congelada: fuera la actual mientras lo esté y la máxima y la mínima de todo el día
    fz = state.get("frozen") or {}
    if fz.get("day") != today:
        fz = state["frozen"] = {"day": today, "ids": []}
    now_frozen = set(state.get("qc_frozen") or [])
    fz["ids"] = sorted(set(fz["ids"]) | now_frozen)
    ifz = set(fz["ids"])
    ita_, itx, itn, igap = COLS.index("ta"), COLS.index("tx"), COLS.index("tn"), COLS.index("gap")
    itq = COLS.index("tqv")
    for r in rows:
        if r[0] in ifz:
            tq = dict(r[itq] or {})
            for k, i in (("ta", ita_), ("tx", itx), ("tn", itn)):
                if r[i] is not None and (k != "ta" or r[0] in now_frozen):
                    tq[k] = r[i]
            r[itq] = tq or None
            if r[0] in now_frozen:
                r[ita_] = None
            r[itx] = r[itn] = None
            r[igap] = r[igap] or "temperatura congelada"
            if r[0] in snap:
                for k in ("tx", "tn"):
                    snap[r[0]].pop(k, None)
                if not snap[r[0]]:
                    del snap[r[0]]
    # ---- estación parada: con la temperatura congelada no vale nada de lo que da (racha 0, humedad fija…);
    # y en cualquier estación, un valor exactamente igual durante STUCK_H (racha, viento, humedad)
    try:
        stuck_qc(rows, state, now, now_frozen | ifz, snap)
    except Exception as e:   # noqa: BLE001
        log(f"  Valores fijos: ERROR {type(e).__name__}: {e}")
    if ifz:
        log(f"  Temperatura congelada: {len(now_frozen)} ahora, {len(ifz)} hoy (sin actual / sin máx. y mín. del día)")
    # ---- hora de la racha máxima, la máxima y la mínima que falten, de las series de 10 min
    try:
        day0 = int(datetime.now(TZ).replace(hour=0, minute=0, second=0, microsecond=0).timestamp())
        fill_times(rows, state, ctx.get("obs10"), load_json(out / "series.json"), day0)
    except Exception as e:   # noqa: BLE001
        log(f"  Horas de los extremos: ERROR {type(e).__name__}: {e}")
    # ---- cobertura del día: la mínima y la máxima solo valen si hay datos desde por la mañana
    try:
        cover_qc(rows, first_seen, day0, now, snap)
    except Exception as e:   # noqa: BLE001
        log(f"  Cobertura: ERROR {type(e).__name__}: {e}")
    # ---- mínimas calculadas por nosotros muy por debajo de sus vecinas (lecturas erróneas sueltas)
    try:
        tn_qc(rows, tn_derived, snap)
    except Exception as e:   # noqa: BLE001
        log(f"  Mínima QC: ERROR {type(e).__name__}: {e}")
    # ---- humedad irreal: se oculta
    try:
        hum_qc(rows)
    except Exception as e:   # noqa: BLE001
        log(f"  Humedad QC: ERROR {type(e).__name__}: {e}")
    # ---- rachas groseramente erróneas: se ocultan, en directo y en el histórico
    try:
        from . import rainqc as _rq
        from .common import session as _ses
        gust_qc(rows, snap, state, today, _rq.radar_sampler(_ses(), hours=24), datetime.now(TZ).month)
    except Exception as e:   # noqa: BLE001
        log(f"  Rachas QC: ERROR {type(e).__name__}: {e}")
    # ---- lluvia groseramente errónea (rainqc): se oculta, en directo y en el histórico
    try:
        rain_qc(rows, snap, state, a.history_dir, now, today)
    except Exception as e:   # noqa: BLE001
        log(f"  Lluvia QC: ERROR {type(e).__name__}: {e}")
    qc_doc["generated"] = iso(now)
    dump_json(out / "qc.json", qc_doc)
    log(f"  QC: {qc_doc['n']} estaciones sospechosas")

    # ---- salud de cada red (para estado.html y los avisos)
    health = update_health(state, stats, results, now, ctx)
    dump_json(out / "health.json", {"generated": iso(now), "ts": now, "sources": health,
                                    "timings": timings, "qc": qc_doc["n"]})

    # ---- estaciones repetidas (la misma en varias redes): una vez al día con el histórico
    if closed or state.get("dupes", {}).get("day") != today or state["dupes"].get("v") != 2:   # v: cambio de método
        try:
            from . import dupes
            ix = {k: COLS.index(k) for k in ("id", "src", "lat", "lon", "q", "st")}
            ix["name"] = COLS.index("name")
            meta = {r[ix["id"]]: {"src": r[ix["src"]], "lat": r[ix["lat"]], "lon": r[ix["lon"]], "q": r[ix["q"]],
                                  "name": r[ix["name"]]} for r in rows if r[ix["st"]] != "na"}
            dp = dupes.compute(a.history_dir, today, meta)
            state["dupes"] = {"day": today, "v": 2, "groups": dp["groups"], "pairs": dp["pairs"]}
            log(f"  Repetidas: {len(dp['groups'])} grupos ({sum(len(g) - 1 for g in dp['groups'])} estaciones ocultas)")
        except Exception as e:
            log(f"  Repetidas: ERROR {type(e).__name__}: {e}")
    # en directo: las nuevas que todavía no tienen histórico (cada pasada)
    groups = state.get("dupes", {}).get("groups", [])
    try:
        from . import dupes
        dl = state["dup_live"] = dupes.live(rows, COLS, state.get("dup_live") or {}, now)
        lp = dupes.live_pairs(dl)
        dd = state["dup_day"] = dupes.daily(rows, COLS, state.get("dup_day") or {}, today)
        lp += [p for p in dupes.daily_pairs(dd) if p not in lp]   # muy próximas: máxima y mínima, por días
        if lp:
            ix = {k: COLS.index(k) for k in ("id", "src", "q")}
            meta = {r[ix["id"]]: {"src": r[ix["src"]], "q": r[ix["q"]]} for r in rows}
            groups = dupes.merge(groups, lp, meta)
            log(f"  Repetidas en directo: {len(lp)} parejas ({len(dl)} vigiladas)")
    except Exception as e:   # noqa: BLE001
        log(f"  Repetidas en directo: ERROR {type(e).__name__}: {e}")
    # ---- normal de hoy en las estaciones no oficiales (anomalías): una vez al día
    if state.get("anoms", {}).get("day") != today or state["anoms"].get("v") != 2:   # v: se recalcula al cambiar el método
        try:
            from . import anoms
            ix = {k: COLS.index(k) for k in ("id", "src", "lat", "lon", "ar", "st")}
            meta = {r[ix["id"]]: {k: r[ix[k]] for k in ("src", "lat", "lon", "ar", "st")} for r in rows}
            state["anoms"] = {"day": today, "v": 2, "st": anoms.compute(meta, a.history_dir, today)}
        except Exception as e:   # noqa: BLE001
            log(f"  Anomalías: ERROR {type(e).__name__}: {e}")
    an = state.get("anoms", {}).get("st") or {}
    if an:
        ixn, iid = COLS.index("xn"), COLS.index("id")
        for r in rows:
            v = an.get(r[iid])
            if v:
                r[ixn:ixn + 4] = v
    now_doc = {"generated": iso(now), "ts": now, "day": today, "cols": COLS, "stats": stats,
               "timings": timings, "rows": rows, "dup": groups}
    dump_json(out / "now.json", now_doc)

    def save_state():
        """Se guarda ya y otra vez al final: si la pasada se corta después, no se pierde el día."""
        state["last_run"] = now
        dump_json(out / "state.json", state)
        if closed:
            (out / "closed_days.txt").write_text("\n".join(dict.fromkeys(closed)) + "\n")
    save_state()
    # serie de 24 h de todas las estaciones cada 10 min (animaciones exportadas)
    try:
        from . import series
        dump_json(out / "series.json", series.update(load_json(out / "series.json"), rows, COLS, now))
    except Exception as e:   # noqa: BLE001
        log(f"  Serie 24 h: ERROR {type(e).__name__}: {e}")
    if ctx.get("obs10"):
        dump_json(out / "obs10.json", ctx["obs10"])
    if ctx.get("refugios"):   # partes de los refugios de los últimos 7 días (ficha y capa de la web)
        dump_json(out / "refugios.json", {"generated": iso(now), "partes": ctx["refugios"]})

    # ---- hidrología
    if not only or "SAIH" in only:
        reservoirs = read_csv(ROOT / "config" / "reservoirs.csv")
        gauges = read_csv(ROOT / "config" / "gauges.csv")
        res_now, gau_now = saih.hydro(reservoirs, gauges, ctx)
        prev_h = load_json(out / "hydro.json")
        seed = load_json(out / "seed_hydro.json") if not prev_h else None
        hyd = update_hydro(prev_h, reservoirs, gauges, res_now, gau_now, now, seed)
        hyd["meta"] = {"reservoirs": reservoirs, "gauges": gauges}
        dump_json(out / "hydro.json", hyd)

    # ---- webcams (la lista de la DGT se refresca cada 6 h)
    if now - state.get("webcams_ts", 0) > 6 * 3600 or not (out / "webcams.json").exists():
        cams = [{"name": c["name"], "lat": float(c["lat"]), "lon": float(c["lon"]), "link": c["link"],
                 "notes": c.get("notes") or None, "src": "propia"}
                for c in read_csv(ROOT / "config" / "webcams.csv")]
        d = dgt.fetch()
        if d or not (out / "webcams.json").exists():
            dump_json(out / "webcams.json", {"generated": iso(now), "cams": cams + d})
            state["webcams_ts"] = now

    # ---- récords de cada estación (una vez al día o tras cerrar un día)
    if closed or state.get("records_day") != today or not (out / "records.json").exists():
        try:
            from . import records
            rec = records.compute(a.history_dir, today)
            dump_json(out / "records.json", {"generated": iso(now), "stations": rec})
            state["records_day"] = today
            log(f"  Récords: {len(rec)} estaciones")
        except Exception as e:
            log(f"  Récords: ERROR {type(e).__name__}: {e}")
    # ---- revisión de las variables deficientes (¿vuelven a coincidir con sus vecinas?)
    if (closed or state.get("rehab_day") != today or not (out / "rehab.json").exists()
            or state.get("qc_bias", {}).get("day") != today):
        try:
            from . import rehab
            rh = rehab.compute(a.history_dir, today)
            dump_json(out / "rehab.json", {"generated": iso(now), **rh})
            state["rehab_day"] = today
            log(f"  Deficientes: {rh['n_ok']} variables parecen recuperadas")
        except Exception as e:
            log(f"  Deficientes: ERROR {type(e).__name__}: {e}")
        # sesgo sistemático de las demás (lo mezcla el control de calidad en cada pasada)
        try:
            from . import rehab
            bf = rehab.bias(a.history_dir, today)
            state["qc_bias"] = {"day": today, "flags": bf}
            log(f"  Sesgo sistemático: {sum(len(v) for v in bf.values())} avisos en {len(bf)} estaciones")
        except Exception as e:
            log(f"  Sesgo sistemático: ERROR {type(e).__name__}: {e}")

    # ---- avisos de AEMET (cada 30 min; si fallan se conservan los anteriores)
    save_state()
    key = __import__("os").environ.get("AEMET_API_KEY")
    if key and not ctx.get("aemet_down") and (not only or "AEMET" in only) and (now - state.get("avisos_ts", 0) > 1800 or not (out / "avisos.json").exists()):
        try:
            av = avisos.fetch(key, now)
            dump_json(out / "avisos.json", {"generated": iso(now), "ts": now, "avisos": av})
            state["avisos_ts"] = now
        except Exception as e:
            log(f"  Avisos AEMET: ERROR {type(e).__name__}: {str(e).split('?api_key')[0]}")

    save_state()
    tot = {k: sum(s.get(k, 0) for s in stats.values()) for k in ("n", "ok", "off")}
    log(f"Hecho en {time.time() - t_start:.0f} s: {tot['ok']} estaciones con datos, {tot['off']} offline, "
        f"{tot['n']} en total · tiempos {timings}")


if __name__ == "__main__":
    main()
