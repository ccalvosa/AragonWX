"""Mínima de otros modelos (S3 abierto de Open-Meteo, data_run/) en puntos cualesquiera, para el modelo nuevo de
AROME-Aragón en pruebas (mos_kf.py).

Mínima del día T = mínimo de la T a 2 m hora a hora de 0 a 24 h locales (las dos medianoches incluidas), interpolada
al punto (bilineal; ICON-EU en su malla de triángulos), SIN corregir la altitud. Pasada 12Z de T-1 (AROME HD: 12Z y 15Z).
Mismo cálculo que el laboratorio (lab/inspeccion/modelos_s3.py e icon_nativo.py).
"""
import threading
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import numpy as np
import requests

TZ = ZoneInfo("Europe/Madrid")
SPH = "+R=6371229 +units=m +no_defs"
HD = "meteofrance_arome_france_hd"
REG = lambda la0, lo0, dla, dlo: ("reg", la0, lo0, dla, dlo)
# clave corta: (modelo en el S3, pasada, malla, paso en horas)
MODELS = {
    "icon": ("dwd_icon_eu_native", 12, ("icon",), 1),
    "ukmo": ("ukmo_global_deterministic_10km", 12, REG(-90 + .09375 / 2, -180 + .140625 / 2, .09375, .140625), 1),
    "ifs": ("ecmwf_ifs", 12, ("o1280",), 1),
    "aifs": ("ecmwf_aifs025_single", 12, REG(-90, -180, .25, .25), 6),
    "arpege": ("meteofrance_arpege_europe", 12, REG(20, -32, .1, .1), 1),
    "dmi": ("dmi_harmonie_arome_europe", 12, ("proj", "+proj=lcc +lat_0=55.5 +lon_0=-8 +lat_1=55.5 +lat_2=55.5 " + SPH,
                                           39.670998, -25.421997, 2000., 2000.), 1),
    "knmi": ("knmi_harmonie_arome_europe", 12, ("rot", 39.74063, -25.162262, 62.619324, 38.75702), 1),
    "ar12": (HD, 12, REG(37.5, -12, .01, .01), 1),
    "ar15": (HD, 15, REG(37.5, -12, .01, .01), 1),
}
_tl = threading.local()


