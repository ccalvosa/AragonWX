"""
Estaciones repetidas: la misma estación publicada en varias redes (WU y WeatherCloud,
Meteoclimatic e Ibericam…) o dos veces en la misma. No se borran de la lista (si no, el
editor las volvería a sugerir): la web enseña solo una de cada grupo y el krigeado usa solo una.

Se decide con el histórico diario (history/AAAA-MM.json, últimos DAYS días cerrados), sobre
todo por los valores, porque las coordenadas a veces no coinciden (cada red las redondea o
las pone el dueño a mano):
  · a ≤ MAX_KM km;
  · máxima y mínima: ≥ MIN_DAYS días en común en las dos y, en cada una, ≥ 85 % de los días
    con |diferencia| ≤ 0,35 °C y la mediana de |diferencia| ≤ 0,15 °C (las redes calculan la
    máxima y la mínima con su propio muestreo y redondeo: diferencias de 0,1–0,3 son normales);
  · lluvia: en los días con lluvia en alguna (≥ 0,5 mm), ≥ 75 % con |diferencia| ≤
    max(0,35 mm, 10 %). Es lo que separa una estación repetida de dos vecinas muy próximas
    (dos estaciones del mismo barrio pueden tener temperaturas parecidas, la lluvia no).
    Si aún no hay ≥ 2 días de lluvia en común, se pide más: ≤ 3 km y ≥ 75 % de los días a
    ≤ 0,15 °C en máxima y mínima.
Se recalcula una vez al día, así que las estaciones nuevas entran cuando acumulan días.

Grupos: las parejas se unen (si A = B y B = C, las tres son la misma). El orden dentro del
grupo es la preferencia para enseñar: redes oficiales, luego la que no tiene calidad
deficiente, luego más días de histórico y la red (PREF). La web enseña la primera del
grupo que tenga dato y pase los filtros.
"""

import json
import math
from datetime import date, timedelta
from pathlib import Path

DAYS, MIN_DAYS, MAX_KM = 45, 7, 10
OFFICIAL = {"AEMET", "SAIH", "SIAR"}
PREF = ["AEMET", "SAIH", "SIAR", "WL", "MC", "WC", "WU", "IBERICAM", "AVAMET", "HOLFUY", "ECOWITT", "ARANTEC"]


def _load(history_dir, days):
    want = {d: i for i, d in enumerate(days)}
    out = {}
    for mon in sorted({d[:7] for d in days}):
        p = Path(history_dir) / f"{mon}.json"
        if not p.exists():
            continue
        try:
            doc = json.load(open(p, encoding="utf-8"))
        except Exception:
            continue
        for k, d in enumerate(doc["days"]):
            if d not in want:
                continue
            for sid, c in doc["data"].items():
                for f in "xnp":
                    arr = c.get(f) or []
                    if k < len(arr) and arr[k] is not None:
                        out.setdefault(sid, {}).setdefault(f, {})[want[d]] = arr[k]
    return out


def _median(a):
    s = sorted(a)
    m = len(s) // 2
    return s[m] if len(s) % 2 else (s[m - 1] + s[m]) / 2


def _same(A, B, km):
    """(True/False, resumen) para dos series {campo: {día: valor}}."""
    info = {"km": round(km, 2)}
    tight = []
    for f in "xn":
        com = set(A.get(f, {})) & set(B.get(f, {}))
        if len(com) < MIN_DAYS:
            return False, None
        d = [abs(A[f][i] - B[f][i]) for i in com]
        near = sum(x <= 0.35 for x in d) / len(d)
        info[f] = [len(d), round(near, 2), round(_median(d), 2)]
        if near < 0.85 or _median(d) > 0.15:
            return False, info
        tight.append(sum(x <= 0.15 for x in d) / len(d))
    com = [i for i in set(A.get("p", {})) & set(B.get("p", {})) if A["p"][i] >= 0.5 or B["p"][i] >= 0.5]
    if len(com) >= 2:
        ok = sum(abs(A["p"][i] - B["p"][i]) <= max(0.35, 0.1 * max(A["p"][i], B["p"][i])) for i in com) / len(com)
        info["p"] = [len(com), round(ok, 2)]
        return ok >= 0.75, info
    info["p"] = [len(com), None]
    return km <= 3 and min(tight) >= 0.75, info


