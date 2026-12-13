"""
Modelo propio de mínimas para Aragón (proyecto «AROME-Aragón», solo en el modo de edición). Versión 2.

Idea: AROME acierta la situación general pero no el detalle del relieve aragonés (fondos de valle,
inversiones, laderas, zonas ventiladas): su relieve está suavizado a ~1-2 km. Cuánto se equivoca y
dónde depende del TIPO DE NOCHE: en calma y despejada los fondos de valle se enfrían mucho más que en
AROME (inversión); con viento la mezcla lo iguala; con nubes apenas hay enfriamiento. El modelo aprende
solo, cada día, comparando lo previsto con lo medido en las estaciones:

  1. Archivo, para cada día D, de la última pasada de AROME del día anterior (15Z de D-1; si no,
     12Z: la de 18Z llega pasada la medianoche): la mínima (0-24 h local) recortada al MDT de Aragón (arome/D.png, 0,01°) y la noche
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
VERSION = 5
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
        sp = ROOT / "assets" / "mos_static.npz"
        self.st = {k: v.astype(np.float32) for k, v in np.load(sp).items()} if sp.exists() else {}
        self._mask = None

    def aragon(self):
        """Máscara de Aragón en la rejilla del MDT."""
        if self._mask is None:
            from PIL import Image, ImageDraw
            from .common import _aragon_polys
            im = Image.new("L", (self.Wd, self.H), 0)
            dr = ImageDraw.Draw(im)
            for ring in _aragon_polys():
                dr.polygon([((lo - self.W) / self.step, (self.N - la) / self.step) for lo, la in ring], fill=1)
            self._mask = np.asarray(im).astype(bool)
        return self._mask

    def static_at(self, lat, lon):
        r, c = self.rc(lat, lon)
        return {k: v[r, c] for k, v in self.st.items()}

    def inside(self, lat, lon):
        return self.S < lat < self.N and self.W < lon < self.E

    def rc(self, lat, lon):
        r = np.clip(((self.N - np.asarray(lat)) / self.step).astype(int), 0, self.H - 1)
        c = np.clip(((np.asarray(lon) - self.W) / self.step).astype(int), 0, self.Wd - 1)
        return r, c

    # Posición topográfica (sobre la media a 1, 3 y 10 km): la parte positiva se limita a lo que cubren las
    # estaciones (percentil 99: T_CAP m); una cumbre está hasta 1,3 km por encima de su entorno.
    # dz (relieve real − relieve de AROME) solo por debajo: el aire frío que se acumula en valles y hondonadas
    # que AROME no ve. Por encima (crestas y cumbres) vale el gradiente estándar, que ya lleva la base: una
    # recta aprendida con estaciones de valle, prolongada hacia arriba, calentaba las cumbres (+4,7 °C/km).
    def terrain_px(self):
        """[dz⁻, t1, t3, t10] (km) en todos los píxeles (H×W×4)."""
        z = self.z
        return np.stack([np.minimum(z - self.zs, 0), np.minimum(z - self.m1, T_CAP[0]), np.minimum(z - self.m3, T_CAP[1]),
                         np.minimum(z - self.m10, T_CAP[2])], -1) * 0.001

    def terrain_at(self, lat, lon, alt):
        """En estaciones: con su altitud real si la hay."""
        r, c = self.rc(lat, lon)
        alt = np.asarray(alt, dtype=float)
        z = np.where(np.isfinite(alt) & (alt > -100), alt, self.z[r, c])
        return np.stack([np.minimum(z - self.zs[r, c], 0), np.minimum(z - self.m1[r, c], T_CAP[0]),
                         np.minimum(z - self.m3[r, c], T_CAP[1]), np.minimum(z - self.m10[r, c], T_CAP[2])], -1) * 0.001

    def alt_at(self, lat, lon, alt):
        r, c = self.rc(lat, lon)
        alt = np.asarray(alt, dtype=float)
        return np.where(np.isfinite(alt) & (alt > -100), alt, self.z[r, c]), self.zs[r, c]


T_CAP = (140.0, 200.0, 250.0)
LAPSE = -0.0065   # °C/m: AROME llevado del relieve suavizado al real (base del modelo)


def aro_at(G, A, geo, lat, lon, alt):
    """AROME en estaciones llevado a su altitud real con el gradiente estándar."""
    z, zs = G.alt_at(lat, lon, alt)
    return sample(A, geo, lat, lon) + LAPSE * (z - zs)


def aro_px(G, A, geo):
    """AROME en el MDT de 250 m con el gradiente estándar."""
    return (sample_px(A, geo, G) + LAPSE * (G.z - G.zs)).astype(np.float32)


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


RUN_LAG_H = 5.75   # una pasada de AROME está completa en Météo-France ~5 h 45 min después de su hora (15Z: ~21:45 local)


def run_available_at(run):
    """Cuándo está disponible una pasada (estimado): la hora de emisión de nuestra previsión."""
    if not run:
        return None
    return datetime.strptime(run, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc) + timedelta(hours=RUN_LAG_H)


def pick_run(day, runs):
    """Última pasada de AROME disponible el día anterior (15Z; si no, 12Z) con todas las horas del día y de
    la noche: (pasada, {pk: {hora: (url, tamaño)}}, horas del día, horas de la noche) o None.
    La de 18Z no: llega a Météo-France pasada la medianoche, así que la víspera nadie la tiene. La
    comparación es a la misma hora de emisión: AROME y nuestro modelo (esa pasada + lo medido hasta las 22 h)."""
    prev = day - timedelta(days=1)
    for hh in (15, 12):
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


class Spread:
    """Un valor medido en estaciones repartido por el territorio: tendencia con el relieve (cresta) + resto
    gaussiano de MOS_L km. Se descartan las que se salen."""

    def __init__(self, G, lat, lon, alt, e, ids=None):
        ids = list(ids) if ids is not None else list(range(len(e)))
        e = np.asarray(e, dtype=float)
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


class ErrField(Spread):
    """Error de AROME de un día (observada − AROME)."""

    def __init__(self, G, obs, A, geo):
        ids, lat, lon, alt, t = arrays(obs, G)
        super().__init__(G, lat, lon, alt, t - aro_at(G, A, geo, lat, lon, alt), ids)


def slope(alt, t, lat, lon):
    """Pendiente de la mínima con la altitud en la depresión del Ebro (°C/km; > 0: inversión)."""
    S, N, W, E = INV_BOX
    k = (lat > S) & (lat < N) & (lon > W) & (lon < E) & np.isfinite(alt) & (alt < INV_ZMAX) & np.isfinite(t)
    if k.sum() < 15:
        return None
    return round(float(np.polyfit(alt[k] * 0.001, t[k], 1)[0]), 1)


# ------------------------------------------------------------------ el modelo v2 (se sigue calculando para comparar)
def features(P1, m1, Pb, mb, chg, sim, rad, wind, cloud, terr, inv):
    """Las NW columnas de la v2 (vectores o campos con la misma forma). terr = [dz, t1, t3, t10] (km)."""
    dz, t1, t3, t10 = terr
    invn = 0.0 if inv is None else min(1.0, max(0.0, inv / 10))
    p1 = P1 - m1
    one = np.ones_like(p1)
    return [p1 * sim, p1 * (1 - sim), m1 * one, Pb - mb, p1 * chg,
            rad, rad * t1, rad * t3, rad * t10, rad * dz, wind * dz, wind * t3, cloud, p1 * invn]


def learn(rows, prior=None, K=None, Xnew=None):
    """Pesos (mínimos cuadrados ponderados con cresta hacia «prior», en variables tipificadas).
    rows: [(X n×p, y n, peso del día)]; K: fuerza de la cresta de cada columna (estaciones·día).
    Xnew: columnas del día que se prevé (se conocen de antemano): la tipificación usa también su
    dispersión, para que una columna casi constante en los días de aprendizaje no reciba un peso enorme
    que luego se dispare."""
    prior = PRIOR if prior is None else prior
    if K is None:
        K = np.array([PK_PERS if i in PERS else PK_PHYS for i in range(len(prior))])
    if not rows:
        return prior.copy()
    X = np.vstack([r[0] for r in rows])
    y = np.concatenate([r[1] for r in rows])
    w = np.concatenate([np.full(len(r[1]), r[2]) for r in rows])
    s = X.std(0)
    if Xnew is not None and len(Xnew):
        s = np.maximum(s, np.nanstd(Xnew, 0))
    s = np.maximum(s, 1e-3)
    Xs = X / s
    A = (Xs * w[:, None]).T @ Xs + np.diag(K)
    b = (Xs * w[:, None]).T @ y + K * prior * s
    return np.linalg.solve(A, b) / s


# ------------------------------------------------------------------ el modelo v3
# (clave, nombre, peso de partida, grupo). Grupos: pers (persistencia, se aprende enseguida), phys (física
# de la noche, hacen falta muchos días), eve (corrección con lo medido esa tarde), y las desviaciones por tipo
# de noche (reg) se añaden aparte.
F3 = [("p1s", "patrón del error de ayer (noche parecida)", 0.6, "pers"),
      ("p1d", "patrón del error de ayer (noche distinta)", 0.2, "pers"),
      ("m1", "error medio de ayer", 0.3, "pers"),
      ("pb", "patrón del error de los días anteriores", 0.25, "pers"),
      ("p1c", "patrón de ayer × cambio de masa de aire", -0.3, "pers"),
      ("p1i", "patrón de ayer × inversión observada ayer", 0.1, "pers"),
      ("R", "noche radiativa (calma y despejada, hora a hora)", 0.0, "phys"),
      ("Rt1", "radiativa × hondonada a 1 km", 0.0, "phys"),
      ("Rt3", "radiativa × hondonada a 3 km", 0.0, "phys"),
      ("Rt10", "radiativa × hondonada a 10 km", 0.0, "phys"),
      ("Rdz", "radiativa × relieve real − relieve de AROME", 0.0, "phys"),
      ("Wdz", "viento × relieve real − relieve de AROME", 0.0, "phys"),
      ("Wt3", "viento × posición a 3 km", 0.0, "phys"),
      ("C", "nubosidad", 0.0, "phys"),
      ("Rpool", "radiativa × hondonada cerrada (dolinas, cubetas)", 0.0, "phys"),
      ("Rdrain", "radiativa × aire frío que baja de las laderas", 0.0, "phys"),
      ("Rsvf", "radiativa × valle encajado (poco cielo visible)", 0.0, "phys"),
      ("Rurb", "radiativa × ciudad (isla de calor)", 0.0, "phys"),
      ("Rwet", "radiativa × agua y regadío cerca", 0.0, "phys"),
      ("calm3", "horas de calma × hondonada a 3 km", 0.0, "phys"),
      ("inv3", "inversión de AROME (T a 100 m − T a 2 m) × hondonada a 3 km", 0.0, "phys"),
      ("invdz", "inversión de AROME × relieve real − relieve de AROME", 0.0, "phys"),
      ("snow", "nieve en el suelo (satélite)", 0.0, "phys"),
      ("Rsnow", "radiativa × nieve en el suelo", 0.0, "phys"),
      ("dew", "AROME baja de su punto de rocío de la tarde", 0.0, "phys"),
      ("fog", "probabilidad de niebla (nuestro modelo)", 0.0, "phys"),
      ("fog3", "niebla × hondonada a 3 km", 0.0, "phys"),
      ("Rfog", "radiativa × niebla (bajo la niebla no se enfría)", 0.0, "phys"),
      ("eve", "error de AROME medido esa tarde (20 y 22 h)", 0.4, "eve"),
      ("evec", "enfriamiento de la tarde medido − AROME × radiativa", 0.3, "eve"),
      ("evetd", "punto de rocío de la tarde medido − AROME", 0.1, "eve")]
F3K = [k for k, *_ in F3]
REGIMES = ["rad", "wind", "cloud", "fog", "mixed"]
REG_FEATS = ["R", "Rt1", "Rt3", "Rt10", "Rdz", "Wdz", "Wt3", "C", "calm3", "inv3", "fog3", "Rfog", "eve"]
PK_EVE = float(os.environ.get("MOS_PK_EVE", 8000))
PK_REG = float(os.environ.get("MOS_PK_REG", 40000))
PRIOR3 = np.array([p for _, _, p, _ in F3] + [0.0] * (len(REGIMES) * len(REG_FEATS)))
K3 = np.array([{"pers": PK_PERS, "phys": PK_PHYS, "eve": PK_EVE}[g] for *_, g in F3] +
              [PK_REG] * (len(REGIMES) * len(REG_FEATS)))


def feats3(v, regime):
    """Columnas v3 desde el diccionario «v» de entradas (vectores o campos con la misma forma)."""
    p1, sim, chg = v["p1"], v["sim"], v["chg"]
    R, Wd, C = v["R"], v["W"], v["C"]
    dz, t1, t3, t10 = v["dz"], v["t1"], v["t3"], v["t10"]
    one = np.ones_like(p1)
    col = {"p1s": p1 * sim, "p1d": p1 * (1 - sim), "m1": v["m1"] * one, "pb": v["pb"], "p1c": p1 * chg,
           "p1i": p1 * v["invn"], "R": R, "Rt1": R * t1, "Rt3": R * t3, "Rt10": R * t10, "Rdz": R * dz,
           "Wdz": Wd * dz, "Wt3": Wd * t3, "C": C,
           "Rpool": R * np.minimum(v["pool"], 60) / 10, "Rdrain": R * (v["drain"] - 0.5) / 1.5,
           "Rsvf": R * (1 - v["svf"]) * 10, "Rurb": R * v["urban"], "Rwet": R * v["wet"],
           "calm3": v["calm"] * t3, "inv3": v["inv"] * t3, "invdz": v["inv"] * dz,
           "snow": v["snow"], "Rsnow": R * v["snow"], "dew": v["dew"],
           "fog": v["fogp"], "fog3": v["fogp"] * t3, "Rfog": R * v["fogp"],
           "eve": v["eve"], "evec": v["evec"] * R, "evetd": v["evetd"]}
    cols = [col[k] for k in F3K]
    for r in REGIMES:
        on = 1.0 if r == regime else 0.0
        cols += [col[k] * on for k in REG_FEATS]
    return cols


# ------------------------------------------------------------------ niebla
# (clave, nombre, peso de partida). Regresión logística con cresta hacia el peso de partida; la base es la
# climatología de nieblas del satélite (su logit con peso 1).
FF = [("one", "constante", 0.0),
      ("clim", "climatología de nieblas (logit)", 1.0),
      ("aro", "AROME: nube baja al amanecer × aire saturado", 2.5),
      ("cl", "AROME: nube baja al amanecer", 0.0),
      ("moist", "AROME: aire saturado al amanecer", 0.8),
      ("calm", "AROME: horas de calma", 0.5),
      ("clear", "AROME: horas despejadas", 0.0),
      ("inv", "AROME: inversión (°C)", 0.1),
      ("blh", "AROME: capa límite (km)", 0.0),
      ("ws", "AROME: viento medio (m/s)", -0.15),
      ("prev", "niebla la noche anterior (satélite)", 2.0),
      ("t3", "hondonada a 3 km (km)", 0.0),
      ("t10", "hondonada a 10 km (km)", 0.0),
      ("z", "altitud (km)", 0.0),
      ("wet", "agua y regadío cerca", 0.0),
      ("crop", "cultivos", 0.0),
      ("snow", "nieve en el suelo", 0.0)]
FFK = [k for k, *_ in FF]
PRIOR_F = np.array([p for *_, p in FF])
PK_FOG = float(os.environ.get("MOS_PK_FOG", 3000))
FOG_SAMPLE = 3000


def logit(p):
    p = np.clip(p, 0.003, 0.7)
    return np.log(p / (1 - p))


def fog_feats(v):
    moist = np.exp(-np.clip(v["tdd"], 0, 10) / 1.5)
    col = {"one": np.ones_like(v["cl"]), "clim": v["clim"], "aro": v["cl"] * moist, "cl": v["cl"], "moist": moist,
           "calm": v["calm"], "clear": v["clear"], "inv": np.clip(v["inv"], -3, 10), "blh": v["blh"] / 1000,
           "ws": v["ws"], "prev": v["prev"], "t3": v["t3"], "t10": v["t10"], "z": v["z"] / 1000,
           "wet": v["wet"], "crop": v["crop"], "snow": v["snow"]}
    return [col[k] for k in FFK]


def fit_logit(X, y, w=None, prior=PRIOR_F, K=PK_FOG):
    """Logística con cresta hacia «prior» (en tipificadas; la constante sin tipificar)."""
    if X is None or not len(y):
        return prior.copy()
    w = np.ones(len(y)) if w is None else w
    s = X.std(0) + 1e-6
    s[0] = 1.0
    Xs = X / s
    b = prior * s
    Kd = np.full(len(prior), K)
    Kd[0] = K * 0.05
    for _ in range(30):
        p = 1 / (1 + np.exp(-np.clip(Xs @ b, -30, 30)))
        g = Xs.T @ (w * (y - p)) - Kd * (b - prior * s)
        Hm = (Xs * (w * p * (1 - p))[:, None]).T @ Xs + np.diag(Kd)
        step = np.linalg.solve(Hm, g)
        b += step
        if np.abs(step).max() < 1e-5:
            break
    return b / s


def fog_prob(W, cols):
    z = sum(wi * c for wi, c in zip(W, cols))
    return 1 / (1 + np.exp(-np.clip(z, -30, 30)))


def fog_scores(p, y, thr=0.3):
    """Brier, AUC y tabla de contingencia (niebla: fracción ≥ 0,5 de las horas; previsión: p ≥ thr)."""
    ok = np.isfinite(p) & np.isfinite(y)
    p, y = p[ok], y[ok]
    if not len(y):
        return None
    o, f = y >= 0.5, p >= thr
    hit, miss, fa = int((o & f).sum()), int((o & ~f).sum()), int((~o & f).sum())
    auc = None
    if 0 < o.sum() < len(o):   # probabilidad de que un píxel con niebla tenga más p que uno sin ella
        u, inv, cnt = np.unique(p, return_inverse=True, return_counts=True)
        r = (np.cumsum(cnt) - (cnt - 1) / 2)[inv]   # rangos medios (empates)
        auc = round(float((r[o].sum() - o.sum() * (o.sum() + 1) / 2) / (o.sum() * (~o).sum())), 3)
    return {"n": int(len(y)), "brier": round(float(np.mean((p - y) ** 2)), 4), "obs": round(float(o.mean()), 3),
            "fc": round(float(f.mean()), 3), "pod": round(hit / (hit + miss), 2) if hit + miss else None,
            "far": round(fa / (hit + fa), 2) if hit + fa else None,
            "csi": round(hit / (hit + miss + fa), 2) if hit + miss + fa else None, "auc": auc}


def stats(err):
    err = np.asarray(err, dtype=float)
    err = err[np.isfinite(err)]
    if not len(err):
        return None
    return {"bias": round(float(err.mean()), 2), "mae": round(float(np.abs(err).mean()), 2),
            "rmse": round(float(np.sqrt((err ** 2).mean())), 2)}


def enc_u8(path, arr, scale=100):
    from PIL import Image
    code = np.where(np.isfinite(arr), np.clip(np.round(arr * scale), 0, 254), 255).astype(np.uint8)
    Image.fromarray(code, mode="L").save(path, optimize=True)


def dec_u8(path, scale=100):
    from PIL import Image
    c = np.asarray(Image.open(path)).astype(np.float32)
    return np.where(c == 255, np.nan, c / scale)


def box_nanmean(a, km, G):
    kx = 111.32 * math.cos(math.radians(41.4)) * G.step
    ry, rx = max(1, round(km / (110.57 * G.step))), max(1, round(km / kx))
    ok = np.isfinite(a)
    num = box_mean(np.where(ok, a, 0).astype(np.float32), ry, rx)
    den = box_mean(ok.astype(np.float32), ry, rx)
    return np.where(den > 0.2, num / np.maximum(den, 1e-6), np.nan).astype(np.float32)


class N25:
    """Rasgos de la noche de AROME 0,025° (mos_data.night25) de un día."""

    def __init__(self, path):
        z = np.load(path)
        self.geo = tuple(float(x) for x in z["geo"])
        self.f = {k: z[k].astype(np.float32) for k in z.files if k != "geo"}

    def at(self, k, lat, lon):
        return sample(self.f[k], self.geo, lat, lon) if k in self.f else None

    def px(self, k, G):
        return sample_px(self.f[k], self.geo, G) if k in self.f else None

    def regime(self):
        """Tipo de noche en Aragón con los rasgos hora a hora (si no, se usa el de la v2)."""
        S, N, W, E = AR_BOX
        N0, W0, st = self.geo
        h, w = self.f["rad"].shape
        rows = [j for j in range(h) if S <= N0 - j * st <= N]
        cols = [i for i in range(w) if W <= W0 + i * st <= E]
        m = {k: float(np.nanmean(v[np.ix_(rows, cols)])) for k, v in self.f.items() if v.ndim == 2}
        ws = float(np.nanmedian(self.f["ws_mean"][np.ix_(rows, cols)]))
        u, v = m.get("u", 0), m.get("v", 0)
        d = (math.degrees(math.atan2(-u, -v)) + 360) % 360
        sector = ["N", "NE", "E", "SE", "S", "SO", "O", "NO"][round(d / 45) % 8]
        name = {"NO": "cierzo (NO)", "SE": "bochorno (SE)"}.get(sector, sector)
        info = {"ws": round(ws, 1), "dir": round(d), "sector": sector, "cloud": round(100 * m.get("cloud_mean", 0)),
                "cl": round(100 * m.get("cl_dawn", 0)), "calm": round(100 * m.get("calm", 0)),
                "clear": round(100 * m.get("clear", 0)), "inv": round(m.get("inv", 0), 1),
                "tdd": round(m.get("tdd_dawn", 0), 1), "blh": round(m.get("blh", 0))}
        if m.get("cl_dawn", 0) >= 0.5 and m.get("tdd_dawn", 9) <= 1.0:
            return "fog", "nieblas o estratos bajos", info
        if m.get("cloud_mean", 0) >= 0.6:
            return "cloud", "nubosa", info
        if ws >= 4:
            return "wind", f"ventosa ({name})", info
        if m.get("rad", 0) >= 0.45 or (ws < 2.5 and m.get("clear", 0) >= 0.6):
            return "rad", "radiativa: calma y despejada (inversión probable)", info
        return "mixed", "mixta", info


def run(store, history_dir, now_doc, backfill=False, today=None, series=None, now_ts=None):
    from . import mos_data as D
    store = Path(store)
    for d in ("arome", "fc", "obs", "sat", "snow", "eve"):
        (store / d).mkdir(parents=True, exist_ok=True)
    today = today or datetime.now(TZ).date()
    now_ts = now_ts or datetime.now(timezone.utc).timestamp()
    G = Grid()
    sub, geo = arome_grid(G)
    meta_p = store / "arome" / "meta.json"
    ameta = json.loads(meta_p.read_text()) if meta_p.exists() else {}
    if ameta and not isinstance(next(iter(ameta.values())), dict):   # formato v1: {día: pasada}
        ameta = {d: {"tn": r} for d, r in ameta.items()}
    old_sum = json.loads((store / "summary.json").read_text()) if (store / "summary.json").exists() else {}
    if old_sum.get("version", 0) < VERSION:   # modelo nuevo: los mapas de días pasados se rehacen
        for p in (store / "fc").glob("*.png"):
            p.unlink()
    # 1) archivo de AROME (mínima, noche a 0,01° y noche hora a hora a 0,025°)
    try:
        runs = runs_available()
    except Exception as e:   # noqa: BLE001
        runs = set()
        log(f"  MOS: sin lista de pasadas ({e})")
    if runs:
        first = min(datetime.strptime(r[:10], "%Y-%m-%d").date() for r in runs) + timedelta(days=1)
        d0 = first if backfill else today - timedelta(days=1)
        todo = [d0 + timedelta(days=k) for k in range((today + timedelta(days=1) - d0).days + 1)]
        for d in reversed(todo):   # de la más reciente a la más antigua: un corte no deja sin las recientes
          try:
              pt, pn, p25 = (store / "arome" / f"{d}.png", store / "arome" / f"{d}_night.npz",
                             store / "arome" / f"{d}_n25.npz")
              m = ameta.get(d.isoformat(), {})
              done = pt.exists() and pn.exists() and p25.exists()
              if not (done and d < today) or backfill:   # backfill: también comprueba que la pasada sea la que toca
                  picked = pick_run(d, runs)
                  if picked:
                      ch = False
                      if not pt.exists() or m.get("tn") != picked[0]:
                          tn, _ = arome_tn(G, picked)
                          if tn is not None:
                              enc_png(pt, tn)
                              m["tn"], ch = picked[0], True
                      if not pn.exists() or m.get("night") != picked[0]:
                          f, g2 = arome_night(G, picked)
                          if f:
                              np.savez_compressed(pn, geo=np.array(g2), **{k: v.astype(np.float16) for k, v in f.items()})
                              m["night"], ch = picked[0], True
                      if not p25.exists() or m.get("n25") != picked[0]:
                          try:
                              f, g2 = D.night25(picked[0], d)
                          except Exception as e:   # noqa: BLE001
                              f = None
                              log(f"  MOS: AROME 0,025 {d}: {e}")
                          if f:
                              np.savez_compressed(p25, geo=np.array(g2), **{k: v.astype(np.float16) for k, v in f.items()})
                              m["n25"], ch = picked[0], True
                      if ch:
                          ameta[d.isoformat()] = m
                          dump_json(meta_p, ameta)
                          log(f"  MOS: AROME {d} (pasada {picked[0]})")
          except Exception as e:   # noqa: BLE001  (Météo-France a veces se cuelga con las pasadas viejas)
            log(f"  MOS: AROME {d}: {type(e).__name__}: {e}")
    have = sorted(date.fromisoformat(p.stem) for p in (store / "arome").glob("????-??-??.png"))
    if not have:
        return None
    AR = {d: dec_png(store / "arome" / f"{d}.png") for d in have}
    NI = {d: Night(store / "arome" / f"{d}_night.npz") for d in have if (store / "arome" / f"{d}_night.npz").exists()}
    NN = {}
    for d in have:
        p = store / "arome" / f"{d}_n25.npz"
        if p.exists():
            try:
                NN[d] = N25(p)
            except Exception as e:   # noqa: BLE001
                log(f"  MOS: {p.name}: {e}")
    # 1b) satélite (niebla de la madrugada), nieve (IMS) y la tarde en las estaciones
    smeta_p = store / "sat" / "meta.json"
    smeta = json.loads(smeta_p.read_text()) if smeta_p.exists() else {}
    for d in [x for x in have if x <= today] + ([today] if today not in have else []):
        p = store / "sat" / f"{d}.png"
        ready = now_ts >= datetime(d.year, d.month, d.day, 10, 40, tzinfo=timezone.utc).timestamp()
        if ready and (not p.exists() or smeta.get(d.isoformat(), {}).get("h") != list(D.FOG_HOURS)):
            try:
                r = D.sat_fog_day(d, G)
            except Exception as e:   # noqa: BLE001
                r = None
                log(f"  MOS: satélite {d}: {e}")
            if r:
                enc_u8(p, r[0])
                smeta[d.isoformat()] = {"h": list(D.FOG_HOURS), "top": r[2]}
                dump_json(smeta_p, smeta)
    for d in [x for x in have if x <= today]:
        for dd in (d - timedelta(days=2), d - timedelta(days=3)):
            p = store / "snow" / f"{dd}.png"
            if not p.exists():
                try:
                    sn = D.ims_snow(dd, G)
                except Exception as e:   # noqa: BLE001
                    sn = None
                    log(f"  MOS: nieve {dd}: {e}")
                if sn is not None:
                    enc_u8(p, sn)
    if series:
        for d in (today, today + timedelta(days=1)):   # tarde de la víspera (y amanecer del día)
            p = store / "eve" / f"{d}.json"
            old = json.loads(p.read_text()) if p.exists() else {}
            new = D.evening_obs(series, d - timedelta(days=1))
            for sid, row in new.items():
                o = old.get(sid) or [None] * len(row)
                old[sid] = [a if a is not None else b for a, b in zip(row, o)]
            if old:
                dump_json(p, old)
    SAT = {date.fromisoformat(p.stem): dec_u8(p) for p in (store / "sat").glob("????-??-??.png")}
    SNOW = {date.fromisoformat(p.stem): dec_u8(p) for p in (store / "snow").glob("????-??-??.png")}
    EVE = {date.fromisoformat(p.stem): json.loads(p.read_text()) for p in (store / "eve").glob("????-??-??.json")}

    def snow_for(T):
        for k in range(2, 6):
            if T - timedelta(days=k) in SNOW:
                return SNOW[T - timedelta(days=k)]
        return None
    SMOOTH = {}

    def fogprev_for(T):
        d = T - timedelta(days=1)
        if d not in SAT:
            return None
        if d not in SMOOTH:
            SMOOTH[d] = box_nanmean(SAT[d], 3, G)
        return SMOOTH[d]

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
    REG = {}
    for d in set(NI) | set(NN):
        try:
            REG[d] = NN[d].regime() if d in NN and "rad" in NN[d].f else NI[d].regime()
        except Exception as e:   # noqa: BLE001
            log(f"  MOS: tipo de noche {d}: {e}")

    # 2b) la tarde: error de AROME medido a las 20 y 22 h, enfriamiento y punto de rocío
    EVF = {}

    def eve_for(T):
        if T in EVF:
            return EVF[T]
        E, nn = EVE.get(T), NN.get(T)
        EVF[T] = None
        if not E or not nn or "t20" not in nn.f:
            return None
        ok = [s for s in E if s in meta and meta[s][3] not in EXCLUDE_NETS and s not in dups and meta[s][4] != "D"
              and G.inside(meta[s][0], meta[s][1])]
        if len(ok) < 40:
            return None
        lat = np.array([meta[s][0] for s in ok]); lon = np.array([meta[s][1] for s in ok])
        alt = np.array([meta[s][2] if meta[s][2] is not None else np.nan for s in ok], dtype=float)
        r, c = G.rc(lat, lon)
        za = np.where(np.isfinite(alt), alt, G.z[r, c])
        lapse = -0.0065 * (za - G.zs[r, c])
        O = np.array([[np.nan if x is None else x for x in E[s]] for s in ok], dtype=float)   # ta18,20,22, td18,20,22
        # solo lo medido antes de que exista la pasada de AROME que sirve de base: la previsión se emite
        # entonces, y AROME y la nuestra se comparan con la misma información (15Z: 18 y 20 h; 12Z: 18 h)
        avail = run_available_at(ameta.get(T.isoformat(), {}).get("n25") or ameta.get(T.isoformat(), {}).get("tn"))
        prev = T - timedelta(days=1)
        HS = [h for h in (18, 20, 22) if avail is None
              or datetime(prev.year, prev.month, prev.day, h, tzinfo=TZ) <= avail]
        if not HS:
            return None
        col = {18: 0, 20: 1, 22: 2}
        A_ = {h: nn.at(f"t{h}", lat, lon) + lapse for h in HS}
        Ad = {h: nn.at(f"td{h}", lat, lon) for h in HS}
        with np.errstate(all="ignore"):
            e = np.nanmean(np.stack([O[:, col[h]] - A_[h] for h in HS]), 0)
            c_err = ((O[:, col[HS[-1]]] - A_[HS[-1]]) - (O[:, col[HS[0]]] - A_[HS[0]])) if len(HS) > 1 else np.full(len(ok), np.nan)
            tde = np.nanmean(np.stack([O[:, 3 + col[h]] - Ad[h] for h in HS]), 0)
        out = {}
        for k, val in (("eve", e), ("evec", c_err), ("evetd", tde)):
            g = np.isfinite(val) & (np.abs(val) < 12)
            if g.sum() >= 40:
                out[k] = Spread(G, lat[g], lon[g], alt[g], val[g], [s for s, x in zip(ok, g) if x])
        hours = [h for h in HS if np.isfinite(O[:, col[h]]).sum() >= 40]
        EVF[T] = (out, {"n": len(ok), "hours": hours, "mean": round(float(np.nanmean(e)), 2) if np.isfinite(e).any() else None}) if out else None
        return EVF[T]

    # 2c) niebla: muestras de entrenamiento (píxeles de Aragón con el satélite) de cada día
    AMASK = G.aragon()
    FROWS = {}

    def fog_inputs(T, pts=None):
        """Entradas del modelo de niebla del día T en puntos (lat, lon, alt) o en todo el MDT (pts=None)."""
        nn = NN.get(T)
        if not nn or "cl_dawn" not in nn.f:
            return None
        clim = G.st.get("fogclim")
        prev = fogprev_for(T)
        sn = snow_for(T)
        if pts is None:
            get = lambda k: nn.px(k, G)
            stat = lambda k: G.st[k] if k in G.st else np.zeros_like(G.z)
            TP = G.terrain_px()
            t3, t10, z = TP[..., 2], TP[..., 3], G.z
            cl_ = clim if clim is not None else np.full_like(G.z, np.nan)
            pv = prev if prev is not None else np.full_like(G.z, np.nan)
            snw = sn if sn is not None else np.zeros_like(G.z)
        else:
            lat, lon, alt = pts
            r, c = G.rc(lat, lon)
            get = lambda k: nn.at(k, lat, lon)
            stat = lambda k: G.st[k][r, c] if k in G.st else np.zeros(len(lat))
            ter = G.terrain_at(lat, lon, alt)
            t3, t10 = ter[:, 2], ter[:, 3]
            z = np.where(np.isfinite(alt), alt, G.z[r, c])
            cl_ = clim[r, c] if clim is not None else np.full(len(lat), np.nan)
            pv = prev[r, c] if prev is not None else np.full(len(lat), np.nan)
            snw = np.nan_to_num(sn[r, c]) if sn is not None else np.zeros(len(lat))
        base = np.nanmean(clim) if clim is not None else 0.03
        climL = logit(np.where(np.isfinite(cl_), cl_, base))
        v = {"cl": np.nan_to_num(get("cl_dawn")), "tdd": np.nan_to_num(get("tdd_dawn"), nan=5),
             "calm": np.nan_to_num(get("calm")), "clear": np.nan_to_num(get("clear")),
             "inv": np.nan_to_num(get("inv")) if "inv" in nn.f else np.zeros_like(climL),
             "blh": np.nan_to_num(get("blh"), nan=500) if "blh" in nn.f else np.full_like(climL, 500),
             "ws": np.nan_to_num(get("ws_mean"), nan=3), "prev": np.where(np.isfinite(pv), pv, np.exp(climL) / (1 + np.exp(climL))),
             "t3": t3, "t10": t10, "z": z, "wet": stat("wet"), "crop": stat("crop"), "snow": np.nan_to_num(snw),
             "clim": climL}
        return fog_feats(v)

    def fog_rows(d):
        if d in FROWS:
            return FROWS[d]
        FROWS[d] = None
        if d not in SAT or d not in NN:
            return None
        y = SAT[d]
        rr, cc = np.where(AMASK & np.isfinite(y))
        if len(rr) < 500:
            return None
        k = np.random.default_rng(d.toordinal()).choice(len(rr), min(FOG_SAMPLE, len(rr)), replace=False)
        rr, cc = rr[k], cc[k]
        cols = fog_inputs(d, (G.lat[rr], G.lon[cc], G.z[rr, cc].astype(float)))
        if cols is None:
            return None
        FROWS[d] = (np.stack(cols, 1), y[rr, cc])
        return FROWS[d]

    FW = {}

    def fog_model(T):
        if T not in FW:
            rows = [fog_rows(d) for d in days if d < T]
            rows = [(r, DECAY ** (T - d).days) for d, r in zip([d for d in days if d < T], rows) if r is not None]
            if rows:
                X = np.vstack([r[0] for r, _ in rows])
                y = np.concatenate([r[1] for r, _ in rows])
                w = np.concatenate([np.full(len(r[1]), wd) for r, wd in rows])
                FW[T] = fit_logit(X, y, w)
            else:
                FW[T] = PRIOR_F.copy()
        return FW[T]

    def inputs3(T, pts, P1f, Pbf, aT, aP, fogp):
        """Diccionario de entradas v3 del día T en puntos (pts = (lat, lon, alt)) o en el MDT (None)."""
        f1 = EF[T - timedelta(days=1)]
        older = [EF[T - timedelta(days=k)] for k in range(2, 8) if T - timedelta(days=k) in EF] or [f1]
        mb = float(np.mean([f.mean for f in older]))
        nn, nT, nP = NN.get(T), NI.get(T), NI.get(T - timedelta(days=1))
        if pts is None:
            TP = G.terrain_px()
            ter = [TP[..., k] for k in range(4)]
            st = G.st
            n = lambda k: nn.px(k, G) if nn is not None and k in nn.f else None
            nd = Night.derive(nT.px(G)) if nT else None
            ndP = Night.derive(nP.px(G))[0] if nP else None
            sn = snow_for(T)
            snw = np.nan_to_num(sn) if sn is not None else np.zeros_like(G.z)
            eve = eve_for(T)
            ev = {k: (eve[0][k].field(G, TP) if eve and k in eve[0] else np.zeros_like(G.z)) for k in ("eve", "evec", "evetd")}
            stat = lambda k: st[k] if k in st else np.zeros_like(G.z)
        else:
            lat, lon, alt = pts
            r, c = G.rc(lat, lon)
            ter = list(G.terrain_at(lat, lon, alt).T)
            n = lambda k: nn.at(k, lat, lon) if nn is not None and k in nn.f else None
            nd = Night.derive(nT.at(lat, lon)) if nT else None
            ndP = Night.derive(nP.at(lat, lon))[0] if nP else None
            sn = snow_for(T)
            snw = np.nan_to_num(sn[r, c]) if sn is not None else np.zeros(len(lat))
            eve = eve_for(T)
            ev = {k: (eve[0][k].at(G, lat, lon, alt) if eve and k in eve[0] else np.zeros(len(lat))) for k in ("eve", "evec", "evetd")}
            stat = lambda k: G.st[k][r, c] if k in G.st else np.zeros(len(lat))
        zero = np.zeros_like(aT)
        R = n("rad")
        if R is None:
            R = nd[0] if nd else zero
        ws = n("ws_mean")
        Wd = 1 - np.exp(-ws / 3) if ws is not None else (nd[1] if nd else zero)
        C = n("cloud_mean")
        if C is None:
            C = nd[2] if nd else zero
        radP = ndP if ndP is not None else (nd[0] if nd else zero)
        rad01 = nd[0] if nd else R
        sim = 1 - np.minimum(1, np.abs(rad01 - radP) / 0.4)
        inv = n("inv")
        td22 = n("td22")
        dew = np.maximum(0, np.nan_to_num(td22 - aT)) if td22 is not None else zero
        invn = 0.0 if INV.get(T - timedelta(days=1)) is None else min(1.0, max(0.0, INV[T - timedelta(days=1)] / 10))
        return {"p1": P1f - f1.mean, "sim": sim, "chg": np.minimum(1, np.abs(aT - aP) / 4), "m1": f1.mean,
                "pb": Pbf - mb, "invn": invn, "R": np.nan_to_num(R), "W": np.nan_to_num(Wd), "C": np.nan_to_num(C),
                "dz": ter[0], "t1": ter[1], "t3": ter[2], "t10": ter[3],
                "pool": np.nan_to_num(stat("pool")), "drain": np.nan_to_num(stat("drain"), nan=0.5),
                "svf": np.nan_to_num(stat("svf"), nan=1), "urban": np.nan_to_num(stat("urban")),
                "wet": np.nan_to_num(stat("wet")), "calm": np.nan_to_num(n("calm")) if n("calm") is not None else zero,
                "inv": np.nan_to_num(inv) if inv is not None else zero, "snow": snw, "dew": dew,
                "fogp": fogp if fogp is not None else zero,
                "eve": np.nan_to_num(ev["eve"]), "evec": np.nan_to_num(ev["evec"]), "evetd": np.nan_to_num(ev["evetd"])}

    def station_X(T, ids):
        o = OB[T] if T in OB and all(s in OB[T] for s in ids) else None
        src = o or {**OB.get(T - timedelta(days=1), {})}
        lat = np.array([src[s][1] for s in ids]); lon = np.array([src[s][2] for s in ids])
        alt = np.array([src[s][3] if src[s][3] is not None else np.nan for s in ids], dtype=float)
        f1 = EF[T - timedelta(days=1)]
        older = [EF[T - timedelta(days=k)] for k in range(2, 8) if T - timedelta(days=k) in EF] or [f1]
        P1 = f1.at(G, lat, lon, alt)
        Pb = np.mean([f.at(G, lat, lon, alt) for f in older], 0)
        aT, aP = aro_at(G, AR[T], geo, lat, lon, alt), aro_at(G, AR[T - timedelta(days=1)], geo, lat, lon, alt)
        nT = NI[T].at(lat, lon) if T in NI else None
        nP = NI[T - timedelta(days=1)].at(lat, lon) if T - timedelta(days=1) in NI else None
        terr = G.terrain_at(lat, lon, alt).T
        # v2
        mb = float(np.mean([f.mean for f in older]))
        chg = np.minimum(1, np.abs(aT - aP) / 4)
        rad, wind, cloud = Night.derive(nT) if nT else (0.0 * aT, 0.0 * aT, 0.0 * aT)
        radP = Night.derive(nP)[0] if nP else rad
        sim = 1 - np.minimum(1, np.abs(rad - radP) / 0.4)
        X2 = np.stack(features(P1, f1.mean, Pb, mb, chg, sim, rad, wind, cloud, terr, INV.get(T - timedelta(days=1))), 1)
        # niebla y v3
        fcols = fog_inputs(T, (lat, lon, alt))
        fogp = fog_prob(fog_model(T), fcols) if fcols is not None else None
        v = inputs3(T, (lat, lon, alt), P1, Pb, aT, aP, fogp)
        reg = REG.get(T, ("mixed",))[0]
        X3 = np.stack(feats3(v, reg), 1)
        return X2, X3, aT, alt, lat, lon

    # 3) verificación día a día (pesos aprendidos solo con días anteriores: previsión honesta)
    ver, train2, train3, WD = [], [], [], {}
    for T in days:
        if T - timedelta(days=1) not in EF or len(OB.get(T, {})) < 50 or T not in EF:
            continue
        ids = [s for s in OB[T] if s in EF[T].ids]   # mismas estaciones de calidad que el error del día
        X2, X3, aT, alt, lat, lon = station_X(T, ids)
        obs = np.array([OB[T][s][0] for s in ids], dtype=float)
        w2 = learn([(x, y, DECAY ** (T - d).days) for d, x, y in train2], Xnew=X2)
        w3 = learn([(x, y, DECAY ** (T - d).days) for d, x, y in train3], PRIOR3, K3, Xnew=X3)
        WD[T] = w3
        if os.environ.get("MOS_DEBUG"):   # qué columnas pesan más ese día
            ctr = np.nanmean(np.abs(X3 * w3), 0)
            top = np.argsort(-ctr)[:6]
            names = F3K + [f"{r}:{k}" for r in REGIMES for k in REG_FEATS]
            log(f"  DEBUG {T}: " + ", ".join(f"{names[i]} w={w3[i]:+.2f} |c|={ctr[i]:.2f} sd={np.nanstd(X3[:, i]):.3f}" for i in top))
        o2, o3 = aT + X2 @ w2, aT + X3 @ w3
        ea, e2, e3 = sample(AR[T], geo, lat, lon) - obs, o2 - obs, o3 - obs   # AROME: tal cual, en su relieve
        e250 = aT - obs
        good = np.isfinite(ea) & np.isfinite(e2) & np.isfinite(e3)
        nets = {}
        for s, a, b, g in zip(ids, ea, e3, good):
            if g:
                nets.setdefault(OB[T][s][4], ([], []))
                nets[OB[T][s][4]][0].append(a)
                nets[OB[T][s][4]][1].append(b)
        terr = G.terrain_at(lat, lon, alt)
        valley = terr[:, 2] < -0.03   # 30 m por debajo de la media en 3 km: fondo de valle
        reg = REG.get(T)
        # niebla: nuestra probabilidad y la de AROME frente al satélite, en Aragón
        fogv = None
        if T in SAT and T in NN:
            fc = fog_inputs(T)
            if fc is not None:
                pf = fog_prob(fog_model(T), fc)
                pa = fc[FFK.index("aro")]
                m_ = AMASK & np.isfinite(SAT[T])
                fogv = {"ours": fog_scores(pf[m_], SAT[T][m_]), "arome": fog_scores(pa[m_], SAT[T][m_], 0.5)}
                del fc, pf, pa
        ev = eve_for(T)
        ver.append({"day": T.isoformat(), "provisional": T >= today, "n": int(good.sum()),
                    "arome": stats(ea[good]), "ours": stats(e3[good]), "v2": stats(e2[good]), "arome250": stats(e250[good]),
                    "valley": {"n": int((good & valley).sum()), "arome": stats(ea[good & valley]), "ours": stats(e3[good & valley])},
                    "nets": {k: {"n": len(v[0]), "arome": stats(v[0]), "ours": stats(v[1])} for k, v in sorted(nets.items())},
                    "night": {"type": reg[0], "text": reg[1], **reg[2]} if reg else None,
                    "inv_obs": INV.get(T), "inv_prev": INV.get(T - timedelta(days=1)),
                    "inv_arome": slope(alt, aT, lat, lon), "inv_ours": slope(alt, o3, lat, lon),
                    "fog": fogv, "eve": ev[1] if ev else None})
        if T < today:
            train2.append((T, X2[good], (obs - aT)[good]))
            train3.append((T, X3[good], (obs - aT)[good]))
    wlast = learn([(x, y, DECAY ** (today - d).days) for d, x, y in train3], PRIOR3, K3)
    w2last = learn([(x, y, DECAY ** (today - d).days) for d, x, y in train2])
    # 4) previsión (campo a 250 m) para hoy y mañana, y mapas de los días pasados que falten
    TP = G.terrain_px()
    fc_days, fc_info = [], {}
    past = [T for T in sorted(WD) if T < today and not (store / "fc" / f"{T}.png").exists()]
    ebro = AMASK & (G.z < 600) & (G.lat[:, None] > 41.0) & (G.lat[:, None] < 42.2)
    for T in past + [today, today + timedelta(days=1)]:
        if T not in AR or T - timedelta(days=1) not in EF or T - timedelta(days=1) not in AR:
            continue
        frozen = store / "fc" / f"{T}.json"
        if T == today and frozen.exists() and (store / "fc" / f"{T}.png").exists():
            # la de hoy se emitió la víspera y no se toca: es la que se compara con AROME
            fc_info[T.isoformat()] = json.loads(frozen.read_text())
            fc_days.append(T.isoformat())
            continue
        if T < today:
            w_T = WD[T]
        else:
            ref = OB.get(T) if len(OB.get(T, {})) >= 50 else OB.get(T - timedelta(days=1), {})
            try:
                Xn = station_X(T, [s_ for s_ in ref if s_ in OB.get(T - timedelta(days=1), ref)])[1]
            except Exception as e:   # noqa: BLE001
                Xn = None
                log(f"  MOS: columnas del {T}: {e}")
            w_T = learn([(x, y, DECAY ** (today - d).days) for d, x, y in train3], PRIOR3, K3, Xnew=Xn)
            if T == today + timedelta(days=1):
                wlast = w_T
        f1 = EF[T - timedelta(days=1)]
        older = [EF[T - timedelta(days=k)] for k in range(2, 8) if T - timedelta(days=k) in EF] or [f1]
        P1 = f1.field(G, TP)
        Pb = np.mean([f.field(G, TP) for f in older], 0)
        aT, aP = aro_px(G, AR[T], geo), aro_px(G, AR[T - timedelta(days=1)], geo)
        fcols = fog_inputs(T)
        fogp = fog_prob(fog_model(T), fcols).astype(np.float32) if fcols is not None else None
        del fcols
        v = inputs3(T, None, P1, Pb, aT, aP, fogp)
        reg = REG.get(T, ("mixed", "mixta", {}))
        ours = aT.copy()
        for wi, col in zip(w_T, feats3(v, reg[0])):
            if wi != 0:
                ours += wi * col
        enc_png(store / "fc" / f"{T}.png", ours)
        enc_png(store / "fc" / f"{T}_arome.png", aT)   # AROME a 250 m (−6,5 °C/km)
        if fogp is not None:
            enc_u8(store / "fc" / f"{T}_fog.png", fogp)
        fc_days.append(T.isoformat())
        if T < today:
            log(f"  MOS: mapa del {T} (día pasado, con los pesos de entonces)")
            del P1, Pb, aT, aP, v, ours
            continue
        ev = eve_for(T)
        fc_info[T.isoformat()] = {"night": {"type": reg[0], "text": reg[1], **reg[2]} if reg[2] else None,
                                  "inv_prev": INV.get(T - timedelta(days=1)), "run": ameta.get(T.isoformat(), {}).get("tn"),
                                  "eve": ev[1] if ev else None,
                                  "fog": {"ebro": round(float(np.mean(fogp[ebro] >= 0.5)), 3),
                                          "aragon": round(float(np.mean(fogp[AMASK] >= 0.5)), 3)} if fogp is not None else None,
                                  "issued": int(now_ts)}
        if T > today:   # la de mañana: la última de la víspera queda congelada para cuando llegue el día
            dump_json(store / "fc" / f"{T}.json", fc_info[T.isoformat()])
        log(f"  MOS: previsión de mínimas para el {T}: noche {reg[1]}"
            f"{' · con la tarde (' + str(ev[1]['n']) + ' estaciones)' if ev else ''}")
        del P1, Pb, aT, aP, v, ours
    for sd in ("fc", "sat", "snow"):
        for p in (store / sd).glob("????-??-??*.png"):
            if date.fromisoformat(p.stem[:10]) < today - timedelta(days=KEEP_FC):
                p.unlink()
        for p in (store / sd).glob("????-??-??.json"):
            if date.fromisoformat(p.stem) < today - timedelta(days=KEEP_FC):
                p.unlink()
    fcs = sorted({p.stem[:10] for p in (store / "fc").glob("*.png")})
    nreg = len(REG_FEATS)
    fwl = fog_model(today + timedelta(days=1))
    summary = {"version": VERSION, "generated": int(datetime.now(timezone.utc).timestamp()), "today": today.isoformat(),
               "grid": {"bbox": [G.S, G.W, G.N, G.E], "step": G.step, "w": G.Wd, "h": G.H, "enc": "t40x2.5"},
               "fc": fcs, "fc_info": fc_info, "arome_runs": ameta,
               "sat": sorted(p.stem for p in (store / "sat").glob("????-??-??.png")),
               "weights": [round(float(x), 3) for x in wlast[:len(F3)]], "weights_names": [n for _, n, *_ in F3],
               "weights_groups": [g for *_, g in F3],
               "weights_reg": {r: [round(float(x), 3) for x in wlast[len(F3) + i * nreg:len(F3) + (i + 1) * nreg]]
                               for i, r in enumerate(REGIMES)},
               "weights_reg_names": [dict((k, n) for k, n, *_ in F3)[k] for k in REG_FEATS],
               "weights_v2": [round(float(x), 3) for x in w2last], "weights_v2_names": [n for n, _ in FEATS],
               "fog_weights": [round(float(x), 3) for x in fwl], "fog_weights_names": [n for _, n, _ in FF],
               "train_days": len(train3), "inv_obs": {d.isoformat(): v for d, v in INV.items()},
               "nights": {d.isoformat(): {"type": r[0], "text": r[1], **r[2]} for d, r in REG.items()},
               "obs_n": {d.isoformat(): len(v) for d, v in OB.items()},
               "verif": ver}
    dump_json(store / "summary.json", summary)
    return summary


def adopt_published(store):
    """Si la copia local del almacén es de una versión anterior del modelo y la rama «mos» publicada ya es
    de la actual (rehecha a mano con --backfill), se parte de la publicada: así una ejecución que empezó
    antes del cambio no la machaca."""
    import subprocess
    import tarfile
    store = Path(store)
    sp = store / "summary.json"
    try:
        if sp.exists() and json.loads(sp.read_text()).get("version", 0) >= VERSION:
            return
        run_ = lambda *c, **k: subprocess.run(["git", *c], cwd=ROOT, check=True, capture_output=True, **k)
        run_("fetch", "-q", "--depth=1", "origin", "mos")
        pub = json.loads(run_("show", "FETCH_HEAD:summary.json").stdout)
        if pub.get("version", 0) < VERSION:
            return
        import shutil
        import io
        shutil.rmtree(store, ignore_errors=True)
        store.mkdir(parents=True)
        tarfile.open(fileobj=io.BytesIO(run_("archive", "FETCH_HEAD").stdout)).extractall(store)
        log(f"  MOS: se parte de la rama mos publicada (versión {pub.get('version')})")
    except Exception as e:   # noqa: BLE001
        log(f"  MOS: no se ha podido mirar la rama mos publicada ({e})")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--store", type=Path, required=True)
    ap.add_argument("--history", type=Path, default=ROOT / "history")
    ap.add_argument("--now", type=Path, required=True)
    ap.add_argument("--series", type=Path)
    ap.add_argument("--backfill", action="store_true")
    a = ap.parse_args()
    adopt_published(a.store)
    series = json.loads(a.series.read_text()) if a.series and a.series.exists() else None
    s = run(a.store, a.history, json.loads(a.now.read_text()), backfill=a.backfill, series=series)
    if s:
        for v in s["verif"]:
            nt = (v.get("night") or {}).get("text", "?")
            fg = v.get("fog") or {}
            fo, fa = fg.get("ours") or {}, fg.get("arome") or {}
            txt = f" · niebla obs {fo.get('obs')} Brier {fo.get('brier')} (AROME {fa.get('brier')}) CSI {fo.get('csi')}/{fa.get('csi')} AUC {fo.get('auc')}/{fa.get('auc')}" if fo else ""
            log(f"  {v['day']}{' (prov.)' if v['provisional'] else ''}: n={v['n']} AROME {v['arome']['mae']} "
                f"v2 {v['v2']['mae']} v3 {v['ours']['mae']} · {nt}{txt}{' · tarde ' + str(v['eve']) if v.get('eve') else ''}")
        log("  pesos: " + ", ".join(f"{n} {w:+.2f}" for n, w in zip(s["weights_names"], s["weights"])))
        log("  niebla: " + ", ".join(f"{n} {w:+.2f}" for n, w in zip(s["fog_weights_names"], s["fog_weights"])))


if __name__ == "__main__":
    main()
