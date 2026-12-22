#!/usr/bin/env python3
"""Gerenciador Grupo Play — sistema local de clientes com lembrete WhatsApp.

Uso:  python3 app.py            (http://127.0.0.1:8770)
      PORT=9000 python3 app.py
Primeiro acesso: crie o usuário administrador (senha guardada com hash PBKDF2).
Dados em gerenciador.db (SQLite) ao lado deste arquivo. Sem dependências.
"""
import hashlib, hmac, html, json, os, re, secrets, smtplib, sqlite3, time, urllib.error, urllib.parse, urllib.request, uuid
from email.message import EmailMessage
from datetime import date, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from http.cookies import SimpleCookie

BASE = os.path.dirname(os.path.abspath(__file__))
DB = os.environ.get("GERENCIADOR_DB", os.path.join(BASE, "gerenciador.db"))
HOST = os.environ.get("HOST", "127.0.0.1")
MP_TOKEN = os.environ.get("MP_ACCESS_TOKEN", "")
MP_SECRET = os.environ.get("MP_WEBHOOK_SECRET", "")
PUBLIC_BASE_URL = os.environ.get("PUBLIC_BASE_URL", "").rstrip("/")
MP_MOCK = os.environ.get("MP_MOCK", "1" if not MP_TOKEN else "0") == "1"
PORT = int(os.environ.get("PORT", "8770"))
SESSION_DAYS = 7
LOGIN_MAX_FAILURES = max(1, int(os.environ.get("LOGIN_MAX_FAILURES", "8")))
LOGIN_LOCK_SECONDS = max(1, int(os.environ.get("LOGIN_LOCK_SECONDS", str(30 * 60))))
TRUST_PROXY = os.environ.get("TRUST_PROXY", "0") == "1"
SMTP_HOST = os.environ.get("SMTP_HOST", "")
SMTP_PORT = int(os.environ.get("SMTP_PORT", "587"))
SMTP_USER = os.environ.get("SMTP_USER", "")
SMTP_PASSWORD = os.environ.get("SMTP_PASSWORD", "")
SMTP_FROM = os.environ.get("SMTP_FROM", SMTP_USER)
SMTP_TLS = os.environ.get("SMTP_TLS", "1") == "1"
EMAIL_OUTBOX_FILE = os.environ.get("EMAIL_OUTBOX_FILE", "")  # só p/ teste local
RESET_TOKEN_MINUTES = max(5, int(os.environ.get("RESET_TOKEN_MINUTES", "60")))
# WhatsApp Business Cloud API oficial (Meta). Segredos SOMENTE por ambiente:
# nunca no código, no banco, no backup ou no navegador/piloto estático.
WHATSAPP_ACCESS_TOKEN = os.environ.get("WHATSAPP_ACCESS_TOKEN", "")
WHATSAPP_PHONE_NUMBER_ID = os.environ.get("WHATSAPP_PHONE_NUMBER_ID", "").strip()
WHATSAPP_TEMPLATE_NAME = os.environ.get("WHATSAPP_TEMPLATE_NAME", "lembrete_vencimento_grupo_play").strip()
WHATSAPP_TEMPLATE_LANGUAGE = os.environ.get("WHATSAPP_TEMPLATE_LANGUAGE", "pt_BR").strip() or "pt_BR"
WHATSAPP_TEMPLATE_PARAMETERS = os.environ.get(
    "WHATSAPP_TEMPLATE_PARAMETERS", "nome,plano,vencimento,valor,dias").strip()
WHATSAPP_VERIFY_TOKEN = os.environ.get("WHATSAPP_VERIFY_TOKEN", "")
WHATSAPP_APP_SECRET = os.environ.get("WHATSAPP_APP_SECRET", "")
WHATSAPP_API_VERSION = os.environ.get("WHATSAPP_API_VERSION", "v24.0").strip().strip("/") or "v24.0"
WHATSAPP_MOCK = os.environ.get(
    "WHATSAPP_MOCK", "1" if not (WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID) else "0") == "1"
WHATSAPP_OUTBOX_FILE = os.environ.get("WHATSAPP_OUTBOX_FILE", "")  # só p/ teste local/mock
# Marketing em massa: só opt-in explícito, com tetos de segurança (Meta também limita).
WHATSAPP_MARKETING_TEMPLATE_NAME = os.environ.get(
    "WHATSAPP_MARKETING_TEMPLATE_NAME", "marketing_grupo_play").strip()
WHATSAPP_MARKETING_TEMPLATE_PARAMETERS = os.environ.get(
    "WHATSAPP_MARKETING_TEMPLATE_PARAMETERS", "nome,texto").strip()
WHATSAPP_MARKETING_DAILY_LIMIT = max(1, int(os.environ.get("WHATSAPP_MARKETING_DAILY_LIMIT", "250")))
WHATSAPP_MARKETING_BATCH_LIMIT = max(1, int(os.environ.get("WHATSAPP_MARKETING_BATCH_LIMIT", "100")))
WHATSAPP_MARKETING_FREQUENCY_DAYS = max(0, int(os.environ.get("WHATSAPP_MARKETING_FREQUENCY_DAYS", "7")))
WHATSAPP_MARKETING_DELAY_SECONDS = max(0.0, float(os.environ.get("WHATSAPP_MARKETING_DELAY_SECONDS", "1")))
# Conectar WhatsApp por QR: fluxo oficial Meta Embedded Signup / coexistência.
# O QR que o WhatsApp Business escaneia é exibido pela Meta nesse fluxo;
# não usamos biblioteca não oficial de WhatsApp Web nem guardamos sessão do aparelho.
WHATSAPP_EMBEDDED_SIGNUP_APP_ID = os.environ.get("WHATSAPP_EMBEDDED_SIGNUP_APP_ID", "").strip()
WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID = os.environ.get("WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID", "").strip()
WHATSAPP_CONNECTED_DISPLAY_PHONE = os.environ.get("WHATSAPP_CONNECTED_DISPLAY_PHONE", "").strip()
WHATSAPP_CONNECTION_TTL_MINUTES = max(2, int(os.environ.get("WHATSAPP_CONNECTION_TTL_MINUTES", "10")))
WHATSAPP_CONNECTION_MOCK = os.environ.get("WHATSAPP_CONNECTION_MOCK", "0") == "1"
# Backup via bot Telegram: token/chat SOMENTE por ambiente do servidor.
TELEGRAM_BOT_TOKEN = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
TELEGRAM_CHAT_ID = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
TELEGRAM_API_BASE = os.environ.get("TELEGRAM_API_BASE", "https://api.telegram.org").rstrip("/")
TELEGRAM_MOCK = os.environ.get("TELEGRAM_MOCK", "1" if not (TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID) else "0") == "1"
TELEGRAM_OUTBOX_FILE = os.environ.get("TELEGRAM_OUTBOX_FILE", "")  # só p/ teste local/mock
TELEGRAM_BACKUP_MAX_BYTES = max(1024, int(os.environ.get("TELEGRAM_BACKUP_MAX_BYTES", str(20 * 1024 * 1024))))

def db():
    c = sqlite3.connect(DB); c.row_factory = sqlite3.Row
    c.executescript("""
    CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, username TEXT UNIQUE, pw TEXT, email TEXT DEFAULT '');
    CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INT, csrf TEXT, expires TEXT);
    CREATE TABLE IF NOT EXISTS clients(id INTEGER PRIMARY KEY, name TEXT, whatsapp TEXT,
      value REAL DEFAULT 0, plan TEXT DEFAULT '', due TEXT, notes TEXT DEFAULT '',
      active INT DEFAULT 1, created TEXT);
    CREATE TABLE IF NOT EXISTS templates(id INTEGER PRIMARY KEY, name TEXT, body TEXT);
    CREATE TABLE IF NOT EXISTS payments(id INTEGER PRIMARY KEY, client_id INT, external_reference TEXT UNIQUE,
      mp_id TEXT, amount REAL, status TEXT DEFAULT 'pending', qr_code TEXT DEFAULT '', qr_base64 TEXT DEFAULT '',
      ticket_url TEXT DEFAULT '', public_token TEXT UNIQUE, renewal_days INT DEFAULT 30, renewed INT DEFAULT 0,
      created TEXT, approved_at TEXT DEFAULT '');
    CREATE TABLE IF NOT EXISTS notifications(id INTEGER PRIMARY KEY, client_id INT, payment_id INT,
      message TEXT, wa_url TEXT, sent INT DEFAULT 0, created TEXT);
    CREATE TABLE IF NOT EXISTS login_attempts(ip TEXT PRIMARY KEY, failures INT DEFAULT 0,
      locked_until TEXT DEFAULT '', updated_at TEXT);
    CREATE TABLE IF NOT EXISTS password_resets(id INTEGER PRIMARY KEY, user_id INT,
      token_hash TEXT UNIQUE, expires TEXT, used INT DEFAULT 0, created TEXT);
    CREATE TABLE IF NOT EXISTS whatsapp_messages(id INTEGER PRIMARY KEY, client_id INT,
      wamid TEXT UNIQUE, to_number TEXT, template_name TEXT, language TEXT,
      due_snapshot TEXT DEFAULT '', status TEXT DEFAULT 'accepted', error TEXT DEFAULT '',
      created TEXT, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS marketing_campaigns(id INTEGER PRIMARY KEY, name TEXT,
      media_type TEXT DEFAULT 'image', media_url TEXT DEFAULT '', media_id TEXT DEFAULT '',
      template_name TEXT, language TEXT DEFAULT 'pt_BR', body_text TEXT DEFAULT '',
      audience TEXT DEFAULT 'optin', max_recipients INT DEFAULT 50,
      status TEXT DEFAULT 'draft', created TEXT, sent_at TEXT DEFAULT '');
    CREATE TABLE IF NOT EXISTS marketing_recipients(id INTEGER PRIMARY KEY,
      campaign_id INT, client_id INT, wamid TEXT UNIQUE, to_number TEXT,
      status TEXT DEFAULT 'accepted', error TEXT DEFAULT '', created TEXT, updated_at TEXT,
      UNIQUE(campaign_id, client_id));
    CREATE TABLE IF NOT EXISTS whatsapp_connection_sessions(id INTEGER PRIMARY KEY,
      session_hash TEXT UNIQUE, status TEXT DEFAULT 'awaiting_configuration',
      provider TEXT DEFAULT 'meta_embedded_signup', waba_id TEXT DEFAULT '',
      phone_number_id TEXT DEFAULT '', display_phone TEXT DEFAULT '',
      created_by INT, created TEXT, expires TEXT, connected_at TEXT DEFAULT '',
      updated_at TEXT);
    """)
    ucols={r[1] for r in c.execute("PRAGMA table_info(users)")}
    if "email" not in ucols: c.execute("ALTER TABLE users ADD COLUMN email TEXT DEFAULT ''")
    cols={r[1] for r in c.execute("PRAGMA table_info(clients)")}
    if "email" not in cols: c.execute("ALTER TABLE clients ADD COLUMN email TEXT DEFAULT ''")
    if "renewal_days" not in cols: c.execute("ALTER TABLE clients ADD COLUMN renewal_days INT DEFAULT 30")
    if "whatsapp_opt_out" not in cols: c.execute("ALTER TABLE clients ADD COLUMN whatsapp_opt_out INT DEFAULT 0")
    if "whatsapp_opt_in" not in cols: c.execute("ALTER TABLE clients ADD COLUMN whatsapp_opt_in INT DEFAULT 0")
    if "whatsapp_opt_in_at" not in cols: c.execute("ALTER TABLE clients ADD COLUMN whatsapp_opt_in_at TEXT DEFAULT ''")
    if not c.execute("SELECT 1 FROM templates").fetchone():
        c.executemany("INSERT INTO templates(name,body) VALUES(?,?)", [
            ("Lembrete de vencimento",
             "Olá, {nome}! 👋 Passando para lembrar que seu plano {plano} vence em {vencimento} ({dias}). Valor: R$ {valor}. Para renovar, é só responder esta mensagem. Obrigado! — Grupo Play"),
            ("Vencido",
             "Olá, {nome}! Seu plano {plano} venceu em {vencimento}. Valor para renovação: R$ {valor}. Quer que eu renove para você não ficar sem acesso? — Grupo Play"),
            ("Boas-vindas",
             "Olá, {nome}! 🎉 Bem-vindo(a) ao Grupo Play! Seu plano {plano} está ativo até {vencimento}. Qualquer dúvida, chama aqui."),
        ])
    for name, body in [
        ("Cobrança Pix (vencimento)", "Olá, {nome}! 👋 Seu plano {plano} vence em {vencimento}. Valor: R$ {valor}.\n\nPague com Pix copia e cola:\n{pix}\n\nOu abra o link para ver o QR Code: {link_pagamento}\nAssim que o pagamento for confirmado, sua renovação é automática. — Grupo Play"),
        ("Pagamento confirmado", "Olá, {nome}! ✅ Pagamento confirmado! Seu plano {plano} foi renovado e agora vence em {vencimento}. Obrigado! — Grupo Play"),
    ]:
        if not c.execute("SELECT 1 FROM templates WHERE name=?", (name,)).fetchone():
            c.execute("INSERT INTO templates(name,body) VALUES(?,?)", (name, body))
    c.commit(); return c

def hash_pw(pw, salt=None):
    salt = salt or secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", pw.encode(), bytes.fromhex(salt), 200_000)
    return f"{salt}${dk.hex()}"

def check_pw(pw, stored):
    try: return hmac.compare_digest(hash_pw(pw, stored.split("$")[0]), stored)
    except Exception: return False

def esc(s): return html.escape(str(s if s is not None else ""), quote=True)
def brl(v): return f"{float(v or 0):,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")
def fmt_date(iso):
    try: return datetime.strptime(iso, "%Y-%m-%d").strftime("%d/%m/%Y")
    except Exception: return iso or "-"
def days_left(iso):
    try: return (datetime.strptime(iso, "%Y-%m-%d").date() - date.today()).days
    except Exception: return 9999
def status_of(d):
    if d < 0: return ("Vencido", "red")
    if d == 0: return ("Vence hoje", "orange")
    if d <= 3: return (f"Vence em {d}d", "orange")
    if d <= 7: return (f"Vence em {d}d", "yellow")
    return (f"{d} dias", "green")
def only_digits(s): return re.sub(r"\D", "", s or "")
def wa_number(s):
    d = only_digits(s)
    if d and not d.startswith("55") and len(d) in (10, 11): d = "55" + d
    return d
def render_template(body, cl, extra=None):
    d = days_left(cl["due"])
    dias = "vence hoje" if d == 0 else (f"venceu há {abs(d)} dia(s)" if d < 0 else f"faltam {d} dia(s)")
    out = body
    for k, v in {"{nome}": cl["name"], "{plano}": cl["plan"] or "-", "{valor}": brl(cl["value"]),
                 "{vencimento}": fmt_date(cl["due"]), "{dias}": dias,
                 "{pix}": (extra or {}).get("pix", ""), "{link_pagamento}": (extra or {}).get("link_pagamento", "")}.items():
        out = out.replace(k, str(v))
    return out


def whatsapp_embedded_signup_configured():
    return bool(WHATSAPP_EMBEDDED_SIGNUP_APP_ID and WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID)

