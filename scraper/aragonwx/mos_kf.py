"""AROME-Aragón, modelo NUEVO EN PRUEBAS (filtro de Kalman), en paralelo al de producción (mos.py) y sin tocarlo.

Lo eligió y verificó el estudio de diciembre de 2026 (variante «kf_mod»). Para cada punto s y día T:

  medida − AROME a 250 m = x(s,T)'w + b(s) + R(s,T)·c(s) + d(s,T) + D(s,T) + ruido

  x   columnas conocidas la víspera: rasgos de la noche y del relieve de mos.py, campos de AROME 0,025° y la mínima de
      otros seis modelos (ICON-EU, UKMO, IFS, AIFS, ARPEGE, DMI, KNMI) y de AROME HD 12Z y 15Z
  w   sus pesos; b, c sesgos persistentes del lugar (c en noches radiativas); d, D error de los últimos días (corto y
      largo alcance), que se olvida cada día. b, c, d y D son campos espaciales: un píxel sin estación es un punto que
      nunca se mide, y su valor sale del de las estaciones según la distancia, la altitud y la posición en el relieve.

El estado se recalcula cada vez recorriendo todos los días archivados (days/D.npz: columnas, medida y AROME en las
estaciones medidas), así que no hay que guardar matrices grandes. Lee el almacén de producción (rama «mos») sin
escribir en él y publica en la rama «mos-kf»: fc/D.png (mismo código que mos.py), fc/D_st.json (en estaciones) y
summary.json (verificación frente al modelo de producción y AROME en las mismas estaciones).

Constantes congeladas del laboratorio (escalas, centrados, medias): assets/mos_kf.json.
"""
import argparse
import json
import shutil
import sys
import tempfile
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import numpy as np

from . import mos as M
from . import mos_kf_models as MK
from .common import dump_json, log

ROOT = Path(__file__).resolve().parents[2]
CONF = ROOT / "assets" / "mos_kf.json"
KX, KY = 111.32 * np.cos(np.radians(41.4)), 110.57
IPHYS = [i for i, (*_, g) in enumerate(M.F3) if g == "phys"]
IREG = [len(M.F3) + r * len(M.REG_FEATS) + j for r in range(len(M.REGIMES)) for j, k in enumerate(M.REG_FEATS) if k != "eve"]
VERSION = 1


class Stop(Exception):
    pass


# ------------------------------------------------------------------ lo que calcula mos.py (sin tocarlo)
def capture(store, now_doc, today):
    """Variables de mos.run() justo antes de aprender, sobre una copia del almacén y sin descargar nada de AROME ni del
    satélite: las medidas son las que ya guardó producción (obs/D.json)."""
    from . import mos_data as D
    tmp = Path(tempfile.mkdtemp(prefix="moskf_"))
    for sub in ("arome", "obs", "sat", "snow"):
        if (store / sub).exists():
            shutil.copytree(store / sub, tmp / sub)
    if (store / "summary.json").exists():
        shutil.copy(store / "summary.json", tmp / "summary.json")

    def obs_day(d, today_, st, history_dir, now_doc_, meta, dups, aemet):
        p = store / "obs" / f"{d}.json"
        o = json.loads(p.read_text()) if p.exists() else {}
        return {s: v for s, v in o.items() if s not in dups}

    got = {}
    orig = (M.learn, M.obs_day, M.runs_available, D.sat_fog_day, D.ims_snow)

    def learn(*a, **k):
        got.update(sys._getframe(1).f_locals)
        raise Stop

    M.learn, M.obs_day, M.runs_available = learn, obs_day, set
    D.sat_fog_day = D.ims_snow = lambda *a, **k: None
    try:
        M.run(tmp, ROOT / "history", now_doc, today=today)
    except Stop:
        pass
    finally:
        M.learn, M.obs_day, M.runs_available, D.sat_fog_day, D.ims_snow = orig
        shutil.rmtree(tmp, ignore_errors=True)
    if not got:
        raise RuntimeError("mos.run() no ha llegado a aprender (¿sin días con medidas?)")
    return got


