"""Semilla del modelo nuevo (kf_mod) para producción, desde el laboratorio:
  - constantes congeladas (escalas, centrados, medias de los modelos) -> kf/mos_kf.json (irá a assets/)
  - historial: estaciones (stations.json) y, por día, las columnas de las estaciones medidas (days/D.npz)
Usa EXACTAMENTE los cálculos de lab/codigo/modelo.py y modelos.py."""
import json, sys
import numpy as np
sys.path.insert(0, "/perm/ecme2143/WxAragon/mos-exp/lab/codigo")
import modelo as Z, modelos
OUT = "/perm/ecme2143/WxAragon/mos-exp/kf/"
dat = Z.Datos(); modelos.cargar(dat)
print("estaciones antes de recortar", len(dat.ids), "sin grupo", int((dat.fold < 0).sum()))
d = Z.columnas(dat, Z.TODOS)
sep = np.array([T < Z.T0 for T in dat.T])
C = {"names": d.names, "grp": [int(g) for g in d.grp], "sc": [float(s) for s in d.sc], "params": Z.KF, "t0": Z.T0.isoformat()}
# f_: relleno (media) y centrado
st = dat.F["static"]; f = {}
for k, v in dict(uno=np.ones(len(dat.z)), z=dat.z / 1000, dz=dat.terr[:, 0], t1=dat.terr[:, 1], t3=dat.terr[:, 2], t10=dat.terr[:, 3],
                 lat=dat.lat, lon=dat.lon, **{k: st[k] for k in ("svf", "drain", "urban", "wet", "crop", "tree")}).items():
    v = np.asarray(v, float); fill = float(np.nanmean(v)); v = np.nan_to_num(v, nan=fill); s = v.std()
    f[k] = {"fill": fill, "mean": float(v.mean()) if s > 0 else 0.0}
C["f"] = f
# a_: media y desviación antes de T0 (nan: columna a cero)
g = lambda k: np.array([r["n25"][k] if k in r["n25"] else np.full(len(dat.z), np.nan) for r in dat.days])
aP = np.vstack([dat.aT[:1], dat.aT[:-1]])
a = {}
for k, A in {"aT": dat.aT, "dT": dat.aT - aP, "RaT": dat.R * dat.aT, "ws": g("ws_mean"), "blh": g("blh"), "tdd": g("tdd_dawn"),
             "invA": g("inv"), "clear": g("clear"), "clA": g("cl_dawn")}.items():
    with np.errstate(all="ignore"):
        mu, s = np.nanmean(A[sep]), np.nanstd(A[sep])
    a[k] = {"mu": None if not np.isfinite(mu) else float(mu), "s": None if not np.isfinite(s) else float(s)}
C["a"] = a
# m_: media regional antes de T0 y diferencia habitual con ICON-EU/UKMO/IFS (para huecos)
import pickle
MD = pickle.load(open(Z.LAB + "inspeccion/modelos.pkl", "rb"))
A = {}
for m, c in modelos.CORTO.items():
    q = MD[m]; zz = np.array([np.nan if q["z"].get(s) is None else q["z"][s] for s in dat.ids], float)
    tn = np.array([[q["tn"].get((T.isoformat(), s), np.nan) for s in dat.ids] for T in dat.T])
    A[c] = tn + Z.M.LAPSE * (dat.z - zz) - dat.aT
with np.errstate(all="ignore"):
    ref = np.nanmean([A[c] for c in ("icon", "ukmo", "ifs")], 0)
    m_ = {}
    for c in modelos.CORTO.values():
        off = float(np.nanmean((A[c] - ref)[sep]))
        h = np.isnan(A[c]); A[c] = np.where(h, ref + off, A[c])
        med = np.nanmean(A[c], 1)
        m_[c] = {"off": off, "mu": float(np.nanmean(med[sep]))}
C["m"] = m_
C["models"] = modelos.CORTO
C["regional"] = {"ids": list(dat.ids), "lat": dat.lat.tolist(), "lon": dat.lon.tolist(),
                 "alt": [None if not np.isfinite(x) else float(x) for x in dat.alt]}
C["excluded_ids"] = [s for s, f in zip(dat.ids, dat.fold) if f < 0]
json.dump(C, open(OUT + "mos_kf.json", "w"), ensure_ascii=False)
# estaciones (solo las que tienen grupo: las demás nunca pasan el control)
keep = dat.fold >= 0
dat.recorta(keep); d = Z.columnas(dat, Z.TODOS)
json.dump({"ids": list(dat.ids), "lat": dat.lat.tolist(), "lon": dat.lon.tolist(),
           "alt": [None if not np.isfinite(x) else float(x) for x in dat.alt]}, open(OUT + "state/stations.json", "w"))
# días: columnas de las estaciones con medida
n = 0
for t, T in enumerate(dat.T):
    if T >= Z.date(2026, 12, 12):   # medidas aún incompletas al crear el laboratorio
        continue
    k = np.where(np.isfinite(dat.obs[t]))[0]
    if not len(k):
        continue
    np.savez_compressed(OUT + f"state/days/{T}.npz", idx=k.astype(np.int32), X=d.X[t][k].astype(np.float32),
                        obs=dat.obs[t][k].astype(np.float32), aT=dat.aT[t][k].astype(np.float32), R=dat.R[t][k].astype(np.float32),
                        src=np.array("lab"))
    n += 1
print("días", n, "estaciones", len(dat.ids), "columnas", len(d.names))
