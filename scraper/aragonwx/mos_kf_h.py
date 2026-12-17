"""HARMONIE-AROME-Aragón (en pruebas): el filtro de Kalman de AROME-Aragón (mos_kf.py) con HARMONIE-AROME de AEMET
como modelo base en lugar de AROME. Para cada punto s y día T:

  medida − HARMONIE a 250 m = x(s,T)'w + b(s) + R(s,T)·c(s) + d(s,T) + D(s,T) + ruido

con las mismas columnas x que AROME-Aragón (la noche según AROME, el relieve y la mínima de los otros modelos, ahora
respecto a HARMONIE), las mismas constantes (assets/mos_kf.json) y el mismo filtro. Solo cambia la base:

  HARMONIE a 250 m = mínima de HARMONIE (0-24 h locales, pasada de las 12Z de la víspera; si falta, la de 18Z) en su
  rejilla de 0,025°, interpolada al MDT y llevada a la altitud real con −6,5 °C/km desde un relieve suavizado a 5 km
  (el de un modelo de 2,5 km, como mos.py hace con AROME a 2,5 km para uno de 1,3 km).

Aprende desde cero, solo con los días que tienen HARMONIE archivado (harmonie_arch.py, rama «harmonie-mos», desde el
18-12-2026): las primeras noches es casi HARMONIE con el sesgo de los últimos días.

Lee la rama «mos» (medidas, AROME y la noche, solo lectura) y «mos-kf» (sus estaciones y su mapa, para comparar) y
publica en la rama «mos-kf-h»: fc/D.png (el modelo), fc/D_harm.png (HARMONIE a 250 m), fc/D_st.json y summary.json.
"""
import argparse
import json
import shutil
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import numpy as np

from . import harmonie_arch as HA
from . import mos as M
from . import mos_kf as K
from .common import dump_json, log

VERSION = 1
RUN_PREF = (12, 18)   # pasada de la víspera: la de 12Z (lista hacia las 17-18 h); si falta, la de 18Z
ZS_KM = 2.5           # semiancho (km) del relieve suavizado «de HARMONIE» (ventana de 5 km)


def harm_runs(harm):
    """{T: (mínima, geo, pasada)} de todos los días archivados."""
    out = {}
    for p in sorted((harm / "runs").glob("????-??-??_??z.npz")):
        T, hh = date.fromisoformat(p.name[:10]), int(p.name[11:13])
        if hh not in RUN_PREF or (T in out and RUN_PREF.index(hh) > RUN_PREF.index(out[T][3])):
            continue
        z = HA.load_run(p)
        if not np.isfinite(z["tn"]).any():
            continue
        out[T] = (z["tn"].astype(np.float32), (float(z["lat0"]), float(z["lon0"]), float(z["step"])), str(z["run"]), hh)
    return {T: v[:3] for T, v in out.items()}


class WhereH(K.Where):
    """Como mos_kf.Where, pero con HARMONIE a 250 m como base."""

    def aro(self, L, T):
        A, geo, _ = L["HR"][T]
        G, zs = self.G, L["HZS"]
        if self.px:
            return (M.sample_px(A, geo, G) + M.LAPSE * (G.z - zs)).astype(float)
        r, c = G.rc(self.lat, self.lon)
        return M.sample(A, geo, self.lat, self.lon) + M.LAPSE * (self.z - zs[r, c])


