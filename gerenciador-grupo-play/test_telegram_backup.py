"""Backup Telegram mock: enviar arquivo, apagar cliente, restaurar do Telegram."""
import json, os, re, subprocess, sys, tempfile, time, urllib.request, urllib.parse
from http.cookiejar import CookieJar
base = os.path.dirname(os.path.abspath(__file__)); tmp = tempfile.mkdtemp(); port = 8879
outbox = os.path.join(tmp, "telegram-outbox.jsonl")
env = {**os.environ, "PORT": str(port), "GERENCIADOR_DB": os.path.join(tmp, "t.db"),
       "TELEGRAM_MOCK": "1", "TELEGRAM_OUTBOX_FILE": outbox,
       "WHATSAPP_MOCK": "1", "MP_MOCK": "1"}
proc = subprocess.Popen([sys.executable, os.path.join(base, "app.py")], env=env,
                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(CookieJar()))
def req(path, data=None):
    r = urllib.request.Request(f"http://127.0.0.1:{port}" + path,
        data=urllib.parse.urlencode(data).encode() if data else None)
    with opener.open(r, timeout=5) as resp: return resp.read().decode(), resp.geturl()
try:
    for _ in range(50):
        try: req("/login"); break
        except Exception: time.sleep(.1)
    req("/setup", {"username": "admin", "email": "a@example.com", "password": "senha-forte-123"})
    page, _ = req("/cliente/novo")
    csrf = re.search(r"name=csrf value=([^ >]+)", page).group(1)
    req("/cliente/novo", {"csrf": csrf, "name": "Cliente Telegram", "whatsapp": "35999990000",
                            "plan": "Mensal", "value": "49,90", "due": "2027-01-31", "whatsapp_opt_in": "1"})
    page, _ = req("/informacoes")
    assert "Informações" in page and "@BotFather" in page and "TELEGRAM_CHAT_ID" in page and "Restaurar" in page
    page, _ = req("/backup")
    assert "Backup via bot Telegram" in page and "TELEGRAM_BOT_TOKEN" in page and "MOCK" in page
    csrf = re.search(r"name=csrf value=([^ >]+)", page).group(1)
    page, url = req("/backup/telegram/enviar", {"csrf": csrf})
    assert "enviado ao Telegram" in urllib.parse.unquote(url) or "enviado ao Telegram" in page, url
    sent = json.loads(open(outbox, encoding="utf-8").readline())
    assert sent["filename"].endswith(".json") and sent["clients"] == 1, sent
    backup = json.load(open(outbox + ".last.json", encoding="utf-8"))
    assert backup["app"] == "gerenciador-grupo-play" and backup["clients"][0]["name"] == "Cliente Telegram"
    assert "senha" not in json.dumps(backup).lower() and "token" not in json.dumps(backup).lower()
    # Apaga tudo via import vazio (replace) e restaura do Telegram
    page, _ = req("/backup")
    csrf = re.search(r"name=csrf value=([^ >]+)", page).group(1)
    req("/backup/import", {"csrf": csrf, "replace": "1",
        "data": json.dumps({"app": "gerenciador-grupo-play", "clients": [], "templates": []})})
    page, _ = req("/clientes"); assert "Cliente Telegram" not in page
    page, _ = req("/backup")
    csrf = re.search(r"name=csrf value=([^ >]+)", page).group(1)
    page, url = req("/backup/telegram/restaurar", {"csrf": csrf, "replace": "1", "file_id": ""})
    assert "restaurado do Telegram" in urllib.parse.unquote(url) or "restaurado" in page, url
    page, _ = req("/clientes"); assert "Cliente Telegram" in page
    print("OK Telegram backup mock: enviar arquivo + restaurar clientes")
finally:
    proc.terminate(); proc.wait(timeout=5)
