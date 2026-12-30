"""
Control automático de la lluvia: valores groseramente erróneos, que se ocultan (no solo se sugieren).

Dos casos, comparando cada pluviómetro con sus vecinos y, si lo hay, con el radar de Zaragoza:

  «alta»   marca mucho más que todos sus vecinos (Seira2, 26,2 mm con 0 mm a 500 m; IFORMI41,
           4387,9 mm en un día). Con vecinos a ≤ 3 km: más de 4 veces el máximo de ellos + 8 mm, sin
           excusa posible (el radar no distingue a esa escala). Con vecinos a ≤ 20 km: más de 3 veces
           el máximo de ellos + 10 mm, salvo que el radar vea ahí al menos el 40 % de lo que marca
           (un chubasco que solo ha pillado a esa estación); sin radar, más de 5 veces + 20 mm.
  «seca»   0 mm (≤ 0,2) con los vecinos (≤ 15 km) mojados: mediana ≥ 3 mm y ≥ 80 % de ellos con
           ≥ 1 mm, y ninguno a ≤ 3 km seco; y el radar ve ahí al menos 1 mm (y la quinta parte de
           esa mediana): si no, se deja, puede ser un chubasco que no ha pasado por ahí. Sin radar
           (histórico, fuera de alcance), mediana ≥ 5 mm (6 en mayo-octubre, por la convección) y
           ≥ 90 % de vecinos mojados.

Los vecinos no cuentan si ya se han marcado como «altos», ni las copias de la misma estación en
otra red (< 300 m y el mismo valor).
"""

import io
import math

import numpy as np

NEAR_KM, RING_KM, DRY_KM = 3.0, 20.0, 15.0
SMALL_MIN, SMALL_KM = 1.5, 10.0
# saltos: lo que sube la lluvia del día en una sola pasada (≤ 20 min) sin que suba en los vecinos
JUMP_MM, JUMP_KM, JUMP_NB, JUMP_WIN, JUMP_DT = 1.0, 8.0, 3, 3600, 1200
JUMP_RATIO, JUMP_MM_RATIO = 4.0, 2.0   # o sube ≥ 2 mm y ≥ 4 veces lo que más ha sumado una vecina en ±1 h
NO_JUMP = {"AEMET", "SIAR", "ARANTEC", "REFUGIO", "SAIH", "SEGURA", "CYNP"}   # oficiales o que llegan por lotes
WARM = {5, 6, 7, 8, 9, 10}
# pluviómetros con un error sistemático comprobado en el histórico: su lluvia no se enseña nunca (ni en
# directo ni en el histórico; scripts/limpia_lluvia.py --solo-fijas la quita de los meses pasados)
RAIN_OFF = {
    "ILOARR1": "mide sistemáticamente de más: el doble que sus vecinas (2024-2026)",   # Linas de Marcuello (WU)
    "IESCAT5": "el pluviómetro no se pone a cero cada día: arrastra el acumulado",      # Escatrón (WU)
}
RADAR_URL = "https://raw.githubusercontent.com/ccalvosa/AragonWX/radar/"


def _dist(lat, lon):
    k = math.cos(math.radians(float(np.mean(lat))))
    d = np.hypot((lat[:, None] - lat[None, :]) * 111.2, (lon[:, None] - lon[None, :]) * 111.2 * k)
    np.fill_diagonal(d, np.inf)
    return d


