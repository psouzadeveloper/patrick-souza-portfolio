#!/usr/bin/env python3
"""Teste mock marketing: imagem/vídeo+texto, opt-in, tetos, frequência, webhook, backup."""
import hashlib, hmac, json, os, re, subprocess, sys, tempfile, time
import urllib.error, urllib.parse, urllib.request, http.cookiejar
from datetime import date, timedelta

BASE = os.path.dirname(os.path.abspath(__file__)); PORT = "18774"
root = f"http://127.0.0.1:{PORT}"; outbox = tempfile.mktemp(suffix=".jsonl")
env = {**os.environ, "PORT": PORT, "MP_MOCK": "1", "WHATSAPP_MOCK": "1",
       "WHATSAPP_VERIFY_TOKEN": "verify-teste", "WHATSAPP_APP_SECRET": "app-secret-teste",
       "WHATSAPP_MARKETING_DAILY_LIMIT": "2", "WHATSAPP_MARKETING_BATCH_LIMIT": "10",
       "WHATSAPP_MARKETING_FREQUENCY_DAYS": "7", "WHATSAPP_MARKETING_DELAY_SECONDS": "0",
       "WHATSAPP_OUTBOX_FILE": outbox, "GERENCIADOR_DB": tempfile.mktemp(suffix=".db")}
proc = subprocess.Popen([sys.executable, os.path.join(BASE, "app.py")], env=env,
                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
cj = http.cookiejar.CookieJar()
op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))

def req(path, data=None, raw=None, ctype=None, headers=None):
    h = dict(headers or {})
    if ctype: h["Content-Type"] = ctype
    r = urllib.request.Request(root + path,
        data=raw if raw is not None else (urllib.parse.urlencode(data).encode() if data else None),
        headers=h)
    try:
        with op.open(r, timeout=10) as resp: return resp.status, resp.read().decode(), resp.geturl()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode(), e.geturl()

try:
    for _ in range(50):
        try: req("/login"); break
        except Exception: time.sleep(.2)
    req("/setup", {"username": "admin", "email": "admin@teste.local", "password": "senha-teste-123"})
    _, form, _ = req("/cliente/novo")
    csrf = re.search(r"name=csrf value=([A-Za-z0-9_-]+)", form).group(1)
    due = (date.today() + timedelta(days=20)).isoformat()
    # 2 com opt-in, 1 sem opt-in, 1 opt-in+opt-out -> só 2 podem receber
    for name, num, extra in [
            ("Ana Optin", "35911111111", {"whatsapp_opt_in": "1"}),
            ("Beto Optin", "35922222222", {"whatsapp_opt_in": "1"}),
            ("Caio Sem", "35933333333", {}),
            ("Duda Fora", "35944444444", {"whatsapp_opt_in": "1", "whatsapp_opt_out": "1"})]:
        req("/cliente/novo", {"csrf": csrf, "name": name, "whatsapp": num, "plan": "Mensal",
                              "value": "29,90", "due": due, "renewal_days": "30", **extra})
    _, page_m, _ = req("/marketing")
    assert "2</h2>clientes com opt-in" in page_m and "0/2" in page_m, page_m[:800]

    # Campanha imagem+texto, teto do lote = 1 -> só 1 dos 2 opt-ins
    req("/marketing/nova", {"csrf": csrf, "name": "Promo imagem", "media_type": "image",
        "media_url": "https://example.com/promo.jpg", "body_text": "20% OFF esta semana!",
        "template_name": "marketing_grupo_play", "audience": "optin", "max_recipients": "1"})
    _, page_m, url = req("/marketing/1/enviar", {"csrf": csrf})
    assert "sent=1" in url, url
    sent = [json.loads(x) for x in open(outbox, encoding="utf-8")]
    assert len(sent) == 1
    comps = sent[0]["payload"]["template"]["components"]
    assert comps[0] == {"type": "header", "parameters": [
        {"type": "image", "image": {"link": "https://example.com/promo.jpg"}}]}, comps
    params = [p["text"] for p in comps[1]["parameters"]]
    assert params[1] == "20% OFF esta semana!" and params[0] in ("Ana Optin", "Beto Optin"), params

    # Campanha vídeo+texto: quem recebeu a imagem é pulado (frequência 7d),
    # o outro opt-in recebe o vídeo -> teto diário 2 atingido.
    req("/marketing/nova", {"csrf": csrf, "name": "Promo vídeo", "media_type": "video",
        "media_url": "https://example.com/promo.mp4", "body_text": "Veja o vídeo!",
        "template_name": "marketing_grupo_play", "audience": "optin", "max_recipients": "10"})
    _, _, url = req("/marketing/2/enviar", {"csrf": csrf})
    assert "sent=1" in url, url
    sent = [json.loads(x) for x in open(outbox, encoding="utf-8")]
    assert len(sent) == 2
    vcomps = sent[1]["payload"]["template"]["components"]
    assert vcomps[0] == {"type": "header", "parameters": [
        {"type": "video", "video": {"link": "https://example.com/promo.mp4"}}]}, vcomps
    assert [p["text"] for p in vcomps[1]["parameters"]][1] == "Veja o vídeo!"

    # Teto diário cheio (2/2): re-disparar não envia mais nada hoje
    _, _, url = req("/marketing/2/enviar", {"csrf": csrf})
    assert "sent=0" in url, url
    assert len(open(outbox, encoding="utf-8").readlines()) == 2

    # Webhook de status atualiza destinatário de marketing
    wamid = sent[0]["wamid"]
    payload = {"entry": [{"changes": [{"value": {"statuses": [
        {"id": wamid, "status": "delivered", "recipient_id": sent[0]["to"]}]}}]}]}
    raw = json.dumps(payload).encode()
    sig = "sha256=" + hmac.new(b"app-secret-teste", raw, hashlib.sha256).hexdigest()
    st, _, _ = req("/webhook/whatsapp", raw=raw, ctype="application/json",
                   headers={"X-Hub-Signature-256": sig})
    assert st == 200
    _, page_m, _ = req("/marketing"); assert "entregues 1" in page_m

    # Backup: campanhas/destinatários/opt-in, sem segredos; sem/sem-opt-in não receberam
    _, exp, _ = req("/backup/export.json"); backup = json.loads(exp)
    assert len(backup["marketing_campaigns"]) == 2
    assert len(backup["marketing_recipients"]) == 2
    assert {r["status"] for r in backup["marketing_recipients"]} == {"accepted", "delivered"}
    optins = {c["name"]: c["whatsapp_opt_in"] for c in backup["clients"]}
    assert optins == {"Ana Optin": 1, "Beto Optin": 1, "Caio Sem": 0, "Duda Fora": 0}, optins
    assert "app-secret-teste" not in exp
    print("TESTE MARKETING OK: imagem/vídeo+texto+opt-in+tetos+frequência+webhook+backup")
finally:
    proc.terminate()
