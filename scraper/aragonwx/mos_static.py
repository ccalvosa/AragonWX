"""
Predictores estáticos del proyecto AROME-Aragón en la rejilla del MDT (assets/mos_static.npz). Se calculan
una vez (en local: hacen falta rasterio y el ESA WorldCover) y se guardan en el repositorio.

  svf     factor de cielo visible (0-1): en un valle cerrado se ve menos cielo y se enfría menos por
          radiación… pero allí se acumula el aire frío que baja de las laderas (ver «pool» y «drain»)
  pool    profundidad (m) de la hondonada cerrada: cuánto hay que «llenar» el MDT para que el agua (y el
          aire frío) salga; dolinas, cubetas, poljes (Cañada de Calatayud, Gallocanta, la Hoya…)
  drain   log10 del área (km²) que drena hacia el píxel por la ladera (aire frío que baja de noche)
  urban, crop, water, tree, bare   fracción de cada uso del suelo (ESA WorldCover 2021, 10 m)
  wet     cercanía a agua (ríos, embalses, regadío): fracción de agua+regadío suavizada a 2 km
  fogclim frecuencia de niebla en el suelo de noviembre a febrero (satélite, ver mos_data) si se ha calculado

Uso: python -m aragonwx.mos_static [--fogclim AÑOS]
"""
import argparse
import heapq
import math
from pathlib import Path

import numpy as np

from .common import log
from .mos import Grid, box_mean, ROOT

OUT = ROOT / "assets" / "mos_static.npz"


def sky_view(G, ndir=16, rmax_km=3.0):
    z = G.z.astype(np.float32)
    H, W = z.shape
    dy = 110.57 * G.step * 1000
    dx = 111.32 * math.cos(math.radians((G.S + G.N) / 2)) * G.step * 1000
    acc = np.zeros_like(z)
    for k in range(ndir):
        a = 2 * math.pi * k / ndir
        vy, vx = -math.cos(a), math.sin(a)   # filas hacia el norte (arriba)
        hmax = np.zeros_like(z)
        step_m = min(dx, dy)
        n = int(rmax_km * 1000 / step_m)
        for i in range(1, n + 1):
            oy, ox = int(round(vy * i * step_m / dy)), int(round(vx * i * step_m / dx))
            d = math.hypot(oy * dy, ox * dx)
            if d == 0:
                continue
            sh = np.full_like(z, np.nan)
            ys0, ys1 = max(0, -oy), min(H, H - oy)
            xs0, xs1 = max(0, -ox), min(W, W - ox)
            sh[ys0:ys1, xs0:xs1] = z[ys0 + oy:ys1 + oy, xs0 + ox:xs1 + ox]
            ang = np.arctan(np.nan_to_num(sh - z, nan=-1e4) / d)
            hmax = np.maximum(hmax, ang)
        acc += np.sin(np.clip(hmax, 0, None))
    return (1 - acc / ndir).astype(np.float32)


def priority_flood(z, eps=0.0):
    """MDT «lleno» (sin hondonadas cerradas) por inundación desde el borde. Con eps > 0, las zonas llenas
    quedan con una pendiente mínima hacia la salida (para el drenaje)."""
    H, W = z.shape
    filled = z.astype(np.float64).copy()
    seen = np.zeros((H, W), bool)
    pq = []
    for r in range(H):
        for c in (0, W - 1):
            heapq.heappush(pq, (filled[r, c], r, c)); seen[r, c] = True
    for c in range(1, W - 1):
        for r in (0, H - 1):
            heapq.heappush(pq, (filled[r, c], r, c)); seen[r, c] = True
    nb = [(-1, -1), (-1, 0), (-1, 1), (0, -1), (0, 1), (1, -1), (1, 0), (1, 1)]
    while pq:
        h, r, c = heapq.heappop(pq)
        for dr, dc in nb:
            rr, cc = r + dr, c + dc
            if 0 <= rr < H and 0 <= cc < W and not seen[rr, cc]:
                seen[rr, cc] = True
                if filled[rr, cc] <= h:
                    filled[rr, cc] = h + eps
                heapq.heappush(pq, (filled[rr, cc], rr, cc))
    return filled


def flow_acc(filled, cell_km2):
    """Área drenada (km²) por D8 sobre el MDT lleno (las zonas llanas reparten hacia la menor cota del
    entorno con un pequeño gradiente artificial)."""
    H, W = filled.shape
    f = filled
    order = np.argsort(f, axis=None)[::-1]
    acc = np.full(H * W, cell_km2, np.float64)
    fr = f.ravel()
    offs = [(-1, -1), (-1, 0), (-1, 1), (0, -1), (0, 1), (1, -1), (1, 0), (1, 1)]
    dist = [math.sqrt(2), 1, math.sqrt(2), 1, 1, math.sqrt(2), 1, math.sqrt(2)]
    # vecino de mayor pendiente de cada píxel (vectorizado)
    best = np.full(H * W, -1, np.int64)
    bslope = np.zeros(H * W)
    idx = np.arange(H * W).reshape(H, W)
    for (dr, dc), dd in zip(offs, dist):
        src = idx[max(0, -dr):H - max(0, dr), max(0, -dc):W - max(0, dc)].ravel()
        dst = idx[max(0, dr):H - max(0, -dr), max(0, dc):W - max(0, -dc)].ravel()
        s = (fr[src] - fr[dst]) / dd
        upd = s > bslope[src]
        bslope[src[upd]] = s[upd]
        best[src[upd]] = dst[upd]
    for i in order:
        j = best[i]
        if j >= 0:
            acc[j] += acc[i]
    return acc.reshape(H, W)