class _Zero:
    mean = 0.0


# ------------------------------------------------------------------ columnas
class Where:
    """Puntos (estaciones: vectores) o el MDT entero (campos H×W) con lo que piden las columnas."""

    def __init__(self, L, lat=None, lon=None, alt=None):
        G = L["G"]
        self.G, self.px = G, lat is None
        if self.px:
            self.shape = G.z.shape
            self.lat = np.broadcast_to(G.lat[:, None], self.shape)
            self.lon = np.broadcast_to(G.lon[None, :], self.shape)
            self.z = G.z.astype(float)
            self.zs = G.zs
            TP = G.terrain_px()
            self.terr = [TP[..., k] for k in range(4)]
            self.st = lambda k: G.st[k]
        else:
            self.lat, self.lon, self.alt = (np.asarray(a, float) for a in (lat, lon, alt))
            self.shape = self.lat.shape
            self.z, self.zs = G.alt_at(self.lat, self.lon, self.alt)
            self.terr = list(G.terrain_at(self.lat, self.lon, self.alt).T)
            r, c = G.rc(self.lat, self.lon)
            self.st = lambda k: G.st[k][r, c]

    def points(self):
        if getattr(self, "_p", None) is None:
            self._p = MK.Points(self.lat, self.lon)
        return self._p

    def aro(self, L, T):
        G, A, geo = L["G"], L["AR"][T], L["geo"]
        return M.aro_px(G, A, geo).astype(float) if self.px else M.aro_at(G, A, geo, self.lat, self.lon, self.alt)

    def n25(self, L, T, k):
        nn = L["NN"].get(T)
        if nn is None or k not in nn.f:
            return np.full(self.shape, np.nan)
        return nn.px(k, self.G).astype(float) if self.px else nn.at(k, self.lat, self.lon)


def models_at(W, T):
    """{clave: (mínima, relieve del modelo)} en los puntos de W; None si falta la pasada."""
    out = {}
    pts = W.points()
    for k in MK.MODELS:
        try:
            tn = MK.tmin(k, T, pts)
        except Exception as e:   # noqa: BLE001
            log(f"  KF: {k} {T}: {e}")
            tn = None
        if tn is None:
            out[k] = None
            log(f"  KF: sin {k} para {T} (se rellena)")
            continue
        out[k] = (tn.reshape(W.shape).astype(float), MK.hsurf(k, pts).reshape(W.shape).astype(float))
    return out


def model_anom(C, W, mods, aT):
    """Mínima de cada modelo llevada a la altitud del punto (−6,5 °C/km) menos AROME a 250 m, con los huecos rellenos
    como en el laboratorio (media de ICON-EU, UKMO e IFS más la diferencia habitual del modelo)."""
    A = {}
    for k in MK.MODELS:
        if mods.get(k) is None:
            A[k] = np.full(W.shape, np.nan)
        else:
            tn, zm = mods[k]
            A[k] = tn + M.LAPSE * (W.z - zm) - aT
    with np.errstate(all="ignore"):
        ref = np.nanmean([A[c] for c in ("icon", "ukmo", "ifs")], 0)
    for k in MK.MODELS:
        h = np.isnan(A[k])
        if h.any():
            A[k] = np.where(h, ref + C["m"][k]["off"], A[k])
    return A


