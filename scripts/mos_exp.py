"""
AROME-Aragón, banco de pruebas (EXPERIMENTAL, aislado): ¿mejora el modelo actual si aprende con más días?

Ejecuta scraper/aragonwx/mos.py SIN MODIFICARLO sobre dos copias del almacén: la publicada en la rama «mos» y la
misma ampliada con los días anteriores de scripts/mos_bf_s3.py (runs/). No escribe nunca en la rama «mos».

  python scripts/mos_exp.py run --mos COPIA_RAMA_MOS --extra DIR_S3 --now now.json --work DIR --today AAAA-MM-DD
  python scripts/mos_exp.py report --work DIR [--out resultado.json]

«run» corta mos.run() justo antes de pintar los mapas y guarda las columnas (X), el objetivo (medida − AROME a
250 m) y la ficha de cada estación y día; «report» repite con ellas el aprendizaje de cada día (siempre solo con
días anteriores) con distintas ventanas y memorias.
"""
import argparse
import json
import pickle
import shutil
import sys
from datetime import date, timedelta
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scraper"))
from aragonwx import mos as M  # noqa: E402


class Stop(Exception):
    pass


def one(store, now_doc, today):
    """mos.run() tal cual hasta el último aprendizaje; devuelve sus variables."""
    orig, got = M.learn, {}

    def learn(rows, prior=None, K=None, Xnew=None):
        if Xnew is None and prior is M.PRIOR3:   # «wlast»: ya ha verificado todos los días
            got.update(sys._getframe(1).f_locals)
            raise Stop
        return orig(rows, prior, K, Xnew)
    M.learn, runs = learn, M.runs_available
    M.runs_available = set   # sin bajar pasadas: se usan las del almacén
    try:
        M.run(store, ROOT / "history", now_doc, today=today)
    except Stop:
        pass
    finally:
        M.learn, M.runs_available = orig, runs
    L, G, out = got, got["G"], []
    X2 = {d: (x, y) for d, x, y in L["train2"]}
    for T, X, y in L["train3"]:
        ids = [s for s in L["OB"][T] if s in L["EF"][T].ids]
        _, lat, lon, alt, obs = M.arrays(L["OB"][T], G, ids)
        aT = M.aro_at(G, L["AR"][T], L["geo"], lat, lon, alt)
        assert len(ids) == len(y) and np.allclose(obs - aT, y), T
        out.append({"T": T, "X3": X.astype(np.float32), "X2": X2[T][0].astype(np.float32), "y": y, "obs": obs, "ids": ids,
                    "lat": lat, "lon": lon, "raw": M.sample(L["AR"][T], L["geo"], lat, lon) - obs,
                    "net": [L["OB"][T][s][4] for s in ids], "valley": G.terrain_at(lat, lon, alt)[:, 2] < -0.03,
                    "reg": L["REG"][T][0], "n25": T in L["NN"], "sat": T in L["SAT"]})
    return {"ver": L["ver"], "days": out}


def run(a):
    now_doc = json.loads(a.now.read_text())
    a.work.mkdir(parents=True, exist_ok=True)
    for arm in ("actual", "ampliado"):
        st = a.work / f"store_{arm}"
        if not st.exists():
            shutil.copytree(a.mos, st)
        if arm == "ampliado":
            for p in sorted((a.extra / "runs").glob("*")):
                q = st / "arome" / p.name
                if ".tmp." not in p.name and not q.exists() and date.fromisoformat(p.name[:10]) <= a.today:
                    shutil.copy(p, q)
        r = one(st, now_doc, a.today)
        (a.work / f"{arm}.pkl").write_bytes(pickle.dumps(r))
        print(arm, len(r["days"]), "días", r["days"][0]["T"], r["days"][-1]["T"], flush=True)


def predict(D, i, ver, decay, win=None, kf=1.0):
    """Error (previsto − medido) del día i aprendiendo solo con los anteriores."""
    T, key = D[i]["T"], "X3" if ver == 3 else "X2"
    rows = [(d[key].astype(float), d["y"], decay ** (T - d["T"]).days) for d in D[:i]
            if win is None or (T - d["T"]).days <= win]
    X = D[i][key].astype(float)
    if ver == 3:
        w = M.learn(rows, M.PRIOR3, M.K3 * kf, Xnew=X)
    else:
        w = M.learn(rows, M.PRIOR, np.array([M.PK_PERS if k in M.PERS else M.PK_PHYS for k in range(M.NW)]) * kf, Xnew=X)
    return X @ w - D[i]["y"]


def boot(diff, n=5000):
    """Intervalo del 90 % de la media de las diferencias diarias, remuestreando bloques de 3 días."""
    rng, diff = np.random.default_rng(0), np.asarray(diff)
    k = int(np.ceil(len(diff) / 3))
    st = rng.integers(0, max(1, len(diff) - 2), (n, k))
    m = diff[np.minimum((st[..., None] + np.arange(3)).reshape(n, -1)[:, :len(diff)], len(diff) - 1)].mean(1)
    return [round(float(x), 3) for x in np.percentile(m, [5, 95])]


