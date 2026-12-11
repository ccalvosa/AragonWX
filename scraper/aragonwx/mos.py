"""
Modelo propio de mínimas para Aragón (proyecto «AROME-Aragón», solo en el modo de edición). Versión 2.

Idea: AROME acierta la situación general pero no el detalle del relieve aragonés (fondos de valle,
inversiones, laderas, zonas ventiladas): su relieve está suavizado a ~1-2 km. Cuánto se equivoca y
dónde depende del TIPO DE NOCHE: en calma y despejada los fondos de valle se enfrían mucho más que en
AROME (inversión); con viento la mezcla lo iguala; con nubes apenas hay enfriamiento. El modelo aprende
solo, cada día, comparando lo previsto con lo medido en las estaciones:

  1. Archivo, para cada día D, de la última pasada de AROME del día anterior (18Z de D-1; si no, 15Z o
     12Z): la mínima (0-24 h local) recortada al MDT de Aragón (arome/D.png, 0,01°) y la noche
     (arome/D_night.npz, 0,05°: viento a 10 m, nubes bajas, medias y altas y humedad a las 21, 00, 03
     y 06 h locales, en media).
  2. Observaciones de cada día (obs/D.json, todas las redes con control de calidad, también AEMET y las
     «extra»): history/ (días cerrados), daily.json de aemet-explorer (AEMET) y now.json (hoy).
  3. Campo de error de cada día pasado: observada − AROME explicada por el relieve (regresión con
     cresta: diferencia entre el MDT real y el relieve suavizado de AROME, posición topográfica a 1, 3 y
     10 km) más el resto repartido con una gaussiana de MOS_L km; en cada píxel de 250 m.
  4. Previsión para T (con lo que se sabe la víspera): AROME(T) + Σ wk·xk, con xk (ver FEATS):
     persistencia del error (de ayer, solo si la noche se parece a la de ayer; media de los días
     anteriores; menos si cambia la masa de aire) y términos físicos de la noche en cada punto:
     «radiativa» = (1 − nubes)·exp(−viento/3 m/s) por la posición topográfica (fondos de valle) y por
     la diferencia con el relieve de AROME, ventilación por relieve, nubosidad. Los pesos se aprenden
     cada día con todos los días anteriores verificados (mínimos cuadrados con cresta hacia PRIOR, en
     variables tipificadas, con más peso los días recientes).
  5. Tipo de noche (regional): radiativa (inversión probable), ventosa (y su componente), nubosa,
     nieblas o estratos, mixta. Verificación de cada día por redes, por tipo de noche y en fondos de
     valle, frente a AROME.

Almacén (rama «mos»): arome/, obs/, fc/D.png (la nuestra) y fc/D_arome.png (AROME a 250 m),
summary.json (verificación, pesos, tipos de noche).
"""
import argparse
import json
import math
import re
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np

from .common import dump_json, log

TZ = ZoneInfo("Europe/Madrid")
ROOT = Path(__file__).resolve().parents[2]
VERSION = 2
MOS_L, MOS_G0 = 12.0, 0.3          # km de la gaussiana del resto; peso «sin estaciones» (vuelve a la tendencia)
RIDGE = 0.5                        # cresta de la regresión del error con el relieve (por estación)
BAD = 5.0                          # °C de más sobre la tendencia del día: estación descartada ese día
INV_BOX = (40.8, 42.3, -1.9, 0.6)  # depresión del Ebro (S, N, W, E) para la inversión
INV_ZMAX = 1000
AR_BOX = (40.0, 42.9, -2.0, 0.8)   # Aragón (aprox.) para el tipo de noche
KEEP_FC = 90
NIGHT_H = (21, 24, 27, 30)         # horas locales desde las 0 h de la víspera: 21, 00, 03, 06
NIGHT_K = 5                        # bloques de 5×5 (0,05°)
DECAY = 0.97                       # peso de un día de hace k días: DECAY**k
import os
# cuánto pesa el PRIOR (estaciones·día equivalentes, en tipificadas): poco en la persistencia (se aprende
# enseguida) y mucho en los términos de la noche (necesitan muchos días y noches distintas para moverse)
PK_PERS = float(os.environ.get("MOS_PK_PERS", 6000))
PK_PHYS = float(os.environ.get("MOS_PK_PHYS", 20000))
# redes que no entran en el aprendizaje ni en la verificación (se guardan en obs/ para más adelante):
# Ecowitt, hasta revisar la calidad de sus mínimas
EXCLUDE_NETS = {"ECOWITT"}
AEMET_DAILY = "https://raw.githubusercontent.com/ccalvosa/aemet-explorer/obs/daily.json"
# variables del modelo: (nombre, peso de partida en °C por unidad tipificada… se da en unidades propias)
FEATS = [("patrón del error de ayer (noche parecida)", 0.6),
         ("patrón del error de ayer (noche distinta)", 0.2),
         ("error medio de ayer", 0.3),
         ("patrón del error de los días anteriores", 0.25),
         ("patrón de ayer × cambio de masa de aire", -0.3),
         ("noche radiativa (calma y despejada)", 0.0),
         ("radiativa × hondonada a 1 km", 0.0),
         ("radiativa × hondonada a 3 km", 0.0),
         ("radiativa × hondonada a 10 km", 0.0),
         ("radiativa × relieve real − relieve de AROME", 0.0),
         ("viento × relieve real − relieve de AROME", 0.0),
         ("viento × posición a 3 km", 0.0),
         ("nubosidad", 0.0),
         ("patrón de ayer × inversión observada ayer", 0.1)]
