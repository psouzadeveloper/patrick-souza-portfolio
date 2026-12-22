#!/usr/bin/env python3
"""Teste mock da Automação WhatsApp: fluxo 1x1, regras, horário, opt-out e backup."""
import hashlib, hmac, json, os, re, subprocess, sys, tempfile, time
import urllib.error, urllib.parse, urllib.request, http.cookiejar
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

BASE = os.path.dirname(os.path.abspath(__file__)); PORT = "18779"
root = f"http://127.0.0.1:{PORT}"
outbox = tempfile.mktemp(suffix=".jsonl")
env = {**os.environ, "PORT": PORT, "MP_MOCK": "1", "WHATSAPP_MOCK": "1",
       "WHATSAPP_VERIFY_TOKEN": "verify-teste", "WHATSAPP_APP_SECRET": "app-secret-teste",
       "WHATSAPP_OUTBOX_FILE": outbox,
       "GERENCIADOR_DB": tempfile.mktemp(suffix=".db")}
proc = subprocess.Popen([sys.executable, os.path.join(BASE, "app.py")], env=env,
                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
cj = http.cookiejar.CookieJar()
op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
TZ = ZoneInfo("America/Sao_Paulo")
# Segunda-feira conhecida, dentro do horário padrão 08:00–18:00.
MONDAY = datetime(2026, 12, 21, 10, 0, tzinfo=TZ)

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

def inbound(wamid, body, when, phone="5535988887777"):
    return {"object": "whatsapp_business_account", "entry": [{"changes": [{"value": {
        "messaging_product": "whatsapp",
        "messages": [{"from": phone, "id": wamid, "timestamp": str(int(when.timestamp())),
                      "type": "text", "text": {"body": body}}]}}]}]}

def sent():
    if not os.path.exists(outbox): return []
    return [json.loads(x) for x in open(outbox, encoding="utf-8") if x.strip()]

try:
    for _ in range(50):
        try: req("/login"); break
        except Exception: time.sleep(.2)
    req("/setup", {"username": "admin", "email": "admin@teste.local", "password": "senha-teste-123"})
    _, page_auto, _ = req("/automacao")
    assert "Automação WhatsApp" in page_auto and "Menu inicial" in page_auto
    assert "PARAR/VOLTAR" in page_auto and "Não lê grupos" in page_auto
    csrf = re.search(r"name=csrf value=([A-Za-z0-9_-]+)", page_auto).group(1)

    # Cliente conhecido para variáveis; contato desconhecido também é atendido 1x1.
    due = (date.today() + timedelta(days=5)).isoformat()
    req("/cliente/novo", {"csrf": csrf, "name": "Cliente Auto", "whatsapp": "35977776666",
                          "plan": "Mensal", "value": "29,90", "due": due, "renewal_days": "30"})

    # 1) Primeiro contato desconhecido: menu de boas-vindas/regra, payload de texto oficial.
    assert signed(inbound("wamid.in-1", "Oi", MONDAY))[0] == 200
    out = sent(); assert len(out) == 1, out
    assert out[0]["to"] == "5535988887777"
    assert out[0]["payload"]["type"] == "text"
    assert out[0]["payload"]["recipient_type"] == "individual"
    assert "Planos e valores" in out[0]["payload"]["text"]["body"]

    # 2) Webhook repetido (mesmo wamid) não responde de novo.
    assert signed(inbound("wamid.in-1", "Oi", MONDAY))[0] == 200
    assert len(sent()) == 1

    # 3) Fluxo por palavra-chave/número e fallback.
    assert signed(inbound("wamid.in-2", "1", MONDAY + timedelta(minutes=6)))[0] == 200
    assert "planos" in sent()[-1]["payload"]["text"]["body"].lower()
    assert signed(inbound("wamid.in-3", "assunto sem regra", MONDAY + timedelta(minutes=12)))[0] == 200
    assert "Não entendi" in sent()[-1]["payload"]["text"]["body"]

    # 4) Cooldown: mesma regra em seguida é evitada; depois do cooldown responde.
    assert signed(inbound("wamid.in-4", "planos", MONDAY + timedelta(minutes=13)))[0] == 200
    before = len(sent())
    assert signed(inbound("wamid.in-5", "planos", MONDAY + timedelta(minutes=14)))[0] == 200
    assert len(sent()) == before
    assert signed(inbound("wamid.in-6", "planos", MONDAY + timedelta(minutes=20)))[0] == 200
    assert len(sent()) == before + 1

    # 5) Cliente conhecido: variáveis do cadastro na resposta de vencimento.
    assert signed(inbound("wamid.in-7", "vencimento", MONDAY + timedelta(minutes=30),
                          phone="5535977776666"))[0] == 200
    body = sent()[-1]["payload"]["text"]["body"]
    assert "Cliente Auto" in body and "Mensal" in body and "R$ 29,90" in body, body

    # 6) Fora do horário: mensagem própria, sem acionar a regra de planos.
    night = MONDAY.replace(hour=20, minute=0)
    assert signed(inbound("wamid.in-8", "planos", night))[0] == 200
    assert "fora do horário" in sent()[-1]["payload"]["text"]["body"]

    # 7) Regra personalizada criada no painel.
    req("/automacao/regras/nova", {"csrf": csrf, "name": "Teste personalizado",
        "keywords": "teste123", "match_type": "contains",
        "response": "Resposta personalizada para {nome}.", "flow_step": "",
        "next_step": "menu", "priority": "90"})
    assert signed(inbound("wamid.in-9", "teste123", MONDAY + timedelta(days=1)))[0] == 200
    assert "Resposta personalizada" in sent()[-1]["payload"]["text"]["body"]

    # 8) PARAR registra opt-out sem responder; Oi seguinte fica sem resposta; VOLTAR reativa.
    before = len(sent())
    assert signed(inbound("wamid.in-10", "PARAR", MONDAY + timedelta(days=1, minutes=10)))[0] == 200
    assert len(sent()) == before
    assert signed(inbound("wamid.in-11", "Oi", MONDAY + timedelta(days=1, minutes=20)))[0] == 200
    assert len(sent()) == before
    assert signed(inbound("wamid.in-12", "VOLTAR", MONDAY + timedelta(days=1, minutes=30)))[0] == 200
    assert len(sent()) == before + 1
    assert "voltou a receber" in sent()[-1]["payload"]["text"]["body"]

    # 9) Status da resposta automática atualiza pelo mesmo webhook.
    wamid = sent()[-1]["wamid"]
    status_payload = {"entry": [{"changes": [{"value": {"statuses": [
        {"id": wamid, "status": "read", "recipient_id": "5535988887777"}]}}]}]}
    assert signed(status_payload)[0] == 200
    _, page_auto, _ = req("/automacao")
    assert "Histórico da automação" in page_auto and ">read<" in page_auto

    # 10) Simulador mock no painel gera resposta registrada, sem WhatsApp real.
    before = len(sent())
    _, page_auto, _ = req("/automacao/testar", {"csrf": csrf, "phone": "35966665555",
        "message": "renovar", "when": "2026-12-22T10:00"})
    assert "Prévia do teste" in page_auto and len(sent()) == before + 1

    # 11) Backup leva configuração/regras/contatos/eventos, sem segredos.
    _, exp, _ = req("/backup/export.json"); backup = json.loads(exp)
    assert backup["automation_settings"][0]["enabled"] == 1
    assert any(r["name"] == "Teste personalizado" for r in backup["automation_rules"])
    assert any(e["action"] == "opt_out" for e in backup["automation_events"])
    assert any(c["phone"] == "5535988887777" for c in backup["automation_contacts"])
    assert "app-secret-teste" not in exp and "verify-teste" not in exp
    print("TESTE AUTOMACAO OK: fluxo 1x1+regras+horario+cooldown+opt-out+simulador+backup")
finally:
    proc.terminate()
