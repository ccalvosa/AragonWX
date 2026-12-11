"""
Modelo propio de mínimas para Aragón (proyecto «AROME-Aragón», solo en el modo de edición).

Idea: AROME acierta la situación general pero no el detalle del relieve aragonés (fondos de valle,
inversiones, laderas): su relieve está suavizado a ~1-2 km y sus errores de mínima se repiten de un día
para otro mientras dura una situación (sobre todo con inversión). El modelo:

  1. Archivo: para cada día D, la mínima que daba la última pasada de AROME del día anterior (18Z de
     D-1; si no, 15Z o 12Z), recortada al MDT de Aragón (assets/dem.json, 0,0025°).
  2. Campo de error de cada día pasado d: error en las estaciones e = observada − AROME (con control de
     calidad: sin deficientes, sin repetidas, sin las que se salen de la tendencia del día), explicado
     por el relieve (regresión con cresta: diferencia entre el MDT real y el relieve suavizado de AROME,
     posición topográfica a 1, 3 y 10 km) más lo que queda, repartido con una gaussiana de MOS_L km.
     Se evalúa en cada píxel de 250 m: así baja la resolución a la del MDT.
  3. Previsión para T (con lo que se sabe la víspera): AROME(T) + w1·E(T-1) + w2·media E(T-2…T-7)
     + w3·E(T-1)·cambio + w4·E(T-1)·inversión, con «cambio» = |AROME(T) − AROME(T-1)| / 4 °C (si cambia
     la masa de aire, el error de ayer vale menos) e «inversión» la observada ayer en la depresión del
     Ebro (pendiente de la mínima con la altitud, 0 a 1 para 0 a +10 °C/km). Los pesos se aprenden con
     los días anteriores a T (mínimos cuadrados con cresta hacia PRIOR).
  4. Verificación de cada día con las mínimas observadas, por redes, frente a AROME.

Almacén (rama «mos»): arome/D.png (mínima de AROME, código (t+40)·2,5), fc/D.png (la nuestra, igual),
summary.json (verificación, pesos, inversiones, días disponibles).
"""
import argparse
import io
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
MOS_L, MOS_G0 = 12.0, 0.3          # km de la gaussiana del resto; peso «sin estaciones» (vuelve a la tendencia)
RIDGE = 0.5                        # cresta de la regresión del error con el relieve (por estación)
PRIOR = np.array([0.7, 0.3, 0.2, -0.3, 0.2])
NW = len(PRIOR)
PRIOR_K = 300.0                    # cuánto pesa el PRIOR (equivale a ~300 estaciones·día)
BAD = 5.0                          # °C de más sobre la tendencia del día: estación descartada ese día
INV_BOX = (40.8, 42.3, -1.9, 0.6)  # depresión del Ebro (S, N, W, E) para la inversión
INV_ZMAX = 1000
KEEP_FC = 90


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

    def rc(self, lat, lon):
        r = np.clip(((self.N - np.asarray(lat)) / self.step).astype(int), 0, self.H - 1)
        c = np.clip(((np.asarray(lon) - self.W) / self.step).astype(int), 0, self.Wd - 1)
        return r, c

    def feats_px(self):
        """Predictores (km) en todos los píxeles: [dz, t1, t3, t10]."""
        z = self.z
        return np.stack([(z - self.zs), (z - self.m1), (z - self.m3), (z - self.m10)], -1) * 0.001

    def feats_at(self, lat, lon, alt):
        """En estaciones: con su altitud real si la hay."""
        r, c = self.rc(lat, lon)
        z = np.where(np.isfinite(alt) & (np.asarray(alt) > -100), alt, self.z[r, c])
        return np.stack([z - self.zs[r, c], z - self.m1[r, c], z - self.m3[r, c], z - self.m10[r, c]], -1) * 0.001


# ------------------------------------------------------------------ AROME
SUB = None   # (filas, columnas) del recorte de arome.py que cubre el MDT


def arome_grid(G):
    """AROME nativo (0,01°) en el recorte de arome.py: filas desde N=45 hacia el sur, columnas desde W=-10,5."""
    from . import arome as A
    r0, r1 = round((A.N - G.N) / A.STEP) - 1, round((A.N - G.S) / A.STEP) + 2
    c0, c1 = round((G.W - A.W) / A.STEP) - 1, round((G.E - A.W) / A.STEP) + 2
    return (slice(r0, r1), slice(c0, c1)), (A.N - r0 * A.STEP, A.W + c0 * A.STEP, A.STEP)