def whatsapp_connection_state(c):
    """Estado seguro da conexão: nunca devolve token/segredo/sessão bruta."""
    now = datetime.now()
    # Token permanente + Phone Number ID no servidor = número oficial conectado.
    if not WHATSAPP_MOCK and WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID:
        return {"status": "connected", "label": "Conectado", "source": "cloud_api",
                "phone_number_id": WHATSAPP_PHONE_NUMBER_ID,
                "display_phone": WHATSAPP_CONNECTED_DISPLAY_PHONE,
                "expires": "", "session_code": "", "configured": True}
    row = c.execute("SELECT * FROM whatsapp_connection_sessions ORDER BY id DESC LIMIT 1").fetchone()
    if not row:
        return {"status": "disconnected", "label": "Desconectado", "source": "none",
                "phone_number_id": "", "display_phone": "", "expires": "",
                "session_code": "", "configured": whatsapp_embedded_signup_configured()}
    status = row["status"]
    if status in ("awaiting_scan", "awaiting_configuration") and row["expires"] < now.isoformat():
        c.execute("UPDATE whatsapp_connection_sessions SET status='expired',updated_at=? WHERE id=?",
                  (now.isoformat(), row["id"])); c.commit(); status = "expired"
    labels = {"connected": "Conectado", "awaiting_scan": "Aguardando escaneamento",
              "awaiting_configuration": "Aguardando configuração Meta",
              "expired": "QR expirado", "disconnected": "Desconectado", "failed": "Falha na conexão"}
    return {"status": status, "label": labels.get(status, status), "source": row["provider"],
            "phone_number_id": row["phone_number_id"] or "", "waba_id": row["waba_id"] or "",
            "display_phone": row["display_phone"] or "", "expires": row["expires"] or "",
            "session_code": (row["session_hash"] or "")[:10].upper(),
            "configured": whatsapp_embedded_signup_configured() or WHATSAPP_CONNECTION_MOCK}

def create_whatsapp_connection_session(c, user_id):
    now = datetime.now()
    c.execute("""UPDATE whatsapp_connection_sessions SET status='expired',updated_at=?
        WHERE status IN ('awaiting_scan','awaiting_configuration')""", (now.isoformat(),))
    token = secrets.token_urlsafe(32)
    status = "awaiting_scan" if (whatsapp_embedded_signup_configured() or WHATSAPP_CONNECTION_MOCK) else "awaiting_configuration"
    cur = c.execute("""INSERT INTO whatsapp_connection_sessions
        (session_hash,status,created_by,created,expires,updated_at) VALUES(?,?,?,?,?,?)""",
        (hashlib.sha256(token.encode()).hexdigest(), status, user_id, now.isoformat(),
         (now + timedelta(minutes=WHATSAPP_CONNECTION_TTL_MINUTES)).isoformat(), now.isoformat()))
    c.commit()
    return c.execute("SELECT * FROM whatsapp_connection_sessions WHERE id=?", (cur.lastrowid,)).fetchone()

def whatsapp_qr_placeholder_svg(seed, size=260):
    """QR visual da sessão do painel (placeholder de integração).

    Não é um QR do WhatsApp Web: o QR escaneável oficial é exibido pela Meta
    no Embedded Signup/coexistência. O desenho deriva do hash da sessão e
    serve para identificar visualmente a tentativa, sem expor token.
    """
    digest = hashlib.sha256((seed or "grupo-play").encode()).digest()
    modules, cell = 25, size / 25
    rects = []
    def finder(x, y):
        return (f'<rect x="{x*cell}" y="{y*cell}" width="{7*cell}" height="{7*cell}" fill="#111"/>'
                f'<rect x="{(x+1)*cell}" y="{(y+1)*cell}" width="{5*cell}" height="{5*cell}" fill="#fff"/>'
                f'<rect x="{(x+2)*cell}" y="{(y+2)*cell}" width="{3*cell}" height="{3*cell}" fill="#111"/>')
    for y in range(modules):
        for x in range(modules):
            if (x < 8 and y < 8) or (x > 16 and y < 8) or (x < 8 and y > 16):
                continue
            bit = digest[(x * 31 + y * 17) % len(digest)] >> ((x + y) % 8) & 1
            if bit:
                rects.append(f'<rect x="{x*cell:.1f}" y="{y*cell:.1f}" width="{cell:.1f}" height="{cell:.1f}" fill="#111"/>')
    return (f'<svg role="img" aria-label="QR de integração WhatsApp" width="{size}" height="{size}" '
            f'viewBox="0 0 {size} {size}" style="background:#fff;border-radius:14px;padding:0">'
            + "".join(rects) + finder(0, 0) + finder(18, 0) + finder(0, 18) + "</svg>")

def complete_whatsapp_connection(c, code, waba_id="", phone_number_id="", display_phone=""):
    """Conclui callback oficial/mock sem persistir access token no banco."""
    now = datetime.now()
    row = c.execute("""SELECT * FROM whatsapp_connection_sessions
        WHERE status IN ('awaiting_scan','awaiting_configuration') ORDER BY id DESC LIMIT 1""").fetchone()
    if not row or row["expires"] < now.isoformat():
        raise ValueError("Sessão de conexão expirada. Gere um novo QR.")
    if WHATSAPP_CONNECTION_MOCK:
        if code != "mock-connected":
            raise ValueError("Código de conexão mock inválido.")
    else:
        if not whatsapp_embedded_signup_configured():
            raise ValueError("Configure WHATSAPP_EMBEDDED_SIGNUP_APP_ID e WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID no servidor.")
        if not code:
            raise ValueError("A Meta não devolveu o código de autorização.")
        if WHATSAPP_APP_SECRET:
            # Troca server-side apenas para validar o callback; o token retornado
            # é descartado aqui. Envio continua exigindo token permanente no ambiente.
            qs = urllib.parse.urlencode({"client_id": WHATSAPP_EMBEDDED_SIGNUP_APP_ID,
                "client_secret": WHATSAPP_APP_SECRET, "code": code})
            req = urllib.request.Request(
                f"https://graph.facebook.com/{WHATSAPP_API_VERSION}/oauth/access_token?{qs}")
            with urllib.request.urlopen(req, timeout=20) as resp:
                data = json.loads(resp.read() or b"{}")
            if not data.get("access_token"):
                raise ValueError("A Meta não confirmou a autorização.")
    c.execute("""UPDATE whatsapp_connection_sessions SET status='connected',waba_id=?,
        phone_number_id=?,display_phone=?,connected_at=?,updated_at=? WHERE id=?""",
        ((waba_id or "")[:64], (phone_number_id or WHATSAPP_PHONE_NUMBER_ID or "")[:64],
         (display_phone or "")[:32], now.isoformat(), now.isoformat(), row["id"]))
    c.commit()
    return whatsapp_connection_state(c)

def whatsapp_template_values(cl):
    d = days_left(cl["due"])
    dias = "vence hoje" if d == 0 else (f"venceu há {abs(d)} dia(s)" if d < 0 else f"faltam {d} dia(s)")
    return {"nome": cl["name"] or "-", "plano": cl["plan"] or "-",
            "vencimento": fmt_date(cl["due"]), "valor": "R$ " + brl(cl["value"]), "dias": dias}

def whatsapp_due_payload(cl):
    """Payload oficial de template da Cloud API (conversa iniciada pela empresa)."""
    keys = [k.strip().lower() for k in WHATSAPP_TEMPLATE_PARAMETERS.split(",")
            if k.strip() and k.strip().lower() not in ("none", "nenhum", "-")]
    values = whatsapp_template_values(cl)
    template = {"name": WHATSAPP_TEMPLATE_NAME,
                "language": {"code": WHATSAPP_TEMPLATE_LANGUAGE}}
    if keys:
        template["components"] = [{"type": "body", "parameters": [
            {"type": "text", "text": str(values.get(k, "-"))} for k in keys]}]
    return {"messaging_product": "whatsapp", "recipient_type": "individual",
            "to": wa_number(cl["whatsapp"]), "type": "template", "template": template}