def flags(pts, radar=None, month=None, skip=(), judge=None):
    """pts: [{id, lat, lon, v}] (lluvia de un mismo periodo). radar(lat, lon) -> mm o None.
    skip: ids que no cuentan ni como vecinas (pluviómetros muertos). judge(id): si se evalúa (los
    partes manuales de los refugios sirven de vecinos pero no se tocan).
    Devuelve {id: (código «hi»/«dry», mensaje)}."""
    skip = set(skip)
    pts = [p for p in pts if p.get("v") is not None and p.get("lat") is not None and p["id"] not in skip]
    if len(pts) < 5:
        return {}
    v = np.array([float(p["v"]) for p in pts])
    lat = np.array([p["lat"] for p in pts], float)
    lon = np.array([p["lon"] for p in pts], float)
    d = _dist(lat, lon)
    same = (d < 0.3) & (np.abs(v[:, None] - v[None, :]) < 0.05)   # copias en otra red
    d = np.where(same, np.inf, d)
    warm = month in WARM
    out = {}
    rad = {}

    def r_at(i):
        if radar is None:
            return None
        if i not in rad:
            rad[i] = radar(lat[i], lon[i])
        return rad[i]

    can = np.array([judge is None or judge(p["id"]) for p in pts])
    bad = np.zeros(len(v), bool)
    for i in np.argsort(-v):   # de mayor a menor: una alta no sirve de vecina a otra
        if v[i] < SMALL_MIN:
            break
        if not can[i]:
            continue
        ok = ~bad
        ok[i] = False
        if v[i] < 10:   # poca lluvia aislada: solo si el radar, al día, confirma que ahí no ha llovido
            ring = ok & (d[i] <= SMALL_KM)
            if ring.sum() >= 5 and v[ring].max() <= 0.3:
                r = r_at(i)
                if r is not None and r < 0.2:
                    bad[i] = True
                    out[pts[i]["id"]] = ("hi", f"{v[i]:.1f} mm con {v[ring].max():.1f} mm como mucho en los "
                                               f"pluviómetros a menos de {SMALL_KM:.0f} km y nada en el radar")
            continue
        near = ok & (d[i] <= NEAR_KM)
        ring = ok & (d[i] <= RING_KM)
        m3 = v[near].max() if near.any() else None
        m20 = v[ring].max() if ring.any() else None
        why = None
        if (m3 is not None and v[i] > 4 * m3 + 8 and ring.sum() >= 2
              and (ring.sum() < 4 or v[i] > 2.5 * np.percentile(v[ring], 75) + 8)):   # y la zona, seca
            why = f"{v[i]:.1f} mm con {m3:.1f} mm como mucho en los pluviómetros a menos de {NEAR_KM:.0f} km"
        elif m20 is not None and ring.sum() >= 4 and v[i] > 3 * m20 + 10:
            r = r_at(i)
            if r is not None:
                if r < 0.4 * v[i]:
                    why = (f"{v[i]:.1f} mm con {m20:.1f} mm como mucho en los pluviómetros a menos de "
                           f"{RING_KM:.0f} km, y el radar solo ve {r:.1f} mm")
            elif v[i] > 5 * m20 + 20:
                why = f"{v[i]:.1f} mm con {m20:.1f} mm como mucho en los pluviómetros a menos de {RING_KM:.0f} km"
        if why:
            bad[i] = True
            out[pts[i]["id"]] = ("hi", why)

    T, F = (6.0, 0.9) if warm else (5.0, 0.9)   # sin radar
    for i in np.where((v <= 0.2) & ~bad & can)[0]:
        ok = ~bad
        ok[i] = False
        ring = ok & (d[i] <= DRY_KM)
        if ring.sum() < 4:
            continue
        nb = v[ring]
        med = float(np.median(nb))
        if med < 3:
            continue
        near = ok & (d[i] <= NEAR_KM)
        if near.any() and v[near].min() < 1:   # otro pluviómetro al lado también seco
            continue
        r = r_at(i)
        if r is not None:   # el radar decide si ha llovido ahí (también con chubascos)
            if r < max(1.0, 0.2 * med) or np.mean(nb >= 1) < 0.8:
                continue
        elif med < T or np.mean(nb >= 1) < F:
            continue
        out[pts[i]["id"]] = ("dry", f"{v[i]:.1f} mm con sus vecinos mojados (mediana {med:.1f} mm a menos de "
                                    f"{DRY_KM:.0f} km){'' if r is None else f' y el radar ve {r:.1f} mm'}: pluviómetro atascado")
    return out


def track(series, rows_pr, now):
    """Serie del día de la lluvia de cada estación (en state): series = {id: {"f": [t, mm], "l": [t, mm],
    "c": [[t0, t1, mm], ...]}}: primera y última lectura, y cada cambio (t0 la lectura anterior, t1 la
    nueva, mm el nuevo total del día)."""
    for sid, v in rows_pr.items():
        e = series.get(sid)
        if e is None:
            series[sid] = {"f": [now, v], "l": [now, v], "c": []}
            continue
        t_prev, v_prev = e["l"]
        if abs(v - v_prev) >= 0.05:
            e["c"].append([t_prev, now, v])
            if len(e["c"]) > 72:   # tope (días de lluvia): la base pasa a ser el último cambio quitado
                e["f"][1] = e["c"].pop(0)[2]
        e["l"] = [now, v]


def _inc_in(e, a, b):
    """lluvia que suma una serie del día entre a y b (cambios que caen en la ventana)"""
    base, tot = e["f"][1], 0.0
    for t0, t1, v in e["c"]:
        if t1 >= a and t0 <= b and v > base:
            tot += v - base
        base = v
    return tot


