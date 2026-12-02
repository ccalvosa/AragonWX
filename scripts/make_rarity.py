"""Genera assets/rarity.json: cómo se reparten las anomalías de máxima y mínima de cada
estación de AEMET de Aragón a lo largo del año, para decir «cómo de raro es hoy».

Para cada estación con normal en assets/normals.json (make_normals.py) se calculan las
anomalías diarias respecto a esa normal en toda la serie de aemet-explorer, y para 24
ventanas del año (centradas en los días 1 y 16 de cada mes, ±15 días) se guardan:
  q   percentiles de la anomalía (en décimas de °C) en los niveles de LEVELS
  hi  [anomalía récord, valor absoluto, año]  la más alta de la ventana
  lo  [anomalía récord, valor absoluto, año]  la más baja de la ventana
y por estación y variable: y (años con datos) e y0 (primer año).

En la web: percentil de la anomalía de hoy → días al año que se ve algo así en estas fechas
→ «una vez cada N años». Por encima del récord: «la más alta en estas fechas desde y0».

    python scripts/make_rarity.py DIRECTORIO_CON_LOS_JSON   (o sin argumento: los descarga)
"""
import datetime as dt
import json
import sys
from pathlib import Path

import numpy as np
import requests

BASE = "https://ccalvosa.github.io/aemet-explorer/data/"
ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "assets" / "rarity.json"
PROVS = {"HUESCA", "ZARAGOZA", "TERUEL"}
LEVELS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 25, 50, 75, 90, 95, 98, 99, 99.5, 99.8, 99.9]
HALF = 15            # semiancho de la ventana (días)
MIN_YEARS = 15
DAYS_PER_YEAR = 300  # días con dato para contar un año


def normal(coef, doy):
    w = 2 * np.pi * doy / 365.25
    v = np.full_like(w, coef[0])
    for k in range(1, (len(coef) - 1) // 2 + 1):
        v += coef[2 * k - 1] * np.cos(k * w) + coef[2 * k] * np.sin(k * w)
    return v


def centers():
    """día del año (0 = 1 ene) de los 24 centros: días 1 y 16 de cada mes (año no bisiesto)"""
    out = []
    for m in range(1, 13):
        for d in (1, 16):
            out.append((dt.date(2001, m, d) - dt.date(2001, 1, 1)).days)
    return out


def station(doc, norm):
    start = np.datetime64(doc["start"])
    res = {}
    for var, key in (("tmax", "x"), ("tmin", "n")):
        arr = doc["data"].get(var)
        if not arr or key not in norm:
            continue
        vals = np.array([np.nan if v is None else v for v in arr], float)
        dates = start + np.arange(len(vals)).astype("timedelta64[D]")
        ok = ~np.isnan(vals)
        vals, dates = vals[ok], dates[ok]
        years = dates.astype("datetime64[Y]").astype(int) + 1970
        yrs, cnt = np.unique(years, return_counts=True)
        full = set(yrs[cnt >= DAYS_PER_YEAR].tolist())
        if len(full) < MIN_YEARS:
            continue
        sel = np.isin(years, list(full))
        vals, dates, years = vals[sel], dates[sel], years[sel]
        doy = (dates - dates.astype("datetime64[Y]")).astype(int).astype(float)
        anom = vals - normal(norm[key], doy)
        wins = []
        for c in centers():
            dd = np.abs(doy - c)
            dd = np.minimum(dd, 365 - dd)
            m = dd <= HALF
            a, v, y = anom[m], vals[m], years[m]
            q = np.percentile(a, LEVELS)
            ih, il = int(np.argmax(a)), int(np.argmin(a))
            wins.append({"q": [int(round(x * 10)) for x in q],
                         "hi": [int(round(a[ih] * 10)), round(float(v[ih]), 1), int(y[ih])],
                         "lo": [int(round(a[il] * 10)), round(float(v[il]), 1), int(y[il])]})
        res[key] = {"y": len(full), "y0": min(full), "w": wins}
    return res


def main():
    src = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    normals = json.loads((ROOT / "assets" / "normals.json").read_text())["stations"]
    index = [s for s in requests.get(BASE + "index.json", timeout=60).json()["stations"] if s.get("province") in PROVS]
    out = {}
    for i, s in enumerate(index):
        if s["id"] not in normals:
            continue
        if src and (src / f"{s['id']}.json").exists():
            doc = json.loads((src / f"{s['id']}.json").read_text())
        else:
            doc = requests.get(f"{BASE}stations/{s['id']}.json", timeout=120).json()
        r = station(doc, normals[s["id"]])
        if r:
            out[s["id"]] = r
        info = ", ".join("%s %d años" % (k, v["y"]) for k, v in r.items()) or "—"
        print(f"{i + 1}/{len(index)} {s['id']} {s['name']}: {info}", file=sys.stderr)
    doc = {"generated": dt.date.today().isoformat(), "levels": LEVELS, "half": HALF, "centers": centers(),
           "source": "AEMET (series de aemet-explorer); anomalías respecto a assets/normals.json", "stations": out}
    OUT.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")))
    print(f"{len(out)} estaciones; {OUT.stat().st_size // 1000} KB")


if __name__ == "__main__":
    main()
