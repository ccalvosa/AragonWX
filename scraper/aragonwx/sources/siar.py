"""
SIAR (Sistema de Información Agroclimática para el Regadío, MAPA): Web API con token.
Manual: https://servicio.mapa.gob.es/siarweb/documentos/manuales/ManualTecnico_WEB_API_SIAR.pdf

  /API/V1/Datos/Horarios/ESTACION?Id=Z11&Id=HU09&FechaInicial=AAAA-MM-DD&FechaFinal=..&token=..
  /API/V1/Datos/Diarios/CCAA?Id=ARA&FechaInicial=..&FechaFinal=..&token=..
  /API/V1/Info/ESTACIONES?token=..        (lista de estaciones: scripts/siar_stations.py)

Token: el que da la web en «Mi SiAR» (secreto SIAR_TOKEN; en local, SIAR_TOKEN_FILE).
Varias cuentas: varios tokens en SIAR_TOKEN separados por comas, espacios o saltos de
línea. Cada una tiene su cupo (se cuenta aparte en el estado por su número de orden,
nunca por el token) y hace sus propias consultas en cada pasada. La primera pide además
los diarios; cada cuenta más añade RT_EXTRA estaciones al tiempo real (con 4 cuentas,
46 de 47 cada hora) y las que sigan fuera van por fotos, repartidas entre todas.

Datos «horarios»: en realidad semihorarios (HorMin 30, 100, … 2400), en hora UTC, con
la media de cada media hora. Llegan con ~15 min de retraso. No hay racha.

Cupo de la cuenta: 100 registros por minuto y 10 000 al día. La API rechaza la consulta
entera si *podría* pasar de 100 registros, contando 48 por estación y día, y no deja
pedir solo lo último (FechaUltModificacion ignora la hora). Por eso:
  · tiempo real solo para REALTIME_N estaciones repartidas por Aragón, 2 por pasada
    (una petición de 96 registros como máximo), cada una cada ~hora (~7 200 registros/día);
  · el resto, tres «fotos» al día (SNAPSHOTS: 7:30, 16:30 y 22:30 hora local) para tener en
    el mapa la mínima, la máxima y la lluvia del día; la temperatura actual solo dura 30 min.
    En esas tandas se hacen hasta SNAP_REQ consultas más por pasada, separadas 61 s;
  · diarios oficiales de todas (máxima, mínima, lluvia y racha) de ayer y, otra vez,
    de anteayer (por las que descargan tarde), un día por pasada (48 registros), para corregir el histórico (ctx["hist_patch"]).
Cuentas con un solo token (invierno): 10 horarias ≈ 5 500 registros, 37 × 3 fotos ≈ 3 250, diarios ≈ 100: ~8 900 de 9 500.
Con un cupo mayor, SIAR_FULL=1 pide todo Aragón en una sola consulta cada 30 min.

Limitación: se pide el día UTC en curso, así que la máxima, la mínima y la lluvia del
día local no incluyen la primera hora local (23–24 UTC del día anterior). El histórico
queda bien porque se corrige con los diarios oficiales.
"""

import math
import re
import os
import time
from datetime import datetime, timedelta, timezone

from ..common import TZ, log, num, series_gap, session

BASE = "https://servicio.mapa.gob.es/siarapi/API/V1"
CCAA = "ARA"
FULL = os.environ.get("SIAR_FULL") == "1"
REALTIME_N = int(os.environ.get("SIAR_REALTIME_N") or 10)
RT_EXTRA = 12              # estaciones en tiempo real por cada cuenta más (~7 100 registros/día)
SNAPSHOTS = [(7, 30), (16, 30), (22, 30)]   # hora local de las fotos del resto de estaciones
SNAP_REQ = 2               # consultas extra por pasada mientras hay una foto pendiente
GAP = 61                   # s entre consultas de una misma pasada (cupo por minuto)
PER_REQUEST = 2            # estaciones por consulta horaria (48 registros/estación ≤ 100/min)
REFRESH = 3300             # una estación en tiempo real se vuelve a pedir pasados ~55 min
FULL_EVERY = 1800
# diarios: (días atrás, hora local desde la que se piden). Ayer de madrugada y otra vez
# anteayer a mediodía, por las estaciones que descargan tarde.
DAILY_PLAN = [(1, 2), (2, 12)]
DAY_BUDGET = 9500          # registros/día que nos permitimos (cupo 10 000)
WIND_FACTOR = 3.6          # la API da el viento en m/s
HOUR_TZ = timezone.utc
TIMEOUT = (10, 60)
FIRST = "Z11"              # Montañana: primera de la selección de tiempo real