def worldcover(G, sub=5):
    """Fracciones de uso del suelo en cada píxel del MDT (ESA WorldCover 2021 v200, 10 m)."""
    import rasterio
    from rasterio.windows import from_bounds
    tiles = [(39, -3), (39, 0), (42, -3), (42, 0)]
    classes = {"tree": [10], "shrub": [20, 30], "crop": [40], "urban": [50], "bare": [60, 70], "water": [80, 90]}
    fine_h, fine_w = G.H * sub, G.Wd * sub
    cls = np.zeros((fine_h, fine_w), np.uint8)
    for la0, lo0 in tiles:
        ns = f"N{la0:02d}"
        ew = f"W{-lo0:03d}" if lo0 < 0 else f"E{lo0:03d}"
        url = f"/vsicurl/https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/ESA_WorldCover_10m_2021_v200_{ns}{ew}_Map.tif"
        S, N = max(G.S, la0), min(G.N, la0 + 3)
        W, E = max(G.W, lo0), min(G.E, lo0 + 3)
        if S >= N or W >= E:
            continue
        r0, r1 = int(round((G.N - N) / G.step * sub)), int(round((G.N - S) / G.step * sub))
        c0, c1 = int(round((W - G.W) / G.step * sub)), int(round((E - G.W) / G.step * sub))
        log(f"  WorldCover {ns}{ew}: {r1 - r0}×{c1 - c0}")
        with rasterio.open(url) as ds:
            win = from_bounds(W, S, E, N, ds.transform)
            a = ds.read(1, window=win, out_shape=(r1 - r0, c1 - c0), resampling=rasterio.enums.Resampling.mode)
        cls[r0:r1, c0:c1] = a
    out = {}
    for name, cs in classes.items():
        m = np.isin(cls, cs).astype(np.float32)
        out[name] = m.reshape(G.H, sub, G.Wd, sub).mean((1, 3)).astype(np.float32)
    return out


def build(fogclim_years=0):
    G = Grid()
    res = {}
    log("  Factor de cielo visible…")
    res["svf"] = sky_view(G)
    log("  Hondonadas cerradas (inundación)…")
    filled = priority_flood(G.z)
    res["pool"] = (filled - G.z).astype(np.float32)
    log("  Drenaje del aire frío…")
    cell = 110.57 * G.step * 111.32 * math.cos(math.radians(41.4)) * G.step
    from scipy.ndimage import maximum_filter
    acc = flow_acc(priority_flood(G.z, eps=1e-3), cell)
    res["drain"] = np.log10(maximum_filter(acc, 3)).astype(np.float32)   # el fondo del valle, no solo el cauce
    log("  Usos del suelo (WorldCover)…")
    try:
        res.update(worldcover(G))
    except Exception as e:   # noqa: BLE001
        log(f"  WorldCover: {e}")
    if "water" in res:
        kx = 111.32 * math.cos(math.radians(41.4)) * G.step
        ry, rx = max(1, round(2 / (110.57 * G.step))), max(1, round(2 / kx))
        res["wet"] = box_mean(res["water"] + 0.0, ry, rx)
    if OUT.exists():   # se conserva la climatología de nieblas si ya estaba
        old = np.load(OUT)
        if "fogclim" in old.files:
            res["fogclim"] = old["fogclim"]
            res["fogclim_n"] = old["fogclim_n"]
    np.savez_compressed(OUT, **{k: v.astype(np.float16) for k, v in res.items()})
    log(f"  Guardado {OUT} ({OUT.stat().st_size // 1024} kB): {', '.join(res)}")


def fog_climatology(years, months=(11, 12, 1, 2), hours=None, workers=4):
    """Frecuencia de niebla en el suelo (madrugada) en esos meses de los últimos «years» inviernos."""
    from concurrent.futures import ThreadPoolExecutor
    from datetime import date, timedelta
    from . import mos_data as D
    G = Grid()
    today = date.today()
    days = []
    for y in range(today.year - years, today.year + 1):
        d = date(y, 1, 1)
        while d.year == y and d < today:
            if d.month in months:
                days.append(d)
            d += timedelta(days=1)
    acc = np.zeros(G.z.shape, np.float32)
    n = np.zeros(G.z.shape, np.float32)

    def one(d):
        try:
            return D.sat_fog_day(d, G, hours=hours or D.FOG_HOURS)
        except Exception as e:   # noqa: BLE001
            log(f"  {d}: {e}")
            return None
    done = 0
    with ThreadPoolExecutor(workers) as ex:
        for r in ex.map(one, days):
            done += 1
            if r is None:
                continue
            f = r[0]
            ok = np.isfinite(f)
            acc += np.where(ok, f, 0)
            n += ok
            if done % 50 == 0:
                log(f"  climatología: {done}/{len(days)} días")
    clim = np.where(n >= 20, acc / np.maximum(n, 1), np.nan).astype(np.float32)
    res = dict(np.load(OUT)) if OUT.exists() else {}
    res["fogclim"], res["fogclim_n"] = clim, n
    np.savez_compressed(OUT, **{k: np.asarray(v).astype(np.float16) for k, v in res.items()})
    log(f"  Climatología de nieblas: {len(days)} días, media {np.nanmean(clim):.3f}")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--fogclim", type=int, default=0, help="inviernos de satélite para la climatología de nieblas")
    ap.add_argument("--no-terrain", action="store_true")
    a = ap.parse_args()
    if not a.no_terrain:
        build()
    if a.fogclim:
        fog_climatology(a.fogclim)
