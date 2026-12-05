"""
Partes meteorológicos de los refugios (alberguesyrefugios.com, FAM): https://www.alberguesyrefugios.com/datosmeteo

Cada refugio da un parte diario a mano: máxima, mínima, precipitación (cantidad y forma),
otros meteoros y espesor de nieve. El parte con fecha D cubre de las 10:00 de D-1 a las
10:00 de D (ventana W), y la tabla se va llenando a lo largo del día según escribe cada refugio.

¿A qué día natural pertenecen la máxima y la mínima del parte? Lo normal es máxima en la tarde
de D-1 y mínima en la madrugada de D, pero con frentes, foehn o entradas frías no siempre. Se
decide parte a parte con una serie horaria de referencia en el punto y a la altitud del refugio
(temperatura de AROME de Météo-France vía Open-Meteo, «meteofrance_seamless»: AROME 1,3 km y, más
allá, ARPEGE; y, donde hay una estación automática al
lado y a la misma altitud —tag=ref:<id> en las notas—, su temperatura observada en las horas que la
tenga), solo para saber CUÁNDO ocurrió:

  · el extremo del parte es el de W; su hora es la del extremo de la referencia en W, y su día
    natural X, el de esa hora (D-1 si es de 10 a 24 h, D si es de 0 a 10 h);
  · se acepta como máxima (mínima) del día X solo si el extremo de la referencia en TODO el día X
    cae dentro de W (o el de W se queda a menos de TOL = 0,5 °C de él): entonces el extremo de W es
    también el del día. Si no, el día X tiene su extremo en el otro parte y este no se usa.

La precipitación del parte de D se apunta a D-1, como en la red manual de AEMET (lluvia de las
07 de D-1 a las 07 de D -> día D-1). Sin referencia se usa la regla fija: máxima a D-1, mínima a D.

Salidas:
  · ctx["hist_patch_ref"] = {día: {id: {tx, tn, pr}}} -> history/ (un None borra un valor antiguo
    mal asignado; solo en días cubiertos por los dos partes que los tocan);
  · la mínima del parte de hoy, si es de esta madrugada, como «mínima de hoy» en directo;
  · ctx["refugios"] -> out/refugios.json: partes de 7 días con el día asignado a cada extremo (ax, an).

Identificador: «ref-» + el nombre de la pestaña del refugio en la página (collapse<slug>).
"""

import re
import unicodedata
from datetime import datetime, timedelta

from bs4 import BeautifulSoup

from ..common import TZ, log, num, parse_local, session

URL = "https://www.alberguesyrefugios.com/datosmeteo"
REF_URL = "https://api.open-meteo.com/v1/forecast"
TOL = 0.5      # °C: el extremo de W casi igual al del día (en la referencia) también vale
REF_EVERY = 3 * 3600   # la referencia horaria se renueva cada 3 h (o si llega un parte que no cubre)
ROWS = {"temp. max": "tx", "temp. min": "tn", "precip. cantidad": "pr", "precip. forma": "forma",
        "otros meteoros": "met", "espesores": "nieve"}


def _txt(el):
    return " ".join(el.get_text(" ", strip=True).split())


def parse(text):
    """HTML -> {id: {"name": …, "partes": [{"d": "AAAA-MM-DD", tx, tn, pr, forma, met, nieve}, …]}}."""
    soup = BeautifulSoup(text, "html.parser")
    out = {}
    for box in soup.select("div.collapse[id^=collapse]"):
        slug = unicodedata.normalize("NFD", box["id"][len("collapse"):].lower())
        sid = "ref-" + re.sub(r"[^a-z0-9]+", "", slug.encode("ascii", "ignore").decode())
        head = soup.find(attrs={"data-target": "#" + box["id"]})
        table = box.find("table")
        if not table:
            continue
        dates = [_txt(th) for th in table.select("thead th")][1:]
        partes = []
        for d in dates:
            try:
                partes.append({"d": datetime.strptime(d, "%d/%m/%Y").strftime("%Y-%m-%d")})
            except ValueError:
                partes.append(None)
        for tr in table.select("tbody tr"):
            cells = tr.find_all("td")
            if not cells:
                continue
            label = _txt(cells[0]).lower()
            key = next((v for k, v in ROWS.items() if label.startswith(k)), None)
            if not key:
                continue
            for p, td in zip(partes, cells[1:]):
                if p is None:
                    continue
                t = _txt(td)
                if key in ("forma", "met"):
                    if t and t not in ("-", "0", "no"):
                        p[key] = t
                else:
                    v = num(t)
                    if v is not None:
                        p[key] = v
        out[sid] = {"name": _txt(head) if head else sid, "partes": [p for p in partes if p]}
    return out


