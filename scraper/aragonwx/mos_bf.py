"""
AROME-Aragón, relleno hacia atrás (EXPERIMENTAL, aislado: no lo usa mos.py ni toca la rama «mos»).

El almacén de Météo-France solo guarda ~15 días de pasadas, así que el archivo propio de AROME empieza el
2026-11-28. Para entrenar con más días se baja de Open-Meteo, en el punto de cada estación del histórico:

  · mínima del día local (0-24 h) de AROME HD 0,01° prevista la víspera: temperature_2m_previous_day1
    (API previous-runs; comprobado frente a nuestro archivo de la pasada de 18Z: sesgo 0,00, diferencia
    media 0,40 °C, mismo error frente a lo medido) y humedad de la noche (relative_humidity_2m_previous_day1);
  · viento a 10 m de la noche (AROME HD, API historical-forecast: plazo corto, solo para el tipo de noche);
  · nubes bajas, medias y altas de la noche (AROME 0,025°, historical-forecast; la HD no las tiene en 2024).

Ahora solo se pide aquí la mínima (PARTS) hasta LAST_MONTH: el viento, la humedad y las nubes de la noche, y las
pasadas reales desde el 2026-09-10, salen del almacén abierto de Open-Meteo en AWS (scripts/mos_bf_s3.py).

Siempre con elevation=nan (si no, Open-Meteo corrige la temperatura a la altitud del punto).
Noche = 21 h de la víspera y 00, 03 y 06 h locales, en media (como mos.py).

Almacén (rama «mos-bf»): bf/AAAA-MM.json = {"month", "days", "st": {id: {"lat", "lon", "tn": [...], "rh": [...],
"ws": [...], "u": [...], "v": [...], "cl": [...], "cm": [...], "ch": [...]}}}, una lista por día del mes.
Cada parte (tn+rh, viento, nubes) se baja por separado y se reanuda donde se quedó: la cuota gratuita de
Open-Meteo (10 000 llamadas/día, 5 000/h, 600/min; cada punto cuenta y cada 14 días cuenta otra vez) no da
para todo de una vez. Con 429 se guarda lo hecho y se sale sin error.
"""
import argparse
import json
import math
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BBOX = (39.8, -2.25, 43.0, 0.85)   # el MDT de mos.py (S, W, N, E)
FIRST = date(2024, 1, 17)          # primer día con previous_day1 de la HD (el 15 no hay, el 20 sí)
LAST_MONTH = "2026-09"             # desde el 2026-09-10 están las pasadas reales (scripts/mos_bf_s3.py)
PARTS = ("tn",)                    # el viento y las nubes de la noche, sin cuota, con scripts/mos_bf_s3.py
EXCLUDE_NETS = {"ECOWITT"}
BATCH = 50                         # estaciones por petición
NIGHT_H = (-3, 0, 3, 6)            # horas locales respecto a las 0 h del día
APIS = {
    "tn": ("https://previous-runs-api.open-meteo.com/v1/forecast", "meteofrance_arome_france_hd",
           ["temperature_2m_previous_day1", "relative_humidity_2m_previous_day1"]),
    "wind": ("https://historical-forecast-api.open-meteo.com/v1/forecast", "meteofrance_arome_france_hd",
             ["wind_speed_10m", "wind_direction_10m"]),
    "cloud": ("https://historical-forecast-api.open-meteo.com/v1/forecast", "meteofrance_arome_france",
              ["cloud_cover_low", "cloud_cover_mid", "cloud_cover_high"]),
}
KEYS = {"tn": ("tn", "rh"), "wind": ("ws", "u", "v"), "cloud": ("cl", "cm", "ch")}


USED = [0.0]   # llamadas gastadas en esta pasada


class Quota(Exception):
    pass


def log(m):
    print(m, flush=True)