def sample(arr, geo, lat, lon):
    """Bilineal de una rejilla (N0, W0, paso) en puntos."""
    N0, W0, st = geo
    fy, fx = (N0 - np.asarray(lat)) / st, (np.asarray(lon) - W0) / st
    j = np.clip(np.floor(fy).astype(int), 0, arr.shape[0] - 2)
    i = np.clip(np.floor(fx).astype(int), 0, arr.shape[1] - 2)
    ty, tx = np.clip(fy - j, 0, 1), np.clip(fx - i, 0, 1)
    a, b, c, d = arr[j, i], arr[j, i + 1], arr[j + 1, i], arr[j + 1, i + 1]
    return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty


def runs_available():
    from . import arome as A
    r = A.http.get(A.BUCKET + "/", params={"list-type": "2", "prefix": "pnt/", "delimiter": "/"}, timeout=30)
    r.raise_for_status()
    return set(re.findall(r"<Prefix>pnt/([^/<]+)/</Prefix>", r.text))


def pick_run(day, runs):
    """Última pasada del día anterior (18Z, 15Z o 12Z) que ya tiene todas las horas del día: (pasada,
    {hora: (url, tamaño)}, horas) o None."""
    from . import arome as A
    prev = day - timedelta(days=1)
    for hh in (18, 15, 12):
        run = f"{prev.isoformat()}T{hh:02d}:00:00Z"
        if run not in runs:
            continue
        byh = {}
        for k, (sz, _) in A.list_keys(f"pnt/{run}/arome/001/SP1/").items():
            m = re.search(r"__(\d+)H__", k)
            if m:
                byh[int(m.group(1))] = (f"{A.BUCKET}/{k}", sz)
        r0 = datetime(prev.year, prev.month, prev.day, hh, tzinfo=timezone.utc)
        loc0 = datetime(day.year, day.month, day.day, tzinfo=TZ)
        hours = [round((loc0 + timedelta(hours=k) - r0).total_seconds() / 3600) for k in range(25)]
        if all(h in byh for h in hours):
            return run, byh, hours
    return None


def arome_tn(day, G, picked):
    """Mínima del día local `day` (de 0 a 24 h) con la pasada elegida por pick_run: (campo, pasada, geo)."""
    from . import arome as A
    run, byh, hours = picked
    if True:
        sub, geo = arome_grid(G)
        tn = None
        for h in hours:
            url, size = byh[h]
            for off, length, key in A.message_table(url, size):
                if key != (0, 0, 0):
                    continue
                r = A.http.get(url, headers={"Range": f"bytes={off}-{off + length - 1}"}, timeout=120)
                r.raise_for_status()
                t = A.decode(r.content)[sub] - 273.15
                tn = t if tn is None else np.fmin(tn, t)
                break
        if tn is not None:
            return tn, run, geo
    return None, None, None


def enc_png(path, arr):
    from PIL import Image
    code = np.where(np.isfinite(arr), np.clip(np.round((arr + 40) * 2.5), 0, 254), 255).astype(np.uint8)
    Image.fromarray(code, mode="L").save(path, optimize=True)


def dec_png(path):
    from PIL import Image
    c = np.asarray(Image.open(path)).astype(np.float32)
    return np.where(c == 255, np.nan, c / 2.5 - 40)


# ------------------------------------------------------------------ observaciones
def stations(now_doc):
    """Estaciones utilizables para la mínima: {id: (lat, lon, alt, src)}; sin deficientes en la mínima y una
    por grupo de repetidas."""
    I = {c: i for i, c in enumerate(now_doc["cols"])}
    out = {}
    for r in now_doc["rows"]:
        q = r[I["q"]] or ""
        if len(q) > 1 and q[1] == "D":
            continue
        if r[I["lat"]] is None or r[I["lon"]] is None:
            continue
        out[r[I["id"]]] = (r[I["lat"]], r[I["lon"]], r[I["alt"]] if r[I["alt"]] is not None else np.nan, r[I["src"]])
    for g in now_doc.get("dup") or []:
        for sid in g[1:]:
            out.pop(sid, None)
    return out


