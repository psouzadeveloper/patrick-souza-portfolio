"""Badge WHATSAPP CONECTADO/DESCONECTADO + opção Marketing visível no painel."""
import os, re, subprocess, sys, tempfile, time, urllib.request, urllib.parse
from http.cookiejar import CookieJar
base = os.path.dirname(os.path.abspath(__file__)); tmp = tempfile.mkdtemp(); port = 8878
env = {**os.environ, "PORT": str(port), "GERENCIADOR_DB": os.path.join(tmp, "t.db"),
       "WHATSAPP_CONNECTION_MOCK": "1", "WHATSAPP_MOCK": "1", "MP_MOCK": "1"}
proc = subprocess.Popen([sys.executable, os.path.join(base, "app.py")], env=env,
                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(CookieJar()))
def req(path, data=None):
    r = urllib.request.Request(f"http://127.0.0.1:{port}" + path,
        data=urllib.parse.urlencode(data).encode() if data else None)
    with opener.open(r, timeout=5) as resp: return resp.read().decode()
try:
    for _ in range(50):
        try: login = req("/login"); break
        except Exception: time.sleep(.1)
    # Sem login: badge WhatsApp não aparece na tela de login
    assert "card auth" in login and "auth-logo" in login and "Logo Gestor Play" in login and "data:image/webp;base64," in login
    assert "WHATSAPP DESCONECTADO" not in login and "WHATSAPP CONECTADO" not in login and "PILOTO OFICIAL" not in login
    req("/setup", {"username": "admin", "email": "a@example.com", "password": "senha-forte-123"})
    dash = req("/")
    # Logado mas WhatsApp desconectado + Marketing visível no menu
    assert "WHATSAPP DESCONECTADO" in dash, dash[:500]
    assert 'href="/marketing"' in dash and "🚀 Marketing" in dash
    mkt = req("/marketing")
    assert "WHATSAPP DESCONECTADO" in mkt and "Marketing em massa" in mkt
    # Conecta (mock) -> CONECTADO em dashboard e marketing
    page = req("/whatsapp")
    csrf = re.search(r"name=csrf value=([^ >]+)", page).group(1)
    page = req("/whatsapp/conectar/iniciar", {"csrf": csrf})
    assert "WHATSAPP DESCONECTADO" in page  # aguardando escaneamento ainda não é conectado
    csrf = re.search(r"name=csrf value=([^ >]+)", page).group(1)
    page = req("/whatsapp/conectar/callback", {"csrf": csrf, "code": "mock-connected"})
    assert "🟢 WHATSAPP CONECTADO" in page
    assert "🟢 WHATSAPP CONECTADO" in req("/")
    assert "🟢 WHATSAPP CONECTADO" in req("/marketing")
    # Desconecta -> volta DESCONECTADO
    csrf = re.search(r"name=csrf value=([^ >]+)", page).group(1)
    req("/whatsapp/conectar/desconectar", {"csrf": csrf})
    assert "🔴 WHATSAPP DESCONECTADO" in req("/")
    print("OK badge: login sem badge/PILOTO OFICIAL, painel desconectado=DESCONECTADO, conectado=CONECTADO, Marketing visível")
finally:
    proc.terminate(); proc.wait(timeout=5)