def columns(C, L, T, W, mods, regional_med):
    """Generador (nombre, columna) en el orden de C["names"]; también devuelve aT y R al final por atributos de W."""
    G = L["G"]
    if T - timedelta(days=1) not in L["EF"]:
        L["EF"][T - timedelta(days=1)] = _Zero()   # solo da p1/pb/m1, que no se usan
    aT = W.aro(L, T)
    aP = W.aro(L, T - timedelta(days=1)) if T - timedelta(days=1) in L["AR"] else aT
    if W.px:
        fc = L["fog_inputs"](T)
    else:
        fc = L["fog_inputs"](T, (W.lat, W.lon, W.alt))
    fogp = M.fog_prob(L["fog_model"](T), fc) if fc is not None else None
    del fc
    zero = np.zeros(W.shape)
    v = L["inputs3"](T, None if W.px else (W.lat, W.lon, W.alt), zero, zero, aT, aP, fogp)
    v.update(p1=zero, pb=zero, m1=0.0, invn=0.0, eve=zero, evec=zero, evetd=zero)
    reg = L["REG"].get(T, ("mixed",))[0]
    R, Cl = np.nan_to_num(v["R"]), v["C"]
    W.aT, W.R = aT, R
    out = {}
    cols = M.feats3(v, reg)
    for i in IPHYS:
        out[M.F3K[i]] = cols[i]
    for i in IREG:
        out[f"reg{i}"] = cols[i]
    del cols, v
    # fijas del lugar
    base = dict(uno=np.ones(W.shape), z=W.z / 1000, dz=W.terr[0], t1=W.terr[1], t3=W.terr[2], t10=W.terr[3],
                lat=W.lat, lon=W.lon, **{k: W.st(k) for k in ("svf", "drain", "urban", "wet", "crop", "tree")})
    for k, a in base.items():
        f = C["f"][k]
        out["f_" + k] = np.nan_to_num(np.asarray(a, float), nan=f["fill"]) - f["mean"]
    # AROME y su noche a 0,025°
    for k, A in {"aT": lambda: aT, "dT": lambda: aT - aP, "RaT": lambda: R * aT, "ws": lambda: W.n25(L, T, "ws_mean"),
                 "blh": lambda: W.n25(L, T, "blh"), "tdd": lambda: W.n25(L, T, "tdd_dawn"), "invA": lambda: W.n25(L, T, "inv"),
                 "clear": lambda: W.n25(L, T, "clear"), "clA": lambda: W.n25(L, T, "cl_dawn")}.items():
        a = C["a"][k]
        if a["mu"] is None or not a["s"]:
            out["a_" + k] = zero   # en el laboratorio no había ese campo: columna a cero
        else:
            out["a_" + k] = np.clip(np.nan_to_num((A() - a["mu"]) / a["s"]), -4, 4)
    # relieve real frente al de AROME HD y al suavizado
    za = mods.get("_za")
    dh = np.clip(np.nan_to_num(W.z - za) / 1000, -.3, .15) if za is not None else zero
    zp = np.clip((W.z - W.zs) / 1000, 0, .15)
    for n, a in (("h_dh", dh), ("h_dzp", zp)):
        out[n], out[n + "R"], out[n + "C"] = a, a * R, a * Cl
    # otros modelos: media regional del día y anomalía local
    A = model_anom(C, W, mods, aT)
    for k in MK.MODELS:
        out[f"m_{k}_r"] = np.full(W.shape, np.nan_to_num(regional_med[k] - C["m"][k]["mu"]))
        out[f"m_{k}_l"] = np.clip(np.nan_to_num(A[k] - regional_med[k]), -6, 6)
    if W.px:   # el MDT entero: en simple precisión para no gastar memoria
        out = {k: np.asarray(v, np.float32) for k, v in out.items()}
    return out


def regional(C, L, T):
    """Media regional de cada modelo (menos AROME a 250 m) sobre las estaciones fijas del laboratorio."""
    R, ex = C["regional"], set(C["excluded_ids"])   # en el laboratorio, las excluidas no tenían otros modelos
    k = [i for i, s in enumerate(R["ids"]) if s not in ex]
    W = Where(L, [R["lat"][i] for i in k], [R["lon"][i] for i in k], [np.nan if R["alt"][i] is None else R["alt"][i] for i in k])
    mods = models_at(W, T)
    aT = W.aro(L, T)
    A = model_anom(C, W, mods, aT)
    with np.errstate(all="ignore"):
        return {k: float(np.nanmean(A[k])) if np.isfinite(A[k]).any() else np.nan for k in MK.MODELS}, mods