def obs_tn(history_dir, days, now_doc, today):
    """{día: {id: mínima}} de los días cerrados (history) y de hoy (now.json, sin las ocultas por el control)."""
    out = {d: {} for d in days}
    months = {}
    for d in days:
        if d >= today:
            continue
        mk = d.strftime("%Y-%m")
        if mk not in months:
            p = Path(history_dir) / f"{mk}.json"
            months[mk] = json.loads(p.read_text()) if p.exists() else None
        h = months[mk]
        if not h or d.isoformat() not in h["days"]:
            continue
        k = h["days"].index(d.isoformat())
        for sid, v in h["data"].items():
            n = (v.get("n") or [None] * 32)[k] if isinstance(v, dict) else None
            if n is not None:
                out[d][sid] = n
    if today in out and now_doc:
        I = {c: i for i, c in enumerate(now_doc["cols"])}
        for r in now_doc["rows"]:
            if r[I["st"]] == "ok" and r[I["tn"]] is not None and not r[I.get("gap", 0)]:
                out[today][r[I["id"]]] = r[I["tn"]]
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
    # a resolución completa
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


class ErrField:
    """Error de AROME de un día: tendencia con el relieve + resto gaussiano."""

    def __init__(self, G, st, obs, A, geo):
        ids = [s for s in obs if s in st]
        lat = np.array([st[s][0] for s in ids])
        lon = np.array([st[s][1] for s in ids])
        alt = np.array([st[s][2] for s in ids], dtype=float)
        ok = (lat > G.S) & (lat < G.N) & (lon > G.W) & (lon < G.E)
        ids = [s for s, k in zip(ids, ok) if k]
        lat, lon, alt = lat[ok], lon[ok], alt[ok]
        e = np.array([obs[s] for s in ids]) - sample(A, geo, lat, lon)
        F = G.feats_at(lat, lon, alt)
        good = np.isfinite(e) & (np.abs(e) < 15)
        beta = None
        for _ in range(2):   # regresión y fuera las que se salen
            X = np.c_[np.ones(good.sum()), F[good]]
            beta = np.linalg.solve(X.T @ X + RIDGE * np.diag([0, 1, 1, 1, 1]) * good.sum() * 0.01, X.T @ e[good])
            res = e - np.c_[np.ones(len(e)), F] @ beta
            mad = np.median(np.abs(res[good])) * 1.4826 + 0.3
            good = good & (np.abs(res) < max(BAD, 3.5 * mad))
        self.beta, self.n = beta, int(good.sum())
        self.mean = float(np.mean(e[good]))   # error medio del día (sinóptico: persiste menos que el patrón)
        self.lat, self.lon, self.res = lat[good], lon[good], res[good]
        self.ids = [s for s, g in zip(ids, good) if g]

    def at(self, G, lat, lon, alt):
        F = G.feats_at(lat, lon, alt)
        return np.c_[np.ones(len(F)), F] @ self.beta + gauss_at(self.lat, self.lon, self.res, lat, lon)

    def field(self, G, FP):
        return (FP @ self.beta[1:] + self.beta[0]).astype(np.float32) + gauss_field(G, self.lat, self.lon, self.res)


def inversion(st, obs):
    """Pendiente de la mínima con la altitud en la depresión del Ebro (°C/km; > 0: inversión)."""
    S, N, W, E = INV_BOX
    pts = [(st[s][2], v) for s, v in obs.items() if s in st and S < st[s][0] < N and W < st[s][1] < E
           and np.isfinite(st[s][2]) and st[s][2] < INV_ZMAX]
    if len(pts) < 15:
        return None
    z, t = np.array(pts).T
    b = np.polyfit(z * 0.001, t, 1)[0]
    return round(float(b), 1)


# ------------------------------------------------------------------ previsión y verificación
def feats_for(E1, m1, Ebar, mb, chg, inv):
    """Columnas del modelo (cada una, vector o campo): patrón espacial del error de ayer (sin su media),
    media de ayer, patrón de los días anteriores, patrón de ayer × cambio de masa de aire y × inversión."""
    invn = 0.0 if inv is None else min(1.0, max(0.0, inv / 10))
    P1 = E1 - m1
    return [P1, np.full_like(P1, m1) if hasattr(P1, "shape") else m1, Ebar - mb, P1 * chg, P1 * invn]


def learn(rows):
    """Pesos por mínimos cuadrados con cresta hacia PRIOR. rows: lista de (X (n×4), y (n))."""
    if not rows:
        return PRIOR.copy()
    X = np.vstack([r[0] for r in rows])
    y = np.concatenate([r[1] for r in rows])
    k = PRIOR_K
    w = np.linalg.solve(X.T @ X + k * np.eye(NW), X.T @ y + k * PRIOR)
    return np.clip(w, -1.5, 1.5)


def stats(err):
    err = np.asarray(err, dtype=float)
    if not len(err):
        return None
    return {"bias": round(float(err.mean()), 2), "mae": round(float(np.abs(err).mean()), 2),
            "rmse": round(float(np.sqrt((err ** 2).mean())), 2)}