def verify(L, T, st, state, kfa, info):
    """En las estaciones con medida de calidad del día T: el modelo (en la estación y su mapa), HARMONIE (a 250 m y tal
    cual), AROME a 250 m y AROME-Aragón (su mapa)."""
    G = L["G"]
    ps = state / "fc" / f"{T}_st.json"
    if T not in L["EF"] or isinstance(L["EF"][T], K._Zero) or not ps.exists() or not (state / "fc" / f"{T}.png").exists():
        return None
    good = L["EF"][T].ids
    ob = {s: v for s, v in L["OB"][T].items() if s in good and v[0] is not None}
    kst = json.loads(ps.read_text())
    kmap = M.dec_png(state / "fc" / f"{T}.png")
    pa = kfa / "fc" / f"{T}.png" if kfa else None
    amap = M.dec_png(pa) if pa is not None and pa.exists() else None
    ids = [s for s in ob if s in kst]
    if len(ids) < 30:
        return None
    lat = np.array([ob[s][1] for s in ids], float)
    lon = np.array([ob[s][2] for s in ids], float)
    alt = np.array([np.nan if ob[s][3] is None else ob[s][3] for s in ids], float)
    W = WhereH(L, lat, lon, alt)
    h250 = W.aro(L, T)
    A, geo, _ = L["HR"][T]
    hraw = M.sample(A, geo, lat, lon)
    a250 = M.aro_at(G, L["AR0"][T], L["geo"], lat, lon, alt) if T in L["AR0"] else np.full(len(ids), np.nan)
    r, c = G.rc(lat, lon)
    rows = np.column_stack([[ob[s][0] for s in ids], [kst[s] for s in ids], kmap[r, c], h250, hraw, a250,
                            amap[r, c] if amap is not None else np.full(len(ids), np.nan)]).astype(float)
    ok = np.isfinite(rows[:, :5]).all(1)
    R = rows[ok]
    e = lambda k: ({"mae": round(float(np.mean(np.abs(R[f, k] - R[f, 0]))), 3), "bias": round(float(np.mean(R[f, k] - R[f, 0])), 3)}
                   if (f := np.isfinite(R[:, k])).sum() >= 30 else None)
    out = {"day": T.isoformat(), "n": int(len(R)), "kf_st": e(1), "kf_map": e(2), "harm250": e(3), "harm": e(4)}
    if e(5):
        out["arome250"] = e(5)
    if e(6):
        out["akf_map"] = e(6)
    iss = (info.get(T.isoformat()) or {}).get("issued")
    out["provisional"] = T >= datetime.now(M.TZ).date()
    out["late"] = bool(iss and iss > datetime(T.year, T.month, T.day, tzinfo=M.TZ).timestamp())
    return out