def _day(ts):
    return datetime.fromtimestamp(ts, TZ).strftime("%Y-%m-%d")


def _local(day, hour):
    return parse_local(f"{day} {hour:02d}:00", "%Y-%m-%d %H:%M")


def reference(stations, ctx, need_day):
    """Temperatura horaria de Open-Meteo en cada refugio: {id: [(ts, °C), …]}, con caché en el estado."""
    cache = ctx["state"].setdefault("refugios_ref", {})
    fresh = ctx["now"] - cache.get("ts", 0) < REF_EVERY and cache.get("upto", "") >= need_day
    if fresh and all(st["id"] in cache.get("series", {}) for st in stations):
        return cache["series"]
    try:
        r = session().get(REF_URL, timeout=30, params={
            "latitude": ",".join(f"{st['lat']:.5f}" for st in stations),
            "longitude": ",".join(f"{st['lon']:.5f}" for st in stations),
            "elevation": ",".join(str(st["alt"] or "nan") for st in stations),
            "hourly": "temperature_2m", "models": "meteofrance_seamless", "past_days": 14, "forecast_days": 2,
            "timezone": "Europe/Madrid", "timeformat": "unixtime"})
        r.raise_for_status()
        js = r.json()
        js = js if isinstance(js, list) else [js]
        series = {st["id"]: [(t, v) for t, v in zip(d["hourly"]["time"], d["hourly"]["temperature_2m"]) if v is not None]
                  for st, d in zip(stations, js)}
        cache.update(ts=ctx["now"], upto=max(_day(t) for s in series.values() for t, _ in s), series=series)
    except Exception as e:
        log(f"  Refugios: sin referencia horaria de Open-Meteo ({type(e).__name__}: {e}); regla fija")
    return cache.get("series") or {}


def merged(sid, st, om, ctx):
    """Serie horaria de referencia: la temperatura observada de la estación de referencia del refugio
    (tag=ref:<id>, a su lado y a su altitud) en las horas en que la hay; Open-Meteo en el resto."""
    m = re.search(r"tag=ref:(\S+)", st.get("notes") or "")
    obs = (ctx["state"].get("tref") or {}).get(m.group(1)) if m else None
    if not obs:
        return om, False
    by_h = {}
    for t, v in obs:
        by_h.setdefault(t - t % 3600, []).append(v)
    hourly = {h: v for h, v in om}
    n = 0
    for h, vs in by_h.items():
        if h in hourly or not om:
            hourly[h] = sum(vs) / len(vs)
            n += 1
    return sorted(hourly.items()), n >= 12


def assign(parte, ref):
    """Día natural de la máxima y de la mínima de un parte: (día_tx | None, día_tn | None, día de la hora
    de la mínima). None: el extremo de ese día está en el otro parte y este no vale para él."""
    d = parte["d"]
    prev = (datetime.strptime(d, "%Y-%m-%d") - timedelta(days=1)).strftime("%Y-%m-%d")
    if not ref:
        return prev, d, d   # regla fija
    w0, w1 = _local(prev, 10), _local(d, 10)
    win = [(t, v) for t, v in ref if w0 <= t < w1]
    if len(win) < 20:
        return prev, d, d
    out, raw = [], None
    for pick in (max, min):
        t_ext, v_ext = pick(win, key=lambda x: x[1])
        x = raw = _day(t_ext)
        day = [(t, v) for t, v in ref if _day(t) == x]
        if len(day) < 20:
            out.append(None)
            continue
        t_day, v_day = pick(day, key=lambda x: x[1])
        # vale si el extremo del día cae en W o si el de W se queda a menos de TOL de él
        out.append(x if w0 <= t_day < w1 or abs(v_ext - v_day) <= TOL else None)
    return out[0], out[1], raw


