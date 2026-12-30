"""
SAIH Segura (Confederación Hidrográfica del Segura): el JSON de su visor público, sin clave.

  POST /apps/iVisor/obtener_datos.php   action=consultar_pluvios&tipo=N   lluvia acumulada
                                        (0 instantánea, 1 = 1 h, 2 = 3 h, 3 = 4 h, 4 = 6 h, 5 = 12 h, 6 = 24 h)
                                        action=consultar_meteos            temperatura y humedad
Tres peticiones por pasada (1 h, 24 h y meteo). Fechas en hora local.

El visor no da coordenadas: las estaciones están en config/espana/segura.csv (de sus fichas,
fichas2.php?punto=<código>, descargadas una vez). `code` son las 5 primeras letras de
CodPuntoMedicion: el pluviómetro (P) y el termómetro (M) de un mismo sitio son una estación.
Solo las del propio SAIH, no las de otros dueños (AMETSE, Taibilla…).
Están fuera de Aragón: van a ctx["segura_extra"], como el resto de España (en directo, sin histórico).

La máxima y la mínima las calcula el orquestador con nuestras lecturas. La lluvia de hoy no la da
la fuente: sale de encadenar la lluvia de 1 h (ver rain_today).

Contenidos de la CHS: CC BY-SA 4.0 (https://www.chsegura.es/es/aviso-legal/). Datos provisionales.
"""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

from ..common import CURRENT_MAX_AGE, ROOT, TZ, log, num, parse_local, read_csv, session

URL = "https://saihweb.chsegura.es/apps/iVisor/obtener_datos.php"
LINK = "https://saihweb.chsegura.es/apps/iVisor/index.php?salto=1&subsalto=pluviometria1.php"
CSV = ROOT / "config" / "espana" / "segura.csv"
REQS = {"p1": "action=consultar_pluvios&tipo=1", "p24": "action=consultar_pluvios&tipo=6", "met": "action=consultar_meteos"}
TIMEOUT = (6, 25)
RAIN_MAX_AGE = 3600


def _ts(s):
    try:
        return parse_local(s, "%d-%m-%Y %H:%M")
    except (TypeError, ValueError):
        return None


def _at(ser, t):
    """Valor en t de la serie [[t, v], …] (interpolado); None si queda fuera."""
    for (t0, v0), (t1, v1) in zip(ser, ser[1:]):
        if t0 <= t <= t1:
            return v0 + (v1 - v0) * (t - t0) / (t1 - t0)
    return None


def rain_today(rec, t, p1, p24, midnight):
    """Lluvia desde la medianoche local, o None si no se puede saber.

    rec["s"] es una lluvia acumulada C con origen arbitrario: C(t) = C(t − 1 h) + lluvia de 1 h.
    Lo de hoy es C(t) − C(medianoche), y nunca más que lo de 24 h. Con más de 1 h sin lecturas se
    pierde la cadena: no hay lluvia de hoy hasta la medianoche siguiente, o hasta que la de 24 h sea 0.
    Error medio simulado: ~0,1 mm con lluvia normal; hasta unos mm en aguaceros muy fuertes."""
    s = rec.get("s") or []
    if rec.get("day") != midnight:
        base = _at(s, midnight)
        if base is None and s and s[-1][0] < midnight and t - s[-1][0] <= 3600:
            base = "pend"   # la medianoche cae entre la lectura anterior y esta
        rec.update(day=midnight, base=base, pr=0.0)
    if not s or t > s[-1][0]:
        if not s or t - s[-1][0] > 3600:
            s = [[t - 3600, 0.0], [t, p1]]
            rec["base"] = None
        else:
            s.append([t, round(_at(s, t - 3600) + p1, 2)])
            while len(s) > 2 and s[1][0] <= t - 3600:
                s.pop(0)
        rec["s"] = s
    if rec["base"] == "pend":
        rec["base"] = _at(s, midnight)
    if p24 == 0:
        rec["base"], rec["pr"] = s[-1][1], 0.0
    if rec["base"] is None:
        return None
    v = s[-1][1] - rec["base"]
    v = min(v, p1) if t - midnight <= 3600 else max(v, p1)   # la de 1 h acota la de hoy
    rec["pr"] = min(max(rec["pr"], v), p24)
    return round(rec["pr"], 1)


def fetch(stations, ctx):
    known = {st["id"] for st in stations}
    meta = {r["id"]: r for r in read_csv(CSV)}
    ctx["segura_extra"] = {sid: [r["name"], float(r["lat"]), float(r["lon"]), int(r["alt"]), LINK]
                           for sid, r in meta.items() if sid not in known}
    s = session()

    def ask(body):
        r = s.post(URL, data=body, timeout=TIMEOUT, headers={"Content-Type": "application/x-www-form-urlencoded"})
        r.raise_for_status()
        r.encoding = "utf-8-sig"
        return {x["CodPuntoMedicion"][:5]: x for x in r.json()}

    got = {}
    with ThreadPoolExecutor(3) as ex:
        for k, f in {k: ex.submit(ask, b) for k, b in REQS.items()}.items():
            try:
                got[k] = f.result()
            except Exception as e:   # noqa: BLE001  (si falla una, valen las demás)
                log(f"  SAIH Segura: {k}: {type(e).__name__}: {e}")
                got[k] = {}

    now = ctx["now"]
    chain = ctx["state"].setdefault("segura", {})
    midnight = int(datetime.fromtimestamp(now, TZ).replace(hour=0, minute=0, second=0, microsecond=0).timestamp())
    out = {}
    for sid, r in meta.items():
        code, o, ts = r["code"], {}, []
        m = got["met"].get(code)
        if m:
            for key, val, when in (("ta", "UltimoDatoTemp", "FechaUltimoDatoTemp"), ("hr", "UltimoDatoHumedad", "FechaUltimoDatoHumedad")):
                v, t = num(m.get(val)), _ts(m.get(when))
                if v is not None and t:
                    if key == "ta":
                        ts.append(t)
                    if now - t <= CURRENT_MAX_AGE:   # hay sensores parados desde hace meses
                        o[key] = v
        a, b = got["p1"].get(code), got["p24"].get(code)
        t = _ts((a or b or {}).get("FechaUltimoDato"))
        if t:
            ts.append(t)
            if now - t <= RAIN_MAX_AGE:
                p1, p24 = num((a or {}).get("ValorPrecip")), num((b or {}).get("ValorPrecip"))
                if p1 is not None:
                    o["p1"] = p1
                if p24 is not None:
                    o["p24"] = p24
                if p1 is not None and p24 is not None and p24 >= p1 and t >= midnight:
                    pr = rain_today(chain.setdefault(sid, {}), t, p1, p24, midnight)
                    if pr is not None:
                        o["pr"] = pr
        if ts:
            o["t"] = max(ts)
            out[sid] = o
    if not out:
        raise RuntimeError("sin datos")
    log(f"  SAIH Segura: {len(out)}/{len(meta)} estaciones · {sum('ta' in o for o in out.values())} con temperatura"
        f" · {sum('p24' in o for o in out.values())} con lluvia ({sum('pr' in o for o in out.values())} con la de hoy)")
    return out
