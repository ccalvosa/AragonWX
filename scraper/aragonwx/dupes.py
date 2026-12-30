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
Atajo para las muy próximas (≤ CLOSE_KM con nombre parecido, o ≤ TWIN_KM aunque no se parezca): bastan
CLOSE_DAYS días en común si en todos coinciden máxima y mínima a ≤ 0,1 °C (dos vecinas distintas no
coinciden a la décima tres días seguidos, sobre todo en la mínima).

Grupos: las parejas se unen (si A = B y B = C, las tres son la misma). El orden dentro del
grupo es la preferencia para enseñar: redes oficiales, luego la que no tiene calidad
deficiente, luego más días de histórico y la red (PREF). La web enseña la primera del
grupo que tenga dato y pase los filtros.
"""

import json
import math
import re
from datetime import date, timedelta
from pathlib import Path

DAYS, MIN_DAYS, MAX_KM = 45, 7, 10
CLOSE_KM, TWIN_KM, CLOSE_DAYS = 1.0, 0.15, 3
OFFICIAL = {"AEMET", "SAIH", "SIAR", "SEGURA"}
PREF = ["AEMET", "SAIH", "SIAR", "SEGURA", "WL", "MC", "WC", "WU", "WUES", "IBERICAM", "AVAMET", "AVAMETES", "HOLFUY", "ECOWITT", "ARANTEC"]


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


def _twins(A, B, km, names_alike):
    """Atajo de las muy próximas: ≥ CLOSE_DAYS días con máxima y mínima en las dos, todos a ≤ 0,1 °C."""
    if not (km <= TWIN_KM or (km <= CLOSE_KM and names_alike)):
        return False
    com = set(A.get("x", {})) & set(B.get("x", {})) & set(A.get("n", {})) & set(B.get("n", {}))
    return len(com) >= CLOSE_DAYS and all(abs(A[f][i] - B[f][i]) <= 0.1 for i in com for f in "xn")


def _same(A, B, km, names_alike=False):
    """(True/False, resumen) para dos series {campo: {día: valor}}."""
    info = {"km": round(km, 2)}
    if _twins(A, B, km, names_alike):
        info["twins"] = len(set(A.get("x", {})) & set(B.get("x", {})))
        return True, info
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
                    ok, info = _same(H[a], H[b], km, similar_names(ma.get("name"), mb.get("name")))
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
LIVE_SHARE, LIVE_MIN, LIVE_DECAY, LIVE_MAXDEG = 0.85, 12, 0.95, 3   # ×0,95 por lectura: cuentan las ~últimas 40 (≈ 7 h)
LIVE_MAXGROUP, LIVE_EXACT = 5, 0.7


_GENERIC = {"sur", "norte", "este", "oeste", "centro", "urb", "meteo", "zaragoza", "huesca", "teruel", "barrio",
            "calle", "avda", "plaza", "casco", "pueblo", "estacion", "station", "casa", "camping", "colegio"}


def _words(name):
    import unicodedata
    t = unicodedata.normalize("NFD", str(name or "").lower())
    t = "".join(c for c in t if unicodedata.category(c) != "Mn")
    t = re.sub(r"\([^)]*\)", " ", t)
    return {w for w in re.findall(r"[a-z]{4,}", t) if w not in _GENERIC}


def similar_names(a, b):
    """comparten una palabra propia (no «sur», «centro», «zaragoza»…): «Puertomingalvo» y «Puertomingalvo»,
    «Villar del Cobo - Dolina» y «Villar del Cobo - Dolina REPETIDA»"""
    wa, wb = _words(a), _words(b)
    return any(x == y or (len(x) >= 5 and x in y) or (len(y) >= 5 and y in x) for x in wa for y in wb)


def live(rows, cols, prev, now):
    """prev: {"a|b": [[temperaturas coincidentes], fallos, último ts, coincidencias, lecturas]} (se
    actualiza y se devuelve). Coincidencias y lecturas se van olvidando (×0,95 en cada lectura que
    cuenta: las ~últimas 40). Coincide si la temperatura actual (y la máxima, la mínima y la humedad) es
    igual, o si la máxima y la mínima del día lo son (el mismo sensor leído a minutos distintos por dos
    redes da actuales algo distintas)."""
    ix = {c: cols.index(c) for c in ("id", "name", "lat", "lon", "st", "t", "ta", "tx", "tn", "hr", "ar")}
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
                    e = prev.setdefault(key, [[], 0, 0, 0, 0, 0, 0, 0])
                    if len(e) < 8:   # formato viejo: lo vigilado hasta ahora cuenta como punto de partida
                        e[3:] = [len(e[0]), len(e[0]) + e[1], 0, len(e[0]), len(e[0]) + e[1]]
                    e[5] = 1 if similar_names(r[ix["name"]], q[ix["name"]]) else 0
                    t = max(r[ix["t"]], q[ix["t"]])
                    if t <= e[2]:
                        continue   # sin lectura nueva
                    e[2] = t
                    ext_same = dta <= 0.5 and all(r[ix[f]] is not None and q[ix[f]] is not None
                                                  and abs(r[ix[f]] - q[ix[f]]) <= 0.1 for f in ("tx", "tn")) \
                        and (r[ix["hr"]] is None or q[ix["hr"]] is None or abs(r[ix["hr"]] - q[ix["hr"]]) <= 2)
                    # coincide (+1 de 1), no coincide de verdad (> 0,4 °C y extremos distintos: +0 de 1) o
                    # dudosa (diferencia pequeña, lecturas a horas distintas): no cuenta
                    if same or ext_same or dta > 0.4:
                        e[3] = e[3] * LIVE_DECAY + (1 if same or ext_same else 0)
                        e[4] = e[4] * LIVE_DECAY + 1
                    # coincidencias exactas entre todas las lecturas
                    e[6] = e[6] * LIVE_DECAY + (1 if same else 0)
                    e[7] = e[7] * LIVE_DECAY + 1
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


# ---- por días (en directo): la máxima y la mínima del día de las dos, sin exigir lecturas a la misma hora
# (Meteoclimatic y otras publican con retraso). Para las muy próximas (≤ CLOSE_KM con nombre parecido o
# ≤ TWIN_KM): cada pasada se apunta si hoy coinciden (≤ 0,1 °C en las dos; vale la última del día).
# Repetidas con ≥ CLOSE_DAYS días que coinciden y ninguno que no, en los últimos DAY_KEEP días.
DAY_KEEP = 10


def daily(rows, cols, prev, today):
    ix = {c: cols.index(c) for c in ("id", "name", "lat", "lon", "st", "tx", "tn")}
    st = [r for r in rows if r[ix["st"]] == "ok" and r[ix["tx"]] is not None and r[ix["tn"]] is not None
          and r[ix["lat"]] is not None]
    cells = {}
    for r in st:
        cells.setdefault((int(r[ix["lat"]] * 50), int(r[ix["lon"]] * 50)), []).append(r)
    for r in st:
        a = r[ix["id"]]
        ca, co = int(r[ix["lat"]] * 50), int(r[ix["lon"]] * 50)
        k = math.cos(math.radians(r[ix["lat"]]))
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                for q in cells.get((ca + dy, co + dx), []):
                    b = q[ix["id"]]
                    if b <= a:
                        continue
                    km = math.hypot((r[ix["lat"]] - q[ix["lat"]]) * 111.2, (r[ix["lon"]] - q[ix["lon"]]) * 111.2 * k)
                    if not (km <= TWIN_KM or (km <= CLOSE_KM and similar_names(r[ix["name"]], q[ix["name"]]))):
                        continue
                    same = abs(r[ix["tx"]] - q[ix["tx"]]) <= 0.1 and abs(r[ix["tn"]] - q[ix["tn"]]) <= 0.1
                    prev.setdefault(a + "|" + b, {})[today] = 1 if same else 0
    lim = (date.fromisoformat(today) - timedelta(days=DAY_KEEP)).isoformat()
    for key in list(prev):
        prev[key] = {d: v for d, v in prev[key].items() if d > lim}
        if not prev[key]:
            del prev[key]
    return prev


def daily_pairs(prev):
    return [k.split("|") for k, days in prev.items()
            if sum(days.values()) >= CLOSE_DAYS and all(days.values())]


def live_pairs(prev):
    """parejas iguales: ≥ LIVE_OK temperaturas distintas coincidentes y, en las ~últimas 40 lecturas
    (al menos LIVE_MIN), ≥ LIVE_SHARE coincidentes; sin esas cuentas (formato viejo), la regla de antes"""
    out = []
    for k, e in prev.items():
        ok = e[0]
        if len(ok) < LIVE_OK:
            continue
        if len(e) < 8:   # formato viejo (sin cuentas): la regla de antes
            if e[1] * 5 <= len(ok):
                out.append(k.split("|"))
        elif e[7] < LIVE_MIN or e[4] < LIVE_MIN / 2:
            continue   # pocas lecturas claras: todavía no se sabe
        elif e[3] >= LIVE_SHARE * e[4] and (e[5] or e[6] >= LIVE_EXACT * e[7]):
            # mismo nombre: basta con coincidir casi siempre (también solo en máxima y mínima); nombres
            # distintos: además, temperatura exacta en ≥ LIVE_EXACT de las lecturas (en un día uniforme
            # dos estaciones vecinas coinciden en los extremos, pero no tanto en la actual)
            out.append(k.split("|"))
    # una estación «igual» a muchas es una ciudad en un día uniforme, no un sensor compartido: fuera
    deg = {}
    for a, b in out:
        deg[a] = deg.get(a, 0) + 1
        deg[b] = deg.get(b, 0) + 1
    return [p for p in out if deg[p[0]] <= LIVE_MAXDEG and deg[p[1]] <= LIVE_MAXDEG]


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
    # parejas en directo: dos grupos se unen solo si al menos la mitad de sus estaciones son parejas
    # entre sí (o ya estaban juntas en el histórico) y no pasan de LIVE_MAXGROUP;
    # sin esto, en una ciudad en un día uniforme A = B, B = C, C = D…
    # acababa juntando decenas de estaciones distintas
    same = {frozenset(p) for p in pairs}
    for g in groups:
        same |= {frozenset((x, y)) for x in g for y in g if x != y}
    members = {}
    for x in set(parent) | {y for g in groups for y in g}:
        members.setdefault(find(x), set()).add(x)
    for a, b in pairs:
        if a not in meta or b not in meta:
            continue
        ra, rb = find(a), find(b)
        if ra == rb:
            continue
        A, B = members.get(ra, {a}), members.get(rb, {b})
        cross = [frozenset((x, y)) in same for x in A for y in B]
        if len(A) + len(B) <= LIVE_MAXGROUP and sum(cross) * 2 >= len(cross):
            parent[ra] = rb
            members[rb] = A | B
            members.pop(ra, None)
    out = {}
    for x in set(parent) | set(parent.values()) | {y for g in groups for y in g}:
        out.setdefault(find(x), set()).add(x)

    def rank(i):
        m = meta.get(i, {})
        q = m.get("q") or "----"
        src = m.get("src")
        return (src not in OFFICIAL, "D" in q[:2], pos.get(i, 50), PREF.index(src) if src in PREF else 99, i)

    return sorted([sorted(g, key=rank) for g in out.values() if len(g) > 1], key=lambda g: g[0])