NW = len(FEATS)
PERS = {0, 1, 2, 3, 4}   # persistencia; el resto, términos de la noche
PRIOR = np.array([w for _, w in FEATS])


# ------------------------------------------------------------------ rejilla
def dem():
    from PIL import Image
    m = json.loads((ROOT / "assets" / "dem.json").read_text())
    a = np.asarray(Image.open(ROOT / "assets" / "dem.png").convert("RGB")).astype(np.int32)
    z = (a[..., 0] * 256 + a[..., 1] - m.get("offset", 500)).astype(np.float32)
    return m, z


def box_mean(z, ry, rx):
    """Media en una ventana (2ry+1)×(2rx+1) con tabla de sumas (bordes recortados)."""
    H, W = z.shape
    S = np.zeros((H + 1, W + 1))
    S[1:, 1:] = np.cumsum(np.cumsum(z, 0), 1)
    r = np.arange(H)[:, None]
    c = np.arange(W)[None, :]
    r0, r1 = np.clip(r - ry, 0, H), np.clip(r + ry + 1, 0, H)
    c0, c1 = np.clip(c - rx, 0, W), np.clip(c + rx + 1, 0, W)
    s = S[r1, c1] - S[r0, c1] - S[r1, c0] + S[r0, c0]
    return (s / ((r1 - r0) * (c1 - c0))).astype(np.float32)


class Grid:
    """MDT de Aragón y los predictores del relieve en cada píxel."""

    def __init__(self):
        self.meta, self.z = dem()
        S, W, N, E = self.meta["bbox"]
        self.S, self.W, self.N, self.E, self.step = S, W, N, E, self.meta["step"]
        self.H, self.Wd = self.z.shape
        kx = 111.32 * math.cos(math.radians((S + N) / 2)) * self.step
        ky = 110.57 * self.step
        rr = lambda km: (max(1, round(km / ky)), max(1, round(km / kx)))
        self.zs = box_mean(self.z, *rr(1.25))   # relieve «de AROME» (suavizado)
        self.m1, self.m3, self.m10 = (box_mean(self.z, *rr(k)) for k in (1, 3, 10))
        self.lat = N - (np.arange(self.H) + 0.5) * self.step
        self.lon = W + (np.arange(self.Wd) + 0.5) * self.step

    def inside(self, lat, lon):
        return self.S < lat < self.N and self.W < lon < self.E

    def rc(self, lat, lon):
        r = np.clip(((self.N - np.asarray(lat)) / self.step).astype(int), 0, self.H - 1)
        c = np.clip(((np.asarray(lon) - self.W) / self.step).astype(int), 0, self.Wd - 1)
        return r, c

    def terrain_px(self):
        """[dz, t1, t3, t10] (km) en todos los píxeles (H×W×4)."""
        z = self.z
        return np.stack([(z - self.zs), (z - self.m1), (z - self.m3), (z - self.m10)], -1) * 0.001

    def terrain_at(self, lat, lon, alt):
        """En estaciones: con su altitud real si la hay."""
        r, c = self.rc(lat, lon)
        alt = np.asarray(alt, dtype=float)
        z = np.where(np.isfinite(alt) & (alt > -100), alt, self.z[r, c])
        return np.stack([z - self.zs[r, c], z - self.m1[r, c], z - self.m3[r, c], z - self.m10[r, c]], -1) * 0.001


def sample(arr, geo, lat, lon):
    """Bilineal de una rejilla (N0, W0, paso) en puntos."""
    N0, W0, st = geo
    fy, fx = (N0 - np.asarray(lat)) / st, (np.asarray(lon) - W0) / st
    j = np.clip(np.floor(fy).astype(int), 0, arr.shape[0] - 2)
    i = np.clip(np.floor(fx).astype(int), 0, arr.shape[1] - 2)
    ty, tx = np.clip(fy - j, 0, 1), np.clip(fx - i, 0, 1)
    a, b, c, d = arr[j, i], arr[j, i + 1], arr[j + 1, i], arr[j + 1, i + 1]
    return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty


def sample_px(arr, geo, G):
    """Una rejilla en todos los píxeles del MDT (fila a fila para no gastar memoria)."""
    out = np.empty((G.H, G.Wd), np.float32)
    for r in range(G.H):
        out[r] = sample(arr, geo, np.full(G.Wd, G.lat[r]), G.lon)
    return out


