#!/usr/bin/env python3
"""Teste mock WhatsApp Cloud API: template, dedupe, lote, webhook status/opt-out, backup."""
import hashlib, hmac, json, os, re, subprocess, sys, tempfile, time
import urllib.error, urllib.parse, urllib.request, http.cookiejar
from datetime import date, timedelta

BASE = os.path.dirname(os.path.abspath(__file__)); PORT = "18773"
root = f"http://127.0.0.1:{PORT}"
outbox = tempfile.mktemp(suffix=".jsonl")
env = {**os.environ, "PORT": PORT, "MP_MOCK": "1", "WHATSAPP_MOCK": "1",
       "WHATSAPP_VERIFY_TOKEN": "verify-teste", "WHATSAPP_APP_SECRET": "app-secret-teste",
       "WHATSAPP_TEMPLATE_NAME": "lembrete_vencimento_grupo_play",
       "WHATSAPP_OUTBOX_FILE": outbox,
       "GERENCIADOR_DB": tempfile.mktemp(suffix=".db")}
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

def signed(payload):
    raw = json.dumps(payload).encode()
    sig = "sha256=" + hmac.new(b"app-secret-teste", raw, hashlib.sha256).hexdigest()
    return req("/webhook/whatsapp", raw=raw, ctype="application/json",
               headers={"X-Hub-Signature-256": sig})

try:
    for _ in range(50):
        try: req("/login"); break
        except Exception: time.sleep(.2)
    # Handshake oficial da Meta (hub.challenge) + token errado recusado
    st, body, _ = req("/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=verify-teste&hub.challenge=abc123")
    assert st == 200 and body == "abc123", (st, body)
    st, _, _ = req("/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=errado&hub.challenge=abc123")
    assert st == 403

    req("/setup", {"username": "admin", "email": "admin@teste.local", "password": "senha-teste-123"})
    _, form, _ = req("/cliente/novo")
    csrf = re.search(r"name=csrf value=([A-Za-z0-9_-]+)", form).group(1)
    due = (date.today() + timedelta(days=2)).isoformat()
    req("/cliente/novo", {"csrf": csrf, "name": "Cliente Whats", "whatsapp": "35999999999",
                          "plan": "Mensal", "value": "29,90", "due": due, "renewal_days": "30"})
    _, clients, _ = req("/clientes"); cid = re.search(r"/cliente/(\d+)", clients).group(1)

    # Envio individual mock: payload de template oficial + wamid registrado
    _, page_wa, url = req(f"/cliente/{cid}/whatsapp-api", {"csrf": csrf})
    assert "sent=1" in url and "accepted" in page_wa, url
    sent = [json.loads(x) for x in open(outbox, encoding="utf-8")]
    assert len(sent) == 1 and sent[0]["to"] == "5535999999999"
    tpl = sent[0]["payload"]["template"]
    assert sent[0]["payload"]["type"] == "template" and tpl["name"] == "lembrete_vencimento_grupo_play"
    assert tpl["language"]["code"] == "pt_BR"
    params = [p["text"] for p in tpl["components"][0]["parameters"]]
    assert params[0] == "Cliente Whats" and params[1] == "Mensal" and params[3] == "R$ 29,90", params
    wamid = sent[0]["wamid"]; assert wamid.startswith("wamid.mock-")

    # Dedupe: mesmo cliente+vencimento não envia de novo; lote também pula
    _, _, url = req(f"/cliente/{cid}/whatsapp-api", {"csrf": csrf})
    assert "dup=1" in url
    _, _, url = req("/whatsapp/notificar-vencendo", {"csrf": csrf})
    assert "bulk=0" in url and "skipped=1" in url, url
    assert len(open(outbox, encoding="utf-8").readlines()) == 1

    # Webhook de status assinado: delivered -> read; assinatura errada = 401
    def status_payload(status):
        return {"object": "whatsapp_business_account", "entry": [{"changes": [{"value": {
            "messaging_product": "whatsapp",
            "statuses": [{"id": wamid, "status": status, "recipient_id": "5535999999999"}]}}]}]}
    st, _, _ = req("/webhook/whatsapp", raw=json.dumps(status_payload("delivered")).encode(),
                   ctype="application/json", headers={"X-Hub-Signature-256": "sha256=errada"})
    assert st == 401
    assert signed(status_payload("delivered"))[0] == 200
    assert signed(status_payload("read"))[0] == 200
    _, page_wa, _ = req("/whatsapp"); assert ">read<" in page_wa

    # Opt-out: cliente responde PARAR -> reenvio forçado é recusado
    opt_payload = {"entry": [{"changes": [{"value": {"messages": [
        {"from": "5535999999999", "type": "text", "text": {"body": "PARAR"}}]}}]}]}
    assert signed(opt_payload)[0] == 200
    _, page_wa, url = req(f"/cliente/{cid}/whatsapp-api", {"csrf": csrf, "force": "1"})
    assert "opt-out" in urllib.parse.unquote(url), url
    assert len(open(outbox, encoding="utf-8").readlines()) == 1

    # Backup leva envios/status e opt-out, sem nenhum segredo
    _, exp, _ = req("/backup/export.json"); backup = json.loads(exp)
    assert backup["whatsapp_messages"][0]["status"] == "read"
    assert backup["clients"][0]["whatsapp_opt_out"] == 1
    assert "app-secret-teste" not in exp and "verify-teste" not in exp
    print("TESTE WHATSAPP OK: template mock+dedupe+lote+webhook status/opt-out+backup")
finally:
    proc.terminate()