def stations(now_doc):
    I = {c: i for i, c in enumerate(now_doc["cols"])}
    dups = {s for g in (now_doc.get("dup") or []) for s in g[1:]}
    S, W, N, E = BBOX
    out = {}
    for r in now_doc["rows"]:
        la, lo, sid = r[I["lat"]], r[I["lon"]], r[I["id"]]
        if la is None or lo is None or sid in dups or r[I["src"]] in EXCLUDE_NETS:
            continue
        if S < la < N and W < lo < E:
            out[sid] = (round(la, 4), round(lo, 4))
    return out


def month_ids(hpath, meta):
    h = json.loads(hpath.read_text())
    days = [d for d in h["days"] if date.fromisoformat(d) >= FIRST]
    k0 = len(h["days"]) - len(days)
    ids = sorted(s for s, v in h["data"].items() if s in meta and isinstance(v, dict)
                 and any(x is not None for x in (v.get("n") or [])[k0:]))
    return days, ids


def get(url, params, tries=3):
    u = url + "?" + urllib.parse.urlencode(params, safe=",")
    for k in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(u, headers={"User-Agent": "aragonwx-mos-bf"}), timeout=120) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            if e.code == 429:
                raise Quota(e.read()[:200].decode("utf-8", "replace"))
            body = e.read()[:300].decode("utf-8", "replace")
            if e.code == 400:
                raise RuntimeError(f"400: {body}")
            if k == tries - 1:
                raise
        except (urllib.error.URLError, TimeoutError):
            if k == tries - 1:
                raise
        time.sleep(10 * (k + 1))


def mean(xs, need):
    xs = [x for x in xs if x is not None]
    return round(sum(xs) / len(xs), 1) if len(xs) >= need else None


def fetch(part, days, pts):
    """{id: {clave: [valor por día]}} de un lote de estaciones."""
    url, model, var = APIS[part]
    d0, d1 = date.fromisoformat(days[0]), date.fromisoformat(days[-1])
    ids = list(pts)
    p = {"latitude": ",".join(str(pts[s][0]) for s in ids), "longitude": ",".join(str(pts[s][1]) for s in ids),
         "elevation": ",".join(["nan"] * len(ids)), "hourly": ",".join(var), "models": model,
         "timezone": "Europe/Madrid", "wind_speed_unit": "ms",
         "start_date": (d0 - timedelta(days=1)).isoformat(), "end_date": (d1 + timedelta(days=1)).isoformat()}
    js = get(url, p)
    if isinstance(js, dict):
        js = [js]
    out = {}
    for sid, j in zip(ids, js):
        h = j["hourly"]
        nd = len(days)
        res = {k: [None] * nd for k in KEYS[part]}
        for i in range(nd):
            b = (i + 1) * 24   # 0 h del día i (la petición empieza la víspera)
            night = [b + x for x in NIGHT_H]
            if part == "tn":
                t = [x for x in h[var[0]][b:b + 25] if x is not None]
                res["tn"][i] = round(min(t), 1) if len(t) >= 20 else None
                res["rh"][i] = mean([h[var[1]][k] for k in night], 3)
            elif part == "wind":
                ws = [h[var[0]][k] for k in night]
                wd = [h[var[1]][k] for k in night]
                uu = [-s * math.sin(math.radians(d)) if s is not None and d is not None else None for s, d in zip(ws, wd)]
                vv = [-s * math.cos(math.radians(d)) if s is not None and d is not None else None for s, d in zip(ws, wd)]
                res["ws"][i], res["u"][i], res["v"][i] = mean(ws, 3), mean(uu, 3), mean(vv, 3)
            else:
                for k, v in zip(("cl", "cm", "ch"), var):
                    res[k][i] = mean([h[v][x] for x in night], 3)
        out[sid] = res
    return out


def cost(n, days):
    return n * max(1.0, (len(days) + 2) / 14)