def station_matrix(C, L, T, W):
    """Columnas (n × ncol) en las estaciones de W."""
    med, _ = regional(C, L, T)
    mods = models_at(W, T)
    if all(mods[k] is None for k in MK.MODELS):
        raise RuntimeError(f"ningún modelo para {T}")
    mods["_za"] = MK.hsurf("ar12", W.points()).astype(float)
    cols = columns(C, L, T, W, mods, med)
    X = np.stack([cols[n] for n in C["names"]], 1)
    return X, W.aT, W.R, sum(mods[k] is not None for k in MK.MODELS)


# ------------------------------------------------------------------ el filtro
def kern(D, dz, dt, s, Lk, p):
    return s * s * np.exp(-D / Lk - dz / p["hz"] - dt / p["ht"])


class Filter:
    """Filtro de Kalman del laboratorio (lab/codigo/modelo.py: filtro), con días de estaciones variables."""

    def __init__(self, C, st):
        self.C, self.p = C, C["params"]
        self.lat, self.lon, self.alt = (np.asarray(st[k], float) for k in ("lat", "lon", "alt"))
        self.ids = st["ids"]
        self.z, self.t3 = st["z"], st["t3"]
        self.x, self.y = self.lon * KX, self.lat * KY
        self.sc = np.asarray(C["sc"])
        self.grp = np.asarray(C["grp"])
        self.names = C["names"]

    def K(self):
        p, n = self.p, len(self.ids)
        D = np.hypot(self.x[:, None] - self.x, self.y[:, None] - self.y)
        dz = np.abs(self.z[:, None] - self.z) / 1000
        dt = np.abs(self.t3[:, None] - self.t3)
        I = np.eye(n)
        return (kern(D, dz, dt, p["s_b"], p["L_b"], p) + p["t_b"] ** 2 * I,
                kern(D, dz, dt, p["s_c"], p["L_c"], p) + p["t_c"] ** 2 * I,
                kern(D, dz, dt, p["s_d"], p["L_d"], p) + p["t_d"] ** 2 * I,
                p["s_D"] ** 2 * np.exp(-D / p["L_D"]))

    def run(self, days, train, G, upto=None):
        """days: lista ordenada de (T, idx, X, E, R). Devuelve el estado tras el último día y la previsión de cada día
        en sus estaciones (con lo sabido hasta la víspera)."""
        from scipy.linalg import cho_factor, cho_solve, solve_triangular
        p, n = self.p, len(self.ids)
        P0 = {"s_w": .25, "s_reg": .12, "s_m": .1, "s_e": .12, "s_g": 0., "pm": 0.}
        p = {**P0, **p}
        Kb, Kc, Kd, KD = self.Ks = self.K()
        nx = len(self.names)
        sw = np.array([p["s_w"], p["s_reg"], p["s_m"], p["s_e"], p["s_g"] * .5])[self.grp]
        N = nx + 4 * n
        a = np.zeros(N)
        P = np.zeros((N, N))
        w, b, c, d, DD = slice(0, nx), *(slice(nx + i * n, nx + (i + 1) * n) for i in range(4))
        a[w] = p["pm"] * np.array([q.startswith("m_") and q.endswith(("_r", "_l")) and q not in ("m_disp_r", "m_disp_l")
                                   for q in self.names]) * self.sc
        P[w, w] = np.diag(sw ** 2)
        P[b, b] = Kb
        P[c, c] = Kc
        P[d, d] = Kd
        P[DD, DD] = KD
        preds, last = {}, None
        for T, idx, X, E, R in days:
            if last is not None:
                self._step(a, P, (T - last).days, d, DD, Kd, KD, p)
            last = T
            Xs = X / self.sc
            pred = Xs @ a[w] + a[b][idx] + R * a[c][idx] + a[d][idx] + a[DD][idx]
            preds[T] = (idx, pred)
            ok = train[idx] & np.isfinite(E)
            k = np.where(ok)[0]
            if len(k) >= 50:
                f = M.Spread(G, self.lat[idx[k]], self.lon[idx[k]], self.alt[idx[k]], E[k], list(k))
                k = np.array(sorted(f.ids), int)
            else:
                k = k[:0]
            if not len(k):
                continue
            j = idx[k]
            Xk, Rk = Xs[k], R[k]
            PH = P[:, w] @ Xk.T + P[:, nx + j] + P[:, nx + n + j] * Rk + P[:, nx + 2 * n + j] + P[:, nx + 3 * n + j]
            S = Xk @ PH[w] + PH[nx + j] + Rk[:, None] * PH[nx + n + j] + PH[nx + 2 * n + j] + PH[nx + 3 * n + j]
            inn = E[k] - pred[k]
            r = np.full(len(k), p["noise"] ** 2)
            for it in range(3):
                cf = cho_factor(S + np.diag(r), lower=True)
                al = cho_solve(cf, inn)
                if it < 2:
                    res = r * al
                    r = p["noise"] ** 2 * np.maximum(1, (5 + (res / p["noise"]) ** 2) / 6)
            a += PH @ al
            V = solve_triangular(cf[0], PH.T, lower=True)
            P -= V.T @ V
        self.a, self.P, self.last = a, P, last
        return preds

    @staticmethod
    def _step(a, P, gap, d, DD, Kd, KD, p):
        for q, K, r in ((d, Kd, p["rho"]), (DD, KD, p["rho_D"])):
            r = r ** gap
            P[q] *= r
            P[:, q] *= r
            P[q, q] += (1 - r * r) * K
            a[q] *= r

    def ahead(self, T):
        """Estado (solo la media) llevado al día T sin medidas nuevas."""
        a = self.a.copy()
        n, nx, p = len(self.ids), len(self.names), self.p
        gap = (T - self.last).days
        for i, r in ((2, p["rho"]), (3, p["rho_D"])):
            a[nx + i * n:nx + (i + 1) * n] *= r ** gap
        return a

    def pred_stations(self, a, X, R, idx):
        n, nx = len(self.ids), len(self.names)
        f = lambda i: a[nx + i * n:nx + (i + 1) * n][idx]
        return (X / self.sc) @ a[:nx] + f(0) + R * f(1) + f(2) + f(3)

    def field(self, a, Wpx, cols, R, chunk=40000):
        """Campo en el MDT: columnas por sus pesos + los cuatro campos espaciales interpolados desde las estaciones
        (media condicionada: k(píxel, estaciones)·K⁻¹·estado; la parte propia de cada estación no sale al mapa)."""
        from scipy.linalg import cho_factor, cho_solve
        n, nx, p = len(self.ids), len(self.names), self.p
        out = np.zeros(Wpx.shape)
        for i, nm in enumerate(self.names):
            if a[i] != 0:
                out += cols[nm] * (a[i] / self.sc[i])
        # (con un poco en la diagonal: dos estaciones en el mismo sitio hacen singular el campo de largo alcance)
        al = [cho_solve(cho_factor(K + 1e-6 * np.mean(np.diag(K)) * np.eye(n), lower=True), a[nx + i * n:nx + (i + 1) * n])
              for i, K in enumerate(self.Ks)]
        G = Wpx.G
        xs, ys = self.x.astype(np.float32), self.y.astype(np.float32)
        zs, ts = (self.z / 1000).astype(np.float32), self.t3.astype(np.float32)
        PX = (np.broadcast_to(G.lon[None, :], Wpx.shape) * KX).ravel().astype(np.float32)
        PY = (np.broadcast_to(G.lat[:, None], Wpx.shape) * KY).ravel().astype(np.float32)
        PZ = (Wpx.z / 1000).ravel().astype(np.float32)
        PT = np.asarray(Wpx.terr[2]).ravel().astype(np.float32)
        Rf, o = R.ravel(), out.ravel()
        for s in range(0, len(PX), chunk):
            e = slice(s, s + chunk)
            D = np.hypot(PX[e, None] - xs, PY[e, None] - ys)
            h = np.abs(PZ[e, None] - zs) / p["hz"] + np.abs(PT[e, None] - ts) / p["ht"]
            kb = p["s_b"] ** 2 * np.exp(-D / p["L_b"] - h)
            kc = p["s_c"] ** 2 * np.exp(-D / p["L_c"] - h)
            kd = p["s_d"] ** 2 * np.exp(-D / p["L_d"] - h)
            kD = p["s_D"] ** 2 * np.exp(-D / p["L_D"])
            o[e] += kb @ al[0] + Rf[e] * (kc @ al[1]) + kd @ al[2] + kD @ al[3]
        return out


