#!/usr/bin/env python3
"""
Pone o cambia la contraseña de acceso a la web (js/gate.js).

    python3 scripts/set_password.py          # pide la contraseña dos veces (no se ve al escribir)
    python3 scripts/set_password.py --off    # quita la contraseña (web abierta)

Solo se guarda la huella (PBKDF2-SHA256 con una sal nueva), nunca la contraseña.
Después hay que subir js/gate.js (commit y push) para que se aplique.
"""

import getpass
import hashlib
import re
import secrets
import sys
from pathlib import Path

GATE = Path(__file__).resolve().parents[1] / "js" / "gate.js"
ITER = 200000


def write(salt, h):
    s = GATE.read_text(encoding="utf-8")
    s = re.sub(r'salt: "[^"]*"', f'salt: "{salt}"', s, count=1)
    s = re.sub(r"iter: \d+", f"iter: {ITER}", s, count=1)
    s = re.sub(r'hash: "[^"]*"', f'hash: "{h}"', s, count=1)
    GATE.write_text(s, encoding="utf-8")


def main():
    if "--off" in sys.argv:
        write("", "")
        print("Contraseña quitada: la web queda abierta. Sube js/gate.js para aplicarlo.")
        return
    pw = getpass.getpass("Nueva contraseña: ")
    if len(pw) < 6:
        sys.exit("Demasiado corta (mínimo 6 caracteres).")
    if getpass.getpass("Repítela: ") != pw:
        sys.exit("No coinciden.")
    salt = secrets.token_hex(16)
    h = hashlib.pbkdf2_hmac("sha256", pw.encode(), salt.encode(), ITER).hex()
    write(salt, h)
    print("Contraseña guardada en js/gate.js (solo su huella). Súbela para aplicarla.")


if __name__ == "__main__":
    main()