def run(store, history_dir, now_doc, backfill=False, today=None):
    """Actualiza el almacén: archivo de AROME (si falta), previsión para mañana (y la de hoy si falta),
    verificación de los días con observación."""
    store = Path(store)
    (store / "arome").mkdir(parents=True, exist_ok=True)
    (store / "fc").mkdir(parents=True, exist_ok=True)
    today = today or datetime.now(TZ).date()
    G = Grid()
    sub, geo = arome_grid(G)
    meta_p = store / "arome" / "meta.json"
    ameta = json.loads(meta_p.read_text()) if meta_p.exists() else {}
    runs = None
    # 1) archivo de AROME: días de los que aún haya pasada en el almacén de Météo-France
    try:
        runs = runs_available()
    except Exception as e:   # noqa: BLE001
        log(f"  MOS: sin lista de pasadas ({e})")
    if runs:
        first = min(datetime.strptime(r[:10], "%Y-%m-%d").date() for r in runs) + timedelta(days=1)
        d = first if backfill else today
        while d <= today + timedelta(days=1):
            p = store / "arome" / f"{d.isoformat()}.png"
            picked = None if (p.exists() and d < today) else pick_run(d, runs)   # los pasados no cambian
            if picked and (not p.exists() or ameta.get(d.isoformat()) != picked[0]):
                tn, run_id, g2 = arome_tn(d, G, picked)
                if tn is not None:
                    enc_png(p, tn)
                    ameta[d.isoformat()] = run_id
                    dump_json(meta_p, ameta)
                    log(f"  MOS: AROME {d} (pasada {run_id})")
            d += timedelta(days=1)
    have = sorted(date.fromisoformat(p.stem) for p in (store / "arome").glob("*.png"))
    if not have:
        return None
    AR = {d: dec_png(store / "arome" / f"{d.isoformat()}.png") for d in have}
    st = stations(now_doc)
    days = [d for d in have if d <= today]
    OB = obs_tn(history_dir, days, now_doc, today)
    EF = {}
    for d in days:
        if len(OB.get(d, {})) >= 50:
            try:
                EF[d] = ErrField(G, st, OB[d], AR[d], geo)
            except Exception as e:   # noqa: BLE001
                log(f"  MOS: error del {d}: {e}")
    INV = {d: inversion(st, OB[d]) for d in days if OB.get(d)}

    def station_X(T, ids):
        lat = np.array([st[s][0] for s in ids])
        lon = np.array([st[s][1] for s in ids])
        alt = np.array([st[s][2] for s in ids], dtype=float)
        f1 = EF[T - timedelta(days=1)]
        E1 = f1.at(G, lat, lon, alt)
        older = [EF[T - timedelta(days=k)] for k in range(2, 8) if T - timedelta(days=k) in EF] or [f1]
        Eb = np.mean([f.at(G, lat, lon, alt) for f in older], 0)
        mb = float(np.mean([f.mean for f in older]))
        aT, aP = sample(AR[T], geo, lat, lon), sample(AR[T - timedelta(days=1)], geo, lat, lon)
        chg = np.minimum(1, np.abs(aT - aP) / 4)
        return np.stack(feats_for(E1, f1.mean, Eb, mb, chg, INV.get(T - timedelta(days=1))), 1), aT

    # 2) verificación (pesos aprendidos solo con los días anteriores: previsión honesta)
    ver, train, wlast = [], [], PRIOR.copy()
    for T in days:
        if T - timedelta(days=1) not in EF or T not in AR or len(OB.get(T, {})) < 50:
            continue
        ids = [s for s in OB[T] if s in st and G.S < st[s][0] < G.N and G.W < st[s][1] < G.E]
        if T in EF:
            ids = [s for s in ids if s in set(EF[T].ids)]   # mismas estaciones de calidad que el error del día
        X, aT = station_X(T, ids)
        obs = np.array([OB[T][s] for s in ids])
        w = learn(train)
        ours = aT + X @ w
        ea, eo = aT - obs, ours - obs
        good = np.isfinite(ea) & np.isfinite(eo)
        nets = {}
        for s, a, o, g in zip(ids, ea, eo, good):
            if g:
                nets.setdefault(st[s][3], ([], []))
                nets[st[s][3]][0].append(a)
                nets[st[s][3]][1].append(o)
        Fst = G.feats_at(np.array([st[s][0] for s in ids]), np.array([st[s][1] for s in ids]),
                         np.array([st[s][2] for s in ids], dtype=float))
        valley = Fst[:, 2] < -0.03   # 30 m por debajo de la media en 3 km: fondo de valle
        ver.append({"day": T.isoformat(), "provisional": T >= today, "n": int(good.sum()),
                    "arome": stats(ea[good]), "ours": stats(eo[good]),
                    "valley": {"n": int((good & valley).sum()), "arome": stats(ea[good & valley]), "ours": stats(eo[good & valley])},
                    "nets": {k: {"n": len(v[0]), "arome": stats(v[0]), "ours": stats(v[1])} for k, v in sorted(nets.items())},
                    "inv_obs": INV.get(T), "inv_prev": INV.get(T - timedelta(days=1)),
                    "inv_arome": _slope_at(st, ids, aT), "inv_ours": _slope_at(st, ids, ours),
                    "w": [round(float(x), 2) for x in w]})
        if T < today:
            train.append((X[good], (obs - aT)[good]))
        wlast = learn(train)
    # 3) previsión (campo) para hoy y mañana
    FP = G.feats_px()
    fc_days = []
    for T in (today, today + timedelta(days=1)):
        if T not in AR or T - timedelta(days=1) not in EF or T - timedelta(days=1) not in AR:
            continue
        f1 = EF[T - timedelta(days=1)]
        E1 = f1.field(G, FP)
        older = [EF[T - timedelta(days=k)] for k in range(2, 8) if T - timedelta(days=k) in EF] or [f1]
        Eb = np.mean([f.field(G, FP) for f in older], 0)
        mb = float(np.mean([f.mean for f in older]))
        lat2 = np.repeat(G.lat, G.Wd)
        lon2 = np.tile(G.lon, G.H)
        aT = sample(AR[T], geo, lat2, lon2).reshape(G.H, G.Wd)
        aP = sample(AR[T - timedelta(days=1)], geo, lat2, lon2).reshape(G.H, G.Wd)
        # AROME a 250 m: con su propio gradiente (−6,5 °C/km) entre su relieve suavizado y el real
        aT_hr = aT - 6.5 * (G.z - G.zs) * 0.001
        chg = np.minimum(1, np.abs(aT - aP) / 4)
        F = feats_for(E1, f1.mean, Eb, mb, chg, INV.get(T - timedelta(days=1)))
        w = wlast
        ours = aT + sum(wi * f for wi, f in zip(w, F))
        enc_png(store / "fc" / f"{T.isoformat()}.png", ours)
        enc_png(store / "fc" / f"{T.isoformat()}_arome.png", aT_hr)
        fc_days.append(T.isoformat())
        log(f"  MOS: previsión de mínimas para el {T} (pesos {np.round(w, 2).tolist()})")
    for p in (store / "fc").glob("*.png"):   # se guardan KEEP_FC días
        if date.fromisoformat(p.stem[:10]) < today - timedelta(days=KEEP_FC):
            p.unlink()
    fcs = sorted({p.stem[:10] for p in (store / "fc").glob("*.png")})
    summary = {"generated": int(datetime.now(timezone.utc).timestamp()), "today": today.isoformat(),
               "grid": {"bbox": [G.S, G.W, G.N, G.E], "step": G.step, "w": G.Wd, "h": G.H, "enc": "t40x2.5"},
               "fc": fcs, "arome_runs": ameta, "weights": [round(float(x), 3) for x in wlast],
               "weights_names": ["patrón del error de ayer", "error medio de ayer", "patrón del error de los 6 días anteriores",
                                 "patrón de ayer × cambio de masa de aire", "patrón de ayer × inversión de ayer"],
               "inv_obs": {d.isoformat(): v for d, v in INV.items()},
               "verif": ver}
    dump_json(store / "summary.json", summary)
    return summary


def _slope_at(st, ids, t):
    S, N, W, E = INV_BOX
    pts = [(st[s][2], v) for s, v in zip(ids, t) if S < st[s][0] < N and W < st[s][1] < E
           and np.isfinite(st[s][2]) and st[s][2] < INV_ZMAX and np.isfinite(v)]
    if len(pts) < 15:
        return None
    z, v = np.array(pts).T
    return round(float(np.polyfit(z * 0.001, v, 1)[0]), 1)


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
            log(f"  {v['day']}{' (prov.)' if v['provisional'] else ''}: n={v['n']} AROME {v['arome']} "
                f"nuestro {v['ours']} inversión obs {v['inv_obs']}")


if __name__ == "__main__":
    main()