# ------------------------------------------------------------------ AROME
def arome_grid(G):
    """AROME nativo (0,01°) en el recorte de arome.py que cubre el MDT: (recorte, (N0, W0, paso))."""
    from . import arome as A
    r0, r1 = round((A.N - G.N) / A.STEP) - 1, round((A.N - G.S) / A.STEP) + 2
    c0, c1 = round((G.W - A.W) / A.STEP) - 1, round((G.E - A.W) / A.STEP) + 2
    return (slice(r0, r1), slice(c0, c1)), (A.N - r0 * A.STEP, A.W + c0 * A.STEP, A.STEP)


def runs_available():
    from . import arome as A
    r = A.http.get(A.BUCKET + "/", params={"list-type": "2", "prefix": "pnt/", "delimiter": "/"}, timeout=30)
    r.raise_for_status()
    return set(re.findall(r"<Prefix>pnt/([^/<]+)/</Prefix>", r.text))


def _byh(run, pk):
    from . import arome as A
    out = {}
    for k, (sz, _) in A.list_keys(f"pnt/{run}/arome/001/{pk}/").items():
        m = re.search(r"__(\d+)H__", k)
        if m:
            out[int(m.group(1))] = (f"{A.BUCKET}/{k}", sz)
    return out


def pick_run(day, runs):
    """Última pasada del día anterior (18Z, 15Z o 12Z) con todas las horas del día y de la noche:
    (pasada, {pk: {hora: (url, tamaño)}}, horas del día, horas de la noche) o None."""
    prev = day - timedelta(days=1)
    for hh in (18, 15, 12):
        run = f"{prev.isoformat()}T{hh:02d}:00:00Z"
        if run not in runs:
            continue
        byh = {"SP1": _byh(run, "SP1")}
        r0 = datetime(prev.year, prev.month, prev.day, hh, tzinfo=timezone.utc)
        loc0 = datetime(day.year, day.month, day.day, tzinfo=TZ)
        lp = datetime(prev.year, prev.month, prev.day, tzinfo=TZ)
        hours = [round((loc0 + timedelta(hours=k) - r0).total_seconds() / 3600) for k in range(25)]
        night = [round((lp + timedelta(hours=k) - r0).total_seconds() / 3600) for k in NIGHT_H]
        night = [h for h in night if h >= 0]
        if all(h in byh["SP1"] for h in hours):
            byh["SP2"] = _byh(run, "SP2")
            return run, byh, hours, night
    return None


def _fetch(url, size, keys, sub):
    """{clave GRIB: campo recortado} de un fichero, bajando solo esos mensajes."""
    from . import arome as A
    out = {}
    for off, length, key in A.message_table(url, size):
        if key in keys and key not in out:
            r = A.http.get(url, headers={"Range": f"bytes={off}-{off + length - 1}"}, timeout=120)
            r.raise_for_status()
            out[key] = A.decode(r.content)[sub]
    return out


def arome_tn(G, picked):
    """Mínima del día local (de 0 a 24 h) con la pasada elegida: (campo 0,01°, geo)."""
    run, byh, hours, _ = picked
    sub, geo = arome_grid(G)
    tn = None
    for h in hours:
        f = _fetch(*byh["SP1"][h], {(0, 0, 0)}, sub)
        if (0, 0, 0) in f:
            t = f[(0, 0, 0)] - 273.15
            tn = t if tn is None else np.fmin(tn, t)
    return tn, geo