# ------------------------------------------------------------------ el día a día
def load_stations(state, G):
    st = json.loads((state / "stations.json").read_text())
    alt = np.array([np.nan if a is None else a for a in st["alt"]], float)
    lat, lon = np.array(st["lat"]), np.array(st["lon"])
    z, _ = G.alt_at(lat, lon, alt)
    st["z"], st["t3"] = z, G.terrain_at(lat, lon, alt)[:, 2]
    return st


def add_stations(st, OB, G, excl):
    """Estaciones nuevas (con medida en algún día del almacén), al final de la tabla."""
    known = set(st["ids"])
    new = {}
    for d in sorted(OB):
        for s, v in OB[d].items():
            if s not in known and s not in excl and v[1] is not None and v[2] is not None and G.inside(v[1], v[2]):
                new[s] = v
    for s, v in sorted(new.items()):
        st["ids"].append(s)
        st["lat"].append(float(v[1]))
        st["lon"].append(float(v[2]))
        st["alt"].append(None if v[3] is None else float(v[3]))
    return len(new)


def archive_day(C, L, T, st, state):
    """Columnas, medida y AROME de las estaciones medidas el día T -> days/T.npz."""
    ix = {s: i for i, s in enumerate(st["ids"])}
    ob = {s: v for s, v in L["OB"][T].items() if s in ix and v[0] is not None}
    idx = np.array(sorted(ix[s] for s in ob), int)
    alt = [np.nan if st["alt"][i] is None else st["alt"][i] for i in idx]
    W = Where(L, [st["lat"][i] for i in idx], [st["lon"][i] for i in idx], alt)
    X, aT, R, nm = station_matrix(C, L, T, W)
    obs = np.array([ob[st["ids"][i]][0] for i in idx], float)
    np.savez_compressed(state / "days" / f"{T}.npz", idx=idx.astype(np.int32), X=X.astype(np.float32),
                        obs=obs.astype(np.float32), aT=aT.astype(np.float32), R=R.astype(np.float32),
                        src=np.array("prod"), nmod=np.array(nm))
    return len(idx), nm