def summarize(D, idx, E, base):
    """MAE diario medio de cada variante en los días idx, y por grupos."""
    mae = lambda e, m=None: float(np.abs(e if m is None else e[m]).mean())
    out = {}
    for k, e in E.items():
        day = [mae(e[i]) for i in idx]
        r = {"mae": round(float(np.mean(day)), 3), "sesgo": round(float(np.mean([e[i].mean() for i in idx])), 3)}
        r["valle"] = round(float(np.mean([mae(e[i], D[i]["valley"]) for i in idx])), 3)
        for g in sorted({D[i]["reg"] for i in idx}):
            r[f"{g}({sum(D[i]['reg'] == g for i in idx)})"] = round(float(np.mean([mae(e[i]) for i in idx if D[i]["reg"] == g])), 3)
        if k != base:
            df = [mae(e[i]) - mae(E[base][i]) for i in idx]
            r["dif"], r["ic90"], r["gana"] = round(float(np.mean(df)), 3), boot(df), f"{sum(x < 0 for x in df)}/{len(df)}"
        out[k] = r
    return out


def show(t, S):
    print(f"\n== {t}")
    for k, r in S.items():
        print(f"  {k:34s}", " ".join(f"{a}={b}" for a, b in r.items()))


def report(a):
    A, B = (pickle.loads((a.work / f"{x}.pkl").read_bytes()) for x in ("actual", "ampliado"))
    res = {}
    # 1) mismo código, mismos días y estaciones: almacén publicado frente a ampliado
    DA, DB = A["days"], B["days"]
    ib = {d["T"]: i for i, d in enumerate(DB)}
    com = [(i, ib[d["T"]]) for i, d in enumerate(DA) if d["T"] in ib and d["ids"] == DB[ib[d["T"]]]["ids"]]
    EA = {i: predict(DA, i, 3, M.DECAY) for i, _ in com}
    EB = {i: predict(DB, j, 3, M.DECAY) for i, j in com}
    E = {"v4 actual (pocos días)": EA, "v4 con 3 meses": EB, "AROME": {i: DA[i]["raw"] for i, _ in com},
         "AROME a 250 m": {i: -DA[i]["y"] for i, _ in com}}
    res["mismos_dias"] = summarize(DA, [i for i, _ in com], E, "v4 actual (pocos días)")
    show(f"mismos días que producción ({len(com)}: {DA[com[0][0]]['T']} a {DA[com[-1][0]]['T']})", res["mismos_dias"])
    print("  comprobación con lo que publica mos.py:", [(v["day"][5:], v["ours"]["mae"], round(float(np.abs(EA[i]).mean()), 2))
          for v in A["ver"] for i, _ in com if DA[i]["T"].isoformat() == v["day"]])
    for i, j in com:
        print("   ", DA[i]["T"], DA[i]["reg"], *(f"{k}: {np.abs(e[i]).mean():.2f}" for k, e in E.items()))
    # 2) todo el periodo, desde el día 20: cuánta historia usa el aprendizaje
    idx = [i for i in range(len(DB)) if i >= 20]
    E = {"v4, últimos 13 días": {i: predict(DB, i, 3, M.DECAY, 13) for i in idx},
         "v4, todos los días": {i: predict(DB, i, 3, M.DECAY) for i in idx},
         "v4, todos, memoria 0,985": {i: predict(DB, i, 3, 0.985) for i in idx},
         "v4, todos, sin olvido": {i: predict(DB, i, 3, 1.0) for i in idx},
         "v4, todos, sin olvido, cresta/4": {i: predict(DB, i, 3, 1.0, kf=0.25) for i in idx},
         "v2, últimos 13 días": {i: predict(DB, i, 2, M.DECAY, 13) for i in idx},
         "v2, todos los días": {i: predict(DB, i, 2, M.DECAY) for i in idx},
         "AROME": {i: DB[i]["raw"] for i in idx}, "AROME a 250 m": {i: -DB[i]["y"] for i in idx}}
    res["periodo"] = summarize(DB, idx, E, "v4, últimos 13 días")
    show(f"todo el periodo ({len(idx)} días: {DB[idx[0]]['T']} a {DB[idx[-1]]['T']})", res["periodo"])
    print("  estaciones por día:", min(len(DB[i]["ids"]) for i in idx), "-", max(len(DB[i]["ids"]) for i in idx),
          "· con noche 0,025:", sum(DB[i]["n25"] for i in idx), "· con satélite:", sum(DB[i]["sat"] for i in idx))
    for m in sorted({DB[i]["T"].strftime("%Y-%m") for i in idx}):
        k = [i for i in idx if DB[i]["T"].strftime("%Y-%m") == m]
        print("   ", m, len(k), "días", *(f"{n}: {np.mean([np.abs(e[i]).mean() for i in k]):.2f}" for n, e in E.items()), sep=" | ")
    if a.out:
        a.out.write_text(json.dumps(res, ensure_ascii=False, indent=1))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=("run", "report"))
    ap.add_argument("--mos", type=Path)
    ap.add_argument("--extra", type=Path)
    ap.add_argument("--now", type=Path)
    ap.add_argument("--work", type=Path, required=True)
    ap.add_argument("--today", type=date.fromisoformat, default=date.today())
    ap.add_argument("--out", type=Path)
    a = ap.parse_args()
    run(a) if a.cmd == "run" else report(a)


if __name__ == "__main__":
    main()