def jumps(series, coords, now, month, radar1h=None, src=None):
    """Saltos aislados: la lluvia del día sube ≥ JUMP_MM en una pasada (≤ JUMP_DT) y ninguno de sus
    ≥ JUMP_NB vecinos a ≤ JUMP_KM (que estuvieran transmitiendo) sube nada en ±JUMP_WIN, o sube ≥ 2 mm
    y ≥ 4 veces lo que más ha sumado uno de ellos (llovizna alrededor) y el radar no ve tanto. En
    mayo-octubre (chubascos) solo si el radar de la última hora, al día, no ve nada ahí (y el salto es de
    esa hora). Devuelve {id: motivo}."""
    from datetime import datetime
    from .common import TZ
    ids = [k for k in series if k in coords]
    if len(ids) < 5:
        return {}
    lat = np.array([coords[k][0] for k in ids], float)
    lon = np.array([coords[k][1] for k in ids], float)
    d = _dist(lat, lon)
    warm = month in WARM
    out = {}
    for i, sid in enumerate(ids):
        if src and src.get(sid) in NO_JUMP:
            continue
        e = series[sid]
        base = e["f"][1]
        for t0, t1, v in e["c"]:
            inc, base = v - base, v
            if inc < JUMP_MM or t1 - t0 > JUMP_DT:
                continue
            nb = [ids[j] for j in np.where(d[i] <= JUMP_KM)[0]
                  if series[ids[j]]["f"][0] <= t1 - 600 and series[ids[j]]["l"][0] >= t1]   # transmitiendo
            if len(nb) < JUMP_NB:
                continue
            nmax = max(_inc_in(series[k], t1 - JUMP_WIN, t1 + JUMP_WIN) for k in nb)
            r = radar1h(lat[i], lon[i]) if radar1h and now - t1 <= 3600 else None
            hh = datetime.fromtimestamp(t1, TZ).strftime("%H:%M")
            if nmax < 0.05:   # ninguna vecina sube nada
                if warm and (r is None or r >= 0.2):
                    continue
                out[sid] = (f"+{inc:.1f} mm de golpe a las {hh} sin que subiera la lluvia en ninguno de sus "
                            f"{len(nb)} vecinos a menos de {JUMP_KM:.0f} km en ±1 h")
                break
            # llovizna o niebla alrededor (décimas) y aquí milímetros de golpe: también es un salto, salvo que
            # el radar vea lluvia de ese orden (o, en mayo-octubre, si no hay radar al día: chubascos)
            if inc >= JUMP_MM_RATIO and inc >= JUMP_RATIO * nmax:
                if (r is None and warm) or (r is not None and r >= inc / 3):
                    continue
                out[sid] = (f"+{inc:.1f} mm de golpe a las {hh}, cuando lo que más sumó alguno de sus "
                            f"{len(nb)} vecinos a menos de {JUMP_KM:.0f} km en ±1 h fue {nmax:.1f} mm")
                break
    return out


def dead_gauges(history_dir, meta, today, days=60):
    """Pluviómetros muertos o inexistentes (estaciones que dan siempre 0): en los últimos `days`
    días, ≥ 3 días con la mediana de sus vecinos (≤ 15 km, ≥ 4) ≥ 2 mm y ella siempre ≤ 0,2 mm.
    meta: {id: (lat, lon)}. Devuelve {id: mensaje}."""
    import json
    from datetime import date, timedelta
    from pathlib import Path
    t1 = date.fromisoformat(today)
    want = [(t1 - timedelta(days=k)).isoformat() for k in range(days, 0, -1)]
    cols = {}
    hid = Path(history_dir) / "lluvia_qc.json"   # lo ocultado cuenta con su valor real
    hid = json.loads(hid.read_text()) if hid.exists() else {}
    for mon in sorted({d[:7] for d in want}):
        f = Path(history_dir) / f"{mon}.json"
        if not f.exists():
            continue
        doc = json.loads(f.read_text())
        for k, day in enumerate(doc["days"]):
            if day not in want:
                continue
            for sid, r in doc["data"].items():
                p = r.get("p")
                if sid in meta and p and p[k] is not None:
                    cols.setdefault(day, {})[sid] = p[k]
            for sid, (val, _) in hid.get(day, {}).items():
                if sid in meta and val is not None:
                    cols.setdefault(day, {}).setdefault(sid, val)
    ds = sorted(cols)
    ids = sorted({s for c in cols.values() for s in c})
    if len(ids) < 5 or not ds:
        return {}
    ix = {s: i for i, s in enumerate(ids)}
    P = np.full((len(ids), len(ds)), np.nan)
    for j, day in enumerate(ds):
        for s, val in cols[day].items():
            P[ix[s], j] = val
    lat = np.array([meta[s][0] for s in ids], float)
    lon = np.array([meta[s][1] for s in ids], float)
    D = _dist(lat, lon)
    out = {}
    for i, s in enumerate(ids):
        nb = np.where(D[i] <= DRY_KM)[0]
        if len(nb) < 4:
            continue
        sub = P[nb]
        cnt = (~np.isnan(sub)).sum(axis=0)
        med = np.array([np.nanmedian(sub[:, j]) if cnt[j] >= 4 else np.nan for j in range(len(ds))])
        wet = ~np.isnan(P[i]) & (np.nan_to_num(med) >= 2)
        if wet.sum() >= 3 and P[i][wet].max() <= 0.2:
            out[s] = (f"pluviómetro sin funcionar: 0 mm en {int(wet.sum())} días de lluvia de los últimos {days} "
                      f"(sus vecinos, {np.sum(med[wet]):.0f} mm en esos días)")
    return out