def fetch(stations, ctx):
    r = session(Accept="text/html").get(URL, timeout=20)
    r.raise_for_status()
    r.encoding = r.encoding or "utf-8"
    data = parse(r.text)
    if not data:
        log("  Refugios: la página no trae tablas (¿ha cambiado el formato?)")
        return {}
    known = {st["id"] for st in stations}
    new = sorted(set(data) - known)
    if new:
        log(f"  Refugios: sin fila en stations.csv: {', '.join(new)}")
    today = datetime.now(TZ).strftime("%Y-%m-%d")
    newest = max((p["d"] for d in data.values() for p in d["partes"]), default=today)
    refs = reference(stations, ctx, min(newest, today))
    res, patch, pub, n_ok, n_obs = {}, {}, {}, 0, 0
    for st in stations:
        sid = st["id"]
        d = data.get(sid)
        if not d or not d["partes"]:
            res[sid] = {"off": True}
            continue
        partes = sorted(d["partes"], key=lambda p: p["d"])
        ref, from_obs = merged(sid, st, refs.get(sid) or [], ctx)
        n_obs += from_obs
        vals = {}   # día -> {tx, tn, pr} aceptados
        for p in partes:
            ax, an, p_raw = assign(p, ref)
            p["_raw"] = p_raw
            prev = (datetime.strptime(p["d"], "%Y-%m-%d") - timedelta(days=1)).strftime("%Y-%m-%d")
            tx, tn = p.get("tx"), p.get("tn")
            if tx is not None and tn is not None and tx < tn:
                tx = tn = None
                p["bad"] = True   # máxima menor que la mínima: parte mal escrito, no se usa
            p["_tn"] = tn
            p["ax"] = ax if tx is not None else None
            p["an"] = an if tn is not None else None
            if p["ax"]:
                vals.setdefault(ax, {})["tx"] = tx
            if p["an"]:
                vals.setdefault(an, {})["tn"] = tn
            if p.get("pr") is not None:
                vals.setdefault(prev, {})["pr"] = p["pr"]
        # cada día natural X lo tocan los partes de X (0-10 h) y de X+1 (10-24 h); con los dos
        # presentes se sabe todo: lo no aceptado se borra (None) para limpiar asignaciones viejas
        have = {p["d"] for p in partes}
        days = set(vals) | {(datetime.strptime(x, "%Y-%m-%d") - timedelta(days=1)).strftime("%Y-%m-%d") for x in have}
        for x in sorted(days):
            if x >= today:
                continue
            nxt = (datetime.strptime(x, "%Y-%m-%d") + timedelta(days=1)).strftime("%Y-%m-%d")
            full = x in have and nxt in have
            v = dict(vals.get(x, {}))
            if full:
                for k in ("tx", "tn"):
                    v.setdefault(k, None)
            if nxt in have:
                v.setdefault("pr", None)
            if v:
                patch.setdefault(x, {})[sid] = v
        last = partes[-1]
        o = {"t": _local(last["d"], 10)}   # hora del parte
        if last.get("nieve") is not None:   # espesor de nieve: medido a la hora del parte
            o["snow"] = last["nieve"]
        if last["d"] == today and last.get("_raw") == today and last.get("_tn") is not None:
            o["tn"] = last["_tn"]   # mínima de esta madrugada (0-10 h): «mínima de hoy» hasta ahora
        for p in partes:
            p.pop("_raw", None), p.pop("_tn", None)
        res[sid] = o
        pub[sid] = partes[::-1]
        n_ok += bool(ref)
    ctx["hist_patch_ref"] = patch
    ctx["refugios"] = pub
    log(f"  Refugios: {len(pub)}/{len(stations)} con parte, {n_ok} con referencia horaria ({n_obs} con estación al lado)")
    return res
