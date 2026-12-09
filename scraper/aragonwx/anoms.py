"""
Normal de hoy (máxima y mínima) en las estaciones NO oficiales, para su anomalía en la web.

1) Normal interpolada: las normales diarias de AEMET (assets/normals.json: media y tres armónicos
   anuales por estación) se interpolan a cada estación con el relieve. En cada estación, regresión
   ponderada por distancia (gaussiana de L km) de los 7 coeficientes frente a la altitud y la
   posición topográfica a ±3 y ±10 km (MDT de Aragón), con cresta; lo que no explica se reparte
   por inverso de la distancia al cuadrado. Por encima de la más alta de sus referencias no se
   extrapola: se baja con un gradiente fijo (6 °C/km la máxima, 4 °C/km la mínima). Es lineal en los coeficientes: da la normal de
   cualquier día. Dejando una fuera (84 estaciones de AEMET de Aragón y franja): error medio
   0,7 °C en la máxima y 1 °C en la mínima de diciembre; 0,9 en julio.
2) Corrección con su histórico: cada día de los últimos ~120, lo esperado en la estación es su
   normal interpolada más la anomalía de ese día de las estaciones de AEMET cercanas
   (aemet-explorer, recent.json). La mediana de (medido − esperado) es el desfase propio de la
   estación (sitio, exposición, inversiones que el relieve no ve, sesgo del aparato). Se aplica
   si hay ≥ MIN_DAYS días y es estable (las dos mitades del periodo no difieren más de MAX_DRIFT
   y la dispersión no pasa de MAX_SPREAD).

Resultado por estación: [normal máx., calidad, normal mín., calidad]; calidad «c» corregida con
su histórico, «i» solo interpolada (menos fiable).
"""

import json
from datetime import date, timedelta
from pathlib import Path

from .common import ROOT, UA_BOT, log, session

RECENT = "https://ccalvosa.github.io/aemet-explorer/data/recent.json"
L_KM, RIDGE, L_ANOM = 30.0, 0.05, 40.0
MIN_DAYS, MAX_DRIFT, MAX_SPREAD = 30, 1.5, 3.0
# por encima de las estaciones de AEMET de referencia (en el Pirineo no hay ninguna con normal por
# encima de ~1300 m) la regresión no extrapola: se evalúa a la altitud de la más alta de las cercanas
# y se baja con un gradiente fijo (°C/km; máxima, mínima). Sin esto, La Renclusa (2134 m) salía con
# una máxima normal de diciembre de 10,4 °C, la de los valles.
LAPSE_X, LAPSE_N, NEAR_G = 6.0, 4.0, 0.05
KX, KY = 83.5, 110.57


def _np():
    import numpy as np
    return np


def _dem():
    """altitud, TPI a 3 y 10 km (m) del MDT de Aragón y su metadato"""
    np = _np()
    from PIL import Image
    meta = json.loads((ROOT / "assets" / "dem.json").read_text())
    a = np.asarray(Image.open(ROOT / "assets" / "dem.png").convert("RGB"), dtype=np.int32)
    Z = (a[..., 0] * 256 + a[..., 1] - meta["offset"]).astype(float)
    H, W = Z.shape
    S = np.zeros((H + 1, W + 1))
    S[1:, 1:] = Z.cumsum(0).cumsum(1)

    def tpi(km):
        st = meta["step"]
        ry, rx = max(1, round(km / (st * KY))), max(1, round(km / (st * KX)))
        r, c = np.arange(H), np.arange(W)
        r0, r1 = np.clip(r - ry, 0, H), np.clip(r + ry + 1, 0, H)
        c0, c1 = np.clip(c - rx, 0, W), np.clip(c + rx + 1, 0, W)
        tot = S[r1][:, c1] - S[r0][:, c1] - S[r1][:, c0] + S[r0][:, c0]
        return Z - tot / ((r1 - r0)[:, None] * (c1 - c0)[None, :])
    return meta, Z, tpi(3), tpi(10)


def _harm(doy):
    np = _np()
    w = 2 * np.pi * np.arange(1, 4) * doy / 365.25
    return np.concatenate([[1.0], np.column_stack([np.cos(w), np.sin(w)]).ravel()])   # a0, a1, b1, a2, b2, a3, b3