def compute(history_dir, today, meta):
    """meta: {id: dict(src, lat, lon, q)} de las estaciones publicadas (now.json).
    Devuelve {"groups": [[id, ...], ...] (en orden de preferencia), "pairs": [...]}."""
    t0 = date.fromisoformat(today)
    days = [(t0 - timedelta(days=k)).isoformat() for k in range(DAYS, 0, -1)]
    H = _load(history_dir, days)
    ids = [i for i, m in meta.items() if i in H and m.get("lat") is not None]
    cells = {}
    for i in ids:   # rejilla de ~0,1° para no comparar todas con todas
        m = meta[i]
        cells.setdefault((int(m["lat"] * 10), int(m["lon"] * 10)), []).append(i)
    pairs, parent = [], {}

    def find(x):
        while parent.get(x, x) != x:
            x = parent[x]
        return x

    for a in ids:
        ma = meta[a]
        ca, co = int(ma["lat"] * 10), int(ma["lon"] * 10)
        k = math.cos(math.radians(ma["lat"]))
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                for b in cells.get((ca + dy, co + dx), []):
                    if b <= a:
                        continue
                    mb = meta[b]
                    km = math.hypot((ma["lat"] - mb["lat"]) * 111.2, (ma["lon"] - mb["lon"]) * 111.2 * k)
                    if km > MAX_KM:
                        continue
                    ok, info = _same(H[a], H[b], km)
                    if ok:
                        pairs.append([a, b, info])
                        parent[find(a)] = find(b)
    groups = {}
    for a, b, _ in pairs:
        for x in (a, b):
            groups.setdefault(find(x), set()).add(x)

    def rank(i):
        m = meta[i]
        q = m.get("q") or "----"
        days_n = len(H[i].get("x", {}))
        src = m.get("src")
        return (src not in OFFICIAL, "D" in q[:2], -days_n, PREF.index(src) if src in PREF else 99, i)

    return {"groups": sorted([sorted(g, key=rank) for g in groups.values()], key=lambda g: g[0]),
            "pairs": pairs, "days": [days[0], days[-1]]}


# ---- en directo: estaciones nuevas (p. ej. una de Ecowitt que ya estaba en WU) sin días de histórico.
# Cada pasada se comparan las parejas a ≤ LIVE_KM con dato reciente casi a la misma hora: si
# temperatura, máxima, mínima y humedad coinciden a la décima es una coincidencia; si la temperatura
# difiere más de 0,4 °C, un fallo. Repetida con ≥ LIVE_OK coincidencias en temperaturas distintas
# (no vale la misma lectura parada) y como mucho 1 fallo por cada 5.
LIVE_KM, LIVE_OK, LIVE_DT = 3.0, 4, 15 * 60


def live(rows, cols, prev, now):
    """prev: {"a|b": [[temperaturas coincidentes], fallos, último ts]} (se actualiza y se devuelve)."""
    ix = {c: cols.index(c) for c in ("id", "lat", "lon", "st", "t", "ta", "tx", "tn", "hr", "ar")}
    st = [r for r in rows if r[ix["st"]] == "ok" and r[ix["ta"]] is not None and r[ix["lat"]] is not None
          and r[ix["t"]] and now - r[ix["t"]] < 3600]
    cells = {}
    for r in st:
        cells.setdefault((int(r[ix["lat"]] * 20), int(r[ix["lon"]] * 20)), []).append(r)
    seen = set()
    for r in st:
        a = r[ix["id"]]
        ca, co = int(r[ix["lat"]] * 20), int(r[ix["lon"]] * 20)
        k = math.cos(math.radians(r[ix["lat"]]))
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                for q in cells.get((ca + dy, co + dx), []):
                    b = q[ix["id"]]
                    if b <= a:
                        continue
                    km = math.hypot((r[ix["lat"]] - q[ix["lat"]]) * 111.2, (r[ix["lon"]] - q[ix["lon"]]) * 111.2 * k)
                    if km > LIVE_KM or abs(r[ix["t"]] - q[ix["t"]]) > LIVE_DT:
                        continue
                    key = a + "|" + b
                    seen.add(key)
                    dta = abs(r[ix["ta"]] - q[ix["ta"]])
                    same = dta <= 0.1 and all(
                        r[ix[f]] is None or q[ix[f]] is None or abs(r[ix[f]] - q[ix[f]]) <= (1 if f == "hr" else 0.1)
                        for f in ("tx", "tn", "hr"))
                    if key not in prev and not same:
                        continue   # solo se vigilan las que han coincidido alguna vez
                    e = prev.setdefault(key, [[], 0, 0])
                    t = max(r[ix["t"]], q[ix["t"]])
                    if t <= e[2]:
                        continue   # sin lectura nueva
                    e[2] = t
                    if same:
                        v = round(r[ix["ta"]], 1)
                        if v not in e[0]:
                            e[0] = (e[0] + [v])[-12:]
                    elif dta > 0.4:
                        e[1] += 1
    for key in list(prev):   # parejas que ya no se ven (una ha dejado de transmitir): fuera
        if key not in seen and now - prev[key][2] > 3 * 86400:
            del prev[key]
    return prev


def live_pairs(prev):
    return [k.split("|") for k, (ok, bad, _) in prev.items() if len(ok) >= LIVE_OK and bad * 5 <= len(ok)]


def merge(groups, pairs, meta):
    """Une los grupos del histórico con las parejas en directo; orden: oficiales, sin calidad
    deficiente, el orden que ya traía el grupo del histórico y la red (PREF)."""
    parent = {}

    def find(x):
        while parent.get(x, x) != x:
            x = parent[x]
        return x

    pos = {}
    for g in groups:
        for i, x in enumerate(g):
            pos[x] = i
            parent[find(x)] = find(g[0])
    for a, b in pairs:
        if a in meta and b in meta:
            parent[find(a)] = find(b)
    out = {}
    for x in set(parent) | {y for g in groups for y in g}:
        out.setdefault(find(x), set()).add(x)

    def rank(i):
        m = meta.get(i, {})
        q = m.get("q") or "----"
        src = m.get("src")
        return (src not in OFFICIAL, "D" in q[:2], pos.get(i, 50), PREF.index(src) if src in PREF else 99, i)

    return sorted([sorted(g, key=rank) for g in out.values() if len(g) > 1], key=lambda g: g[0])
