#!/usr/bin/env python3
"""
Estaciones SIAR de Aragón: da de alta en config/stations.csv todas las activas
(id SIAR_<código>, p. ej. SIAR_Z11) con coordenadas y altitud de la API, y quita las
filas SIAR antiguas. Conserva la calidad manual (q_*) de las que ya estaban.
Con --since rellena además el histórico con los datos diarios oficiales.

    cd scraper && SIAR_TOKEN=... python ../scripts/siar_stations.py [--since 2024-01] [--no-list]

Con el cupo de 10 000 registros al día el relleno va por tandas (--max-records) y se
retoma donde lo dejó. Ojo: comparte cupo con la web, mejor dejar margen.
"""

import argparse
import csv
import math
import sys
import time
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scraper"))
from aragonwx.build import patch_history  # noqa: E402
from aragonwx.common import load_json, log, read_csv, session  # noqa: E402
from aragonwx.sources import siar  # noqa: E402

PROV = {"HU": "Huesca", "TE": "Teruel", "Z": "Zaragoza"}
LINK = "https://servicio.mapa.gob.es/siarweb/consultaDatos/inicio"


def dms(s):
    """'015512000W' -> -1.92 (GGMMSSsss + hemisferio)."""
    s = str(s).strip()
    d, hemi = s[:-1], s[-1].upper()
    v = int(d[:-7]) + int(d[-7:-5]) / 60 + int(d[-5:]) / 1000 / 3600
    return round(-v if hemi in "WS" else v, 5)


def utm_to_ll(x, y, zone=30):
    """UTM (GRS80, hemisferio norte) -> lat, lon. Solo para comprobar las coordenadas DMS."""
    a, f, k0 = 6378137.0, 1 / 298.257222101, 0.9996
    e2 = f * (2 - f)
    ep2 = e2 / (1 - e2)
    x -= 500000.0
    m = y / k0
    mu = m / (a * (1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256))
    e1 = (1 - math.sqrt(1 - e2)) / (1 + math.sqrt(1 - e2))
    p = (mu + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * math.sin(2 * mu) + (21 * e1 ** 2 / 16 - 55 * e1 ** 4 / 32) * math.sin(4 * mu)
         + (151 * e1 ** 3 / 96) * math.sin(6 * mu))
    n = a / math.sqrt(1 - e2 * math.sin(p) ** 2)
    t, c = math.tan(p) ** 2, ep2 * math.cos(p) ** 2
    r = a * (1 - e2) / (1 - e2 * math.sin(p) ** 2) ** 1.5
    d = x / (n * k0)
    lat = p - (n * math.tan(p) / r) * (d ** 2 / 2 - (5 + 3 * t + 10 * c - 4 * c ** 2 - 9 * ep2) * d ** 4 / 24
                                       + (61 + 90 * t + 298 * c + 45 * t ** 2 - 252 * ep2 - 3 * c ** 2) * d ** 6 / 720)
    lon = (d - (1 + 2 * t + c) * d ** 3 / 6 + (5 - 2 * c + 28 * t - 3 * c ** 2 + 8 * ep2 + 24 * t ** 2) * d ** 5 / 120) / math.cos(p)
    return math.degrees(lat), (zone - 1) * 6 - 180 + 3 + math.degrees(lon)


def stations(s):
    out = []
    for r in siar.get(s, "Info/ESTACIONES", {}):
        code = str(r.get("Codigo") or "")
        pre = code.rstrip("0123456789")
        if pre not in PROV or r.get("Fecha_Baja"):
            continue
        lat, lon = dms(r["Latitud"]), dms(r["Longitud"])
        if r.get("XUTM") and r.get("YUTM"):
            ulat, ulon = utm_to_ll(float(r["XUTM"]), float(r["YUTM"]), int(r.get("Huso") or 30))
            km = math.hypot((ulat - lat) * 111.2, (ulon - lon) * 111.2 * math.cos(math.radians(lat)))
            if km > 0.5:   # p. ej. HU04 y HU06 traen el hemisferio cambiado en los grados
                log(f"  {code}: grados y UTM difieren {km:.1f} km; se usan las UTM")
                lat, lon = round(ulat, 5), round(ulon, 5)
        out.append({"id": f"SIAR_{code}", "source": "SIAR", "name": r.get("Estacion") or code, "prov": PROV[pre],
                    "lat": f"{lat:.5f}", "lon": f"{lon:.5f}", "alt": r.get("Altitud") or "", "link": LINK,
                    "model": "", "notes": "", "q_tmax": "", "q_tmin": "", "q_prec": "", "q_wind": "",
                    "tz_shift": "", "kind": "", "active": "1"})
    return sorted(out, key=lambda x: x["id"])


