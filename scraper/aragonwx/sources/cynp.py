"""
Clima y Nieve Pirineos (https://www.climaynievepirineos.com/estaciones/).

Una sola petición: la portada de estaciones lleva un mapa de Leaflet con un marcador por
estación (coordenadas) y, en su globo, los datos actuales: temperatura actual, máxima y
mínima del día, lluvia del día y de la última hora, y la fecha y hora del dato.

Sus datos no se enseñan en la web: solo entran en el krigeado (ver CYNP en js/scales.js).
El identificador de cada estación es «cynp-» + el nombre de su página (oza.htm -> cynp-oza).
"""

import html
import re
from urllib.parse import unquote

from ..common import log, num, parse_local, session

URL = "https://www.climaynievepirineos.com/estaciones/"

_MARKER = re.compile(r"L\.marker\(\[\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\][^\n]*\n\s*\.bindPopup\(\"(.*?)\"\);")
_CELL = re.compile(r"<td\s+class=tdcen>(.*?)</td>", re.S)
_LABELS = {"actual": "ta", "maxima": "tx", "minima": "tn", "total dia": "pr", "ult. hora": "p1"}


def page_id(href):
    """'https://…/estaciones/canfranc%20estacion.htm' -> 'cynp-canfranc-estacion'."""
    slug = unquote(href.rsplit("/", 1)[-1]).rsplit(".", 1)[0]
    return "cynp-" + re.sub(r"[^a-z0-9]+", "-", slug.lower()).strip("-")


def _plain(s):
    s = html.unescape(re.sub(r"<[^>]+>", " ", s))
    s = s.lower().replace("í", "i").replace("á", "a")
    return " ".join(s.split())


def parse(text):
    """HTML de la portada -> {id: {meta…, obs…}} (meta: name, lat, lon, alt, link, zone)."""
    out = {}
    for lat, lon, pop in _MARKER.findall(text):
        href = re.search(r"href='([^']+)'", pop)
        if not href:
            continue
        link = href.group(1).replace("http://", "https://")
        sid = page_id(link)
        name = re.search(r"class=linke>([^<]+)<", pop)
        alt = re.search(r"topright'>\s*(-?\d+)\s*m", pop)
        zone = re.search(r"class=VCs>([^<]*)<", pop)
        r = {"name": html.unescape(name.group(1)).strip() if name else sid, "lat": float(lat), "lon": float(lon),
             "alt": int(alt.group(1)) if alt else None, "link": link,
             "zone": html.unescape(zone.group(1)).strip() if zone else ""}
        for cell in _CELL.findall(pop):
            label = _plain(cell.split("<br>")[-1]) if "<br>" in cell else ""
            key = _LABELS.get(label)
            if key:
                v = num(_plain(cell.split("<br>")[0]))
                if v is not None:
                    r[key] = v
        ts = re.search(r"class=ulac>\s*(\d{1,2}-\d{1,2}-\d{4})\s*<span[^>]*>\s*(\d{1,2}:\d{2})\s*h", pop)
        if ts:
            r["t"] = parse_local(f"{ts.group(1)} {ts.group(2)}", "%d-%m-%Y %H:%M")
        out[sid] = r
    return out


def fetch(stations, ctx):
    s = session(Accept="text/html", **{"Accept-Language": "es-ES,es;q=0.9"})
    r = s.get(URL, timeout=20)
    r.raise_for_status()
    data = parse(r.content.decode(r.encoding or "latin-1", errors="replace"))
    if not data:
        log("  CYNP: la portada no trae marcadores (¿ha cambiado el formato o hay un desafío de Cloudflare?)")
        return {}
    known = {st["id"] for st in stations}
    new = sorted(set(data) - known)
    if new:
        log(f"  CYNP: estaciones nuevas sin fila en stations.csv: {', '.join(new)}")
    res = {}
    for st in stations:
        d = data.get(st["id"])
        res[st["id"]] = {k: d[k] for k in ("t", "ta", "tx", "tn", "pr", "p1") if k in d} if d else {"off": True}
    log(f"  CYNP: {sum(1 for v in res.values() if 'off' not in v)}/{len(stations)} estaciones")
    return res