def load_days(state):
    out = []
    for p in sorted((state / "days").glob("????-??-??.npz")):
        z = np.load(p)
        T = date.fromisoformat(p.stem)
        out.append((T, z["idx"].astype(int), z["X"].astype(float), (z["obs"] - z["aT"]).astype(float), z["R"].astype(float)))
    return out


def forecast(C, L, T, F, st, state):
    """Previsión del día T: campo a 250 m (fc/T.png) y en todas las estaciones (fc/T_st.json)."""
    G = L["G"]
    a = F.ahead(T)
    # estaciones
    alt = [np.nan if x is None else x for x in st["alt"]]
    W = Where(L, st["lat"], st["lon"], alt)
    X, aT, R, nm = station_matrix(C, L, T, W)
    ps = aT + F.pred_stations(a, X, R, np.arange(len(st["ids"])))
    # mapa
    med, _ = regional(C, L, T)
    Wp = Where(L)
    mods = models_at(Wp, T)
    mods["_za"] = MK.hsurf("ar12", Wp.points()).reshape(Wp.shape).astype(float)
    cols = columns(C, L, T, Wp, mods, med)
    del mods
    fld = Wp.aT + F.field(a, Wp, cols, Wp.R)
    del cols
    (state / "fc").mkdir(exist_ok=True)
    M.enc_png(state / "fc" / f"{T}.png", fld.astype(np.float32))
    dump_json(state / "fc" / f"{T}_st.json", {s: round(float(v), 2) for s, v in zip(st["ids"], ps) if np.isfinite(v)})
    return nm