def run(store, history_dir, now_doc, budget, sleep_s, months=None):
    store = Path(store) / "bf"
    store.mkdir(parents=True, exist_ok=True)
    meta = stations(now_doc)
    files = sorted(Path(history_dir).glob("20??-??.json"), reverse=True)   # de lo más reciente hacia atrás
    used, todo_left = 0.0, 0
    for hp in files:
        m = hp.stem
        if (months and m not in months) or m > LAST_MONTH or m < FIRST.strftime("%Y-%m"):
            continue
        days, ids = month_ids(hp, meta)
        if not days:
            continue
        op = store / f"{m}.json"
        doc = json.loads(op.read_text()) if op.exists() else {"month": m, "days": days, "st": {}}
        doc["days"] = days
        for sid in ids:
            doc["st"].setdefault(sid, {"lat": meta[sid][0], "lon": meta[sid][1]})
        dirty = False
        try:
            for part in PARTS:
                pend = [s for s in ids if KEYS[part][0] not in doc["st"][s]]
                for k in range(0, len(pend), BATCH):
                    lot = pend[k:k + BATCH]
                    c = cost(len(lot), days)
                    if used + c > budget:
                        todo_left += len(pend) - k
                        raise Quota(f"presupuesto de la pasada ({budget:.0f}) agotado")
                    try:
                        got = fetch(part, days, {s: (doc["st"][s]["lat"], doc["st"][s]["lon"]) for s in lot})
                    except RuntimeError as e:   # 400: algún punto fuera del dominio → uno a uno
                        log(f"  {m} {part}: {e}; uno a uno")
                        got = {}
                        for s in lot:
                            try:
                                got.update(fetch(part, days, {s: (doc["st"][s]["lat"], doc["st"][s]["lon"])}))
                            except RuntimeError:
                                got[s] = {kk: [None] * len(days) for kk in KEYS[part]}
                    used += c
                    USED[0] = used
                    for s, v in got.items():
                        doc["st"][s].update(v)
                    dirty = True
                    log(f"  {m} {part}: {min(k + BATCH, len(pend))}/{len(pend)} (llamadas ~{used:.0f})")
                    time.sleep(sleep_s)
        except Quota as e:
            if dirty:
                op.write_text(json.dumps(doc, separators=(",", ":")))
            log(f"Parada: {e}")
            return False
        except Exception:   # noqa: BLE001  (error de red, etc.: se guarda lo hecho)
            if dirty:
                op.write_text(json.dumps(doc, separators=(",", ":")))
            raise
        if dirty:
            op.write_text(json.dumps(doc, separators=(",", ":")))
            log(f"{m}: completo ({len(ids)} estaciones)")
    log(f"Relleno completo (llamadas de esta pasada ~{used:.0f})")
    return True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--store", type=Path, required=True)
    ap.add_argument("--history", type=Path, default=ROOT / "history")
    ap.add_argument("--now", type=Path, required=True)
    ap.add_argument("--budget", type=float, default=4500, help="llamadas como mucho por pasada y por hora")
    ap.add_argument("--daily", type=float, default=9200, help="llamadas como mucho en 24 h, sumando las pasadas anteriores")
    ap.add_argument("--sleep", type=float, default=15, help="segundos entre peticiones (límite por minuto)")
    ap.add_argument("--months", nargs="*", help="solo estos meses (AAAA-MM)")
    a = ap.parse_args()
    sp = Path(a.store) / "bf" / "status.json"
    old = json.loads(sp.read_text()) if sp.exists() else {}
    now = time.time()
    runs = [r for r in old.get("runs", []) if r[0] > now - 86400]   # [hora de fin, llamadas]
    budget = min(a.budget - sum(u for t, u in runs if t > now - 3600), a.daily - sum(u for _, u in runs))
    log(f"Presupuesto de esta pasada: {budget:.0f} llamadas")
    done = False
    try:
        done = run(a.store, a.history, json.loads(a.now.read_text()), budget, a.sleep, a.months)
    finally:   # también si falla: lo gastado cuenta para la cuota
        if USED[0]:
            runs.append([int(time.time()), round(USED[0])])
        sp.write_text(json.dumps({"complete": done, "date": date.today().isoformat(), "runs": runs}))


if __name__ == "__main__":
    main()