class Remote:
    """Lo mínimo que pide OmFileReader.from_fsspec, con caché en bloques de 4 MB."""
    URL, BL = "https://openmeteo.s3.amazonaws.com/", 4 << 20

    def __init__(self):
        if not hasattr(_tl, "s"):
            _tl.s = requests.Session()
        self.s, self.c, self.n = _tl.s, {}, None

    def size(self, path):
        if self.n is None:
            r = self.s.head(self.URL + path, timeout=60)
            if r.status_code in (403, 404):
                raise FileNotFoundError(path)
            r.raise_for_status()
            self.n = int(r.headers["Content-Length"])
        return self.n

    def cat_file(self, path, start=None, end=None, **_):
        n, B = self.size(path), self.BL
        start, end = start or 0, n if end is None else end
        out = []
        for b in range(start // B, (end - 1) // B + 1):
            if b not in self.c:
                r = self.s.get(self.URL + path, headers={"Range": f"bytes={b * B}-{min(n, (b + 1) * B) - 1}"}, timeout=120)
                r.raise_for_status()
                self.c[b] = r.content
            out.append(self.c[b][max(0, start - b * B):max(0, end - b * B)])
        return b"".join(out)


def opener(key):
    from omfiles import OmFileReader
    f = Remote()
    f.size(key)
    return OmFileReader.from_fsspec(f, key)


def rot_fwd(lat, lon, plat=35., lon0=-8.):
    a, b = np.radians(lat), np.radians(np.asarray(lon) - lon0)
    th = np.radians(90 - plat)
    x, y, z = np.cos(a) * np.cos(b), np.cos(a) * np.sin(b), np.sin(a)
    xr, zr = np.cos(th) * x + np.sin(th) * z, -np.sin(th) * x + np.cos(th) * z
    return np.degrees(np.arcsin(zr)), np.degrees(np.arctan2(y, xr))


_o = {}


def o1280():
    if not _o:
        from numpy.polynomial.legendre import leggauss
        x, _ = leggauss(2560)
        _o["lat"] = np.degrees(np.arcsin(x))[::-1]
        k = np.arange(1280)
        n = np.r_[20 + 4 * k, (20 + 4 * k)[::-1]]
        _o["n"], _o["off"] = n, np.r_[0, np.cumsum(n)]
    return _o


_icon = {}


def icon_cells():
    if not _icon:
        c = opener("data/dwd_icon_eu_native/static/coordinates.om")
        ch = {}
        for i in range(c.num_children):
            k = c.get_child_by_index(i)
            if k.name not in ("lat", "lon") or len(k.shape) != 2:
                continue
            ch[k.name] = np.asarray(k.read_array((slice(0, 1), slice(0, k.shape[1]))))[0]
        la, lo = ch["lat"], ch["lon"]
        if np.nanmax(np.abs(la)) < 2:
            la, lo = np.degrees(la), np.degrees(lo)
        _icon["la"], _icon["lo"] = la, lo
    return _icon["la"], _icon["lo"]


def weights(grid, shape, lat, lon):
    """(J, I, W): índices (k, n) y pesos (k, n). Mallas aplanadas (IFS, ICON): J = 0 e I el índice de celda."""
    lat, lon = np.asarray(lat, float), np.asarray(lon, float)
    if grid[0] == "icon":
        from scipy.spatial import Delaunay
        la, lo = icon_cells()
        k = np.where((la > 39.3) & (la < 43.5) & (lo > -2.9) & (lo < 1.5))[0]
        cx = np.cos(np.radians(41.4))
        tr = Delaunay(np.c_[lo[k] * cx, la[k]])
        q = np.c_[lon * cx, lat]
        s = tr.find_simplex(q)
        T = tr.transform[s]
        b = np.einsum("nij,nj->ni", T[:, :2], q - T[:, 2])
        I = k[tr.simplices[s]].T
        W = np.c_[b, 1 - b.sum(1)].T
        W[:, s < 0] = np.nan
        return np.zeros_like(I), I, W
    if grid[0] == "o1280":
        g = o1280()
        j = np.searchsorted(-g["lat"], -lat) - 1
        ty = (g["lat"][j] - lat) / (g["lat"][j] - g["lat"][j + 1])
        I, W = [], []
        for jj, wy in ((j, 1 - ty), (j + 1, ty)):
            f = (lon % 360) / 360 * g["n"][jj]
            i = np.floor(f).astype(int)
            tx = f - i
            for kk, wx in ((i, 1 - tx), (i + 1, tx)):
                I.append(g["off"][jj] + kk % g["n"][jj])
                W.append(wy * wx)
        I = np.array(I)
        return np.zeros_like(I), I, np.array(W)
    if grid[0] == "reg":
        _, la0, lo0, a, b = grid
        fy, fx = (lat - la0) / a, (lon - lo0) / b
    elif grid[0] == "proj":
        import pyproj
        p = pyproj.Proj(grid[1])
        x0, y0 = p(grid[3], grid[2])
        x, y = p(lon, lat)
        fy, fx = (y - y0) / grid[5] - .5, (x - x0) / grid[4] - .5
    else:
        r0, c0 = rot_fwd(grid[1], grid[2])
        r1, c1 = rot_fwd(grid[3], grid[4])
        r, c = rot_fwd(lat, lon)
        fy, fx = (r - r0) / (r1 - r0) * (shape[0] - 1), (c - c0) / (c1 - c0) * (shape[1] - 1)
    j, i = np.floor(fy + 1e-9).astype(int), np.floor(fx + 1e-9).astype(int)
    ty, tx = np.clip(fy - j, 0, 1), np.clip(fx - i, 0, 1)
    bad = (j < 0) | (i < 0) | (j > shape[0] - 2) | (i > shape[1] - 2)
    j, i = np.clip(j, 0, shape[0] - 2), np.clip(i, 0, shape[1] - 2)
    W = np.array([(1 - ty) * (1 - tx), (1 - ty) * tx, ty * (1 - tx), ty * tx])
    W[:, bad] = np.nan
    return np.array([j, j, j + 1, j + 1]), np.array([i, i + 1, i, i + 1]), W


class Reader:
    """Lee una sola vez lo que piden los puntos (recuadro o tiras de celdas) y los interpola paso a paso."""

    def __init__(self, r, J, I):
        self.r, self.J, self.I = r, J, I
        self.flat = r.shape[0] == 1

    def block(self, ts=()):
        J, I, r = self.J, self.I, self.r
        if self.flat:
            u = np.unique(I)
            cut = np.where(np.diff(u) > 500)[0]
            parts = []
            for s in np.split(u, cut + 1):
                a = np.asarray(r.read_array((slice(0, 1), slice(int(s[0]), int(s[-1]) + 1)) + ts))[0]
                parts.append(a[s - s[0]])
            return np.concatenate(parts), np.searchsorted(u, I)
        j0, i0 = int(J.min()), int(I.min())
        a = np.asarray(r.read_array((slice(j0, int(J.max()) + 1), slice(i0, int(I.max()) + 1)) + ts))
        return a, (J - j0, I - i0)

    @staticmethod
    def gather(a, pos, W, q=None):
        if q is not None:
            a = a[..., q]
        v = a[pos] if not isinstance(pos, tuple) else a[pos[0], pos[1]]
        return (v * W).sum(0)


def local0(d):
    return int(datetime(d.year, d.month, d.day, tzinfo=TZ).timestamp()) // 3600


class Points:
    """Puntos (lat, lon) con los pesos de cada modelo guardados (se calculan una vez)."""

    def __init__(self, lat, lon):
        self.lat, self.lon = np.asarray(lat, float).ravel(), np.asarray(lon, float).ravel()
        self.w = {}

    def wts(self, k, shape):
        if k not in self.w:
            self.w[k] = weights(MODELS[k][2], shape, self.lat, self.lon)
        return self.w[k]


# relieve de ICON-EU: el de su malla regular, como en el laboratorio (la nativa se aparta hasta 200 m en el Pirineo)
ICON_REG = ("dwd_icon_eu", REG(29.5, -23.5, .0625, .0625))


def hsurf(k, pts):
    """Relieve del modelo (m, mar = 0) en los puntos."""
    m, hh, g, st = MODELS[k]
    if k == "icon":
        r = opener(f"data/{ICON_REG[0]}/static/HSURF.om")
        J, I, W = weights(ICON_REG[1], r.shape, pts.lat, pts.lon)
    else:
        r = opener(f"data/{m}/static/HSURF.om")
        J, I, W = pts.wts(k, r.shape)
    a, pos = Reader(r, J, I).block()
    a = np.where(a < -400, 0, a)
    return Reader.gather(a, pos, W).astype(np.float32)


def tmin(k, T, pts, tries=3):
    """Mínima del día T (pasada de T-1) en los puntos, o None si la pasada no está (o está corta)."""
    from omfiles import OmFileReader
    m, hh, g, st = MODELS[k]
    p = T - timedelta(days=1)
    key = f"data_run/{m}/{p:%Y/%m/%d}/{hh:02d}00Z/temperature_2m.om"
    r0 = int(datetime(p.year, p.month, p.day, hh, tzinfo=timezone.utc).timestamp()) // 3600
    a, b = local0(T) - r0, local0(T + timedelta(days=1)) - r0
    err = None
    for _ in range(tries):
        try:
            f = Remote()
            f.size(key)
            r = OmFileReader.from_fsspec(f, key)
            s0, s1 = -(-a // st), b // st
            if s1 + 1 > r.shape[-1]:
                return None
            J, I, W = pts.wts(k, r.shape)
            A, pos = Reader(r, J, I).block((slice(s0, s1 + 1),))
            out = np.full(len(pts.lat), np.inf, np.float32)
            for q in range(s1 + 1 - s0):
                v = Reader.gather(A, pos, W, q)
                out = np.fmin(out, v)   # nan (fuera del dominio) se queda nan si lo es en todas las horas
            out[~np.isfinite(out)] = np.nan
            return out
        except FileNotFoundError:
            return None
        except Exception as e:   # noqa: BLE001  (red)
            err = e
    raise RuntimeError(f"{k} {T}: {err!r}")