def verify(L, T, st, state, prod, info):
    """En las estaciones medidas el día T (las de calidad del día, como producción): AROME a 250 m, el modelo de
    producción (su mapa) y el nuevo (en la estación y su mapa). late: previsión hecha ya empezado el día."""
    G = L["G"]
    ps = state / "fc" / f"{T}_st.json"
    if T not in L["EF"] or isinstance(L["EF"][T], _Zero) or not ps.exists() or not (state / "fc" / f"{T}.png").exists():
        return None
    good = L["EF"][T].ids
    ob = {s: v for s, v in L["OB"][T].items() if s in good}
    kst = json.loads(ps.read_text())
    kmap = M.dec_png(state / "fc" / f"{T}.png")
    pm = prod / "fc" / f"{T}.png"
    pa = prod / "fc" / f"{T}_arome.png"
    vmap = M.dec_png(pm) if pm.exists() else None
    amap = M.dec_png(pa) if pa.exists() else None
    rows = []
    for s, v in ob.items():
        if s not in kst:
            continue
        r, c = G.rc(v[1], v[2])
        rows.append((v[0], kst[s], kmap[r, c], vmap[r, c] if vmap is not None else np.nan,
                     amap[r, c] if amap is not None else np.nan,
                     float(M.aro_at(G, L["AR"][T], L["geo"], np.array([v[1]]), np.array([v[2]]),
                                    np.array([np.nan if v[3] is None else v[3]], float))[0]),
                     float(M.sample(L["AR"][T], L["geo"], np.array([v[1]]), np.array([v[2]]))[0])))   # AROME tal cual
    if len(rows) < 30:
        return None
    A = np.array(rows, float)
    ok = np.isfinite(A).all(1) if vmap is not None else np.isfinite(A[:, [0, 1, 2, 5, 6]]).all(1)
    A = A[ok]
    e = lambda k: {"mae": round(float(np.mean(np.abs(A[:, k] - A[:, 0]))), 3), "bias": round(float(np.mean(A[:, k] - A[:, 0])), 3)}
    out = {"day": T.isoformat(), "n": int(len(A)), "kf_st": e(1), "kf_map": e(2), "arome250": e(5), "arome": e(6)}
    iss = (info.get(T.isoformat()) or {}).get("issued")
    out["provisional"] = T >= datetime.now(M.TZ).date()
    out["late"] = bool(iss and iss > datetime(T.year, T.month, T.day, tzinfo=M.TZ).timestamp())
    if vmap is not None:
        out["prod_map"] = e(3)
    if amap is not None:
        out["arome_map"] = e(4)
    return out