def compute(meta_rows, history_dir, today):
    """meta_rows: {id: {src, lat, lon, ar, st}} -> {id: [xn, xq, nn, nq]} de las no oficiales de Aragón."""
    np = _np()
    normals = json.loads((ROOT / "assets" / "normals.json").read_text())["stations"]
    dmeta, Z, T3, T10 = _dem()
    s0, w0, n0, e0 = dmeta["bbox"]
    st = dmeta["step"]

    def feat(lat, lon):
        r, c = int((n0 - lat) // st), int((lon - w0) // st)
        if 0 <= r < Z.shape[0] and 0 <= c < Z.shape[1]:
            return [1.0, max(0.0, Z[r, c]) / 1000, T3[r, c] / 1000, T10[r, c] / 1000]
        return None

    # estaciones de AEMET con normal dentro del MDT (también las manuales: la normal es clima)
    A = []
    for sid, m in meta_rows.items():
        if m["src"] != "AEMET" or sid not in normals or m["lat"] is None:
            continue
        f = feat(m["lat"], m["lon"])
        n = normals[sid]
        if f and n.get("x") and n.get("n"):
            A.append((sid, m["lat"], m["lon"], f, n["x"], n["n"]))
    if len(A) < 20:
        log(f"  Anomalías: solo {len(A)} estaciones de AEMET con normal; no se calcula")
        return {}
    axy = np.array([[a[2] * KX, a[1] * KY] for a in A])
    AF = np.array([a[3] for a in A])
    AV = np.array([a[4] + a[5] for a in A])   # 14 coeficientes: 7 de la máxima y 7 de la mínima

    # diarios recientes de AEMET (anomalía de cada día en cada estación)
    try:
        rec = session(UA_BOT).get(RECENT, timeout=90).json()
    except Exception as e:   # noqa: BLE001
        log(f"  Anomalías: sin recent.json de AEMET ({type(e).__name__}); solo normales interpoladas")
        rec = None
    days, aan = [], None
    if rec:
        d0 = date.fromisoformat(rec["start"])
        nd = max(len(v.get("tmax", [])) for v in rec["stations"].values())
        days = [d0 + timedelta(i) for i in range(nd)]
        H = np.array([_harm((d - date(d.year, 1, 1)).days) for d in days])   # nd × 7
        aan = np.full((len(A), nd, 2), np.nan)
        for j, a in enumerate(A):
            v = rec["stations"].get(a[0])
            if not v:
                continue
            for k, key in enumerate(("tmax", "tmin")):
                obs = np.array([np.nan if x is None else x for x in v.get(key, [])][:nd] + [np.nan] * (nd - len(v.get(key, []))), float)
                aan[j, :, k] = obs - H @ np.array(a[4 + k])

    # histórico de nuestras estaciones (máxima y mínima diarias)
    hist = {}
    if days:
        for mon in sorted({d.strftime("%Y-%m") for d in days}):
            p = Path(history_dir) / f"{mon}.json"
            if p.exists():
                hist[mon] = json.loads(p.read_text())["data"]

    def obs_of(sid, key):
        v = np.full(len(days), np.nan)
        for i, day in enumerate(days):
            row = hist.get(day.strftime("%Y-%m"), {}).get(sid)
            arr = row.get(key) if row else None
            if arr and day.day - 1 < len(arr) and arr[day.day - 1] is not None:
                v[i] = arr[day.day - 1]
        return v

    tdoy = (date.fromisoformat(today) - date(int(today[:4]), 1, 1)).days
    Ht = _harm(tdoy)
    out, nc = {}, 0
    for sid, m in meta_rows.items():
        if m["src"] == "AEMET" or not m.get("ar") or m.get("st") == "na" or m["lat"] is None:
            continue
        f = feat(m["lat"], m["lon"])
        if not f:
            continue
        f = np.array(f)
        xy = np.array([m["lon"] * KX, m["lat"] * KY])
        d = np.hypot(*(axy - xy).T)
        g = np.exp(-0.5 * (d / L_KM) ** 2) + 1e-6
        M = (AF * g[:, None]).T @ AF
        lam = np.eye(4) * RIDGE * g.sum()
        lam[0, 0] = 0
        C = np.linalg.solve(M + lam, (AF * g[:, None]).T @ AV)   # 4 × 14
        w = 1 / (d ** 2 + 1)
        w /= w.sum()
        near = g > NEAR_G
        top = float(AF[near, 1].max()) if near.any() else float(AF[:, 1].max())
        dz = 0.0
        if f[1] > top:   # más alta que todas sus referencias: sin extrapolar (altitud y TPI acotados)
            dz = f[1] - top
            ref = AF[near] if near.any() else AF
            f = f.copy()
            f[1] = top
            f[2:] = np.clip(f[2:], ref[:, 2:].min(0), ref[:, 2:].max(0))
        coef = f @ C + w @ (AV - AF @ C)                         # 14 coeficientes en la estación
        coef[0] -= LAPSE_X * dz
        coef[7] -= LAPSE_N * dz
        res = []
        for k, key in enumerate(("x", "n")):
            c7 = coef[7 * k:7 * k + 7]
            normal = float(Ht @ c7)
            q, off = "i", 0.0
            if days and aan is not None:
                obs = obs_of(sid, key)
                an = aan[:, :, k]
                ok = ~np.isnan(an)
                ga = np.exp(-0.5 * (d / L_ANOM) ** 2)
                den = ga @ ok
                field = (ga @ np.where(ok, an, 0.0)) / np.maximum(den, 1e-9)
                use = ~np.isnan(obs) & (den >= 0.5) & (ok.sum(0) >= 3)
                if use.sum() >= MIN_DAYS:
                    r = obs[use] - (H[use] @ c7 + field[use])
                    med = float(np.median(r))
                    half = len(r) // 2
                    drift = abs(float(np.median(r[:half])) - float(np.median(r[half:])))
                    spread = 1.4826 * float(np.median(np.abs(r - med)))
                    if drift <= MAX_DRIFT and spread <= MAX_SPREAD:
                        q, off = "c", med
            res += [round(normal + off, 1), q]
            nc += q == "c"
        out[sid] = res
    log(f"  Anomalías: normal en {len(out)} estaciones no oficiales ({nc} valores corregidos con su histórico)")
    return out
