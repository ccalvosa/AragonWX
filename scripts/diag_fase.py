"""Diagnóstico de la fase de la precipitación (scraper/aragonwx/fase_precip.py) a una hora.

Guarda un PNG de Ta, Td, Tw, la fase y la máscara de incertidumbre, y estaciones.csv con lo medido y la
fase que daría cada esquema en cada estación. Necesita matplotlib (no está en requirements.txt).
Los datos (now.json, obs10.json y series.json, rama «data») solo cubren 24 h.

    python scripts/diag_fase.py --datos out --hora 2026-12-20T13:10 --salida diag [--esquema combinado]
"""
import argparse
import csv
import datetime as dt
import json
import sys
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from matplotlib.colors import BoundaryNorm, ListedColormap

RAIZ = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(RAIZ / "scraper"))
from aragonwx import fase_precip as F  # noqa: E402

NOMBRE = {F.LLUVIA: "lluvia", F.AGUANIEVE: "aguanieve", F.NIEVE: "nieve"}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--datos", required=True)
    ap.add_argument("--hora", help="UTC, AAAA-MM-DDTHH:MM (por defecto, la última)")
    ap.add_argument("--salida", required=True)
    ap.add_argument("--esquema", choices=("dt_tw", "dt_ks", "combinado"), default=F.CONFIG["esquema"])
    a = ap.parse_args()
    cfg = {**F.CONFIG, "esquema": a.esquema}
    est, now = F.carga(Path(a.datos))
    t = dt.datetime.fromisoformat(a.hora).replace(tzinfo=dt.timezone.utc).timestamp() if a.hora else now // 600 * 600
    G, obs = F.rejilla(cfg), F.observaciones(est, t, cfg)
    c = F.campos(obs, G, cfg)
    if c is None:
        sys.exit("no hay estaciones suficientes a esa hora")
    out = Path(a.salida)
    out.mkdir(parents=True, exist_ok=True)
    hora = f"{dt.datetime.fromtimestamp(t, dt.timezone.utc):%d-%m-%Y %H:%M} UTC"
    S, W, N, E = cfg["caja"]
    lim = [f["geometry"] for f in json.loads((RAIZ / "assets/provincias_es.geojson").read_text())["features"]]

    def mapa(nombre, titulo, v, cmap, norm=None, ticks=None, rotulos=None, **k):
        fig, ax = plt.subplots(figsize=(9, 8.2))
        im = ax.imshow(v, extent=(W, E, S, N), cmap=cmap, norm=norm, interpolation="nearest", aspect=1 / np.cos(np.radians(41.7)), **k)
        for g in lim:
            for pol in (g["coordinates"] if g["type"] == "MultiPolygon" else [g["coordinates"]]):
                p = np.array(pol[0])
                ax.plot(p[:, 0], p[:, 1], color="k", lw=0.5)
        for con, m in ((True, "o"), (False, "^")):
            q = [o for o in obs if (o["td"] is not None) == con]
            ax.scatter([o["lon"] for o in q], [o["lat"] for o in q], s=12, marker=m, c="w", edgecolors="k", linewidths=0.6,
                       label="Ta y HR" if con else "solo Ta")
        ax.legend(loc="lower right", fontsize=8)
        ax.set(xlim=(W, E), ylim=(S, N), xlabel="Longitud (°)", ylabel="Latitud (°)", title=f"{titulo} · {hora}")
        cb = fig.colorbar(im, ax=ax, shrink=0.75, ticks=ticks)
        if rotulos:
            cb.ax.set_yticklabels(rotulos)
        fig.savefig(out / f"{nombre}.png", dpi=120, bbox_inches="tight")
        plt.close(fig)

    for q, tit in (("ta", "Temperatura, Ta (°C)"), ("td", "Punto de rocío, Td (°C)"), ("tw", "Termómetro húmedo, Tw (°C)")):
        m = max(5, float(np.percentile(np.abs(c[q]), 99)))
        mapa(q, tit, c[q], "RdBu_r", vmin=-m, vmax=m)
    mapa("fase", f"Fase si precipita, esquema {a.esquema}", c["fase"], ListedColormap(["#4dabf7", "#ffa94d", "#9c36b5"]),
         BoundaryNorm([0.5, 1.5, 2.5, 3.5], 3), [1, 2, 3], ["lluvia", "aguanieve", "nieve"])
    mapa("incierta", "Máscara de incertidumbre", c["incierta"].astype(int), ListedColormap(["#e9ecef", "#e03131"]),
         BoundaryNorm([-0.5, 0.5, 1.5], 2), [0, 1], ["fiable", "incierta"])

    with open(out / "estaciones.csv", "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["id", "red", "nombre", "alt", "ta", "hr", "td", "tw", "p_nieve", "fase_tw", "fase_ks", "lectura_utc"])
        for o in sorted((o for o in obs if o["td"] is not None), key=lambda o: -o["alt"]):
            tw = float(F.tw_psicro(o["ta"], o["td"], F.presion(o["alt"])))
            w.writerow([o["id"], o["src"], o["name"], round(o["alt"]), o["ta"], o["hr"], round(o["td"], 1), round(tw, 1),
                        round(float(F.p_nieve(o["ta"], o["hr"])), 2), NOMBRE[int(F.fase_tw(np.float64(tw)))],
                        NOMBRE[int(F.fase_ks(o["ta"], o["hr"]))], f"{dt.datetime.fromtimestamp(o['t'], dt.timezone.utc):%H:%M}"])
    print(f"{hora}: {len(obs)} estaciones; {100 * c['incierta'].mean():.0f} % de la rejilla es incierta. Guardado en {out}")


if __name__ == "__main__":
    main()