def run(prod, state, harm, kfa, now_doc, today=None, force=False):
    C = json.loads(K.CONF.read_text())
    today = today or datetime.now(M.TZ).date()
    state.mkdir(parents=True, exist_ok=True)
    (state / "days").mkdir(exist_ok=True)
    HR = harm_runs(harm)
    log(f"  KF-H: {len(HR)} días con HARMONIE archivado" + (f" ({min(HR)} a {max(HR)})" if HR else ""))
    if not HR:
        log("  KF-H: sin HARMONIE archivado: nada que hacer")
        return None
    log("  KF-H: leyendo el almacén de producción")
    L = K.capture(prod, now_doc, today)
    G = L["G"]
    kx = 111.32 * np.cos(np.radians((G.S + G.N) / 2)) * G.step
    L["HR"] = HR
    L["HZS"] = M.box_mean(G.z, max(1, round(ZS_KM / (110.57 * G.step))), max(1, round(ZS_KM / kx)))
    # en columns(), «la víspera existe» se mira en L["AR"]: aquí, días con AROME (la noche) y con HARMONIE (la base)
    L["AR0"] = L["AR"]
    L["AR"] = {T: v for T, v in L["AR0"].items() if T in HR}
    K.Where = WhereH   # archive_day, station_matrix, regional y forecast usan HARMONIE como base
    excl = set(C["excluded_ids"])
    if not (state / "stations.json").exists():   # misma tabla de estaciones que AROME-Aragón (mismo orden)
        shutil.copy(kfa / "stations.json", state / "stations.json")
    stj = json.loads((state / "stations.json").read_text())
    nn = K.add_stations(stj, L["OB"], G, excl)
    if nn:
        log(f"  KF-H: {nn} estaciones nuevas")
        dump_json(state / "stations.json", stj)
    st = K.load_stations(state, G)
    # 1) archivo de los días con medidas y HARMONIE (los últimos 4 se rehacen)
    for T in sorted(L["OB"]):
        if T >= today or len(L["OB"][T]) < 50 or T not in L["AR"]:
            continue
        p = state / "days" / f"{T}.npz"
        if p.exists() and T < today - timedelta(days=4):
            continue
        try:
            n, nm = K.archive_day(C, L, T, st, state)
            log(f"  KF-H: archivado {T} ({n} estaciones, {nm} modelos)")
        except Exception as e:   # noqa: BLE001
            log(f"  KF-H: no se ha podido archivar {T}: {e}")
    # 2) el filtro sobre todo el archivo (vacío al principio: el estado de partida)
    days = K.load_days(state)
    train = np.array([s not in excl for s in st["ids"]])
    F = K.Filter(C, st)
    F.run(days, train, G)
    if F.last is None:
        F.last = today - timedelta(days=1)
    log(f"  KF-H: filtro con {len(days)} días" + (f" ({days[0][0]} a {F.last})" if days else ""))
    # 3) previsiones: hoy si falta y mañana; mañana se rehace si llega una pasada más nueva de HARMONIE
    made = []
    old = json.loads((state / "summary.json").read_text()) if (state / "summary.json").exists() else {}
    info = old.get("fc_info", {})
    for T in (today, today + timedelta(days=1)):
        if T not in L["AR"] or T <= F.last:
            continue
        if T <= today and (state / "fc" / f"{T}.png").exists() and not force:
            continue
        hrun = HR[T][2]
        if (T > today and not force and (state / "fc" / f"{T}.png").exists()
                and (info.get(T.isoformat()) or {}).get("run") == hrun):
            log(f"  KF-H: previsión del {T} ya emitida con la pasada {hrun}")
            continue
        try:
            nm = K.forecast(C, L, T, F, st, state)
            M.enc_png(state / "fc" / f"{T}_harm.png", WhereH(L).aro(L, T).astype(np.float32))
            made.append(T.isoformat())
            info[T.isoformat()] = {"issued": int(datetime.now(timezone.utc).timestamp()), "last_obs": F.last.isoformat(),
                                   "run": hrun, "arome_run": ((L.get("arome_runs") or {}).get(T.isoformat()) or {}).get("tn")}
            log(f"  KF-H: previsión del {T} ({nm} modelos, HARMONIE {hrun})")
        except Exception as e:   # noqa: BLE001
            log(f"  KF-H: previsión del {T} fallida: {type(e).__name__}: {e}")
    # 4) verificación y resumen
    ver = {v["day"]: v for v in old.get("verif", [])}
    for T in sorted(L["OB"]):
        if T <= today and T in HR:
            try:
                v = verify(L, T, st, state, kfa, info)
            except Exception as e:   # noqa: BLE001
                v = None
                log(f"  KF-H: verificación {T}: {e}")
            if v:
                ver[v["day"]] = v
                log(f"  KF-H: {T} n={v['n']} HARMONIE250 {v['harm250']['mae']} nuevo (mapa) {v['kf_map']['mae']}"
                    f" AROME-Aragón {(v.get('akf_map') or {}).get('mae')}")
    for p in (state / "fc").glob("*"):
        if date.fromisoformat(p.name[:10]) < today - timedelta(days=M.KEEP_FC):
            p.unlink()
    summary = {"version": VERSION, "model": "HARMONIE-AROME-Aragón", "base": "HARMONIE-AROME 2,5 km (AEMET)",
               "generated": int(datetime.now(timezone.utc).timestamp()), "today": today.isoformat(),
               "grid": {"bbox": [G.S, G.W, G.N, G.E], "step": G.step, "w": G.Wd, "h": G.H, "enc": "t40x2.5"},
               "fc": sorted({p.name[:10] for p in (state / "fc").glob("????-??-??.png")}),
               "fc_info": {k: v for k, v in info.items() if (state / "fc" / f"{k}.png").exists()},
               "days": len(days), "first": days[0][0].isoformat() if days else None, "last_obs": F.last.isoformat(),
               "harm_days": [T.isoformat() for T in sorted(HR)], "stations": len(st["ids"]),
               "weights": {n: round(float(F.a[i] / F.sc[i]), 4) for i, n in enumerate(F.names) if n.startswith("m_")},
               "verif": [ver[k] for k in sorted(ver)]}
    dump_json(state / "summary.json", summary)
    return summary


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--prod", type=Path, required=True, help="almacén de producción (rama mos), solo lectura")
    ap.add_argument("--state", type=Path, required=True, help="rama mos-kf-h")
    ap.add_argument("--harm", type=Path, required=True, help="archivo de HARMONIE (rama harmonie-mos)")
    ap.add_argument("--kf", type=Path, required=True, help="AROME-Aragón (rama mos-kf): estaciones y su mapa")
    ap.add_argument("--now", type=Path, required=True)
    ap.add_argument("--today")
    ap.add_argument("--force", action="store_true")
    a = ap.parse_args()
    run(a.prod, a.state, a.harm, a.kf, json.loads(a.now.read_text()), date.fromisoformat(a.today) if a.today else None,
        a.force)


if __name__ == "__main__":
    main()