def whatsapp_send_due(c, cl, force=False):
    """Envia lembrete de vencimento via Cloud API (ou mock) e registra o wamid/status.

    Sem force, não repete o mesmo template para o mesmo cliente+vencimento já
    aceito/enviado/entregue/lido — evita spam e custo duplicado.
    Retorna (registro, criado_agora). Levanta ValueError/RuntimeError com msg segura.
    """
    if not WHATSAPP_TEMPLATE_NAME:
        raise ValueError("WHATSAPP_TEMPLATE_NAME não configurado.")
    number = wa_number(cl["whatsapp"])
    if len(number) < 12:
        raise ValueError("WhatsApp do cliente inválido (use DDD + número).")
    try: opted_out = bool(cl["whatsapp_opt_out"])
    except Exception: opted_out = False
    if opted_out:
        raise ValueError("Cliente pediu para não receber mensagens (opt-out).")
    if not force:
        existing = c.execute("""SELECT * FROM whatsapp_messages WHERE client_id=?
            AND template_name=? AND due_snapshot=?
            AND status IN ('accepted','sent','delivered','read') ORDER BY id DESC""",
            (cl["id"], WHATSAPP_TEMPLATE_NAME, cl["due"] or "")).fetchone()
        if existing: return existing, False
    payload = whatsapp_due_payload(cl)
    now = datetime.now().isoformat()
    if WHATSAPP_MOCK:
        wamid = "wamid.mock-" + uuid.uuid4().hex
        if WHATSAPP_OUTBOX_FILE:
            with open(WHATSAPP_OUTBOX_FILE, "a", encoding="utf-8") as fh:
                fh.write(json.dumps({"to": number, "wamid": wamid, "payload": payload},
                                    ensure_ascii=False) + "\n")
        cur = c.execute("""INSERT INTO whatsapp_messages
            (client_id,wamid,to_number,template_name,language,due_snapshot,status,created,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?)""",
            (cl["id"], wamid, number, WHATSAPP_TEMPLATE_NAME, WHATSAPP_TEMPLATE_LANGUAGE,
             cl["due"] or "", "accepted", now, now))
        c.commit()
        return c.execute("SELECT * FROM whatsapp_messages WHERE id=?", (cur.lastrowid,)).fetchone(), True
    if not WHATSAPP_ACCESS_TOKEN or not WHATSAPP_PHONE_NUMBER_ID:
        raise ValueError("Configure WHATSAPP_ACCESS_TOKEN e WHATSAPP_PHONE_NUMBER_ID no servidor.")
    url = (f"https://graph.facebook.com/{WHATSAPP_API_VERSION}/"
           f"{urllib.parse.quote(WHATSAPP_PHONE_NUMBER_ID, safe='')}/messages")
    req = urllib.request.Request(url, data=json.dumps(payload).encode(), method="POST",
        headers={"Authorization": "Bearer " + WHATSAPP_ACCESS_TOKEN,
                 "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            data = json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            err = (json.loads(e.read() or b"{}").get("error") or {})
            detail = err.get("message") or err.get("error_user_msg") or ""
            if err.get("code"): detail += f" (código Meta {err['code']})"
        except Exception: pass
        msg = detail or f"Meta recusou o envio (HTTP {e.code})."
        c.execute("""INSERT INTO whatsapp_messages
            (client_id,wamid,to_number,template_name,language,due_snapshot,status,error,created,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?)""",
            (cl["id"], None, number, WHATSAPP_TEMPLATE_NAME, WHATSAPP_TEMPLATE_LANGUAGE,
             cl["due"] or "", "failed", msg[:500], now, now))
        c.commit()
        raise RuntimeError(msg)
    except Exception as e:
        msg = f"Falha de rede ao falar com a Meta: {e}"
        c.execute("""INSERT INTO whatsapp_messages
            (client_id,wamid,to_number,template_name,language,due_snapshot,status,error,created,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?)""",
            (cl["id"], None, number, WHATSAPP_TEMPLATE_NAME, WHATSAPP_TEMPLATE_LANGUAGE,
             cl["due"] or "", "failed", msg[:500], now, now))
        c.commit()
        raise RuntimeError(msg)
    messages = data.get("messages") or []
    wamid = str(messages[0].get("id", "")) if messages else ""
    if not wamid:
        raise RuntimeError("Meta não retornou o ID da mensagem (wamid).")
    cur = c.execute("""INSERT INTO whatsapp_messages
        (client_id,wamid,to_number,template_name,language,due_snapshot,status,created,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)""",
        (cl["id"], wamid, number, WHATSAPP_TEMPLATE_NAME, WHATSAPP_TEMPLATE_LANGUAGE,
         cl["due"] or "", "accepted", now, now))
    c.commit()
    return c.execute("SELECT * FROM whatsapp_messages WHERE id=?", (cur.lastrowid,)).fetchone(), True

def whatsapp_api_send(payload):
    """POST oficial /{phone_number_id}/messages. Retorna wamid (ou mock)."""
    if WHATSAPP_MOCK:
        wamid = "wamid.mock-" + uuid.uuid4().hex
        if WHATSAPP_OUTBOX_FILE:
            with open(WHATSAPP_OUTBOX_FILE, "a", encoding="utf-8") as fh:
                fh.write(json.dumps({"to": payload.get("to", ""), "wamid": wamid,
                                     "payload": payload}, ensure_ascii=False) + "\n")
        return wamid
    if not WHATSAPP_ACCESS_TOKEN or not WHATSAPP_PHONE_NUMBER_ID:
        raise ValueError("Configure WHATSAPP_ACCESS_TOKEN e WHATSAPP_PHONE_NUMBER_ID no servidor.")
    url = (f"https://graph.facebook.com/{WHATSAPP_API_VERSION}/"
           f"{urllib.parse.quote(WHATSAPP_PHONE_NUMBER_ID, safe='')}/messages")
    req = urllib.request.Request(url, data=json.dumps(payload).encode(), method="POST",
        headers={"Authorization": "Bearer " + WHATSAPP_ACCESS_TOKEN,
                 "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            data = json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            err = (json.loads(e.read() or b"{}").get("error") or {})
            detail = err.get("message") or err.get("error_user_msg") or ""
            if err.get("code"): detail += f" (código Meta {err['code']})"
        except Exception: pass
        raise RuntimeError(detail or f"Meta recusou o envio (HTTP {e.code}).")
    except Exception as e:
        raise RuntimeError(f"Falha de rede ao falar com a Meta: {e}")
    messages = data.get("messages") or []
    wamid = str(messages[0].get("id", "")) if messages else ""
    if not wamid: raise RuntimeError("Meta não retornou o ID da mensagem (wamid).")
    return wamid

def marketing_audience(c, audience):
    """Só clientes ativos com opt-in explícito e sem opt-out."""
    rows = c.execute("""SELECT * FROM clients WHERE active=1
        AND whatsapp_opt_in=1 AND whatsapp_opt_out=0 ORDER BY due, id""").fetchall()
    if audience == "vencendo": return [x for x in rows if 0 <= days_left(x["due"]) <= 7]
    if audience == "vencidos": return [x for x in rows if days_left(x["due"]) < 0]
    if audience == "em_dia": return [x for x in rows if days_left(x["due"]) > 7]
    return rows

def marketing_payload(campaign, cl):
    """Template MARKETING aprovado: header imagem/vídeo + corpo com texto."""
    media_type = campaign["media_type"] if campaign["media_type"] in ("image", "video") else "image"
    media = {}
    if campaign["media_id"]: media["id"] = campaign["media_id"]
    elif campaign["media_url"]: media["link"] = campaign["media_url"]
    else: raise ValueError("Informe a URL pública HTTPS da imagem/vídeo (ou o media_id da Meta).")
    components = [{"type": "header", "parameters": [{"type": media_type, media_type: media}]}]
    # Parâmetro de template não aceita quebra de linha/tab na Meta: normaliza.
    texto = re.sub(r"\s+", " ", campaign["body_text"] or "").strip()[:900]
    values = {**whatsapp_template_values(cl), "texto": texto or "-"}
    keys = [k.strip().lower() for k in WHATSAPP_MARKETING_TEMPLATE_PARAMETERS.split(",")
            if k.strip() and k.strip().lower() not in ("none", "nenhum", "-")]
    if keys:
        components.append({"type": "body", "parameters": [
            {"type": "text", "text": str(values.get(k, "-"))} for k in keys]})
    return {"messaging_product": "whatsapp", "recipient_type": "individual",
            "to": wa_number(cl["whatsapp"]), "type": "template",
            "template": {"name": campaign["template_name"],
                         "language": {"code": campaign["language"] or WHATSAPP_TEMPLATE_LANGUAGE},
                         "components": components}}

def marketing_sent_today(c):
    today = date.today().isoformat()
    row = c.execute("""SELECT COUNT(*) n FROM marketing_recipients
        WHERE substr(created,1,10)=? AND status IN ('accepted','sent','delivered','read')""",
        (today,)).fetchone()
    return int(row["n"] or 0)

def marketing_send_campaign(c, campaign):
    """Dispara respeitando opt-in, teto diário, teto do lote e frequência por cliente."""
    audience = marketing_audience(c, campaign["audience"])
    daily_left = max(0, WHATSAPP_MARKETING_DAILY_LIMIT - marketing_sent_today(c))
    batch_cap = min(int(campaign["max_recipients"] or 50), WHATSAPP_MARKETING_BATCH_LIMIT, daily_left)
    sent = skipped = failed = 0; now = datetime.now()
    freq_since = (now - timedelta(days=WHATSAPP_MARKETING_FREQUENCY_DAYS)).isoformat()
    for cl in audience:
        if sent >= batch_cap:
            skipped += 1; continue
        if c.execute("SELECT 1 FROM marketing_recipients WHERE campaign_id=? AND client_id=?",
                     (campaign["id"], cl["id"])).fetchone():
            skipped += 1; continue  # já recebeu esta campanha
        if WHATSAPP_MARKETING_FREQUENCY_DAYS > 0 and c.execute(
                """SELECT 1 FROM marketing_recipients WHERE client_id=? AND created>=?
                   AND status IN ('accepted','sent','delivered','read')""",
                (cl["id"], freq_since)).fetchone():
            skipped += 1; continue  # frequência: já recebeu marketing recente
        if len(wa_number(cl["whatsapp"])) < 12:
            skipped += 1; continue
        stamp = datetime.now().isoformat()
        try:
            wamid = whatsapp_api_send(marketing_payload(campaign, cl))
            c.execute("""INSERT INTO marketing_recipients
                (campaign_id,client_id,wamid,to_number,status,created,updated_at)
                VALUES(?,?,?,?,?,?,?)""",
                (campaign["id"], cl["id"], wamid, wa_number(cl["whatsapp"]),
                 "accepted", stamp, stamp))
            sent += 1
        except Exception as e:
            c.execute("""INSERT OR IGNORE INTO marketing_recipients
                (campaign_id,client_id,wamid,to_number,status,error,created,updated_at)
                VALUES(?,?,NULL,?,?,?,?,?)""",
                (campaign["id"], cl["id"], wa_number(cl["whatsapp"]), "failed",
                 str(e)[:500], stamp, stamp))
            failed += 1
        c.commit()
        if WHATSAPP_MARKETING_DELAY_SECONDS and not WHATSAPP_MOCK:
            time.sleep(WHATSAPP_MARKETING_DELAY_SECONDS)
    status = "sent" if sent else ("failed" if failed else "draft")
    c.execute("UPDATE marketing_campaigns SET status=?,sent_at=? WHERE id=?",
              (status, datetime.now().isoformat() if sent else campaign["sent_at"], campaign["id"]))
    c.commit()
    return {"sent": sent, "skipped": skipped, "failed": failed,
            "audience": len(audience), "daily_left_before": daily_left, "batch_cap": batch_cap}

def whatsapp_signature_ok(headers, raw):
    """Valida X-Hub-Signature-256 (HMAC do corpo bruto com o App Secret)."""
    if not WHATSAPP_APP_SECRET:
        return WHATSAPP_MOCK  # mock local aceita; produção exige o segredo
    given = headers.get("X-Hub-Signature-256", "")
    expected = "sha256=" + hmac.new(WHATSAPP_APP_SECRET.encode(), raw, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, given)

def whatsapp_process_webhook(c, payload):
    """Atualiza status (sent/delivered/read/failed) e opt-out PARAR/VOLTAR."""
    updated = 0; now = datetime.now().isoformat()
    for entry in payload.get("entry") or []:
        for change in entry.get("changes") or []:
            value = change.get("value") or {}
            for st in value.get("statuses") or []:
                wamid, status = str(st.get("id", "")), str(st.get("status", "")).lower()
                if not wamid or status not in ("sent", "delivered", "read", "failed"): continue
                errors = st.get("errors") or []
                error = "; ".join(str(e.get("title") or e.get("message") or e.get("code") or "")
                                   for e in errors)[:500]
                cur = c.execute("""UPDATE whatsapp_messages SET status=?,error=?,updated_at=?
                    WHERE wamid=?""", (status, error, now, wamid))
                cur2 = c.execute("""UPDATE marketing_recipients SET status=?,error=?,updated_at=?
                    WHERE wamid=?""", (status, error, now, wamid))
                if cur.rowcount == 0 and cur2.rowcount == 0:
                    c.execute("""INSERT OR IGNORE INTO whatsapp_messages
                        (client_id,wamid,to_number,template_name,language,status,error,created,updated_at)
                        VALUES(NULL,?,?, '', '',?,?,?,?)""",
                        (wamid, str(st.get("recipient_id", "")), status, error, now, now))
                updated += 1
            for msg in value.get("messages") or []:
                body = ((msg.get("text") or {}).get("body") or "").strip().lower()
                sender = wa_number(str(msg.get("from", "")))
                opt = None
                if body in ("parar", "stop", "sair", "cancelar", "descadastrar"): opt = 1
                elif body in ("voltar", "start", "ativar", "quero receber"): opt = 0
                if opt is not None and sender:
                    for cl in c.execute("SELECT id,whatsapp FROM clients WHERE active=1"):
                        if wa_number(cl["whatsapp"]) == sender:
                            c.execute("""UPDATE clients SET whatsapp_opt_out=?,
                                whatsapp_opt_in=?, whatsapp_opt_in_at=? WHERE id=?""",
                                (opt, 0 if opt else 1,
                                 "" if opt else datetime.now().isoformat(), cl["id"]))
                            updated += 1
    c.commit(); return updated

def mp_create_pix(cl, ref):
    """Cria cobrança Pix no Mercado Pago (ou mock). Retorna dict mp_id/qr_code/qr_base64/ticket_url/status."""
    amount = round(float(cl["value"] or 0), 2)
    if MP_MOCK:
        qr = f"00020101021226880014br.gov.bcb.pix2566mock.grupoplay/{ref}52040000530398654{amount:.2f}5802BR5910GRUPO PLAY6009SAO PAULO62070503***6304MOCK"
        return {"mp_id": "mock-" + ref[:12], "qr_code": qr, "qr_base64": "", "ticket_url": "", "status": "pending"}
    payload = {"transaction_amount": amount, "description": f"Grupo Play - {cl['plan'] or 'Plano'} - {cl['name']}",
        "payment_method_id": "pix", "external_reference": ref,
        "payer": {"email": cl["email"] or "cliente@grupoplay.local", "first_name": cl["name"]}}
    if PUBLIC_BASE_URL: payload["notification_url"] = PUBLIC_BASE_URL + "/webhook/mercadopago"
    req = urllib.request.Request("https://api.mercadopago.com/v1/payments",
        data=json.dumps(payload).encode(), method="POST",
        headers={"Authorization": "Bearer " + MP_TOKEN, "Content-Type": "application/json",
                 "X-Idempotency-Key": ref})
    with urllib.request.urlopen(req, timeout=30) as r: data = json.loads(r.read())
    td = (data.get("point_of_interaction") or {}).get("transaction_data") or {}
    return {"mp_id": str(data.get("id", "")), "qr_code": td.get("qr_code", ""),
            "qr_base64": td.get("qr_code_base64", ""), "ticket_url": td.get("ticket_url", ""),
            "status": data.get("status", "pending")}

def mp_get_payment(mp_id):
    req = urllib.request.Request(f"https://api.mercadopago.com/v1/payments/{mp_id}",
        headers={"Authorization": "Bearer " + MP_TOKEN})
    with urllib.request.urlopen(req, timeout=30) as r: return json.loads(r.read())

def mp_signature_ok(headers, data_id):
    if not MP_SECRET: return True
    sig = headers.get("x-signature", ""); req_id = headers.get("x-request-id", "")
    parts = dict(x.split("=", 1) for x in sig.split(",") if "=" in x)
    ts, v1 = parts.get("ts", ""), parts.get("v1", "")
    if not ts or not v1: return False
    manifest = f"id:{str(data_id).lower()};request-id:{req_id};ts:{ts};"
    calc = hmac.new(MP_SECRET.encode(), manifest.encode(), hashlib.sha256).hexdigest()
    return hmac.compare_digest(calc, v1)

def approve_payment(c, pay):
    """Renova cliente uma única vez e gera aviso WhatsApp. Retorna True se renovou agora."""
    if pay["renewed"]: return False
    cl = c.execute("SELECT * FROM clients WHERE id=?", (pay["client_id"],)).fetchone()
    if not cl: return False
    base = max(datetime.strptime(cl["due"], "%Y-%m-%d").date(), date.today())
    nova = base + timedelta(days=int(pay["renewal_days"] or 30))
    c.execute("UPDATE clients SET due=? WHERE id=?", (nova.isoformat(), cl["id"]))
    c.execute("UPDATE payments SET status='approved', renewed=1, approved_at=? WHERE id=?",
              (datetime.now().isoformat(), pay["id"]))
    cl2 = c.execute("SELECT * FROM clients WHERE id=?", (cl["id"],)).fetchone()
    tpl = c.execute("SELECT body FROM templates WHERE name='Pagamento confirmado'").fetchone()
    msg = render_template(tpl["body"], cl2) if tpl else f"Olá, {cl2['name']}! Pagamento confirmado, renovado até {fmt_date(nova.isoformat())}."
    wa = f"https://wa.me/{wa_number(cl2['whatsapp'])}?text={urllib.parse.quote(msg)}"
    c.execute("INSERT INTO notifications(client_id,payment_id,message,wa_url,created) VALUES(?,?,?,?,?)",
              (cl["id"], pay["id"], msg, wa, datetime.now().isoformat()))
    c.commit(); return True

def valid_email(v): return bool(re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", (v or "").strip()))
def send_email(to, subject, body):
    if EMAIL_OUTBOX_FILE:
        with open(EMAIL_OUTBOX_FILE, "a", encoding="utf-8") as fh:
            fh.write(json.dumps({"to": to, "subject": subject, "body": body}, ensure_ascii=False) + "\n")
        return True
    if not (SMTP_HOST and SMTP_FROM): return False
    msg = EmailMessage(); msg["From"] = SMTP_FROM; msg["To"] = to; msg["Subject"] = subject
    msg.set_content(body)
    with smtplib.SMTP(SMTP_HOST, SMTP_PORT, timeout=20) as smtp:
        if SMTP_TLS: smtp.starttls()
        if SMTP_USER: smtp.login(SMTP_USER, SMTP_PASSWORD)
        smtp.send_message(msg)
    return True

CSS = """*{box-sizing:border-box}body{margin:0;font-family:system-ui,Segoe UI,Roboto,sans-serif;background:#0f1220;color:#eef}
a{color:#7dd3fc}header{background:#171b31;padding:14px 20px;display:flex;gap:16px;align-items:center;flex-wrap:wrap}
header b{font-size:20px}.logo{color:#f43f5e}nav a{margin-right:14px;text-decoration:none}
main{max-width:1100px;margin:22px auto;padding:0 16px}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:14px}
.card{background:#1a1f3a;border:1px solid #2b3260;border-radius:14px;padding:16px}.card h2{margin:0;font-size:30px}
table{width:100%;border-collapse:collapse;background:#1a1f3a;border-radius:12px;overflow:hidden}
td,th{padding:10px;border-bottom:1px solid #2b3260;text-align:left;font-size:14px}
input,select,textarea{width:100%;padding:10px;margin:5px 0 12px;border-radius:9px;border:1px solid #39406e;background:#11152a;color:#eef}
button,.btn{background:#e11d48;color:#fff;border:0;padding:10px 16px;border-radius:9px;cursor:pointer;text-decoration:none;display:inline-block}
.btn.green{background:#16a34a}.btn.gray{background:#334155}.small{padding:6px 10px;font-size:13px}
.badge{padding:3px 9px;border-radius:99px;font-size:12px;font-weight:700}
.red{background:#7f1d1d}.orange{background:#9a3412}.yellow{background:#854d0e}.green{background:#14532d}
form.inline{display:inline}.qrbox{text-align:center}.qrbox svg{max-width:100%;height:auto}.statusdot{display:inline-block;width:11px;height:11px;border-radius:50%;background:#64748b;margin-right:7px}.statusdot.connected{background:#22c55e}.statusdot.awaiting_scan,.statusdot.awaiting_configuration{background:#eab308}.err{background:#7f1d1d;padding:10px;border-radius:9px}.ok{background:#14532d;padding:10px;border-radius:9px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px}label{font-size:13px;color:#cbd5e1}.wa-badge{padding:6px 12px;border-radius:99px;font-size:13px;font-weight:800;letter-spacing:.02em;white-space:nowrap}.wa-on{background:#14532d;color:#6ee7a0;border:1px solid #22c55e}.wa-off{background:#7f1d1d;color:#fecaca;border:1px solid #ef4444}nav a.marketing{color:#6ee7a0;font-weight:800}.auth{max-width:420px;margin:6vh auto;padding:34px 30px;border-radius:20px;background:linear-gradient(160deg,#1e2447,#141830);border:1px solid #39406e;box-shadow:0 24px 60px rgba(0,0,0,.55)}.auth-logo{width:74px;height:74px;margin:0 auto 14px;border-radius:20px;display:flex;align-items:center;justify-content:center;font-size:34px;color:#fff;background:linear-gradient(135deg,#ff4757,#c81e3a);box-shadow:0 10px 26px rgba(255,71,87,.4)}.auth-brand{text-align:center;font-size:24px;font-weight:800;letter-spacing:.01em}.auth-brand span{color:#ff4757}.auth-sub{text-align:center;color:#aab1d6;margin:4px 0 20px;font-size:13px}.auth h1{text-align:center;font-size:20px;margin:0 0 16px}.auth input{padding:13px 14px;border-radius:11px;font-size:15px}.auth input:focus{outline:2px solid #ff4757;border-color:transparent}.auth button{width:100%;padding:13px;font-size:15px;font-weight:700;border-radius:11px;background:linear-gradient(135deg,#ff4757,#d61f3f)}.auth button:hover{filter:brightness(1.08)}.auth p{text-align:center}body{background:radial-gradient(900px 500px at 50% -10%,#26305e,#0f1220 60%)}.logo{display:inline-block;width:46px;height:41px;border-radius:9px;vertical-align:middle;background:#050505 url("data:image/webp;base64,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") center/cover no-repeat;color:transparent;font-size:0}.auth-logo{width:min(300px,88%);height:207px;margin:0 auto 10px;border-radius:16px;background:#050505 url("data:image/webp;base64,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") center/cover no-repeat;color:transparent;font-size:0;box-shadow:0 14px 34px rgba(0,0,0,.45)}.auth-brand{display:none}"""

def backup_data(c):
    return {"app": "gerenciador-grupo-play", "version": 2, "exported_at": datetime.now().isoformat(),
        "clients": [dict(r) for r in c.execute("SELECT * FROM clients")],
        "templates": [dict(r) for r in c.execute("SELECT * FROM templates")],
        "payments": [dict(r) for r in c.execute("SELECT * FROM payments")],
        "whatsapp_messages": [dict(r) for r in c.execute("SELECT * FROM whatsapp_messages")],
        "marketing_campaigns": [dict(r) for r in c.execute("SELECT * FROM marketing_campaigns")],
        "marketing_recipients": [dict(r) for r in c.execute("SELECT * FROM marketing_recipients")]}

def import_backup(c, data, replace=False):
    if not isinstance(data, dict) or data.get("app") != "gerenciador-grupo-play":
        raise ValueError("Arquivo não é backup do Gerenciador Grupo Play.")
    if replace:
        for tbl in ("payments","notifications","whatsapp_messages","marketing_recipients",
                    "marketing_campaigns","whatsapp_connection_sessions","clients","templates"):
            c.execute(f"DELETE FROM {tbl}")
    for cl in data.get("clients", []):
        c.execute("""INSERT OR REPLACE INTO clients(id,name,whatsapp,value,plan,due,notes,active,created,email,renewal_days,whatsapp_opt_out,whatsapp_opt_in,whatsapp_opt_in_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (cl.get("id"), cl.get("name",""), cl.get("whatsapp",""), cl.get("value",0), cl.get("plan",""),
             cl.get("due",""), cl.get("notes",""), cl.get("active",1), cl.get("created",""),
             cl.get("email",""), cl.get("renewal_days",30), cl.get("whatsapp_opt_out",0),
             cl.get("whatsapp_opt_in",0), cl.get("whatsapp_opt_in_at","")))
    for t in data.get("templates", []):
        c.execute("INSERT OR REPLACE INTO templates(id,name,body) VALUES(?,?,?)",
                  (t.get("id"), t.get("name",""), t.get("body","")))
    for pay in data.get("payments", []):
        c.execute("""INSERT OR IGNORE INTO payments(id,client_id,external_reference,mp_id,amount,status,qr_code,qr_base64,ticket_url,public_token,renewal_days,renewed,created,approved_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (pay.get("id"), pay.get("client_id"), pay.get("external_reference"), pay.get("mp_id"),
             pay.get("amount",0), pay.get("status","pending"), pay.get("qr_code",""), pay.get("qr_base64",""),
             pay.get("ticket_url",""), pay.get("public_token"), pay.get("renewal_days",30),
             pay.get("renewed",0), pay.get("created",""), pay.get("approved_at","")))
    for wm in data.get("whatsapp_messages", []):
        c.execute("""INSERT OR IGNORE INTO whatsapp_messages
            (id,client_id,wamid,to_number,template_name,language,due_snapshot,status,error,created,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
            (wm.get("id"), wm.get("client_id"), wm.get("wamid"), wm.get("to_number",""),
             wm.get("template_name",""), wm.get("language",""), wm.get("due_snapshot",""),
             wm.get("status","accepted"), wm.get("error",""), wm.get("created",""), wm.get("updated_at","")))
    for camp in data.get("marketing_campaigns", []):
        c.execute("""INSERT OR IGNORE INTO marketing_campaigns
            (id,name,media_type,media_url,media_id,template_name,language,body_text,
             audience,max_recipients,status,created,sent_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (camp.get("id"), camp.get("name",""), camp.get("media_type","image"),
             camp.get("media_url",""), camp.get("media_id",""), camp.get("template_name",""),
             camp.get("language","pt_BR"), camp.get("body_text",""), camp.get("audience","optin"),
             camp.get("max_recipients",50), camp.get("status","draft"), camp.get("created",""), camp.get("sent_at","")))
    for mr in data.get("marketing_recipients", []):
        c.execute("""INSERT OR IGNORE INTO marketing_recipients
            (id,campaign_id,client_id,wamid,to_number,status,error,created,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?)""",
            (mr.get("id"), mr.get("campaign_id"), mr.get("client_id"), mr.get("wamid"),
             mr.get("to_number",""), mr.get("status","accepted"), mr.get("error",""),
             mr.get("created",""), mr.get("updated_at","")))
    c.commit()
    return len(data.get("clients", []))

def telegram_configured():
    return bool(TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID)

def _telegram_error(e):
    msg = str(e)
    if TELEGRAM_BOT_TOKEN: msg = msg.replace(TELEGRAM_BOT_TOKEN, "***")
    return msg[:300]

def _telegram_call(method, params=None, timeout=30):
    url = f"{TELEGRAM_API_BASE}/bot{TELEGRAM_BOT_TOKEN}/{method}"
    body = urllib.parse.urlencode(params or {}).encode()
    req = urllib.request.Request(url, data=body, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode())
    if not data.get("ok"):
        raise RuntimeError(f"Telegram {method}: {data.get('description','erro')}")
    return data.get("result")

def telegram_send_backup(c):
    """Envia o JSON de backup como documento ao chat configurado. Retorna dict seguro."""
    data = backup_data(c)
    content = json.dumps(data, ensure_ascii=False, indent=2).encode()
    if len(content) > TELEGRAM_BACKUP_MAX_BYTES:
        raise ValueError("Backup maior que o limite configurado para envio ao Telegram.")
    filename = "gerenciador-grupo-play-backup-" + datetime.now().strftime("%Y%m%d-%H%M%S") + ".json"
    caption = (f"💾 Backup Gerenciador Grupo Play\n{len(data['clients'])} cliente(s) • "
               f"{datetime.now().strftime('%d/%m/%Y %H:%M')}\nGuarde este arquivo para restaurar no painel.")
    if TELEGRAM_MOCK:
        if TELEGRAM_OUTBOX_FILE:
            with open(TELEGRAM_OUTBOX_FILE, "a", encoding="utf-8") as fh:
                fh.write(json.dumps({"chat_id": TELEGRAM_CHAT_ID or "mock", "filename": filename,
                    "caption": caption, "clients": len(data["clients"])}, ensure_ascii=False) + "\n")
            with open(TELEGRAM_OUTBOX_FILE + ".last.json", "wb") as fh: fh.write(content)
        return {"mock": True, "filename": filename, "clients": len(data["clients"]), "file_id": "mock-file-id"}
    if not telegram_configured():
        raise ValueError("Configure TELEGRAM_BOT_TOKEN e TELEGRAM_CHAT_ID no servidor.")
    boundary = "----ggp" + secrets.token_hex(12)
    parts = []
    for name, value in (("chat_id", TELEGRAM_CHAT_ID), ("caption", caption)):
        parts.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n".encode())
    parts.append((f"--{boundary}\r\nContent-Disposition: form-data; name=\"document\"; "
                  f"filename=\"{filename}\"\r\nContent-Type: application/json\r\n\r\n").encode())
    parts.append(content); parts.append(f"\r\n--{boundary}--\r\n".encode())
    req = urllib.request.Request(f"{TELEGRAM_API_BASE}/bot{TELEGRAM_BOT_TOKEN}/sendDocument",
        data=b"".join(parts), method="POST",
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        result = json.loads(resp.read().decode())
    if not result.get("ok"):
        raise RuntimeError(f"Telegram sendDocument: {result.get('description','erro')}")
    msg = result.get("result") or {}
    return {"mock": False, "filename": filename, "clients": len(data["clients"]),
            "message_id": msg.get("message_id"), "file_id": (msg.get("document") or {}).get("file_id","")}

def telegram_download_backup(file_id=""):
    """Baixa backup do Telegram: file_id informado ou último documento JSON do chat configurado."""
    if TELEGRAM_MOCK:
        if TELEGRAM_OUTBOX_FILE and os.path.exists(TELEGRAM_OUTBOX_FILE + ".last.json"):
            with open(TELEGRAM_OUTBOX_FILE + ".last.json", "rb") as fh: return fh.read()
        raise ValueError("Nenhum backup mock enviado ainda.")
    if not telegram_configured():
        raise ValueError("Configure TELEGRAM_BOT_TOKEN e TELEGRAM_CHAT_ID no servidor.")
    if not file_id:
        updates = _telegram_call("getUpdates", {"limit": 100, "timeout": 0,
            "allowed_updates": json.dumps(["message", "channel_post"])}) or []
        for upd in reversed(updates):
            msg = upd.get("message") or upd.get("channel_post") or {}
            if str((msg.get("chat") or {}).get("id", "")) != str(TELEGRAM_CHAT_ID): continue
            doc = msg.get("document") or {}
            name = (doc.get("file_name") or "").lower()
            if doc.get("file_id") and (name.endswith(".json") or doc.get("mime_type") == "application/json"):
                file_id = doc["file_id"]; break
        if not file_id:
            raise ValueError("Nenhum arquivo JSON encontrado nas mensagens recentes do chat configurado. "
                             "Envie o backup ao bot/chat ou informe o file_id.")
    info = _telegram_call("getFile", {"file_id": file_id}) or {}
    if int(info.get("file_size") or 0) > TELEGRAM_BACKUP_MAX_BYTES:
        raise ValueError("Arquivo do Telegram maior que o limite de restauração.")
    file_path = info.get("file_path") or ""
    if not file_path: raise ValueError("Telegram não devolveu o caminho do arquivo.")
    url = f"{TELEGRAM_API_BASE}/file/bot{TELEGRAM_BOT_TOKEN}/" + urllib.parse.quote(file_path)
    with urllib.request.urlopen(url, timeout=60) as resp:
        content = resp.read(TELEGRAM_BACKUP_MAX_BYTES + 1)
    if len(content) > TELEGRAM_BACKUP_MAX_BYTES:
        raise ValueError("Arquivo do Telegram maior que o limite de restauração.")
    return content

def whatsapp_badge(user=None):
    """Badge global do painel: só CONECTADO com login + conexão WhatsApp ativa."""
    if not user:
        return ""  # login limpo: sem badge WhatsApp antes de entrar
    connected = False
    if user:
        try:
            c = db()
            try: connected = whatsapp_connection_state(c)["status"] == "connected"
            finally: c.close()
        except Exception:
            connected = False
    if connected:
        return '<span class="wa-badge wa-on" id="waBadge">🟢 WHATSAPP CONECTADO</span>'
    return '<span class="wa-badge wa-off" id="waBadge">🔴 WHATSAPP DESCONECTADO</span>'

def page(title, body, user=None):
    nav = ""
    if user:
        nav = """<nav><a href="/">Dashboard</a><a href="/clientes">Clientes</a>
        <a href="/cliente/novo">+ Novo cliente</a><a href="/mensagens">Mensagens</a><a href="/whatsapp">WhatsApp API</a><a class="marketing" href="/marketing">🚀 Marketing</a><a href="/conta">Conta</a><a href="/backup">Backup</a><a href="/informacoes">ℹ️ Informações</a>
        <a href="/sair">Sair</a></nav>"""
    return f"""<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>{esc(title)} — Gestor Play</title><link rel="icon" href="data:image/webp;base64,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">
<style>{CSS}
/* Gestor Play - layout original inspirado em painel de revendas */
body{{background:#0b0d14}}
.auth{{max-width:380px;margin:9vh auto;padding:28px 26px 24px;border-radius:14px;background:#151824;border:1px solid #262b3d;box-shadow:0 18px 50px rgba(0,0,0,.5)}}
.auth-logo{{width:min(320px,100%);height:150px;margin:0 auto 18px;border-radius:10px}}
.auth-sub{{display:none}}.auth h1{{font-size:17px;font-weight:700;margin:0 0 14px;color:#e8eaf2}}
.auth label{{font-size:12px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:#9aa3b8}}
.auth input{{background:#0e1018;border:1px solid #2a3045;border-radius:8px;padding:12px}}
.auth input:focus{{outline:none;border-color:#ff4757;box-shadow:0 0 0 3px rgba(255,71,87,.18)}}
.auth button{{border-radius:8px;padding:12px;background:#e8263f}}
header{{background:#11131d;border-bottom:1px solid #262b3d}}
.card{{background:#151824;border-color:#262b3d;border-radius:12px}}
.panelnav a,nav a{{border-radius:8px}}
</style></head><body><header><b><span class="logo" role="img" aria-label="Logo Gestor Play"></span> Gestor Play</b>{whatsapp_badge(user)}{nav}</header>
<main>{body}</main></body></html>"""

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    # ---------- helpers ----------
    def send_html(self, body, code=200, headers=None):
        data = body.encode()
        self.send_response(code); self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        for k, v in (headers or {}).items(): self.send_header(k, v)
        self.end_headers(); self.wfile.write(data)
    def send_text(self, body, code=200, headers=None):
        data = str(body).encode()
        self.send_response(code); self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        for k, v in (headers or {}).items(): self.send_header(k, v)
        self.end_headers(); self.wfile.write(data)
    def redirect(self, to, headers=None):
        self.send_response(303); self.send_header("Location", to)
        for k, v in (headers or {}).items(): self.send_header(k, v)
        self.end_headers()
    def form(self):
        n = int(self.headers.get("Content-Length", 0))
        raw = self.rfile.read(n).decode()
        return {k: v[0] for k, v in urllib.parse.parse_qs(raw).items()}
    def session(self, c):
        ck = SimpleCookie(self.headers.get("Cookie", ""))
        if "sess" not in ck: return None
        row = c.execute("SELECT s.*,u.username FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?",
                        (ck["sess"].value,)).fetchone()
        if not row or row["expires"] < datetime.now().isoformat(): return None
        return row
    def csrf_ok(self, sess, f): return sess and hmac.compare_digest(f.get("csrf", ""), sess["csrf"])
    def client_ip(self):
        # Só confia em X-Forwarded-For atrás de proxy próprio (TRUST_PROXY=1);
        # sem isso, o header poderia ser forjado para fugir do bloqueio.
        if TRUST_PROXY:
            forwarded = self.headers.get("X-Forwarded-For", "").split(",")[0].strip()
            if forwarded: return forwarded[:64]
        return (self.client_address[0] if self.client_address else "desconhecido")[:64]
    def login_locked_seconds(self, c, ip):
        row = c.execute("SELECT * FROM login_attempts WHERE ip=?", (ip,)).fetchone()
        if not row or not row["locked_until"]: return 0
        try: until = datetime.fromisoformat(row["locked_until"])
        except Exception: return 0
        remaining = int((until - datetime.now()).total_seconds())
        if remaining <= 0:
            c.execute("DELETE FROM login_attempts WHERE ip=?", (ip,)); c.commit(); return 0
        return remaining
    def register_login_failure(self, c, ip):
        now = datetime.now()
        c.execute("BEGIN IMMEDIATE")
        try:
            row = c.execute("SELECT * FROM login_attempts WHERE ip=?", (ip,)).fetchone()
            failures = (row["failures"] if row else 0) + 1
            locked_until = (now + timedelta(seconds=LOGIN_LOCK_SECONDS)).isoformat() if failures >= LOGIN_MAX_FAILURES else ""
            c.execute("""INSERT INTO login_attempts(ip,failures,locked_until,updated_at) VALUES(?,?,?,?)
                ON CONFLICT(ip) DO UPDATE SET failures=excluded.failures,
                locked_until=excluded.locked_until, updated_at=excluded.updated_at""",
                (ip, failures, locked_until, now.isoformat()))
            c.commit(); return failures, bool(locked_until)
        except Exception:
            c.rollback(); raise
    def clear_login_failures(self, c, ip):
        c.execute("DELETE FROM login_attempts WHERE ip=?", (ip,)); c.commit()
    # ---------- routes ----------
    def do_GET(self):
        c = db(); u = urllib.parse.urlparse(self.path); q = dict(urllib.parse.parse_qsl(u.query))
        path = u.path
        has_user = c.execute("SELECT 1 FROM users").fetchone()
        sess = self.session(c)
        if path == "/webhook/whatsapp":
            # Handshake oficial da Meta: devolve hub.challenge se o verify token confere.
            if (q.get("hub.mode") == "subscribe" and WHATSAPP_VERIFY_TOKEN
                    and hmac.compare_digest(q.get("hub.verify_token", ""), WHATSAPP_VERIFY_TOKEN)):
                return self.send_text(q.get("hub.challenge", ""), 200)
            return self.send_text("verify token inválido", 403)
        if path == "/setup" and not has_user:
            return self.send_html(page("Primeiro acesso", """<div class="card auth"><div class=auth-logo role="img" aria-label="Logo Gestor Play"></div><div class=auth-brand>Grupo <span>Play</span></div><p class=auth-sub>Gerenciador de clientes</p>
            <h1>Criar administrador</h1><p>Primeiro acesso: defina seu login do Gerenciador Grupo Play.</p>
            <form method=post action=/setup autocomplete=off><label>👤 Usuário</label><input name=username required autocomplete=off autocapitalize=none>
            <label>E-mail de recuperação</label><input type=email name=email required autocomplete=off>
            <label>🔒 Senha (mín. 8 caracteres)</label><input type=password name=password required minlength=8 autocomplete=new-password>
            <button>Criar e entrar</button></form></div>"""))
        if path == "/login":
            if not has_user: return self.redirect("/setup")
            locked = self.login_locked_seconds(c, self.client_ip())
            if locked:
                mins = max(1, (locked + 59) // 60)
                return self.send_html(page("Login bloqueado", f"""<div class="card auth"><div class=auth-logo role="img" aria-label="Logo Gestor Play"></div><div class=auth-brand>Grupo <span>Play</span></div><p class=auth-sub>Gerenciador de clientes</p>
                <h1>🔒 Acesso bloqueado</h1><p class=err>Muitas tentativas incorretas deste IP.
                Tente novamente em aproximadamente {mins} minuto(s).</p></div>"""), 429,
                {"Retry-After": str(locked)})
            err = ""
            if q.get("e"):
                left = q.get("left", "")
                extra = f" Restam {esc(left)} tentativa(s) antes do bloqueio." if left.isdigit() else ""
                err = f"<p class=err>Usuário ou senha inválidos.{extra}</p>"
            ok = "<p class=ok>Senha redefinida. Entre com a nova senha.</p>" if q.get("reset") else ""
            return self.send_html(page("Login", f"""<div class="card auth"><div class=auth-logo role="img" aria-label="Logo Gestor Play"></div><div class=auth-brand>Grupo <span>Play</span></div><p class=auth-sub>Gerenciador de clientes</p>
            <h1>Entrar</h1>{ok}{err}<form method=post action=/login autocomplete=off><label>👤 Usuário</label><input name=username required autocomplete=off autocapitalize=none>
            <label>🔒 Senha</label><input type=password name=password required autocomplete=off><button>Entrar</button></form>
            <p><a href=/esqueci-senha>Esqueci minha senha</a></p></div>"""))
        if path == "/esqueci-senha":
            sent = "<p class=ok>Se o e-mail estiver cadastrado, você receberá um link para redefinir a senha.</p>" if q.get("sent") else ""
            return self.send_html(page("Esqueci minha senha", f"""<div class="card auth"><div class=auth-logo role="img" aria-label="Logo Gestor Play"></div><div class=auth-brand>Grupo <span>Play</span></div><p class=auth-sub>Gerenciador de clientes</p>
            <h1>Esqueci minha senha</h1>{sent}<form method=post action=/esqueci-senha autocomplete=off>
            <label>E-mail cadastrado</label><input type=email name=email required autocomplete=off>
            <button>Enviar link de redefinição</button></form><p><a href=/login>Voltar ao login</a></p></div>"""))
        if path == "/redefinir-senha":
            token = q.get("token", "")
            row = c.execute("SELECT * FROM password_resets WHERE token_hash=? AND used=0",
                            (hashlib.sha256(token.encode()).hexdigest(),)).fetchone() if token else None
            if not row or row["expires"] < datetime.now().isoformat():
                return self.send_html(page("Link inválido", """<div class="card auth"><div class=auth-logo role="img" aria-label="Logo Gestor Play"></div><div class=auth-brand>Grupo <span>Play</span></div><p class=auth-sub>Gerenciador de clientes</p>
                <h1>Link inválido ou expirado</h1><p><a href=/esqueci-senha>Pedir novo link</a></p></div>"""), 400)
            return self.send_html(page("Redefinir senha", f"""<div class="card auth"><div class=auth-logo role="img" aria-label="Logo Gestor Play"></div><div class=auth-brand>Grupo <span>Play</span></div><p class=auth-sub>Gerenciador de clientes</p>
            <h1>Nova senha</h1><form method=post action=/redefinir-senha autocomplete=off>
            <input type=hidden name=token value="{esc(token)}">
            <label>Nova senha (mín. 8 caracteres)</label><input type=password name=password required minlength=8 autocomplete=new-password>
            <label>Confirmar nova senha</label><input type=password name=password2 required minlength=8 autocomplete=new-password>
            <button>Redefinir senha</button></form></div>"""))
        m = re.fullmatch(r"/p/([A-Za-z0-9_-]+)", path)
        if m:
            pay = c.execute("SELECT p.*,cl.name,cl.plan FROM payments p JOIN clients cl ON cl.id=p.client_id WHERE p.public_token=?", (m.group(1),)).fetchone()
            if not pay: return self.send_html(page("Pagamento", "<h1>Link inválido</h1>"), 404)
            img = f'<p><img alt="QR Code Pix" style="max-width:280px;background:#fff;padding:10px;border-radius:12px" src="data:image/png;base64,{esc(pay["qr_base64"])}"></p>' if pay["qr_base64"] else "<p>Use o Pix copia e cola abaixo no app do seu banco.</p>"
            status = "✅ Pagamento confirmado e plano renovado!" if pay["status"] == "approved" else "Aguardando pagamento…"
            return self.send_html(page("Pagar com Pix", f"""<div class=card style="max-width:520px;margin:auto;text-align:center">
            <h1>▶ Grupo Play</h1><p>Olá, {esc(pay['name'])}! Plano {esc(pay['plan'] or '-')}</p>
            <h2>R$ {brl(pay['amount'])}</h2>{img}<p><b>{status}</b></p>
            <label>Pix copia e cola</label><textarea id=pix rows=4 readonly>{esc(pay['qr_code'])}</textarea>
            <button onclick="navigator.clipboard.writeText(document.getElementById('pix').value);this.textContent='Copiado ✅'">Copiar código Pix</button>
            <p><small>Após pagar, a renovação é automática.</small></p></div>"""))
        if not sess: return self.redirect("/setup" if not has_user else "/login")
        if path == "/sair":
            ck = SimpleCookie(self.headers.get("Cookie", ""))
            if "sess" in ck: c.execute("DELETE FROM sessions WHERE token=?", (ck["sess"].value,)); c.commit()
            return self.redirect("/login", {"Set-Cookie": "sess=; Max-Age=0; Path=/"})
        if path == "/whatsapp/conectar/status":
            body = json.dumps(whatsapp_connection_state(c), ensure_ascii=False).encode()
            self.send_response(200); self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store"); self.send_header("Content-Length", str(len(body)))
            self.end_headers(); self.wfile.write(body); return
        if path == "/conta":
            user = c.execute("SELECT * FROM users WHERE id=?", (sess["user_id"],)).fetchone()
            ok = "<p class=ok>E-mail atualizado.</p>" if q.get("ok") else ""
            err = "<p class=err>Confira o e-mail e a senha atual.</p>" if q.get("e") else ""
            return self.send_html(page("Conta", f"""<div class=card style="max-width:520px"><h1>Conta</h1>{ok}{err}
            <p>Usuário: <b>{esc(user['username'])}</b></p>
            <form method=post action=/conta autocomplete=off><input type=hidden name=csrf value={sess['csrf']}>
            <label>E-mail de recuperação</label><input type=email name=email required value="{esc(user['email'] or '')}" autocomplete=off>
            <label>Senha atual (para confirmar)</label><input type=password name=password required autocomplete=off>
            <button>Salvar e-mail</button></form>
            <p class=muted>O e-mail é usado em “Esqueci minha senha”.</p></div>""", sess))
        if path == "/":
            clients = c.execute("SELECT * FROM clients WHERE active=1 ORDER BY due").fetchall()
            vencidos = [x for x in clients if days_left(x["due"]) < 0]
            hoje = [x for x in clients if days_left(x["due"]) == 0]
            semana = [x for x in clients if 0 < days_left(x["due"]) <= 7]
            receita = sum(x["value"] or 0 for x in clients)
            cards = "".join(f"<div class=card><h2>{n}</h2>{t}</div>" for n, t in [
                (len(clients), "clientes ativos"), (len(vencidos), "vencidos 🔴"),
                (len(hoje), "vencem hoje 🟠"), (len(semana), "vencem em 7 dias 🟡"),
                ("R$ " + brl(receita), "valor mensal dos planos")])
            urgent = vencidos + hoje + semana
            rows = "".join(self.client_row(x, sess) for x in urgent) or "<tr><td colspan=7>Ninguém vencendo nos próximos 7 dias 🎉</td></tr>"
            notifs = c.execute("SELECT n.*,cl.name FROM notifications n JOIN clients cl ON cl.id=n.client_id WHERE n.sent=0 ORDER BY n.id DESC").fetchall()
            notif_html = ""
            if notifs:
                items = "".join(f"""<div class=card><b>✅ {esc(n['name'])} pagou e renovou</b><p>{esc(n['message'])}</p>
                <a class="btn green" target=_blank rel=noopener href="{esc(n['wa_url'])}">Avisar no WhatsApp ↗</a>
                <form class=inline method=post action=/notificacao/{n['id']}/enviada><input type=hidden name=csrf value={sess['csrf']}>
                <button class="btn gray">Marcar avisado</button></form></div>""" for n in notifs)
                notif_html = f"<h2>Pagamentos confirmados — avisar no WhatsApp</h2><div class=grid>{items}</div>"
            return self.send_html(page("Dashboard", f"""<h1>Olá, {esc(sess['username'])} 👋</h1>{notif_html}
            <div class=cards>{cards}</div>
            <form method=post action=/whatsapp/notificar-vencendo style="margin:16px 0">
            <input type=hidden name=csrf value={sess['csrf']}>
            <button class="btn green">📲 Notificar vencendo/vencidos via WhatsApp API{' (MOCK)' if WHATSAPP_MOCK else ''}</button>
            <small> Template aprovado; quem já foi avisado deste vencimento é pulado.</small></form>
            <h2>Precisam de atenção</h2>
            <table><tr><th>Cliente</th><th>Plano</th><th>Valor</th><th>Vencimento</th><th>Status</th><th>WhatsApp</th><th></th></tr>{rows}</table>""", sess))
        if path == "/whatsapp":
            base = PUBLIC_BASE_URL or f"http://{self.headers.get('Host','127.0.0.1')}"
            estado = "MOCK (teste, nada é enviado de verdade)" if WHATSAPP_MOCK else "Cloud API conectada"
            phone_mask = ("…" + WHATSAPP_PHONE_NUMBER_ID[-4:]) if WHATSAPP_PHONE_NUMBER_ID else "não configurado"
            token_estado = "configurado no servidor" if WHATSAPP_ACCESS_TOKEN else "não configurado"
            verify_estado = "configurado" if WHATSAPP_VERIFY_TOKEN else "não configurado"
            secret_estado = "configurado" if WHATSAPP_APP_SECRET else "não configurado"
            aviso = ""
            if q.get("sent"): aviso = f"<p class=ok>Notificação aceita pela API{' (MOCK)' if WHATSAPP_MOCK else ''}. Status chega pelo webhook.</p>"
            elif q.get("dup"): aviso = "<p class=ok>Este cliente já foi notificado deste vencimento — envio duplicado evitado.</p>"
            elif q.get("bulk") is not None and q.get("bulk") != "":
                aviso = (f"<p class=ok>Envio em lote: {esc(q.get('bulk','0'))} notificação(ões) nova(s), "
                         f"{esc(q.get('skipped','0'))} pulada(s) (já avisado/opt-out/erro).</p>")
            elif q.get("e"): aviso = f"<p class=err>{esc(q.get('e'))}</p>"
            msgs = c.execute("""SELECT w.*,cl.name FROM whatsapp_messages w
                LEFT JOIN clients cl ON cl.id=w.client_id ORDER BY w.id DESC LIMIT 50""").fetchall()
            rows = "".join(f"""<tr><td>{esc(m['name'] or '-')}</td><td>{esc(m['to_number'])}</td>
                <td>{esc(m['template_name'])}</td><td><span class="badge {'green' if m['status'] in ('delivered','read') else 'red' if m['status']=='failed' else 'yellow'}">{esc(m['status'])}</span>
                {('<br><small>'+esc(m['error'])+'</small>') if m['error'] else ''}</td>
                <td><small>{esc(m['wamid'] or '-')}</small></td><td>{esc((m['updated_at'] or '')[:16].replace('T',' '))}</td></tr>"""
                for m in msgs) or "<tr><td colspan=6>Nenhuma notificação enviada ainda.</td></tr>"
            conn = whatsapp_connection_state(c)
            conn_row = c.execute("SELECT * FROM whatsapp_connection_sessions ORDER BY id DESC LIMIT 1").fetchone()
            qr_seed = conn_row["session_hash"] if conn_row else "grupo-play-sem-sessao"
            expires_txt = ""
            if conn["expires"]:
                try: expires_txt = datetime.fromisoformat(conn["expires"]).strftime("%d/%m/%Y %H:%M")
                except Exception: expires_txt = conn["expires"]
            official_btn = ""
            if whatsapp_embedded_signup_configured() and conn["status"] != "connected":
                official_btn = f"""<button class="btn green" type=button onclick="launchWhatsAppSignup()">Abrir conexão oficial Meta e escanear QR</button>
                <script>
                window.fbAsyncInit=function(){{FB.init({{appId:{json.dumps(WHATSAPP_EMBEDDED_SIGNUP_APP_ID)},autoLogAppEvents:true,xfbml:true,version:{json.dumps(WHATSAPP_API_VERSION)}}});}};
                (function(d,s,id){{var js,fjs=d.getElementsByTagName(s)[0];if(d.getElementById(id))return;js=d.createElement(s);js.id=id;js.src='https://connect.facebook.net/pt_BR/sdk.js';fjs.parentNode.insertBefore(js,fjs);}})(document,'script','facebook-jssdk');
                let waSignupData={{}};
                window.addEventListener('message',function(event){{if(!String(event.origin).endsWith('facebook.com'))return;try{{let data=JSON.parse(event.data);if(data.type==='WA_EMBEDDED_SIGNUP')waSignupData=data.data||{{}};}}catch(e){{}}}});
                function launchWhatsAppSignup(){{FB.login(function(response){{let code=response&&response.authResponse&&response.authResponse.code;if(!code){{alert('Conexão não concluída na Meta.');return;}}
                let f=document.createElement('form');f.method='post';f.action='/whatsapp/conectar/callback';
                [['csrf',{json.dumps(sess["csrf"])}],['code',code],['waba_id',waSignupData.waba_id||''],['phone_number_id',waSignupData.phone_number_id||'']].forEach(function(pair){{let i=document.createElement('input');i.type='hidden';i.name=pair[0];i.value=pair[1];f.appendChild(i);}});
                document.body.appendChild(f);f.submit();}},{{config_id:{json.dumps(WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID)},response_type:'code',override_default_response_type:true,extras:{{setup:{{}},featureType:'whatsapp_business_app_onboarding',sessionInfoVersion:'3'}}}});}}
                </script>"""
            mock_btn = ""
            if WHATSAPP_CONNECTION_MOCK and conn["status"] in ("awaiting_scan", "awaiting_configuration"):
                mock_btn = f"""<form method=post action=/whatsapp/conectar/callback>
                <input type=hidden name=csrf value={sess['csrf']}><input type=hidden name=code value=mock-connected>
                <button class="btn gray small">Simular escaneamento (MOCK)</button></form>"""
            disconnect_btn = ""
            if conn["status"] == "connected" and conn["source"] != "cloud_api":
                disconnect_btn = f"""<form method=post action=/whatsapp/conectar/desconectar
                onsubmit="return confirm('Desconectar este WhatsApp do painel?')">
                <input type=hidden name=csrf value={sess['csrf']}><button class="btn gray small">Desconectar</button></form>"""
            connection_card = f"""<div class="card qrbox"><h2>📷 Conectar WhatsApp por QR</h2>
            <p><span class="statusdot {esc(conn['status'])}"></span><b id=waConnStatus>{esc(conn['label'])}</b>
            {('• ' + esc(conn['display_phone'])) if conn['display_phone'] else ''}
            {('<br><small>Sessão ' + esc(conn['session_code']) + (' • expira ' + esc(expires_txt) if expires_txt else '') + '</small>') if conn['session_code'] else ''}</p>
            {whatsapp_qr_placeholder_svg(qr_seed)}
            <p><small>Este é o QR/código visual da sessão segura do painel. O QR escaneável oficial é exibido pela Meta no fluxo de conexão/coexistência — abra pelo botão oficial e escaneie com o WhatsApp Business. Não usamos biblioteca não oficial de WhatsApp Web.</small></p>
            <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap">
            <form method=post action=/whatsapp/conectar/iniciar><input type=hidden name=csrf value={sess['csrf']}>
            <button class="btn green">{'Gerar novo QR' if conn_row else 'Gerar QR de conexão'}</button></form>
            {official_btn}{mock_btn}{disconnect_btn}</div>
            <p><small>{'Meta Embedded Signup configurado.' if whatsapp_embedded_signup_configured() else 'Para escanear de verdade, configure WHATSAPP_EMBEDDED_SIGNUP_APP_ID e WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID no servidor (app Meta aprovado).'} Status atualiza automaticamente.</small></p>
            <script>setInterval(function(){{fetch('/whatsapp/conectar/status').then(function(r){{return r.json()}}).then(function(d){{let e=document.getElementById('waConnStatus');if(e&&d.label)e.textContent=d.label;if(d.status==='connected')location.reload();}}).catch(function(){{}});}},5000);</script></div>"""
            return self.send_html(page("WhatsApp API", f"""<h1>WhatsApp Business Cloud API</h1>{aviso}
            {connection_card}
            <div class=grid>
            <div class=card><h3>Estado: {estado}</h3>
            <p>Phone Number ID: <b>{esc(phone_mask)}</b><br>Access token: <b>{token_estado}</b><br>
            Template: <b>{esc(WHATSAPP_TEMPLATE_NAME)}</b> ({esc(WHATSAPP_TEMPLATE_LANGUAGE)})<br>
            Parâmetros: <code>{esc(WHATSAPP_TEMPLATE_PARAMETERS or 'nenhum')}</code><br>
            Verify token: <b>{verify_estado}</b> • App secret: <b>{secret_estado}</b></p>
            <p><small>Token/segredos só por variáveis de ambiente no servidor
            (<code>WHATSAPP_ACCESS_TOKEN</code>, <code>WHATSAPP_PHONE_NUMBER_ID</code>,
            <code>WHATSAPP_TEMPLATE_NAME</code>, <code>WHATSAPP_VERIFY_TOKEN</code>,
            <code>WHATSAPP_APP_SECRET</code>) — nunca aqui no painel, no código ou no backup.</small></p></div>
            <div class=card><h3>Webhook de status</h3>
            <p>Callback URL p/ cadastrar na Meta:<br><code>{esc(base)}/webhook/whatsapp</code></p>
            <p><small>Assine o campo <b>messages</b>: status sent/delivered/read/failed atualizam a tabela abaixo.
            Cliente que responder <b>PARAR</b> entra em opt-out; <b>VOLTAR</b> reativa.</small></p>
            <form method=post action=/whatsapp/notificar-vencendo>
            <input type=hidden name=csrf value={sess['csrf']}>
            <button class="btn green">📲 Notificar vencendo/vencidos agora</button></form></div></div>
            <h2>Últimas notificações</h2>
            <table><tr><th>Cliente</th><th>Número</th><th>Template</th><th>Status</th><th>wamid</th><th>Atualizado</th></tr>{rows}</table>""", sess))
        if path == "/marketing":
            counts = {a: len(marketing_audience(c, a)) for a in ("optin", "vencendo", "vencidos", "em_dia")}
            sem_optin = c.execute("""SELECT COUNT(*) n FROM clients WHERE active=1
                AND (whatsapp_opt_in=0 OR whatsapp_opt_out=1)""").fetchone()["n"]
            hoje = marketing_sent_today(c)
            aviso = ""
            if q.get("created"): aviso = "<p class=ok>Campanha criada. Confira a prévia e clique em Disparar.</p>"
            elif q.get("sent") is not None and q.get("sent") != "":
                aviso = (f"<p class=ok>Disparo: {esc(q.get('sent','0'))} enviado(s), "
                         f"{esc(q.get('skipped','0'))} pulado(s) (limite/opt-in/frequência/já recebeu), "
                         f"{esc(q.get('failed','0'))} falha(s).</p>")
            elif q.get("e"): aviso = f"<p class=err>{esc(q.get('e'))}</p>"
            camps = c.execute("SELECT * FROM marketing_campaigns ORDER BY id DESC LIMIT 30").fetchall()
            blocks = ""
            for camp in camps:
                stats = {r["status"]: r["n"] for r in c.execute(
                    "SELECT status,COUNT(*) n FROM marketing_recipients WHERE campaign_id=? GROUP BY status",
                    (camp["id"],))}
                preview = esc(camp["media_url"])
                media_html = ""
                if camp["media_url"] and camp["media_type"] == "image":
                    media_html = f'<p><img alt="Imagem da campanha" style="max-width:100%;border-radius:10px" src="{preview}"></p>'
                elif camp["media_url"] and camp["media_type"] == "video":
                    media_html = f'<p><video controls style="max-width:100%;border-radius:10px" src="{preview}"></video></p>'
                blocks += f"""<div class=card><h3>{esc(camp['name'])}</h3>{media_html}
                <p>{esc(camp['body_text'])}</p>
                <p><small>{'🖼️ Imagem' if camp['media_type']=='image' else '🎬 Vídeo'} + texto •
                template <b>{esc(camp['template_name'])}</b> ({esc(camp['language'])}) •
                público {esc(camp['audience'])} • teto {esc(camp['max_recipients'])} •
                estado <b>{esc(camp['status'])}</b><br>
                aceitos {stats.get('accepted',0)} • enviados {stats.get('sent',0)} •
                entregues {stats.get('delivered',0)} • lidos {stats.get('read',0)} •
                falhas {stats.get('failed',0)}</small></p>
                <form method=post action=/marketing/{camp['id']}/enviar
                  onsubmit="return confirm('Disparar para clientes com opt-in, respeitando os limites?')">
                <input type=hidden name=csrf value={sess['csrf']}>
                <button class="btn green">🚀 Disparar{' (MOCK)' if WHATSAPP_MOCK else ''}</button></form></div>"""
            if not blocks: blocks = "<div class=card>Nenhuma campanha ainda.</div>"
            return self.send_html(page("Marketing", f"""<h1>🚀 Marketing em massa — WhatsApp</h1><p>{whatsapp_badge(sess)}</p>{aviso}
            <div class=cards>
            <div class=card><h2>{counts['optin']}</h2>clientes com opt-in</div>
            <div class=card><h2>{sem_optin}</h2>sem opt-in/opt-out (não recebem)</div>
            <div class=card><h2>{hoje}/{WHATSAPP_MARKETING_DAILY_LIMIT}</h2>enviados hoje (teto diário)</div>
            <div class=card><h2>{WHATSAPP_MARKETING_BATCH_LIMIT}</h2>teto por disparo</div>
            <div class=card><h2>{WHATSAPP_MARKETING_FREQUENCY_DAYS}d</h2>frequência mín. por cliente</div></div>
            <div class=card><h2>Nova campanha (imagem/vídeo + texto)</h2>
            <form method=post action=/marketing/nova>
            <input type=hidden name=csrf value={sess['csrf']}>
            <label>Nome da campanha*</label><input name=name required placeholder="Ex.: Promoção de janeiro">
            <label>Tipo de mídia</label><select name=media_type>
              <option value=image>🖼️ Imagem + texto</option><option value=video>🎬 Vídeo + texto</option></select>
            <label>URL pública HTTPS da mídia*</label>
            <input name=media_url placeholder="https://seu-dominio.example/promo.jpg (ou .mp4)">
            <label>Media ID da Meta (opcional, substitui a URL)</label><input name=media_id>
            <label>Texto da oferta* (vai no corpo do template aprovado)</label>
            <textarea name=body_text rows=4 required maxlength=900
              placeholder="Ex.: 20% OFF na renovação esta semana. Responda QUERO para aproveitar."></textarea>
            <label>Template MARKETING aprovado na Meta</label>
            <input name=template_name value="{esc(WHATSAPP_MARKETING_TEMPLATE_NAME)}">
            <label>Público (só opt-in)</label><select name=audience>
              <option value=optin>Todos com opt-in ({counts['optin']})</option>
              <option value=vencendo>Vencendo em 7 dias ({counts['vencendo']})</option>
              <option value=vencidos>Vencidos ({counts['vencidos']})</option>
              <option value=em_dia>Em dia ({counts['em_dia']})</option></select>
            <label>Máx. destinatários neste disparo</label>
            <input name=max_recipients type=number min=1 max={WHATSAPP_MARKETING_BATCH_LIMIT} value=50>
            <button>Criar campanha</button></form>
            <p><small>Fora da janela de 24h a Meta só aceita template MARKETING aprovado com header
            de imagem/vídeo. Parâmetros do corpo: <code>{esc(WHATSAPP_MARKETING_TEMPLATE_PARAMETERS)}</code>.
            Cliente sem opt-in nunca entra; quem responder PARAR sai da lista.</small></p></div>
            <h2>Campanhas</h2><div class=grid>{blocks}</div>""", sess))
        if path == "/clientes":
            busca = q.get("q", ""); filtro = q.get("f", "todos")
            clients = c.execute("SELECT * FROM clients WHERE active=1 ORDER BY due").fetchall()
            if busca: clients = [x for x in clients if busca.lower() in (x["name"] + x["whatsapp"] + (x["plan"] or "")).lower()]
            if filtro == "vencidos": clients = [x for x in clients if days_left(x["due"]) < 0]
            elif filtro == "vencendo": clients = [x for x in clients if 0 <= days_left(x["due"]) <= 7]
            rows = "".join(self.client_row(x, sess) for x in clients) or "<tr><td colspan=7>Nenhum cliente.</td></tr>"
            return self.send_html(page("Clientes", f"""<h1>Clientes</h1>
            <form method=get style="display:flex;gap:8px"><input name=q placeholder="Buscar nome, WhatsApp ou plano" value="{esc(busca)}">
            <select name=f style="max-width:200px">{''.join(f'<option value={v} {"selected" if filtro==v else ""}>{t}</option>' for v,t in [('todos','Todos'),('vencendo','Vencendo em 7d'),('vencidos','Vencidos')])}</select>
            <button>Buscar</button></form>
            <table><tr><th>Cliente</th><th>Plano</th><th>Valor</th><th>Vencimento</th><th>Status</th><th>WhatsApp</th><th></th></tr>{rows}</table>""", sess))
        if path in ("/cliente/novo",) or re.fullmatch(r"/cliente/\d+", path):
            cl = None
            if path != "/cliente/novo":
                cl = c.execute("SELECT * FROM clients WHERE id=?", (path.split("/")[-1],)).fetchone()
                if not cl: return self.send_html(page("404", "<h1>Cliente não encontrado</h1>", sess), 404)
            v = lambda k, d="": esc(cl[k]) if cl else d
            action = f"/cliente/{cl['id']}" if cl else "/cliente/novo"
            due = v("due", (date.today() + timedelta(days=30)).isoformat())
            extra = ""
            if cl:
                extra = f"""<form class=inline method=post action=/cliente/{cl['id']}/renovar>
                <input type=hidden name=csrf value={sess['csrf']}><label>Dias</label>
                <input name=dias value=30 style="width:80px;display:inline"> <button class="btn green">Renovar (pago)</button></form>
                <form class=inline method=post action=/cliente/{cl['id']}/excluir onsubmit="return confirm('Excluir cliente?')">
                <input type=hidden name=csrf value={sess['csrf']}><button class="btn gray">Excluir</button></form>"""
            return self.send_html(page("Cliente", f"""<div class=card style="max-width:560px"><h1>{'Editar' if cl else 'Novo'} cliente</h1>
            <form method=post action={action}><input type=hidden name=csrf value={sess['csrf']}>
            <label>Nome*</label><input name=name required value="{v('name')}">
            <label>WhatsApp (com DDD)*</label><input name=whatsapp required placeholder="35 99999-9999" value="{v('whatsapp')}">
            <label>Plano</label><input name=plan placeholder="Ex.: Mensal 1 tela" value="{v('plan')}">
            <label>Valor (R$)</label><input name=value inputmode=decimal placeholder="29,90" value="{v('value')}">
            <label>Vencimento*</label><input type=date name=due required value="{due}">
            <label>E-mail (p/ Mercado Pago)</label><input type=email name=email value="{v('email')}">
            <label>Dias de renovação ao pagar</label><input name=renewal_days value="{v('renewal_days','30')}">
            <label>Observações</label><textarea name=notes>{v('notes')}</textarea>
            <label><input type=checkbox name=whatsapp_opt_in value=1 style="width:auto"
              {'checked' if cl and cl['whatsapp_opt_in'] else ''}>
              Aceitou receber marketing no WhatsApp (opt-in){' em ' + esc((cl['whatsapp_opt_in_at'] or '')[:10]) if cl and cl['whatsapp_opt_in_at'] else ''}</label>
            <label><input type=checkbox name=whatsapp_opt_out value=1 style="width:auto"
              {'checked' if cl and cl['whatsapp_opt_out'] else ''}> Não enviar WhatsApp (opt-out)</label>
            <button>Salvar</button></form><p>{extra}</p></div>""", sess))
        if path == "/mensagens":
            tpls = c.execute("SELECT * FROM templates ORDER BY id").fetchall()
            blocks = ""
            for t in tpls:
                blocks += f"""<div class=card><form method=post action=/mensagens/{t['id']}>
                <input type=hidden name=csrf value={sess['csrf']}><label>Nome da mensagem</label>
                <input name=name value="{esc(t['name'])}"><label>Texto</label>
                <textarea name=body rows=5>{esc(t['body'])}</textarea><button>Salvar</button></form></div>"""
            return self.send_html(page("Mensagens", f"""<h1>Mensagens personalizáveis</h1>
            <p>Variáveis: <code>{{nome}} {{plano}} {{valor}} {{vencimento}} {{dias}}</code> — trocadas automaticamente ao enviar.</p>
            <div class=grid>{blocks}</div>""", sess))
        m = re.fullmatch(r"/enviar/(\d+)", path)
        if m:
            cl = c.execute("SELECT * FROM clients WHERE id=?", (m.group(1),)).fetchone()
            if not cl: return self.send_html(page("404", "<h1>Cliente não encontrado</h1>", sess), 404)
            tpls = c.execute("SELECT * FROM templates ORDER BY id").fetchall()
            links = ""
            for t in tpls:
                msg = render_template(t["body"], cl)
                url = f"https://wa.me/{wa_number(cl['whatsapp'])}?text={urllib.parse.quote(msg)}"
                links += f"""<div class=card><h3>{esc(t['name'])}</h3><p>{esc(msg)}</p>
                <a class="btn green" target=_blank rel=noopener href="{esc(url)}">Enviar no WhatsApp ↗</a></div>"""
            api_card = f"""<div class=card><h3>📲 WhatsApp Business API{' (MOCK)' if WHATSAPP_MOCK else ''}</h3>
            <p>Envia direto pelo painel com o template aprovado <b>{esc(WHATSAPP_TEMPLATE_NAME)}</b>
            ({esc(WHATSAPP_TEMPLATE_LANGUAGE)}), sem abrir o WhatsApp. Status em <a href=/whatsapp>WhatsApp API</a>.</p>
            <form method=post action=/cliente/{cl['id']}/whatsapp-api>
            <input type=hidden name=csrf value={sess['csrf']}>
            <button class="btn green">Notificar vencimento via API</button></form>
            <form method=post action=/cliente/{cl['id']}/whatsapp-api style="margin-top:8px">
            <input type=hidden name=csrf value={sess['csrf']}><input type=hidden name=force value=1>
            <button class="btn gray small">Reenviar mesmo já avisado</button></form></div>"""
            return self.send_html(page("Enviar", f"<h1>Lembrar {esc(cl['name'])}</h1><div class=grid>{api_card}{links}</div>", sess))
        if path == "/informacoes":
            tg_status = ("MOCK (teste)" if TELEGRAM_MOCK else
                         f"configurado — chat …{esc(TELEGRAM_CHAT_ID[-4:])}" if telegram_configured() else
                         "não configurado")
            return self.send_html(page("Informações", f"""<h1>ℹ️ Informações</h1>
            <div class=card><h2>✈️ Passo a passo — backup pelo bot Telegram</h2>
            <p>Status atual: <b>{tg_status}</b></p>
            <ol>
            <li><b>Crie o bot:</b> no Telegram, abra <b>@BotFather</b>, envie <code>/newbot</code>,
            escolha um nome (ex.: <i>Gerenciador Grupo Play Backup</i>) e um usuário terminando em
            <code>bot</code> (ex.: <code>grupoplay_backup_bot</code>).</li>
            <li><b>Guarde o token:</b> o BotFather responde com o token do bot. Ele é uma senha —
            não envie para ninguém, não cole no chat, no código ou no GitHub. Se vazar, volte ao
            BotFather e gere outro com <code>/revoke</code>.</li>
            <li><b>Ative a conversa:</b> abra o seu bot pelo link do BotFather e envie <code>/start</code>
            (bot não pode mandar mensagem para quem nunca falou com ele). Para backup em grupo,
            adicione o bot ao grupo e envie uma mensagem lá.</li>
            <li><b>Descubra o chat_id:</b> com o token em mãos, acesse no navegador
            <code>https://api.telegram.org/bot&lt;SEU_TOKEN&gt;/getUpdates</code> e procure
            <code>"chat":{{"id": ...}}</code> na resposta — esse número é o <code>chat_id</code>
            (grupo costuma ser negativo, ex.: <code>-100...</code>). Não compartilhe essa URL com o token.</li>
            <li><b>Configure no servidor</b> (variáveis de ambiente, nunca no painel/navegador):
            <pre>TELEGRAM_BOT_TOKEN=token-do-botfather
TELEGRAM_CHAT_ID=numero-do-chat
TELEGRAM_MOCK=0</pre></li>
            <li><b>Reinicie o painel</b> para carregar as variáveis e confira nesta página se o
            status mudou para <b>configurado</b>.</li>
            <li><b>Envie o backup:</b> menu <a href=/backup>Backup</a> →
            <b>“✈️ Enviar backup para o Telegram”</b>. Chega um arquivo
            <code>gerenciador-grupo-play-backup-AAAAMMDD-HHMMSS.json</code> no chat, com clientes,
            mensagens, pagamentos e marketing — sem senha, sessões ou segredos.</li>
            <li><b>Restaure quando precisar:</b> menu <a href=/backup>Backup</a> →
            <b>“Restaurar do Telegram”</b>. Sem preencher nada, ele baixa o último arquivo JSON do
            chat configurado; marque <i>Substituir</i> para trocar tudo pelo backup. Se o arquivo
            for antigo (fora das mensagens recentes), informe o <code>file_id</code> dele.</li>
            </ol>
            <h3>Problemas comuns</h3>
            <ul>
            <li><b>“chat not found”:</b> chat_id errado ou você ainda não enviou /start ao bot.</li>
            <li><b>“Unauthorized”:</b> token errado/revogado — gere outro no BotFather (/revoke) e atualize o servidor.</li>
            <li><b>Restaurar não acha arquivo:</b> o bot está com webhook ativo (getUpdates não funciona
            junto) ou o JSON não está nas mensagens recentes do chat — envie o arquivo de novo ao
            chat ou informe o file_id.</li>
            <li><b>Status continua MOCK:</b> faltou definir token/chat ou reiniciar o painel.</li>
            </ul>
            <p><small>Segurança: só o chat configurado é aceito na restauração automática, o envio/restauração
            exige login + confirmação no painel, e o token nunca aparece nas telas, no backup ou nos erros.</small></p>
            </div>""", sess))
        if path == "/backup":
            mp = "MOCK (teste, sem cobrança real)" if MP_MOCK else "Mercado Pago conectado"
            aviso = ""
            if q.get("ok"): aviso = f"<p class=ok>{esc(q['ok'])}</p>"
            if q.get("e"): aviso = f"<p class=err>{esc(q['e'])}</p>"
            tg_status = ("MOCK (teste, nada é enviado de verdade)" if TELEGRAM_MOCK else
                         f"configurado — chat …{esc(TELEGRAM_CHAT_ID[-4:])}" if telegram_configured() else
                         "não configurado")
            return self.send_html(page("Backup", f"""<h1>Backup e pagamentos</h1>{aviso}
            <div class=card><h3>Gateway: {mp}</h3><p>Token/segredo só por variáveis de ambiente
            (<code>MP_ACCESS_TOKEN</code>, <code>MP_WEBHOOK_SECRET</code>, <code>PUBLIC_BASE_URL</code>) — nunca no código/banco.
            Webhook: <code>POST /webhook/mercadopago</code></p>
            <p>WhatsApp API: <b>{'MOCK' if WHATSAPP_MOCK else 'conectada'}</b> — template
            <code>{esc(WHATSAPP_TEMPLATE_NAME)}</code>, webhook <code>/webhook/whatsapp</code>.
            Detalhes em <a href=/whatsapp>WhatsApp API</a>.</p></div>
            <div class=card><h3>✈️ Backup via bot Telegram</h3>
            <p>Status: <b>{tg_status}</b>. O token do bot e o chat ficam <b>só nas variáveis de ambiente
            do servidor</b> (<code>TELEGRAM_BOT_TOKEN</code>, <code>TELEGRAM_CHAT_ID</code>) — nunca no
            código, no banco, no backup ou no navegador.</p>
            <p><small>Como configurar: 1) crie o bot no <b>@BotFather</b> (/newbot) e guarde o token;
            2) abra conversa com o bot e envie /start (ou adicione o bot ao grupo);
            3) descubra o <code>chat_id</code> (ex.: pelo getUpdates do bot) e defina as duas variáveis
            no servidor; 4) reinicie o painel. Para “restaurar o último”, o bot não pode ter webhook
            ativo (o painel lê as mensagens recentes do chat configurado).</small></p>
            <div class=grid>
            <div><h4>Enviar backup agora</h4>
            <p>Envia o arquivo JSON (clientes, mensagens, pagamentos, marketing — sem senha/sessões/segredos)
            como documento para o chat configurado.</p>
            <form method=post action=/backup/telegram/enviar>
            <input type=hidden name=csrf value={sess['csrf']}>
            <button class="btn green">✈️ Enviar backup para o Telegram</button></form></div>
            <div><h4>Restaurar do Telegram</h4>
            <p>Baixa o último arquivo JSON do chat configurado (ou o <code>file_id</code> informado)
            e restaura clientes/sistema.</p>
            <form method=post action=/backup/telegram/restaurar
            onsubmit="return confirm('Restaurar backup do Telegram? Confira a opção substituir.')">
            <input type=hidden name=csrf value={sess['csrf']}>
            <label>file_id (opcional — vazio = último JSON do chat)</label>
            <input name=file_id autocomplete=off>
            <label><input type=checkbox name=replace value=1 style="width:auto">
            Substituir clientes/mensagens atuais</label>
            <button>Restaurar do Telegram</button></form></div></div></div>
            <div class=grid><div class=card><h3>Exportar</h3><p>Clientes, mensagens e pagamentos (sem senha/sessões).</p>
            <a class=btn href=/backup/export.json>Baixar backup JSON</a></div>
            <div class=card><h3>Importar</h3><form method=post action=/backup/import>
            <input type=hidden name=csrf value={sess['csrf']}><label>Cole o JSON do backup</label>
            <textarea name=data rows=8 required></textarea>
            <label><input type=checkbox name=replace value=1 style="width:auto"> Substituir clientes/mensagens atuais</label>
            <button>Importar</button></form></div></div>""", sess))
        if path == "/backup/export.json":
            data = backup_data(c)
            body = json.dumps(data, ensure_ascii=False, indent=2).encode()
            self.send_response(200); self.send_header("Content-Type", "application/json")
            self.send_header("Content-Disposition", "attachment; filename=gerenciador-grupo-play-backup.json")
            self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body); return
        m = re.fullmatch(r"/pagamento/(\d+)", path)
        if m:
            pay = c.execute("SELECT p.*,cl.name,cl.whatsapp,cl.plan,cl.due,cl.value FROM payments p JOIN clients cl ON cl.id=p.client_id WHERE p.id=?", (m.group(1),)).fetchone()
            if not pay: return self.send_html(page("404", "<h1>Pagamento não encontrado</h1>", sess), 404)
            link = (PUBLIC_BASE_URL or f"http://{self.headers.get('Host','127.0.0.1')}") + "/p/" + pay["public_token"]
            cl = c.execute("SELECT * FROM clients WHERE id=?", (pay["client_id"],)).fetchone()
            tpl = c.execute("SELECT body FROM templates WHERE name='Cobrança Pix (vencimento)'").fetchone()
            msg = render_template(tpl["body"], cl, {"pix": pay["qr_code"], "link_pagamento": link}) if tpl else pay["qr_code"]
            wa = f"https://wa.me/{wa_number(cl['whatsapp'])}?text={urllib.parse.quote(msg)}"
            img = f'<p><img alt="QR Code Pix" style="max-width:260px;background:#fff;padding:10px;border-radius:12px" src="data:image/png;base64,{esc(pay["qr_base64"])}"></p>' if pay["qr_base64"] else ""
            return self.send_html(page("Cobrança Pix", f"""<div class=card style="max-width:620px;margin:auto">
            <h1>Cobrança Pix — {esc(pay['name'])}</h1><p>R$ {brl(pay['amount'])} • status: <b>{esc(pay['status'])}</b>{' (MOCK)' if MP_MOCK else ''}</p>{img}
            <label>Pix copia e cola</label><textarea rows=4 readonly>{esc(pay['qr_code'])}</textarea>
            <label>Link público (QR + copia e cola)</label><input readonly value="{esc(link)}">
            <p><a class="btn green" target=_blank rel=noopener href="{esc(wa)}">Enviar cobrança no WhatsApp ↗</a>
            <a class="btn gray" href=/clientes>Voltar</a></p>
            <p><small>A mensagem do WhatsApp já leva o copia-e-cola e o link com QR Code. Ao aprovar, o webhook renova automático e gera o aviso de confirmação no dashboard.</small></p></div>""", sess))
        return self.send_html(page("404", "<h1>Página não encontrada</h1>", sess), 404)

    def client_row(self, x, sess):
        d = days_left(x["due"]); label, color = status_of(d)
        return f"""<tr><td><a href=/cliente/{x['id']}>{esc(x['name'])}</a><br><small>{esc(x['whatsapp'])}</small></td>
        <td>{esc(x['plan'])}</td><td>R$ {brl(x['value'])}</td><td>{fmt_date(x['due'])}</td>
        <td><span class="badge {color}">{label}</span></td>
        <td><a class="btn green small" href=/enviar/{x['id']}>Lembrar 💬</a>
        <form class=inline method=post action=/cliente/{x['id']}/whatsapp-api><input type=hidden name=csrf value={sess['csrf']}>
        <button class="btn green small">API 📲</button></form>
        <form class=inline method=post action=/cliente/{x['id']}/pix><input type=hidden name=csrf value={sess['csrf']}>
        <button class="btn small">Cobrar Pix</button></form></td>
        <td><form class=inline method=post action=/cliente/{x['id']}/renovar>
        <input type=hidden name=csrf value={sess['csrf']}><input type=hidden name=dias value=30>
        <button class="btn gray small">Renovar +30d</button></form></td></tr>"""

    def do_POST(self):
        c = db(); u = urllib.parse.urlparse(self.path); path = u.path
        if path == "/webhook/whatsapp":
            n = int(self.headers.get("Content-Length", 0)); raw = self.rfile.read(n)
            if not whatsapp_signature_ok(self.headers, raw):
                return self.send_text('{"ok":false,"error":"bad signature"}', 401)
            try: payload = json.loads(raw or b"{}")
            except Exception: return self.send_text('{"ok":false}', 400)
            whatsapp_process_webhook(c, payload)
            return self.send_text('{"ok":true}', 200)
        if path == "/webhook/mercadopago":
            n = int(self.headers.get("Content-Length", 0)); raw = self.rfile.read(n)
            try: payload = json.loads(raw or b"{}")
            except Exception: payload = {}
            q = dict(urllib.parse.parse_qsl(u.query))
            data_id = str((payload.get("data") or {}).get("id") or q.get("data.id") or q.get("id") or "")
            if not mp_signature_ok(self.headers, data_id):
                return self.send_html('{"ok":false,"error":"bad signature"}', 401)
            status, ref = None, None
            if MP_MOCK:
                status = payload.get("status") or (payload.get("data") or {}).get("status")
                ref = payload.get("external_reference") or (payload.get("data") or {}).get("external_reference")
                pay = None
                if ref: pay = c.execute("SELECT * FROM payments WHERE external_reference=?", (ref,)).fetchone()
                if not pay and data_id: pay = c.execute("SELECT * FROM payments WHERE mp_id=?", (data_id,)).fetchone()
            else:
                if not data_id: return self.send_html('{"ok":true}', 200)
                try: remote = mp_get_payment(data_id)
                except Exception: return self.send_html('{"ok":false}', 502)
                status, ref = remote.get("status"), remote.get("external_reference")
                pay = c.execute("SELECT * FROM payments WHERE external_reference=? OR mp_id=?", (ref, str(remote.get("id")))).fetchone()
            if pay and status:
                c.execute("UPDATE payments SET status=? WHERE id=?", (status, pay["id"])); c.commit()
                if status == "approved":
                    pay = c.execute("SELECT * FROM payments WHERE id=?", (pay["id"],)).fetchone()
                    approve_payment(c, pay)
            return self.send_html('{"ok":true}', 200)
        f = self.form()
        if path == "/setup":
            if c.execute("SELECT 1 FROM users").fetchone(): return self.redirect("/login")
            if len(f.get("password", "")) < 8 or not valid_email(f.get("email", "")): return self.redirect("/setup")
            cur = c.execute("INSERT INTO users(username,pw,email) VALUES(?,?,?)",
                            (f["username"].strip(), hash_pw(f["password"]), f["email"].strip().lower())); c.commit()
            return self.start_session(c, cur.lastrowid)
        if path == "/esqueci-senha":
            email = f.get("email", "").strip().lower()
            user = c.execute("SELECT * FROM users WHERE lower(email)=?", (email,)).fetchone() if valid_email(email) else None
            if user:
                recent = c.execute("""SELECT 1 FROM password_resets WHERE user_id=? AND used=0
                    AND created>?""", (user["id"], (datetime.now() - timedelta(minutes=5)).isoformat())).fetchone()
                if not recent:
                    token = secrets.token_urlsafe(32)
                    c.execute("UPDATE password_resets SET used=1 WHERE user_id=? AND used=0", (user["id"],))
                    c.execute("INSERT INTO password_resets(user_id,token_hash,expires,created) VALUES(?,?,?,?)",
                        (user["id"], hashlib.sha256(token.encode()).hexdigest(),
                         (datetime.now() + timedelta(minutes=RESET_TOKEN_MINUTES)).isoformat(),
                         datetime.now().isoformat())); c.commit()
                    base = PUBLIC_BASE_URL or f"http://{self.headers.get('Host', '127.0.0.1')}"
                    link = f"{base}/redefinir-senha?token={token}"
                    try:
                        send_email(email, "Gerenciador Grupo Play — redefinir senha",
                            f"Olá! Para criar uma nova senha, abra o link abaixo (válido por {RESET_TOKEN_MINUTES} minutos):\n\n{link}\n\nSe não foi você, ignore este e-mail.")
                    except Exception:
                        pass  # resposta genérica: não revela se o e-mail existe
            return self.redirect("/esqueci-senha?sent=1")
        if path == "/redefinir-senha":
            token = f.get("token", "")
            row = c.execute("SELECT * FROM password_resets WHERE token_hash=? AND used=0",
                            (hashlib.sha256(token.encode()).hexdigest(),)).fetchone() if token else None
            if (not row or row["expires"] < datetime.now().isoformat()
                    or len(f.get("password", "")) < 8 or f.get("password") != f.get("password2")):
                return self.redirect("/esqueci-senha")
            c.execute("UPDATE users SET pw=? WHERE id=?", (hash_pw(f["password"]), row["user_id"]))
            c.execute("UPDATE password_resets SET used=1 WHERE id=?", (row["id"],))
            c.execute("DELETE FROM sessions WHERE user_id=?", (row["user_id"],)); c.commit()
            self.clear_login_failures(c, self.client_ip())
            return self.redirect("/login?reset=1")
        if path == "/login":
            ip = self.client_ip()
            if self.login_locked_seconds(c, ip): return self.redirect("/login?blocked=1")
            u = c.execute("SELECT * FROM users WHERE username=?", (f.get("username", "").strip(),)).fetchone()
            if u and check_pw(f.get("password", ""), u["pw"]):
                self.clear_login_failures(c, ip)
                return self.start_session(c, u["id"])
            failures, locked = self.register_login_failure(c, ip)
            if locked: return self.redirect("/login?blocked=1")
            return self.redirect(f"/login?e=1&left={max(0, LOGIN_MAX_FAILURES - failures)}")
        sess = self.session(c)
        if not sess: return self.redirect("/login")
        if not self.csrf_ok(sess, f): return self.send_html(page("Erro", "<p class=err>Sessão expirada, recarregue.</p>", sess), 403)
        if path == "/conta":
            user = c.execute("SELECT * FROM users WHERE id=?", (sess["user_id"],)).fetchone()
            email = f.get("email", "").strip().lower()
            if not valid_email(email) or not check_pw(f.get("password", ""), user["pw"]):
                return self.redirect("/conta?e=1")
            c.execute("UPDATE users SET email=? WHERE id=?", (email, user["id"])); c.commit()
            return self.redirect("/conta?ok=1")
        if path == "/whatsapp/conectar/iniciar":
            create_whatsapp_connection_session(c, sess["user_id"])
            return self.redirect("/whatsapp")
        if path == "/whatsapp/conectar/callback":
            try:
                complete_whatsapp_connection(c, f.get("code", ""), f.get("waba_id", ""),
                    f.get("phone_number_id", ""), f.get("display_phone", ""))
            except Exception as e:
                return self.redirect("/whatsapp?e=" + urllib.parse.quote(str(e)[:300]))
            return self.redirect("/whatsapp")
        if path == "/whatsapp/conectar/desconectar":
            c.execute("""UPDATE whatsapp_connection_sessions SET status='disconnected',updated_at=?
                WHERE status='connected'""", (datetime.now().isoformat(),)); c.commit()
            return self.redirect("/whatsapp")
        if path == "/cliente/novo" or re.fullmatch(r"/cliente/\d+", path):
            try: value = float(f.get("value", "0").replace(".", "").replace(",", ".") or 0)
            except ValueError: value = 0
            try: renewal = max(1, int(f.get("renewal_days", 30) or 30))
            except ValueError: renewal = 30
            opt_out = 1 if f.get("whatsapp_opt_out") else 0
            opt_in = 0 if opt_out else (1 if f.get("whatsapp_opt_in") else 0)
            opt_in_at = ""
            if opt_in:
                old = c.execute("SELECT whatsapp_opt_in_at FROM clients WHERE id=?",
                                (path.split("/")[-1],)).fetchone() if path != "/cliente/novo" else None
                opt_in_at = (old["whatsapp_opt_in_at"] if old and old["whatsapp_opt_in_at"]
                             else datetime.now().isoformat())
            vals = (f["name"].strip(), f["whatsapp"].strip(), value, f.get("plan", "").strip(),
                    f["due"], f.get("notes", "").strip(), f.get("email", "").strip(), renewal,
                    opt_out, opt_in, opt_in_at)
            if path == "/cliente/novo":
                c.execute("INSERT INTO clients(name,whatsapp,value,plan,due,notes,email,renewal_days,whatsapp_opt_out,whatsapp_opt_in,whatsapp_opt_in_at,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                          vals + (datetime.now().isoformat(),))
            else:
                c.execute("UPDATE clients SET name=?,whatsapp=?,value=?,plan=?,due=?,notes=?,email=?,renewal_days=?,whatsapp_opt_out=?,whatsapp_opt_in=?,whatsapp_opt_in_at=? WHERE id=?",
                          vals + (path.split("/")[-1],))
            c.commit(); return self.redirect("/clientes")
        m = re.fullmatch(r"/cliente/(\d+)/(renovar|excluir)", path)
        if m:
            cid, act = m.groups()
            if act == "excluir":
                c.execute("UPDATE clients SET active=0 WHERE id=?", (cid,))
            else:
                cl = c.execute("SELECT due FROM clients WHERE id=?", (cid,)).fetchone()
                base = max(datetime.strptime(cl["due"], "%Y-%m-%d").date(), date.today())
                nova = base + timedelta(days=int(f.get("dias", 30) or 30))
                c.execute("UPDATE clients SET due=? WHERE id=?", (nova.isoformat(), cid))
            c.commit(); return self.redirect("/clientes")
        m = re.fullmatch(r"/mensagens/(\d+)", path)
        if m:
            c.execute("UPDATE templates SET name=?,body=? WHERE id=?",
                      (f["name"].strip(), f["body"].strip(), m.group(1))); c.commit()
            return self.redirect("/mensagens")
        m = re.fullmatch(r"/cliente/(\d+)/pix", path)
        if m:
            cl = c.execute("SELECT * FROM clients WHERE id=?", (m.group(1),)).fetchone()
            if not cl: return self.send_html(page("404", "<h1>Cliente não encontrado</h1>", sess), 404)
            if not cl["value"] or cl["value"] <= 0:
                return self.send_html(page("Erro", "<p class=err>Defina o valor do plano antes de cobrar.</p>", sess), 400)
            ref = "grupoplay-" + uuid.uuid4().hex
            try: created = mp_create_pix(cl, ref)
            except Exception as e:
                return self.send_html(page("Erro Mercado Pago", f"<p class=err>Falha ao criar Pix: {esc(e)}</p>", sess), 502)
            cur = c.execute("""INSERT INTO payments(client_id,external_reference,mp_id,amount,status,qr_code,qr_base64,ticket_url,public_token,renewal_days,created)
                VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
                (cl["id"], ref, created["mp_id"], cl["value"], created["status"], created["qr_code"],
                 created["qr_base64"], created["ticket_url"], secrets.token_urlsafe(18),
                 cl["renewal_days"] or 30, datetime.now().isoformat()))
            c.commit(); return self.redirect(f"/pagamento/{cur.lastrowid}")
        m = re.fullmatch(r"/cliente/(\d+)/whatsapp-api", path)
        if m:
            cl = c.execute("SELECT * FROM clients WHERE id=? AND active=1", (m.group(1),)).fetchone()
            if not cl: return self.send_html(page("404", "<h1>Cliente não encontrado</h1>", sess), 404)
            try:
                _msg, created = whatsapp_send_due(c, cl, force=f.get("force") == "1")
            except Exception as e:
                return self.redirect("/whatsapp?e=" + urllib.parse.quote(str(e)[:300]))
            return self.redirect("/whatsapp?sent=1" if created else "/whatsapp?dup=1")
        if path == "/whatsapp/notificar-vencendo":
            sent = skipped = 0
            for cl in c.execute("SELECT * FROM clients WHERE active=1 ORDER BY due"):
                if days_left(cl["due"]) > 7: continue
                try:
                    _msg, created = whatsapp_send_due(c, cl)
                    if created: sent += 1
                    else: skipped += 1
                except Exception:
                    skipped += 1
            return self.redirect(f"/whatsapp?bulk={sent}&skipped={skipped}")
        if path == "/marketing/nova":
            media_type = f.get("media_type", "image")
            media_url = f.get("media_url", "").strip(); media_id = f.get("media_id", "").strip()
            body_text = f.get("body_text", "").strip()
            if media_type not in ("image", "video") or not body_text or not f.get("name", "").strip():
                return self.redirect("/marketing?e=" + urllib.parse.quote("Preencha nome, mídia e texto."))
            if not media_id and not media_url.startswith("https://"):
                return self.redirect("/marketing?e=" + urllib.parse.quote(
                    "A mídia precisa de URL pública HTTPS (a Meta busca o arquivo) ou media_id."))
            try: max_rec = max(1, min(int(f.get("max_recipients", 50) or 50),
                                       WHATSAPP_MARKETING_BATCH_LIMIT))
            except ValueError: max_rec = 50
            audience = f.get("audience", "optin")
            if audience not in ("optin", "vencendo", "vencidos", "em_dia"): audience = "optin"
            c.execute("""INSERT INTO marketing_campaigns
                (name,media_type,media_url,media_id,template_name,language,body_text,
                 audience,max_recipients,status,created) VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
                (f["name"].strip(), media_type, media_url, media_id,
                 f.get("template_name", "").strip() or WHATSAPP_MARKETING_TEMPLATE_NAME,
                 WHATSAPP_TEMPLATE_LANGUAGE, body_text[:900], audience, max_rec,
                 "draft", datetime.now().isoformat()))
            c.commit(); return self.redirect("/marketing?created=1")
        m = re.fullmatch(r"/marketing/(\d+)/enviar", path)
        if m:
            camp = c.execute("SELECT * FROM marketing_campaigns WHERE id=?", (m.group(1),)).fetchone()
            if not camp: return self.send_html(page("404", "<h1>Campanha não encontrada</h1>", sess), 404)
            result = marketing_send_campaign(c, camp)
            return self.redirect("/marketing?sent={sent}&skipped={skipped}&failed={failed}".format(**result))
        if path == "/backup/telegram/enviar":
            try:
                r = telegram_send_backup(c)
                msg = (f"Backup {'MOCK ' if r['mock'] else ''}enviado ao Telegram: {r['filename']} "
                       f"({r['clients']} cliente(s)).")
                return self.redirect("/backup?ok=" + urllib.parse.quote(msg))
            except Exception as e:
                return self.redirect("/backup?e=" + urllib.parse.quote("Telegram: " + _telegram_error(e)))
        if path == "/backup/telegram/restaurar":
            try:
                content = telegram_download_backup(f.get("file_id", "").strip())
                data = json.loads(content.decode("utf-8"))
                n = import_backup(c, data, replace=bool(f.get("replace")))
                return self.redirect("/backup?ok=" + urllib.parse.quote(
                    f"Backup restaurado do Telegram: {n} cliente(s)."))
            except Exception as e:
                return self.redirect("/backup?e=" + urllib.parse.quote("Telegram: " + _telegram_error(e)))
        if path == "/backup/import":
            try: data = json.loads(f.get("data", ""))
            except Exception: return self.send_html(page("Erro", "<p class=err>JSON inválido.</p>", sess), 400)
            try: import_backup(c, data, replace=bool(f.get("replace")))
            except ValueError as e:
                return self.send_html(page("Erro", f"<p class=err>{esc(e)}</p>", sess), 400)
            return self.redirect("/backup")
        m = re.fullmatch(r"/notificacao/(\d+)/enviada", path)
        if m:
            c.execute("UPDATE notifications SET sent=1 WHERE id=?", (m.group(1),)); c.commit()
            return self.redirect("/")
        return self.send_html(page("404", "<h1>Não encontrado</h1>", sess), 404)

    def start_session(self, c, user_id):
        token, csrf = secrets.token_urlsafe(32), secrets.token_urlsafe(16)
        exp = (datetime.now() + timedelta(days=SESSION_DAYS)).isoformat()
        c.execute("INSERT INTO sessions VALUES(?,?,?,?)", (token, user_id, csrf, exp)); c.commit()
        return self.redirect("/", {"Set-Cookie": f"sess={token}; HttpOnly; SameSite=Lax; Path=/; Max-Age={SESSION_DAYS*86400}"})

if __name__ == "__main__":
    db().close()
    print(f"Gerenciador Grupo Play em http://{HOST}:{PORT}  (Ctrl+C para parar)  "
          f"Mercado Pago: {'MOCK' if MP_MOCK else 'real'}  WhatsApp API: {'MOCK' if WHATSAPP_MOCK else 'real'}")
    ThreadingHTTPServer((HOST, PORT), H).serve_forever()