def log_hidden(history_dir, day, raw):
    """Apunta en history/lluvia_qc.json la lluvia ocultada un día ({id: [valor, motivo]})."""
    import json
    from pathlib import Path
    path = Path(history_dir) / "lluvia_qc.json"
    doc = json.loads(path.read_text()) if path.exists() else {}
    doc.setdefault(day, {}).update(raw)
    path.write_text(json.dumps(doc, ensure_ascii=False, indent=0, sort_keys=True))
    return path


def polar_index(geo, site, lat, lon):
    """(rayo, celda, km) de un punto en la rejilla polar del radar (copia de radar.py, que necesita h5py)."""
    R = 6371000.0
    la0, lo0, la, lo = map(math.radians, (site["lat"], site["lon"], lat, lon))
    dl = lo - lo0
    x = math.cos(la) * math.sin(dl)
    y = math.cos(la0) * math.sin(la) - math.sin(la0) * math.cos(la) * math.cos(dl)
    dist = R * math.hypot(x, y)
    az = (math.degrees(math.atan2(x, y)) + 360) % 360
    b = int((dist - geo["rstart"]) // geo["rscale"])
    if b < 0 or b >= geo["nbins"]:
        return None
    ray = int(((az - geo["az0"] + 720) % 360) * geo["nrays"] / 360) % geo["nrays"]
    return ray, b, dist / 1000


def radar_sampler(session, hours=24, max_age_h=3, now=None):
    """Lluvia del radar de Zaragoza en las últimas `hours` h (publicada por radar.py): función
    (lat, lon) -> mm (máximo en ±2 km) o None (sin datos, viejos o fuera de alcance)."""
    from PIL import Image
    import datetime as dt
    try:
        man = session.get(RADAR_URL + "manifest.json", timeout=20).json()
        acc = man["acc"]
        per = acc["per"][str(hours)]
        t = dt.datetime.strptime(acc["t"], "%Y-%m-%dT%H:%MZ").replace(tzinfo=dt.timezone.utc)
        now = now or dt.datetime.now(dt.timezone.utc)
        if (now - t).total_seconds() > max_age_h * 3600 or per["n"] < 0.8 * per["e"]:
            return None
        img = np.asarray(Image.open(io.BytesIO(session.get(RADAR_URL + per["f"], timeout=30).content))).astype(float)
    except Exception:   # noqa: BLE001
        return None
    mm = (img / 16) ** 2
    geo = {k: acc[k] for k in ("nbins", "nrays", "rscale", "rstart", "az0")}
    site = man["site"]

    def at(lat, lon):
        ix = polar_index(geo, site, lat, lon)
        if not ix or ix[2] < 15 or ix[2] > 200:   # cono de silencio y lejos, donde el haz pasa alto
            return None
        ray, b, dkm = ix
        dr = max(1, int(round(2 / max(dkm * math.radians(360 / geo["nrays"]), 0.1))))   # ±2 km en azimut
        rays = [(ray + k) % geo["nrays"] for k in range(-dr, dr + 1)]
        bins = slice(max(0, b - 2), min(geo["nbins"], b + 3))
        return round(float(mm[rays][:, bins].max()), 1)
    return at