def update_csv(new):
    path = ROOT / "config" / "stations.csv"
    rows = read_csv(path)
    cols = list(rows[0].keys())
    old = {r["id"]: r for r in rows if r["source"] == "SIAR"}
    for n in new:
        o = old.get(n["id"])
        if o:
            for k in ("q_tmax", "q_tmin", "q_prec", "q_wind", "notes", "active"):
                n[k] = o.get(k, n[k])
    keep = [r for r in rows if r["source"] != "SIAR"]
    gone = sorted(set(old) - {n["id"] for n in new})
    with open(path, "w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=cols, lineterminator="\n")
        w.writeheader()
        w.writerows(keep + [{c: n.get(c, "") for c in cols} for n in new])
    log(f"stations.csv: {len(new)} estaciones SIAR (antes {len(old)}; quitadas {', '.join(gone) or 'ninguna'})")


def backfill(s, since, ids, history_dir, max_records):
    """Diarios oficiales al histórico respetando el cupo: una petición por minuto de una
    estación y hasta 100 días. Se puede repetir: salta los tramos que ya están completos."""
    d0 = date(*map(int, since.split("-")), 1)
    end = date.today() - timedelta(days=1)
    periods = []                       # de lo más reciente a lo más antiguo
    while end >= d0:
        a = max(end - timedelta(days=99), d0)
        periods.append((a, end))
        end = a - timedelta(days=1)
    used = 0
    for a, b in periods:
        for sid in sorted(ids):
            days = [a + timedelta(days=k) for k in range((b - a).days + 1)]
            if all(_has(history_dir, sid, d) for d in days):
                continue
            if used + len(days) > max_records:
                log(f"parado por cupo ({used} registros); vuelve a lanzarlo otro día para seguir")
                return
            for k in range(4):   # la web comparte el cupo por minuto: si choca, se espera y se reintenta
                try:
                    rows = siar.get(s, "Datos/Diarios/ESTACION", {"Id": sid[5:], "FechaInicial": str(a), "FechaFinal": str(b)})
                    break
                except siar.QuotaError as e:
                    if k == 3 or "día" in str(e) or "diari" in str(e):
                        raise
                    time.sleep(65)
            used += len(days)
            patch = {}
            for r in rows:
                v = {"tx": siar._f(r.get("TempMax")), "tn": siar._f(r.get("TempMin")), "pr": siar._f(r.get("Precipitacion"))}
                g = siar._f(r.get("VelVientoMax"))
                v["gust"] = round(g * siar.WIND_FACTOR, 1) if g is not None else None
                patch.setdefault(str(r["Fecha"])[:10], {})[sid] = {k: x for k, x in v.items() if x is not None}
            patch_history(patch, history_dir, str(date.today()))
            _HIST.clear()
            log(f"  {sid} {a}…{b}: {len(rows)} días ({used} registros)")
            time.sleep(61)
    log(f"histórico completo ({used} registros)")


_HIST = {}


def _has(history_dir, sid, d):
    mon = f"{d.year}-{d.month:02d}"
    if mon not in _HIST:
        _HIST[mon] = load_json(Path(history_dir) / f"{mon}.json") or {}
    row = (_HIST[mon].get("data") or {}).get(sid) or {}
    col = row.get("x") or []
    return d.day - 1 < len(col) and col[d.day - 1] is not None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--since", help="AAAA-MM: rellena el histórico desde ese mes")
    ap.add_argument("--history-dir", type=Path, default=ROOT / "history")
    ap.add_argument("--dry-run", action="store_true", help="solo lista las estaciones")
    ap.add_argument("--max-records", type=int, default=6000, help="registros como mucho en esta ejecución")
    ap.add_argument("--no-list", action="store_true", help="no toca stations.csv (solo histórico)")
    a = ap.parse_args()
    s = session()
    if a.no_list:
        ids = {r["id"] for r in read_csv(ROOT / "config" / "stations.csv") if r["source"] == "SIAR" and r["active"] == "1"}
    else:
        new = stations(s)
        for n in new:
            log(f"  {n['id']:10} {n['name']:28} {n['prov']:9} {n['lat']} {n['lon']} {n['alt']} m")
        if a.dry_run:
            return
        update_csv(new)
        ids = {n["id"] for n in new}
    if a.since:
        time.sleep(61)
        backfill(s, a.since, ids, a.history_dir, a.max_records)


if __name__ == "__main__":
    main()