def run(prod, state, now_doc, today=None, force=False):
    C = json.loads(CONF.read_text())
    today = today or datetime.now(M.TZ).date()
    state.mkdir(parents=True, exist_ok=True)
    (state / "days").mkdir(exist_ok=True)
    log("  KF: leyendo el almacén de producción")
    L = capture(prod, now_doc, today)
    G = L["G"]
    excl = set(C["excluded_ids"])
    stj = json.loads((state / "stations.json").read_text())
    nn = add_stations(stj, L["OB"], G, excl)
    if nn:
        log(f"  KF: {nn} estaciones nuevas")
        dump_json(state / "stations.json", stj)
    st = load_stations(state, G)
    # 1) archivo de los días con medidas (los últimos 4 se rehacen: el histórico aún puede cambiar)
    for T in sorted(L["OB"]):
        if T >= today or len(L["OB"][T]) < 50 or T not in L["AR"]:
            continue
        p = state / "days" / f"{T}.npz"
        if p.exists() and (T < today - timedelta(days=4) or str(np.load(p)["src"]) == "lab"):
            continue
        try:
            n, nm = archive_day(C, L, T, st, state)
            log(f"  KF: archivado {T} ({n} estaciones, {nm} modelos)")
        except Exception as e:   # noqa: BLE001
            log(f"  KF: no se ha podido archivar {T}: {e}")
    # 2) el filtro sobre todo el archivo
    days = load_days(state)
    train = np.array([s not in excl for s in st["ids"]])
    F = Filter(C, st)
    preds = F.run(days, train, G)
    log(f"  KF: filtro con {len(days)} días ({days[0][0]} a {F.last}), {len(st['ids'])} estaciones")
    # 3) previsiones: hoy si falta (la de la víspera es la que vale) y mañana siempre que se pueda
    made = []
    old = json.loads((state / "summary.json").read_text()) if (state / "summary.json").exists() else {}
    pinfo = (json.loads((prod / "summary.json").read_text()).get("fc_info", {})
             if (prod / "summary.json").exists() else {})
    for T in (today, today + timedelta(days=1)):
        if T not in L["AR"] or T <= F.last:
            continue
        if T <= today and (state / "fc" / f"{T}.png").exists() and not force:
            continue
        # mañana: se emite con la misma pasada de AROME que el de producción y, una vez hecha con ella, no se rehace
        # (la de 15Z llega ~21:45: los dos modelos salen a la vez y con los mismos datos)
        prun = (pinfo.get(T.isoformat()) or {}).get("run")
        if (T > today and not force and (state / "fc" / f"{T}.png").exists()
                and prun and (old.get("fc_info", {}).get(T.isoformat()) or {}).get("run") == prun):
            log(f"  KF: previsión del {T} ya emitida con la pasada {prun}")
            continue
        try:
            nm = forecast(C, L, T, F, st, state)
            made.append(T.isoformat())
            log(f"  KF: previsión del {T} ({nm} modelos)")
        except Exception as e:   # noqa: BLE001
            log(f"  KF: previsión del {T} fallida: {type(e).__name__}: {e}")
    # 4) verificación y resumen
    ver = {v["day"]: v for v in old.get("verif", [])}
    info = old.get("fc_info", {})
    for T in made:
        info[T] = {"issued": int(datetime.now(timezone.utc).timestamp()), "last_obs": F.last.isoformat(),
                   "run": (pinfo.get(T) or {}).get("run")}
    for T in sorted(L["OB"]):
        if T <= today:   # hoy, provisional (la mínima puede bajar aún)
            try:
                v = verify(L, T, st, state, prod, info)
            except Exception as e:   # noqa: BLE001
                v = None
                log(f"  KF: verificación {T}: {e}")
            if v:
                ver[v["day"]] = v
                log(f"  KF: {T} n={v['n']} AROME250 {v['arome250']['mae']} producción {v.get('prod_map', {}).get('mae')} "
                    f"nuevo (mapa) {v['kf_map']['mae']} nuevo (estación) {v['kf_st']['mae']}")
    for p in (state / "fc").glob("*"):
        if date.fromisoformat(p.name[:10]) < today - timedelta(days=M.KEEP_FC):
            p.unlink()
    G_ = G
    summary = {"version": VERSION, "generated": int(datetime.now(timezone.utc).timestamp()), "today": today.isoformat(),
               "grid": {"bbox": [G_.S, G_.W, G_.N, G_.E], "step": G_.step, "w": G_.Wd, "h": G_.H, "enc": "t40x2.5"},
               "fc": sorted({p.name[:10] for p in (state / "fc").glob("????-??-??.png")}),
               "fc_info": {k: v for k, v in info.items() if (state / "fc" / f"{k}.png").exists()},
               "days": len(days), "first": days[0][0].isoformat(), "first_live": min(info) if info else None, "last_obs": F.last.isoformat(), "stations": len(st["ids"]),
               "weights": {n: round(float(F.a[i] / F.sc[i]), 4) for i, n in enumerate(F.names) if n.startswith("m_")},
               "verif": [ver[k] for k in sorted(ver)]}
    dump_json(state / "summary.json", summary)
    return summary


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--prod", type=Path, required=True, help="almacén de producción (rama mos), solo lectura")
    ap.add_argument("--state", type=Path, required=True, help="rama mos-kf")
    ap.add_argument("--now", type=Path, required=True)
    ap.add_argument("--today")
    ap.add_argument("--force", action="store_true")
    a = ap.parse_args()
    run(a.prod, a.state, json.loads(a.now.read_text()), date.fromisoformat(a.today) if a.today else None, a.force)


if __name__ == "__main__":
    main()
