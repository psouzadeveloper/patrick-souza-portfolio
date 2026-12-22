"""Recursos internos: servidor/DNS/recarga/suporte, sem listas."""
import os, re, subprocess, sys, tempfile, time, urllib.request, urllib.parse, json
from http.cookiejar import CookieJar
base = os.path.dirname(os.path.abspath(__file__)); tmp = tempfile.mkdtemp(); port = 8879
env = {**os.environ, "PORT": str(port), "GERENCIADOR_DB": os.path.join(tmp, "t.db"),
       "WHATSAPP_MOCK": "1", "MP_MOCK": "1"}
proc = subprocess.Popen([sys.executable, os.path.join(base, "app.py")], env=env,
                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(CookieJar()))
def req(path, data=None):
    r = urllib.request.Request(f"http://127.0.0.1:{port}" + path,
        data=urllib.parse.urlencode(data).encode() if data else None)
    with opener.open(r, timeout=5) as resp: return resp.read().decode()
try:
    for _ in range(50):
        try: req("/login"); break
        except Exception: time.sleep(.1)
    req("/setup", {"username": "admin", "email": "a@example.com", "password": "senha-forte-123"})
    dash = req("/")
    for label in ("Servidores", "DNS", "Recargas", "Suporte interno"):
        assert label in dash, label
    page = req("/recursos")
    assert "Recursos internos" in page and "não importa listas" in page
    csrf = re.search(r"name=csrf value=([^ >]+)", page).group(1)
    for tipo, nome in [("servidor","Servidor A"),("dns","DNS A"),("recarga","Recarga A"),("suporte","Suporte A")]:
        page = req("/recursos/novo", {"csrf": csrf, "type": tipo, "name": nome,
            "reference": "ref-interna", "status": "ativo", "value": "10", "notes": "controle"})
        assert nome in page, nome
        csrf = re.search(r"name=csrf value=([^ >]+)", page).group(1)
    assert "Servidor A" in req("/recursos?tipo=servidor")
    assert "DNS A" not in req("/recursos?tipo=servidor")
    assert "Recarga A" in req("/recursos?q=Recarga")
    data = json.loads(req("/backup/export.json"))
    assert len(data["internal_resources"]) == 4
    print("OK recursos internos: servidor/DNS/recarga/suporte + filtro/busca/backup")
finally:
    proc.terminate(); proc.wait(timeout=5)
