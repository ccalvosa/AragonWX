"""Genera assets/rarity.json y assets/rarity-es.json: cómo se reparten las anomalías de
máxima y mínima de las estaciones de AEMET a lo largo del año, para decir «cómo de raro
es hoy», estación a estación y en conjunto (Aragón y España).

Para cada estación con normal en assets/normals.json (make_normals.py) y al menos
MIN_YEARS años completos se calculan las anomalías diarias respecto a esa normal en toda la
serie de aemet-explorer, y para 24 ventanas del año (centradas en los días 1 y 16 de cada
mes, ±15 días) se guardan:
  q   percentiles de la anomalía (décimas de °C) en los niveles de LEVELS
  hi  [anomalía récord, valor, año]  la más alta de la ventana
  lo  [anomalía récord, valor, año]  la más baja
y por estación y variable: y (años con datos) e y0 (primer año).

Índice general («general»): para cada región (ar = Aragón, es = península y Baleares) se
toman solo las estaciones de serie muy larga (GEN_YEARS años completos o más), para que el
conjunto sea estable y la serie llegue lejos, y que además estén en los datos en directo de
la web (now.json de la rama data: hay estaciones climatológicas que AEMET no da en tiempo
real y hoy no se podrían promediar), y para cada día se promedian sus anomalías
(si tienen dato al menos GEN_MIN de ellas). Por ventana se guardan los percentiles de esa
media y los cinco días más altos y más bajos con su fecha: [anomalía, "AAAA-MM-DD"].

rarity.json lleva las estaciones de Aragón y los índices generales; rarity-es.json, el
resto de estaciones (la web lo carga solo en el modo España o al abrir una de ellas).

    python scripts/make_rarity.py [DIRECTORIO_CACHE]   (las series se guardan ahí)
"""
import datetime as dt
import json
import sys
from collections import defaultdict
from pathlib import Path

import numpy as np
import requests

BASE = "https://ccalvosa.github.io/aemet-explorer/data/"
LIVE = "https://raw.githubusercontent.com/ccalvosa/AragonWX/data/now.json"
ROOT = Path(__file__).resolve().parents[1]
OUT_AR = ROOT / "assets" / "rarity.json"
OUT_ES = ROOT / "assets" / "rarity-es.json"
AR = {"HUESCA", "ZARAGOZA", "TERUEL"}
NOT_ES = {"LAS PALMAS", "STA. CRUZ DE TENERIFE", "SANTA CRUZ DE TENERIFE", "CEUTA", "MELILLA"}
LEVELS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 25, 50, 75, 90, 95, 98, 99, 99.5, 99.8, 99.9]
HALF = 15            # semiancho de la ventana (días)
MIN_YEARS = 15
DAYS_PER_YEAR = 300  # días con dato para contar un año
GEN_YEARS = {"ar": 25, "es": 30}  # años completos para entrar en el índice general
GEN_MIN = {"ar": 0.7, "es": 0.7}   # fracción mínima de esas estaciones con dato ese día
GEN_TOP = 5


