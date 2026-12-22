#!/usr/bin/env python3
"""Bloqueio de login: 8 senhas erradas bloqueiam o IP por 30 min (configurável)."""
import http.cookiejar, os, sqlite3, subprocess, sys, tempfile, time, urllib.error, urllib.parse, urllib.request

BASE = os.path.dirname(os.path.abspath(__file__))
PORT = "18771"
ROOT = f"http://127.0.0.1:{PORT}"
DB = tempfile.mktemp(suffix=".db")
env = {**os.environ, "PORT": PORT, "MP_MOCK": "1", "GERENCIADOR_DB": DB,
       "LOGIN_MAX_FAILURES": "8", "LOGIN_LOCK_SECONDS": "1800"}
proc = subprocess.Popen([sys.executable, os.path.join(BASE, "app.py")], env=env,
                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT)

def opener():
    return urllib.request.build_opener(
        urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))

def req(op, path, data=None):
    r = urllib.request.Request(
        ROOT + path,
        data=urllib.parse.urlencode(data).encode() if data else None)
    try:
        with op.open(r, timeout=10) as resp:
            return resp.status, resp.read().decode(), resp.geturl()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode(), e.geturl()

try:
    admin = opener()
    for _ in range(50):
        try:
            req(admin, "/login"); break
        except Exception:
            time.sleep(.2)
    req(admin, "/setup", {"username": "admin", "email": "admin@teste.local", "password": "senha-teste-123"})

    attacker = opener()
    for i in range(1, 8):
        status, body, url = req(attacker, "/login",
                                {"username": "admin", "password": "errada"})
        assert status == 200 and "Acesso bloqueado" not in body, (i, status, url)
        assert f"Restam {8 - i} tentativa" in body, (i, body[:400])

    status, body, url = req(attacker, "/login",
                            {"username": "admin", "password": "errada"})
    assert status == 429 and "Acesso bloqueado" in body, (status, url, body[:400])

    # Nem a senha correta entra enquanto o IP estiver bloqueado.
    status, body, url = req(attacker, "/login",
                            {"username": "admin", "email": "admin@teste.local", "password": "senha-teste-123"})
    assert status == 429 and "Acesso bloqueado" in body, (status, url)

    row = sqlite3.connect(DB).execute(
        "SELECT ip,failures,locked_until FROM login_attempts").fetchone()
    assert row and row[1] == 8 and row[2], row
    print(f"TESTE BLOQUEIO OK: 8 falhas -> IP {row[0]} bloqueado até {row[2]}; senha correta recusada no bloqueio")
finally:
    proc.terminate()
    try: os.remove(DB)
    except OSError: pass
