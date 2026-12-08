"""
Nombres de estación legibles.

Muchas estaciones (sobre todo de Ecowitt) llevan como nombre el del aparato: «EasyWeatherPro-C27EBF»,
«GW3000A-431ECF», «EasyWeather-WIFI49AC V1.6.5»… Se quitan esas piezas (modelo, MAC, versión) y:
  · si queda algo con sentido, se usa eso («Trallero WS6210A-8A38C8» -> «Trallero»);
  · si no, la población más cercana (config/places.csv: núcleos de OpenStreetMap —ciudades, villas,
    pueblos y aldeas— del recuadro de Aragón con margen).
Los nombres que ya son normales no se tocan, así que un nombre puesto a mano en el editor manda.
"""

import csv
import math
import re

from .common import ROOT

DEVICE = re.compile(r"""
      easy\s*weather(?:\s*pro)?            # EasyWeather, EasyWeatherPro
    | ecowitt(?:\s*(?:pro|gw\d*))?         # Ecowitt, Ecowitt pro, EcowittGW300
    | wittboy | weather\s*station | froggit | misol | bresser | sainlogic
    | \bwww\b | \.(?:net|com|es)\b
    | wifi[0-9a-f]{0,4}                    # WIFI49AC
    | \b(?:gw|wh|wn|ws|hp|wl|wfc|wsv|ws?)\d{2,5}[a-z]{0,2}(?:-pro)?\b   # GW3000A, WH2650, WS6210A, HP2551
    | \bsw\d{2,3}\b
    | \bv\d+(?:\.\d+)+\b                   # V1.6.5
    | \b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{4,}\b   # 431ECF, C27EBF (hexadecimal con letras y cifras)
    | \b\d{5,}\b                           # números largos
""", re.I | re.X)
WORD = re.compile(r"[A-Za-zÀ-ÿ]{3,}")
_places = None


def _load():
    global _places
    if _places is None:
        try:
            with open(ROOT / "config" / "places.csv", encoding="utf-8") as f:
                _places = [(r["name"], float(r["lat"]), float(r["lon"])) for r in csv.DictReader(f)]
        except OSError:
            _places = []
    return _places


def nearest_place(lat, lon):
    best, bd = None, 1e9
    k = math.cos(math.radians(lat))
    for name, la, lo in _load():
        d = (la - lat) ** 2 + ((lo - lon) * k) ** 2
        if d < bd:
            best, bd = name, d
    return best


def readable(name, lat, lon):
    """Devuelve el nombre que se enseña (el mismo si ya es legible)."""
    name = " ".join(str(name or "").split())
    if not DEVICE.search(name) and WORD.search(name):
        return name
    rest = DEVICE.sub(" ", name)
    rest = re.sub(r"\s*[-_/|·.,]+\s*(?=\s|$)|^\s*[-_/|·.,]+\s*", " ", rest)   # guiones y puntos sueltos
    rest = re.sub(r"\(\s*\)|\[\s*\]", " ", rest)
    rest = " ".join(rest.split()).strip(" -_/|·.,")
    if WORD.search(rest):
        return rest
    place = nearest_place(lat, lon)
    return place.split(" / ")[0] if place else name   # «Fayón / Faió» -> «Fayón»