class QuotaError(RuntimeError):
    pass


def tokens():
    raw = os.environ.get("SIAR_TOKEN") or ""
    f = os.environ.get("SIAR_TOKEN_FILE")
    if not raw.strip() and f and os.path.exists(f):
        raw = open(f).read()
    toks = list(dict.fromkeys(t for t in re.split(r"[\s,;|\"'\[\]]+", raw) if t))   # comas, ; | espacios, líneas o comillas
    if not toks:
        raise RuntimeError("falta SIAR_TOKEN")
    return toks


def token():
    return tokens()[0]


def get(s, path, params, tok=None):
    p = list(params.items()) if isinstance(params, dict) else list(params)
    r = s.get(f"{BASE}/{path}", params=p + [("token", tok or token())], timeout=TIMEOUT)
    if r.status_code == 403:
        msg = (r.json().get("MensajeRespuesta") if "json" in r.headers.get("content-type", "") else r.text) or ""
        raise QuotaError(msg[:160]) if "máximo" in msg or "rebasar" in msg else RuntimeError(f"HTTP 403: {msg[:160]}")
    r.raise_for_status()
    d = r.json()
    return d.get("datos") or []


def _f(x):
    return num(x, 1)


def _ts(fecha, hm):
    d = datetime.strptime(str(fecha)[:10], "%Y-%m-%d").replace(tzinfo=HOUR_TZ)
    hm = int(hm)
    return int((d + timedelta(hours=hm // 100, minutes=hm % 100)).timestamp())


def code_of(st):
    return st["id"].split("_", 1)[1] if st["id"].startswith("SIAR_") else st["id"]


# ------------------------------------------------------------------ selección de tiempo real
def pick_realtime(stations, n):
    """n estaciones repartidas: muestreo del punto más lejano empezando por FIRST."""
    pts = {code_of(st): (st["lat"], st["lon"]) for st in stations}
    if not pts:
        return []
    km = lambda a, b: math.hypot((a[0] - b[0]) * 111.2, (a[1] - b[1]) * 111.2 * math.cos(math.radians(a[0])))
    chosen = [FIRST if FIRST in pts else sorted(pts)[0]]
    while len(chosen) < min(n, len(pts)):
        rest = [c for c in sorted(pts) if c not in chosen]
        chosen.append(max(rest, key=lambda c: min(km(pts[c], pts[x]) for x in chosen)))
    return chosen


# ------------------------------------------------------------------ datos
def summarize(rows, now):
    """{código: obs} a partir de los registros semihorarios del día."""
    series = {}
    for r in rows:
        try:
            t = _ts(r["Fecha"], r["HorMin"])
        except (KeyError, TypeError, ValueError):
            continue
        if t <= now + 900:
            series.setdefault(r.get("Estacion"), []).append(
                (t, _f(r.get("TempMedia")), _f(r.get("HumedadMedia")), _f(r.get("VelViento")), _f(r.get("Precipitacion")),
                 _f(r.get("DirViento"))))
    midnight = int(datetime.now(TZ).replace(hour=0, minute=0, second=0, microsecond=0).timestamp())
    utc_midnight = int(datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0).timestamp())
    out = {}
    for code, ser in series.items():
        ser.sort()
        t, ta, hr, ws, _, wd = ser[-1]
        o = {"t": t}
        if ta is not None:
            o["ta"] = ta
        if hr is not None:
            o["hr"] = hr
        if ws is not None:
            o["ws"] = round(ws * WIND_FACTOR, 1)
        if wd is not None:
            o["wd"] = wd
        day = [x for x in ser if x[0] > midnight]
        temps = [x[1] for x in day if x[1] is not None]
        # huecos en la serie semihoraria del día (solo se pide el día UTC: la primera hora local
        # nunca está y no cuenta como corte; el histórico se corrige con los diarios oficiales)
        start = max(midnight, utc_midnight)
        if series_gap([x[0] for x in day if x[1] is not None], start, 1800) or (day and not temps):
            o["gap"] = True
        if temps:
            o["tx"], o["tn"] = max(temps), min(temps)
        if any(x[4] is not None for x in day):
            o["pr"] = round(sum(x[4] or 0 for x in day), 1)
        o["p1"] = round(sum(x[4] or 0 for x in ser if x[0] > t - 3600), 1)
        out[code] = o
    return out


def daily(s, day, tok=None):
    """{código: {tx, tn, pr, gust}} del día cerrado `day` (AAAA-MM-DD)."""
    out = {}
    for r in get(s, "Datos/Diarios/CCAA", {"Id": CCAA, "FechaInicial": day, "FechaFinal": day}, tok):
        v = {"tx": _f(r.get("TempMax")), "tn": _f(r.get("TempMin")), "pr": _f(r.get("Precipitacion"))}
        g = _f(r.get("VelVientoMax"))
        v["gust"] = round(g * WIND_FACTOR, 1) if g is not None else None
        v = {k: x for k, x in v.items() if x is not None}
        if v and r.get("Estacion"):
            out[r["Estacion"]] = v
    return out


def snap_pending(stations, rt, mem, today_local):
    """Estaciones fuera del tiempo real que faltan en la última tanda de fotos cuya hora ya ha pasado."""
    local = datetime.now(TZ)
    passed = [i for i, (h, m) in enumerate(SNAPSHOTS) if (local.hour, local.minute) >= (h, m)]
    if not passed:
        return None, []
    key = f"{today_local}#{passed[-1]}"
    snap = mem.get("snap") or {}
    if snap.get("key") != key:                   # tanda nueva: las de la anterior que falten se abandonan
        snap = mem["snap"] = {"key": key, "done": []}
    return snap, [c for c in (code_of(st) for st in stations) if c not in rt and c not in snap["done"]]


def fetch(stations, ctx):
    """None si no hay token (red sin configurar: no cuenta para la salud ni los avisos)."""
    try:
        toks = tokens()
    except RuntimeError:
        log("  SIAR: sin SIAR_TOKEN, no se descarga")
        return None
    now, state = ctx["now"], ctx["state"]
    mem = state.setdefault("siar", {})
    today_local = datetime.now(TZ).strftime("%Y-%m-%d")
    utc_day = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    if mem.get("day") != today_local or not isinstance(mem.get("used"), dict):   # cupo por día y por cuenta
        mem["day"], mem["used"] = today_local, {}
    used = mem["used"]
    obs, last = mem.setdefault("obs", {}), mem.setdefault("last", {})
    n_rt = REALTIME_N + RT_EXTRA * (len(toks) - 1)
    rt = list(pick_realtime(stations, n_rt)) if not FULL else [code_of(st) for st in stations]
    mem["rt"], mem["accounts"] = rt, len(toks)
    ids = {code_of(st): st["id"] for st in stations}
    s = session()
    tag = (lambda i: f"SIAR[{i + 1}]") if len(toks) > 1 else (lambda i: "SIAR")

    def spend(i, rows):
        used[str(i)] = used.get(str(i), 0) + len(rows)

    def room(i, n):
        return used.get(str(i), 0) + 48 * n <= DAY_BUDGET

    def hourly(i, batch):
        rows = get(s, "Datos/Horarios/ESTACION",
                   [("Id", c) for c in batch] + [("FechaInicial", utc_day), ("FechaFinal", utc_day)], toks[i])
        spend(i, rows)
        obs.update(summarize(rows, now))
        return rows

    dead = set()                                 # cuentas que han dado error en esta pasada

    def safe(i, job):
        try:
            job()
        except QuotaError as e:
            dead.add(i); log(f"  {tag(i)}: límite de la API: {e}")
        except Exception as e:
            dead.add(i); log(f"  {tag(i)}: ERROR {type(e).__name__}: {e}")

    # diarios pendientes (desde las 2:00): uno por pasada, con la primera cuenta
    done = mem.setdefault("daily_done", [])
    hour, d0 = datetime.now(TZ).hour, datetime.now(TZ).date()
    jobs = [(str(d0 - timedelta(days=k)), f"{d0 - timedelta(days=k)}#{k}") for k, h in DAILY_PLAN if hour >= h]
    todo = [(day, key) for day, key in jobs if key not in done]
    snap, rest = (None, []) if FULL else snap_pending(stations, rt, mem, today_local)
    due = sorted((c for c in rt if now - last.get(c, 0) >= REFRESH), key=lambda c: last.get(c, 0))
    n_req = [0] * len(toks)

    def take_snap(i):
        batch = rest[:PER_REQUEST]
        if not room(i, len(batch)):
            log(f"  {tag(i)}: cupo diario casi agotado ({used.get(str(i), 0)} registros), sin foto de {snap['key']}")
            return False
        del rest[:len(batch)]
        rows = hourly(i, batch)
        snap["done"] += batch
        log(f"  {tag(i)}: foto {snap['key']} de {', '.join(batch)} ({len(rows)} registros; {used[str(i)]} hoy; faltan {len(rest)})")
        return True

    # 1) una consulta por cuenta: diarios, tiempo real o, si no le toca nada, una foto
    for i in range(len(toks)):
        def first(i=i):
            if i == 0 and todo:
                day, key = todo[0]
                d = daily(s, day, toks[i])
                spend(i, d)
                ctx["hist_patch"] = {day: {ids[c]: v for c, v in d.items() if c in ids}}
                done.append(key)
                log(f"  {tag(i)}: diarios de {day} ({len(d)} estaciones)")
                n_req[i] += 1
            elif FULL:
                if i == 0 and now - mem.get("full_ts", 0) >= FULL_EVERY - 60:
                    rows = get(s, "Datos/Horarios/CCAA", {"Id": CCAA, "FechaInicial": utc_day, "FechaFinal": utc_day}, toks[i])
                    spend(i, rows)
                    obs.update(summarize(rows, now))
                    mem["full_ts"] = now
            elif due and room(i, min(len(due), PER_REQUEST)):
                batch = due[:PER_REQUEST]
                del due[:len(batch)]
                rows = hourly(i, batch)
                for c in batch:
                    last[c] = now
                n_req[i] += 1
                log(f"  {tag(i)}: tiempo real de {', '.join(batch)} ({len(rows)} registros; {used[str(i)]} hoy)")
            elif due:
                log(f"  {tag(i)}: cupo diario casi agotado ({used.get(str(i), 0)} registros), sin tiempo real")
            elif rest and take_snap(i):
                n_req[i] += 1
        safe(i, first)

    # 2) fotos pendientes: hasta SNAP_REQ rondas más, una consulta por cuenta y ronda,
    #    esperando GAP s entre rondas (cupo por minuto de cada cuenta)
    for _ in range(SNAP_REQ):
        if not rest:
            break
        live = [i for i in range(len(toks)) if i not in dead and room(i, 1)]
        if not live:
            break
        if any(n_req[i] for i in live):
            time.sleep(GAP)
        for i in live:
            if rest:
                safe(i, lambda i=i: take_snap(i) and n_req.__setitem__(i, n_req[i] + 1))

    mem["daily_done"] = done[-10:]
    codes = {code_of(st) for st in stations}
    for c in [c for c in obs if c not in codes or now - obs[c].get("t", 0) > 36 * 3600]:
        del obs[c]
    return {st["id"]: dict(obs[code_of(st)]) for st in stations if code_of(st) in obs}