def normal(coef, doy):
    w = 2 * np.pi * doy / 365.25
    v = np.full_like(w, coef[0])
    for k in range(1, (len(coef) - 1) // 2 + 1):
        v += coef[2 * k - 1] * np.cos(k * w) + coef[2 * k] * np.sin(k * w)
    return v


def centers():
    """día del año (0 = 1 ene) de los 24 centros: días 1 y 16 de cada mes (año no bisiesto)"""
    return [(dt.date(2001, m, d) - dt.date(2001, 1, 1)).days for m in range(1, 13) for d in (1, 16)]


def doy_of(dates):
    """día del año en un año de 365 días (el 29 de febrero cuenta como 28)"""
    out = []
    for d in dates.astype("datetime64[D]").astype(object):
        out.append((dt.date(2001, d.month, min(d.day, 28 if d.month == 2 else d.day)) - dt.date(2001, 1, 1)).days)
    return np.array(out, float)


def in_window(doy, c):
    dd = np.abs(doy - c)
    return np.minimum(dd, 365 - dd) <= HALF


def anomalies(doc, norm):
    """{x|n: (fechas, valores, anomalías, años completos)} de una estación"""
    start = np.datetime64(doc["start"])
    res = {}
    for var, key in (("tmax", "x"), ("tmin", "n")):
        arr = doc["data"].get(var)
        if not arr or key not in norm:
            continue
        vals = np.array([np.nan if v is None else v for v in arr], float)
        dates = start + np.arange(len(vals)).astype("timedelta64[D]")
        ok = ~np.isnan(vals) & (dates <= np.datetime64("2025-12-31"))
        vals, dates = vals[ok], dates[ok]
        years = dates.astype("datetime64[Y]").astype(int) + 1970
        yrs, cnt = np.unique(years, return_counts=True)
        full = set(yrs[cnt >= DAYS_PER_YEAR].tolist())
        if len(full) < MIN_YEARS:
            continue
        sel = np.isin(years, list(full))
        vals, dates, years = vals[sel], dates[sel], years[sel]
        doy = doy_of(dates)
        res[key] = (dates, vals, vals - normal(norm[key], doy), doy, years, full)
    return res


def station_windows(dates, vals, anom, doy, years, full):
    wins = []
    for c in centers():
        m = in_window(doy, c)
        a, v, y = anom[m], vals[m], years[m]
        q = np.percentile(a, LEVELS)
        ih, il = int(np.argmax(a)), int(np.argmin(a))
        wins.append({"q": [int(round(x * 10)) for x in q],
                     "hi": [int(round(a[ih] * 10)), round(float(v[ih]), 1), int(y[ih])],
                     "lo": [int(round(a[il] * 10)), round(float(v[il]), 1), int(y[il])]})
    return {"y": len(full), "y0": min(full), "w": wins}


def general(series, n_sta, frac):
    """series: {fecha: [anomalías]} → media diaria con al menos frac·n_sta estaciones"""
    need = max(3, int(np.ceil(frac * n_sta)))
    days = sorted(d for d, v in series.items() if len(v) >= need)
    if not days:
        return None
    dates = np.array(days, dtype="datetime64[D]")
    mean = np.array([np.mean(series[d]) for d in days])
    doy = doy_of(dates)
    years = dates.astype("datetime64[Y]").astype(int) + 1970
    wins = []
    for c in centers():
        m = in_window(doy, c)
        a, ds = mean[m], dates[m]
        q = np.percentile(a, LEVELS)
        o = np.argsort(a)
        wins.append({"q": [int(round(x * 10)) for x in q],
                     "hi": [[int(round(a[i] * 10)), str(ds[i])] for i in o[::-1][:GEN_TOP]],
                     "lo": [[int(round(a[i] * 10)), str(ds[i])] for i in o[:GEN_TOP]]})
    yrs, cnt = np.unique(years, return_counts=True)
    full = yrs[cnt >= DAYS_PER_YEAR]
    return {"y": int(len(full)), "y0": int(full.min()) if len(full) else int(years.min()), "need": need, "w": wins}


def get_doc(sid, cache):
    p = cache / f"{sid}.json" if cache else None
    if p and p.exists():
        return json.loads(p.read_text())
    txt = requests.get(f"{BASE}stations/{sid}.json", timeout=120).text
    if p:
        p.write_text(txt)
    return json.loads(txt)


def main():
    cache = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    if cache:
        cache.mkdir(parents=True, exist_ok=True)
    normals = json.loads((ROOT / "assets" / "normals.json").read_text())["stations"]
    index = requests.get(BASE + "index.json", timeout=60).json()["stations"]
    now = requests.get(LIVE, timeout=60).json()
    live = {r[0] for r in now["rows"] if r[now["cols"].index("src")] == "AEMET"}
    st_ar, st_es = {}, {}
    gser = {r: {"x": defaultdict(list), "n": defaultdict(list)} for r in ("ar", "es")}
    gids = {"ar": set(), "es": set()}
    for i, s in enumerate(index):
        if s["id"] not in normals:
            continue
        prov = (s.get("province") or "").upper()
        try:
            an = anomalies(get_doc(s["id"], cache), normals[s["id"]])
        except Exception as e:   # serie rota: se salta
            print(f"{s['id']}: {e}", file=sys.stderr)
            continue
        if not an:
            continue
        rec = {k: station_windows(*v) for k, v in an.items()}
        (st_ar if prov in AR else st_es)[s["id"]] = rec
        regions = (["ar"] if prov in AR else []) + ([] if prov in NOT_ES else ["es"])
        for r in regions:
            if s["id"] not in live or min(len(v[5]) for v in an.values()) < GEN_YEARS[r]:
                continue
            gids[r].add(s["id"])
            for k, (dates, _, anom, *_r) in an.items():
                ser = gser[r][k]
                for d, a in zip(dates.astype(str), anom):
                    ser[d].append(float(a))
        if i % 50 == 0:
            print(f"{i + 1}/{len(index)}", file=sys.stderr)
    gen = {}
    for r in ("ar", "es"):
        n = len(gids[r])
        gen[r] = {"ids": sorted(gids[r]), "min": GEN_MIN[r]}
        for k in ("x", "n"):
            g = general(gser[r][k], n, GEN_MIN[r])
            if g:
                gen[r][k] = g
        print(f"general {r}: {n} estaciones; x {gen[r].get('x', {}).get('y')} años desde {gen[r].get('x', {}).get('y0')}", file=sys.stderr)
    head = {"generated": dt.date.today().isoformat(), "levels": LEVELS, "half": HALF, "centers": centers(),
            "source": "AEMET (series de aemet-explorer); anomalías respecto a assets/normals.json"}
    OUT_AR.write_text(json.dumps({**head, "general": gen, "stations": st_ar}, ensure_ascii=False, separators=(",", ":")))
    OUT_ES.write_text(json.dumps({**head, "stations": st_es}, ensure_ascii=False, separators=(",", ":")))
    print(f"Aragón {len(st_ar)} estaciones, {OUT_AR.stat().st_size // 1000} KB; resto {len(st_es)}, {OUT_ES.stat().st_size // 1000} KB")


if __name__ == "__main__":
    main()