def block(a, k=NIGHT_K):
    H, W = (a.shape[0] // k) * k, (a.shape[1] // k) * k
    return np.nanmean(a[:H, :W].reshape(H // k, k, W // k, k), axis=(1, 3))


def arome_night(G, picked):
    """Media de la noche (21, 00, 03, 06 h) a 0,05°: viento a 10 m (m/s, u, v), humedad (%), nubes bajas,
    medias y altas (%). Devuelve ({nombre: campo}, geo)."""
    run, byh, _, night = picked
    sub, (N0, W0, st) = arome_grid(G)
    acc = {}
    for h in night:
        f1 = _fetch(*byh["SP1"][h], {(0, 2, 2), (0, 2, 3), (0, 1, 1)}, sub) if h in byh["SP1"] else {}
        f2 = _fetch(*byh["SP2"][h], {(0, 6, 3), (0, 6, 4), (0, 6, 5)}, sub) if h in byh.get("SP2", {}) else {}
        vals = {}
        if (0, 2, 2) in f1 and (0, 2, 3) in f1:
            vals.update(u=f1[(0, 2, 2)], v=f1[(0, 2, 3)], ws=np.hypot(f1[(0, 2, 2)], f1[(0, 2, 3)]))
        if (0, 1, 1) in f1:
            vals["rh"] = f1[(0, 1, 1)]
        for k, n in (((0, 6, 3), "cl"), ((0, 6, 4), "cm"), ((0, 6, 5), "ch")):
            if k in f2:
                vals[n] = f2[k]
        for n, a in vals.items():
            acc.setdefault(n, []).append(a)
    out = {n: block(np.mean(v, 0)).astype(np.float32) for n, v in acc.items()}
    geo = (N0 - (NIGHT_K - 1) / 2 * st, W0 + (NIGHT_K - 1) / 2 * st, st * NIGHT_K)
    return out, geo


def enc_png(path, arr):
    from PIL import Image
    code = np.where(np.isfinite(arr), np.clip(np.round((arr + 40) * 2.5), 0, 254), 255).astype(np.uint8)
    Image.fromarray(code, mode="L").save(path, optimize=True)


def dec_png(path):
    from PIL import Image
    c = np.asarray(Image.open(path)).astype(np.float32)
    return np.where(c == 255, np.nan, c / 2.5 - 40)


class Night:
    """Rasgos de la noche de AROME para un día (0,05°) y derivados en cualquier punto."""

    def __init__(self, path):
        z = np.load(path)
        self.geo = tuple(z["geo"])
        self.f = {k: z[k].astype(np.float32) for k in z.files if k != "geo"}

    def at(self, lat, lon):
        return {k: sample(v, self.geo, lat, lon) for k, v in self.f.items()}

    def px(self, G):
        return {k: sample_px(v, self.geo, G) for k, v in self.f.items()}

    @staticmethod
    def derive(d):
        """rad (0-1: noche radiativa), wind (0-1), cloud (0-1) desde viento y nubes."""
        ws = d.get("ws")
        cloud = np.maximum(np.maximum(np.asarray(d.get("cl", 0.0)) * 1.0, np.asarray(d.get("cm", 0.0)) * 0.8),
                           np.asarray(d.get("ch", 0.0)) * 0.4) / 100
        cloud = np.clip(cloud, 0, 1)
        calm = np.exp(-np.asarray(ws) / 3) if ws is not None else 0.5
        return (1 - cloud) * calm, 1 - calm, cloud

    def regime(self):
        """Tipo de noche en Aragón: (clave, texto, rasgos medios)."""
        S, N, W, E = AR_BOX
        N0, W0, st = self.geo
        rows = [j for j in range(next(iter(self.f.values())).shape[0]) if S <= N0 - j * st <= N]
        cols = [i for i in range(next(iter(self.f.values())).shape[1]) if W <= W0 + i * st <= E]
        m = {k: float(np.nanmean(v[np.ix_(rows, cols)])) for k, v in self.f.items()}
        u, v = m.get("u", 0), m.get("v", 0)
        ws = float(np.nanmedian(self.f["ws"][np.ix_(rows, cols)])) if "ws" in self.f else 0
        d = (math.degrees(math.atan2(-u, -v)) + 360) % 360   # de dónde viene
        sector = ["N", "NE", "E", "SE", "S", "SO", "O", "NO"][round(d / 45) % 8]
        name = {"NO": "cierzo (NO)", "SE": "bochorno (SE)"}.get(sector, sector)
        cloud = max(m.get("cl", 0), 0.8 * m.get("cm", 0), 0.4 * m.get("ch", 0))
        info = {"ws": round(ws, 1), "dir": round(d), "sector": sector, "cl": round(m.get("cl", 0)),
                "cm": round(m.get("cm", 0)), "ch": round(m.get("ch", 0)), "rh": round(m.get("rh", 0)), "cloud": round(cloud)}
        if m.get("cl", 0) >= 60 and m.get("rh", 0) >= 92:
            return "fog", "nieblas o estratos bajos", info
        if cloud >= 60:
            return "cloud", "nubosa", info
        if ws >= 4:
            return "wind", f"ventosa ({name})", info
        if ws < 2.5 and cloud < 30:
            return "rad", "radiativa: calma y despejada (inversión probable)", info
        return "mixed", "mixta", info


# ------------------------------------------------------------------ observaciones
def station_meta(now_doc):
    """{id: (lat, lon, alt, src, q_tn)} de now.json y los ids que sobran por repetidos."""
    I = {c: i for i, c in enumerate(now_doc["cols"])}
    meta = {}
    for r in now_doc["rows"]:
        if r[I["lat"]] is None or r[I["lon"]] is None:
            continue
        q = r[I["q"]] or ""
        meta[r[I["id"]]] = (r[I["lat"]], r[I["lon"]], r[I["alt"]] if r[I["alt"]] is not None else None, r[I["src"]],
                            q[1] if len(q) > 1 else "")
    dups = {sid for g in (now_doc.get("dup") or []) for sid in g[1:]}
    return meta, dups


def obs_day(d, today, store, history_dir, now_doc, meta, dups, aemet):
    """{id: [mínima, lat, lon, alt, red]} del día d (con control de calidad), y se guarda en obs/d.json.
    Prioridad: histórico cerrado > AEMET (aemet-explorer, con ≥ 22 h) > lo guardado de now.json."""
    p = store / "obs" / f"{d.isoformat()}.json"
    old = json.loads(p.read_text()) if p.exists() else {}
    if old and d < today - timedelta(days=4):
        return old   # ya no cambia
    out = dict(old)
    if d == today and now_doc:
        I = {c: i for i, c in enumerate(now_doc["cols"])}
        for r in now_doc["rows"]:
            sid = r[I["id"]]
            if r[I["st"]] == "ok" and r[I["tn"]] is not None and not r[I["gap"]] and sid in meta:
                out[sid] = [r[I["tn"]], *meta[sid][:4]]
            else:   # ahora oculta (control de calidad posterior, corte…): fuera, aunque se guardara antes
                out.pop(sid, None)
    if aemet and d.isoformat() in aemet["days"]:
        k = aemet["days"].index(d.isoformat())
        for sid, v in aemet["st"].items():
            tn, nh = (v.get("tn") or [None] * 99)[k], (v.get("nh") or [0] * 99)[k]
            if tn is not None and (nh or 0) >= 22 and sid in meta:
                out[sid] = [tn, *meta[sid][:4]]
    hp = Path(history_dir) / f"{d.strftime('%Y-%m')}.json"
    if hp.exists() and d < today:
        h = json.loads(hp.read_text())
        if d.isoformat() in h["days"]:
            k = h["days"].index(d.isoformat())
            # el histórico cerrado manda: lo que no está en él (oculto por el control de calidad al cerrar el
            # día) sale, salvo AEMET (su histórico es el de aemet-explorer)
            out = {s: v for s, v in out.items() if v[4] == "AEMET"
                   or ((h["data"].get(s) or {}).get("n") or [None] * 32)[k] is not None}
            for sid, v in h["data"].items():
                n = (v.get("n") or [None] * 32)[k] if isinstance(v, dict) else None
                if n is not None and sid in meta:
                    out[sid] = [n, *meta[sid][:4]]
    out = {s: v for s, v in out.items() if s not in dups and (meta.get(s) or (0,) * 5)[4] != "D"}
    if out:
        dump_json(p, out)
    return out


# ------------------------------------------------------------------ campos de error
def gauss_field(G, lat, lon, r, coarse=4):
    """Resto repartido con una gaussiana de MOS_L km (rejilla gruesa y bilineal)."""
    la = G.lat[::coarse][:, None]
    lo = G.lon[::coarse][None, :]
    kx = 111.32 * math.cos(math.radians(41.4))
    num = np.zeros((la.shape[0], lo.shape[1]), np.float64)
    den = np.full_like(num, MOS_G0)
    for a, b, v in zip(lat, lon, r):
        w = np.exp(-(((la - a) * 110.57) ** 2 + ((lo - b) * kx) ** 2) / (2 * MOS_L ** 2))
        num += w * v
        den += w
    f = (num / den).astype(np.float32)
    yi = np.minimum(np.arange(G.H) / coarse, f.shape[0] - 1.001)
    xi = np.minimum(np.arange(G.Wd) / coarse, f.shape[1] - 1.001)
    j, i = yi.astype(int), xi.astype(int)
    ty, tx = (yi - j)[:, None], (xi - i)[None, :]
    j1, i1 = np.minimum(j + 1, f.shape[0] - 1), np.minimum(i + 1, f.shape[1] - 1)
    return ((f[j][:, i] * (1 - tx) + f[j][:, i1] * tx) * (1 - ty) + (f[j1][:, i] * (1 - tx) + f[j1][:, i1] * tx) * ty)


def gauss_at(lat, lon, r, plat, plon):
    kx = 111.32 * math.cos(math.radians(41.4))
    d2 = ((np.asarray(plat)[:, None] - np.asarray(lat)[None, :]) * 110.57) ** 2 + \
         ((np.asarray(plon)[:, None] - np.asarray(lon)[None, :]) * kx) ** 2
    w = np.exp(-d2 / (2 * MOS_L ** 2))
    return (w @ np.asarray(r)) / (w.sum(1) + MOS_G0)


def arrays(obs, G, ids=None):
    ids = [s for s in (ids or obs) if s in obs and G.inside(obs[s][1], obs[s][2])]
    lat = np.array([obs[s][1] for s in ids], dtype=float)
    lon = np.array([obs[s][2] for s in ids], dtype=float)
    alt = np.array([obs[s][3] if obs[s][3] is not None else np.nan for s in ids], dtype=float)
    t = np.array([obs[s][0] for s in ids], dtype=float)
    return ids, lat, lon, alt, t


class ErrField:
    """Error de AROME de un día: tendencia con el relieve + resto gaussiano."""

    def __init__(self, G, obs, A, geo):
        ids, lat, lon, alt, t = arrays(obs, G)
        e = t - sample(A, geo, lat, lon)
        F = G.terrain_at(lat, lon, alt)
        good = np.isfinite(e) & (np.abs(e) < 15)
        beta = np.zeros(5)
        for _ in range(2):   # regresión y fuera las que se salen
            X = np.c_[np.ones(good.sum()), F[good]]
            beta = np.linalg.solve(X.T @ X + RIDGE * np.diag([0, 1, 1, 1, 1]) * good.sum() * 0.01, X.T @ e[good])
            res = e - np.c_[np.ones(len(e)), F] @ beta
            mad = np.median(np.abs(res[good])) * 1.4826 + 0.3
            good = good & np.isfinite(res) & (np.abs(res) < max(BAD, 3.5 * mad))
        self.beta, self.n = beta, int(good.sum())
        self.mean = float(np.mean(e[good]))
        self.lat, self.lon, self.res = lat[good], lon[good], res[good]
        self.ids = {s for s, g in zip(ids, good) if g}

    def at(self, G, lat, lon, alt):
        F = G.terrain_at(lat, lon, alt)
        return np.c_[np.ones(len(F)), F] @ self.beta + gauss_at(self.lat, self.lon, self.res, lat, lon)

    def field(self, G, TP):
        return (TP @ self.beta[1:] + self.beta[0]).astype(np.float32) + gauss_field(G, self.lat, self.lon, self.res)


def slope(alt, t, lat, lon):
    """Pendiente de la mínima con la altitud en la depresión del Ebro (°C/km; > 0: inversión)."""
    S, N, W, E = INV_BOX
    k = (lat > S) & (lat < N) & (lon > W) & (lon < E) & np.isfinite(alt) & (alt < INV_ZMAX) & np.isfinite(t)
    if k.sum() < 15:
        return None
    return round(float(np.polyfit(alt[k] * 0.001, t[k], 1)[0]), 1)


# ------------------------------------------------------------------ el modelo
def features(P1, m1, Pb, mb, chg, sim, rad, wind, cloud, terr, inv):
    """Las NW columnas (vectores o campos con la misma forma). terr = [dz, t1, t3, t10] (km)."""
    dz, t1, t3, t10 = terr
    invn = 0.0 if inv is None else min(1.0, max(0.0, inv / 10))
    p1 = P1 - m1
    one = np.ones_like(p1)
    return [p1 * sim, p1 * (1 - sim), m1 * one, Pb - mb, p1 * chg,
            rad, rad * t1, rad * t3, rad * t10, rad * dz, wind * dz, wind * t3, cloud, p1 * invn]


def learn(rows):
    """Pesos (mínimos cuadrados ponderados con cresta hacia PRIOR, en variables tipificadas).
    rows: [(X n×NW, y n, peso del día)]."""
    if not rows:
        return PRIOR.copy()
    X = np.vstack([r[0] for r in rows])
    y = np.concatenate([r[1] for r in rows])
    w = np.concatenate([np.full(len(r[1]), r[2]) for r in rows])
    s = X.std(0) + 1e-6
    Xs = X / s
    K = np.array([PK_PERS if i in PERS else PK_PHYS for i in range(NW)])
    A = (Xs * w[:, None]).T @ Xs + np.diag(K)
    b = (Xs * w[:, None]).T @ y + K * PRIOR * s
    return np.linalg.solve(A, b) / s


def stats(err):
    err = np.asarray(err, dtype=float)
    err = err[np.isfinite(err)]
    if not len(err):
        return None
    return {"bias": round(float(err.mean()), 2), "mae": round(float(np.abs(err).mean()), 2),
            "rmse": round(float(np.sqrt((err ** 2).mean())), 2)}


def run(store, history_dir, now_doc, backfill=False, today=None):
    store = Path(store)
    for d in ("arome", "fc", "obs"):
        (store / d).mkdir(parents=True, exist_ok=True)
    today = today or datetime.now(TZ).date()
    G = Grid()
    sub, geo = arome_grid(G)
    meta_p = store / "arome" / "meta.json"
    ameta = json.loads(meta_p.read_text()) if meta_p.exists() else {}
    if ameta and not isinstance(next(iter(ameta.values())), dict):   # formato v1: {día: pasada}
        ameta = {d: {"tn": r} for d, r in ameta.items()}
    # 1) archivo de AROME (mínima y noche)
    try:
        runs = runs_available()
    except Exception as e:   # noqa: BLE001
        runs = set()
        log(f"  MOS: sin lista de pasadas ({e})")
    if runs:
        first = min(datetime.strptime(r[:10], "%Y-%m-%d").date() for r in runs) + timedelta(days=1)
        d = first if backfill else today - timedelta(days=1)
        while d <= today + timedelta(days=1):
            pt, pn = store / "arome" / f"{d}.png", store / "arome" / f"{d}_night.npz"
            m = ameta.get(d.isoformat(), {})
            done = pt.exists() and pn.exists()
            if not (done and d < today):
                picked = pick_run(d, runs)
                if picked and (not done or m.get("tn") != picked[0] or m.get("night") != picked[0]):
                    if not pt.exists() or m.get("tn") != picked[0]:
                        tn, _ = arome_tn(G, picked)
                        if tn is not None:
                            enc_png(pt, tn)
                            m["tn"] = picked[0]
                    if not pn.exists() or m.get("night") != picked[0]:
                        f, g2 = arome_night(G, picked)
                        if f:
                            np.savez_compressed(pn, geo=np.array(g2), **{k: v.astype(np.float16) for k, v in f.items()})
                            m["night"] = picked[0]
                    ameta[d.isoformat()] = m
                    dump_json(meta_p, ameta)
                    log(f"  MOS: AROME {d} (pasada {picked[0]})")
            d += timedelta(days=1)
    have = sorted(date.fromisoformat(p.stem) for p in (store / "arome").glob("????-??-??.png"))
    if not have:
        return None
    AR = {d: dec_png(store / "arome" / f"{d}.png") for d in have}
    NI = {d: Night(store / "arome" / f"{d}_night.npz") for d in have if (store / "arome" / f"{d}_night.npz").exists()}
    # 2) observaciones
    meta, dups = station_meta(now_doc)
    aemet = None
    try:
        from . import arome as A
        aemet = A.http.get(AEMET_DAILY, timeout=60).json()
    except Exception as e:   # noqa: BLE001
        log(f"  MOS: sin AEMET de aemet-explorer ({e})")
    days = [d for d in have if d <= today]
    # para aprender y verificar: sin redes excluidas, sin deficientes en la mínima (marca actual) ni repetidas
    usable = lambda o: {s: v for s, v in o.items() if v[4] not in EXCLUDE_NETS and s not in dups
                        and (meta.get(s) or (0,) * 5)[4] != "D"}
    OB = {d: usable(obs_day(d, today, store, history_dir, now_doc, meta, dups, aemet)) for d in days}
    EF = {}
    for d in days:
        if len(OB[d]) >= 50:
            try:
                EF[d] = ErrField(G, OB[d], AR[d], geo)
            except Exception as e:   # noqa: BLE001
                log(f"  MOS: error del {d}: {e}")
    INV = {}
    for d in days:
        ids, lat, lon, alt, t = arrays(OB[d], G)
        INV[d] = slope(alt, t, lat, lon) if ids else None
    REG = {d: NI[d].regime() for d in NI}

    def inputs(T, lat, lon, alt, terr_cols, P1f, Pbf, aT, aP, nT, nP):
        """Columnas del modelo para T (puntos o campos)."""
        f1 = EF[T - timedelta(days=1)]
        older = [EF[T - timedelta(days=k)] for k in range(2, 8) if T - timedelta(days=k) in EF] or [f1]
        mb = float(np.mean([f.mean for f in older]))
        chg = np.minimum(1, np.abs(aT - aP) / 4)
        rad, wind, cloud = Night.derive(nT) if nT else (0.0 * aT, 0.0 * aT, 0.0 * aT)
        radP = Night.derive(nP)[0] if nP else rad
        sim = 1 - np.minimum(1, np.abs(rad - radP) / 0.4)
        return features(P1f, f1.mean, Pbf, mb, chg, sim, rad, wind, cloud, terr_cols, INV.get(T - timedelta(days=1)))

    def station_X(T, ids):
        o = OB[T] if T in OB and all(s in OB[T] for s in ids) else None
        src = o or {**OB.get(T - timedelta(days=1), {})}
        lat = np.array([src[s][1] for s in ids]); lon = np.array([src[s][2] for s in ids])
        alt = np.array([src[s][3] if src[s][3] is not None else np.nan for s in ids], dtype=float)
        f1 = EF[T - timedelta(days=1)]
        older = [EF[T - timedelta(days=k)] for k in range(2, 8) if T - timedelta(days=k) in EF] or [f1]
        P1 = f1.at(G, lat, lon, alt)
        Pb = np.mean([f.at(G, lat, lon, alt) for f in older], 0)
        aT, aP = sample(AR[T], geo, lat, lon), sample(AR[T - timedelta(days=1)], geo, lat, lon)
        nT = NI[T].at(lat, lon) if T in NI else None
        nP = NI[T - timedelta(days=1)].at(lat, lon) if T - timedelta(days=1) in NI else None
        terr = G.terrain_at(lat, lon, alt).T
        return np.stack(inputs(T, lat, lon, alt, terr, P1, Pb, aT, aP, nT, nP), 1), aT, alt, lat, lon

    # 3) verificación día a día (pesos aprendidos solo con días anteriores: previsión honesta)
    ver, train, WD = [], [], {}
    for T in days:
        if T - timedelta(days=1) not in EF or len(OB.get(T, {})) < 50 or T not in EF:
            continue
        ids = [s for s in OB[T] if s in EF[T].ids]   # mismas estaciones de calidad que el error del día
        X, aT, alt, lat, lon = station_X(T, ids)
        obs = np.array([OB[T][s][0] for s in ids], dtype=float)
        w = learn([(x, y, DECAY ** (T - d).days) for d, x, y in train])
        WD[T] = w
        ours = aT + X @ w
        ea, eo = aT - obs, ours - obs
        good = np.isfinite(ea) & np.isfinite(eo)
        nets = {}
        for s, a, o, g in zip(ids, ea, eo, good):
            if g:
                nets.setdefault(OB[T][s][4], ([], []))
                nets[OB[T][s][4]][0].append(a)
                nets[OB[T][s][4]][1].append(o)
        terr = G.terrain_at(lat, lon, alt)
        valley = terr[:, 2] < -0.03   # 30 m por debajo de la media en 3 km: fondo de valle
        reg = REG.get(T)
        ver.append({"day": T.isoformat(), "provisional": T >= today, "n": int(good.sum()),
                    "arome": stats(ea[good]), "ours": stats(eo[good]),
                    "valley": {"n": int((good & valley).sum()), "arome": stats(ea[good & valley]), "ours": stats(eo[good & valley])},
                    "nets": {k: {"n": len(v[0]), "arome": stats(v[0]), "ours": stats(v[1])} for k, v in sorted(nets.items())},
                    "night": {"type": reg[0], "text": reg[1], **reg[2]} if reg else None,
                    "inv_obs": INV.get(T), "inv_prev": INV.get(T - timedelta(days=1)),
                    "inv_arome": slope(alt, aT, lat, lon), "inv_ours": slope(alt, ours, lat, lon)})
        if T < today:
            train.append((T, X[good], (obs - aT)[good]))
    wlast = learn([(x, y, DECAY ** (today - d).days) for d, x, y in train])
    # 4) previsión (campo a 250 m) para hoy y mañana
    TP = G.terrain_px()
    terr_px = [TP[..., k] for k in range(4)]
    fc_days, fc_info = [], {}
    # y los días pasados verificados que aún no tienen mapa (con los pesos que había ese día: lo que se
    # habría previsto entonces), para revisar el error en el mapa
    past = [T for T in sorted(WD) if T < today and not (store / "fc" / f"{T}.png").exists()]
    for T in past + [today, today + timedelta(days=1)]:
        if T not in AR or T - timedelta(days=1) not in EF or T - timedelta(days=1) not in AR:
            continue
        w_T = WD[T] if T < today else wlast
        f1 = EF[T - timedelta(days=1)]
        older = [EF[T - timedelta(days=k)] for k in range(2, 8) if T - timedelta(days=k) in EF] or [f1]
        P1 = f1.field(G, TP)
        Pb = np.mean([f.field(G, TP) for f in older], 0)
        aT, aP = sample_px(AR[T], geo, G), sample_px(AR[T - timedelta(days=1)], geo, G)
        nT = NI[T].px(G) if T in NI else None
        nP = NI[T - timedelta(days=1)].px(G) if T - timedelta(days=1) in NI else None
        F = inputs(T, None, None, None, terr_px, P1, Pb, aT, aP, nT, nP)
        ours = aT + sum(wi * f for wi, f in zip(w_T, F))
        enc_png(store / "fc" / f"{T}.png", ours)
        enc_png(store / "fc" / f"{T}_arome.png", aT - 6.5 * (G.z - G.zs) * 0.001)   # AROME a 250 m (−6,5 °C/km)
        fc_days.append(T.isoformat())
        if T < today:
            log(f"  MOS: mapa del {T} (día pasado, con los pesos de entonces)")
            del P1, Pb, aT, aP, nT, nP, F, ours
            continue
        reg = REG.get(T)
        fc_info[T.isoformat()] = {"night": {"type": reg[0], "text": reg[1], **reg[2]} if reg else None,
                                  "inv_prev": INV.get(T - timedelta(days=1)), "run": ameta.get(T.isoformat(), {}).get("tn")}
        log(f"  MOS: previsión de mínimas para el {T}: noche {reg[1] if reg else '?'}")
        del P1, Pb, aT, aP, nT, nP, F, ours
    for p in (store / "fc").glob("*.png"):
        if date.fromisoformat(p.stem[:10]) < today - timedelta(days=KEEP_FC):
            p.unlink()
    fcs = sorted({p.stem[:10] for p in (store / "fc").glob("*.png")})
    summary = {"version": VERSION, "generated": int(datetime.now(timezone.utc).timestamp()), "today": today.isoformat(),
               "grid": {"bbox": [G.S, G.W, G.N, G.E], "step": G.step, "w": G.Wd, "h": G.H, "enc": "t40x2.5"},
               "fc": fcs, "fc_info": fc_info, "arome_runs": ameta,
               "weights": [round(float(x), 3) for x in wlast], "weights_names": [n for n, _ in FEATS],
               "train_days": len(train), "inv_obs": {d.isoformat(): v for d, v in INV.items()},
               "nights": {d.isoformat(): {"type": r[0], "text": r[1], **r[2]} for d, r in REG.items()},
               "obs_n": {d.isoformat(): len(v) for d, v in OB.items()},
               "verif": ver}
    dump_json(store / "summary.json", summary)
    return summary


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--store", type=Path, required=True)
    ap.add_argument("--history", type=Path, default=ROOT / "history")
    ap.add_argument("--now", type=Path, required=True)
    ap.add_argument("--backfill", action="store_true")
    a = ap.parse_args()
    s = run(a.store, a.history, json.loads(a.now.read_text()), backfill=a.backfill)
    if s:
        for v in s["verif"]:
            nt = (v.get("night") or {}).get("text", "?")
            log(f"  {v['day']}{' (prov.)' if v['provisional'] else ''}: n={v['n']} AROME {v['arome']['mae']} "
                f"nuestro {v['ours']['mae']} · noche {nt} · inversión obs {v['inv_obs']}")
        log("  pesos: " + ", ".join(f"{n} {w:+.2f}" for n, w in zip(s["weights_names"], s["weights"])))


if __name__ == "__main__":
    main()
