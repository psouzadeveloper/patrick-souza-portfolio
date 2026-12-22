#!/usr/bin/env python3
"""Gerenciador Grupo Play — sistema local de clientes com lembrete WhatsApp.

Uso:  python3 app.py            (http://127.0.0.1:8770)
      PORT=9000 python3 app.py
Primeiro acesso: crie o usuário administrador (senha guardada com hash PBKDF2).
Dados em gerenciador.db (SQLite) ao lado deste arquivo. Sem dependências.
"""
import hashlib, hmac, html, json, os, re, secrets, smtplib, sqlite3, time, unicodedata, urllib.error, urllib.parse, urllib.request, uuid
from email.message import EmailMessage
from datetime import date, datetime, timedelta, timezone
try:
    from zoneinfo import ZoneInfo
except Exception:  # pragma: no cover
    ZoneInfo = None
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
WHATSAPP_AUTOMATION_TIMEZONE = os.environ.get("WHATSAPP_AUTOMATION_TIMEZONE", "America/Sao_Paulo").strip() or "America/Sao_Paulo"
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
    CREATE TABLE IF NOT EXISTS internal_resources(id INTEGER PRIMARY KEY, type TEXT, name TEXT,
      reference TEXT DEFAULT '', status TEXT DEFAULT 'ativo', value REAL DEFAULT 0,
      notes TEXT DEFAULT '', created TEXT, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS automation_settings(id INTEGER PRIMARY KEY CHECK(id=1),
      enabled INT DEFAULT 1, welcome_enabled INT DEFAULT 1, welcome_message TEXT DEFAULT '',
      fallback_enabled INT DEFAULT 1, fallback_message TEXT DEFAULT '',
      outside_enabled INT DEFAULT 1, outside_message TEXT DEFAULT '',
      business_start TEXT DEFAULT '08:00', business_end TEXT DEFAULT '18:00',
      business_days TEXT DEFAULT '0,1,2,3,4', cooldown_minutes INT DEFAULT 5,
      max_replies_per_day INT DEFAULT 20, updated_at TEXT DEFAULT '');
    CREATE TABLE IF NOT EXISTS automation_rules(id INTEGER PRIMARY KEY, name TEXT,
      keywords TEXT DEFAULT '', match_type TEXT DEFAULT 'contains', response TEXT DEFAULT '',
      flow_step TEXT DEFAULT '', next_step TEXT DEFAULT '', priority INT DEFAULT 0,
      active INT DEFAULT 1, created TEXT, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS automation_contacts(phone TEXT PRIMARY KEY, client_id INT,
      opt_out INT DEFAULT 0, current_step TEXT DEFAULT '', last_inbound_at TEXT DEFAULT '',
      last_reply_at TEXT DEFAULT '', last_rule_id INT, created TEXT, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS automation_events(id INTEGER PRIMARY KEY, phone TEXT,
      client_id INT, inbound_wamid TEXT UNIQUE, inbound_text TEXT DEFAULT '',
      action TEXT DEFAULT '', rule_id INT, response_text TEXT DEFAULT '',
      outbound_wamid TEXT DEFAULT '', status TEXT DEFAULT 'received', error TEXT DEFAULT '',
      created TEXT, updated_at TEXT);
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
    if not c.execute("SELECT 1 FROM automation_settings WHERE id=1").fetchone():
        now = datetime.now().isoformat()
        c.execute("""INSERT INTO automation_settings(id,enabled,welcome_enabled,welcome_message,
            fallback_enabled,fallback_message,outside_enabled,outside_message,business_start,
            business_end,business_days,cooldown_minutes,max_replies_per_day,updated_at)
            VALUES(1,1,1,?,1,?,1,?,'08:00','18:00','0,1,2,3,4',5,20,?)""",
            ("Olá, {nome}! 👋 Bem-vindo(a) ao Grupo Play. Como posso ajudar?\n\n1️⃣ Planos e valores\n2️⃣ Renovar / Pix\n3️⃣ Suporte\n\nResponda com o número ou uma palavra-chave. Para não receber mensagens, responda PARAR.",
             "Não entendi ainda, {nome}. Responda *menu* para ver as opções: 1) Planos 2) Renovar/Pix 3) Suporte. Se preferir, aguarde que uma pessoa continua por aqui.",
             "Olá, {nome}! Agora estamos fora do horário de atendimento. Deixe sua mensagem que respondemos no próximo horário comercial. Para ver opções automáticas no horário, responda *menu*.", now))
        c.executemany("""INSERT INTO automation_rules
            (name,keywords,match_type,response,flow_step,next_step,priority,active,created,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?)""", [
            ("Menu inicial", "oi,olá,ola,menu,início,inicio,bom dia,boa tarde,boa noite", "contains",
             "Olá, {nome}! 👋 Como posso ajudar?\n\n1️⃣ Planos e valores\n2️⃣ Renovar / Pix\n3️⃣ Suporte\n\nResponda com o número ou uma palavra-chave.", "", "menu", 50, 1, now, now),
            ("Planos e valores", "1,planos,plano,preço,preco,valor,valores", "contains",
             "Temos planos para você escolher sem complicação, {nome}. Me diga qual plano procura ou responda *renovar* para seguir com a renovação. Para voltar, responda *menu*.", "", "planos", 40, 1, now, now),
            ("Renovação e Pix", "2,renovar,renovação,renovacao,pix,pagamento,pagar", "contains",
             "Perfeito, {nome}! Para renovar, confirme seu nome/plano por aqui que seguimos com o Pix e a confirmação. Seu vencimento cadastrado é {vencimento}. Para voltar, responda *menu*.", "", "renovacao", 40, 1, now, now),
            ("Vencimento", "vencimento,vence,validade", "contains",
             "Olá, {nome}! Seu plano {plano} vence em {vencimento} ({dias}). Valor: R$ {valor}. Para renovar, responda *renovar*.", "", "menu", 35, 1, now, now),
            ("Suporte humano", "3,suporte,atendente,humano,ajuda,problema", "contains",
             "Certo, {nome}. Vou deixar você com o suporte humano por aqui. Descreva o problema com detalhes; o robô fica pausado nesta conversa até você responder *menu*.", "", "humano", 45, 1, now, now),
        ])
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

# ---------------- Automação WhatsApp (autoresponder oficial 1x1) ----------------
# Somente conversa individual iniciada pelo contato e recebida pelo webhook da
# Cloud API. Não lê grupos, não extrai contatos e não usa WhatsApp Web não oficial.
AUTOMATION_OPT_OUT = {"parar", "stop", "sair", "cancelar", "descadastrar", "remover"}
AUTOMATION_OPT_IN = {"voltar", "start", "ativar", "quero receber", "receber"}

def automation_timezone():
    if ZoneInfo:
        try: return ZoneInfo(WHATSAPP_AUTOMATION_TIMEZONE)
        except Exception: pass
    return timezone(timedelta(hours=-3))

def automation_now(value=None):
    tz = automation_timezone()
    if isinstance(value, datetime):
        return value.astimezone(tz) if value.tzinfo else value.replace(tzinfo=tz)
    if value not in (None, ""):
        try:
            ts = float(value)
            if ts > 10_000_000_000: ts /= 1000
            return datetime.fromtimestamp(ts, tz)
        except Exception:
            try:
                dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
                return dt.astimezone(tz) if dt.tzinfo else dt.replace(tzinfo=tz)
            except Exception: pass
    return datetime.now(tz)

def automation_normalize(text):
    text = unicodedata.normalize("NFKD", str(text or "").lower())
    text = "".join(ch for ch in text if not unicodedata.combining(ch))
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9 ]+", " ", text)).strip()

def automation_settings(c):
    row = c.execute("SELECT * FROM automation_settings WHERE id=1").fetchone()
    if row: return row
    # Bancos importados/antigos: db() normalmente semeia; isto é só uma proteção.
    now = datetime.now().isoformat()
    c.execute("INSERT OR IGNORE INTO automation_settings(id,updated_at) VALUES(1,?)", (now,))
    c.commit()
    return c.execute("SELECT * FROM automation_settings WHERE id=1").fetchone()

def automation_client_for_phone(c, phone):
    for cl in c.execute("SELECT * FROM clients WHERE active=1 ORDER BY id"):
        if wa_number(cl["whatsapp"]) == phone: return cl
    return None

def automation_render(body, cl):
    values = {"{nome}": "cliente", "{plano}": "-", "{valor}": "0,00",
              "{vencimento}": "-", "{dias}": "-"}
    if cl:
        d = days_left(cl["due"])
        values = {"{nome}": cl["name"] or "cliente", "{plano}": cl["plan"] or "-",
                  "{valor}": brl(cl["value"]), "{vencimento}": fmt_date(cl["due"]),
                  "{dias}": "vence hoje" if d == 0 else (f"venceu há {abs(d)} dia(s)" if d < 0 else f"faltam {d} dia(s)")}
    out = str(body or "")
    for key, value in values.items(): out = out.replace(key, str(value))
    return out[:4096]

def automation_business_open(settings, now):
    try: days = {int(x) for x in str(settings["business_days"] or "").split(",") if x.strip() != ""}
    except Exception: days = set(range(5))
    if now.weekday() not in days: return False
    def minutes(v, default):
        m = re.fullmatch(r"(\d{1,2}):(\d{2})", str(v or ""))
        return int(m.group(1)) * 60 + int(m.group(2)) if m else default
    start, end = minutes(settings["business_start"], 8 * 60), minutes(settings["business_end"], 18 * 60)
    current = now.hour * 60 + now.minute
    if start == end: return True
    if start < end: return start <= current < end
    return current >= start or current < end  # turno que atravessa a meia-noite

def automation_rule_matches(rule, normalized):
    keywords = [automation_normalize(x) for x in re.split(r"[,;\n]+", rule["keywords"] or "")]
    for keyword in [x for x in keywords if x]:
        if rule["match_type"] == "exact" and normalized == keyword: return True
        if rule["match_type"] == "starts" and (normalized == keyword or normalized.startswith(keyword + " ")): return True
        if rule["match_type"] not in ("exact", "starts") and re.search(r"(^| )" + re.escape(keyword) + r"( |$)", normalized):
            return True
    return False

def automation_find_rule(c, normalized, current_step):
    rules = c.execute("SELECT * FROM automation_rules WHERE active=1").fetchall()
    matches = []
    for rule in rules:
        step = (rule["flow_step"] or "").strip()
        if step and step != current_step: continue
        if automation_rule_matches(rule, normalized):
            matches.append((1 if step else 0, int(rule["priority"] or 0), -int(rule["id"]), rule))
    if not matches: return None
    return sorted(matches, key=lambda x: x[:3], reverse=True)[0][3]

def automation_extract_text(msg):
    if not isinstance(msg, dict): return ""
    if msg.get("type") == "text": return str((msg.get("text") or {}).get("body") or "")
    if msg.get("type") == "button": return str((msg.get("button") or {}).get("text") or "")
    interactive = msg.get("interactive") or {}
    for key in ("button_reply", "list_reply"):
        item = interactive.get(key) or {}
        if item.get("title") or item.get("id"): return str(item.get("title") or item.get("id"))
    return ""

def automation_process_inbound(c, phone, text, inbound_wamid="", now=None, dry_run=False):
    """Decide e (fora do dry-run) envia a resposta 1x1 pela Cloud API/mock."""
    phone = wa_number(str(phone or ""))
    text = str(text or "").strip()
    now = automation_now(now)
    stamp = now.isoformat()
    settings = automation_settings(c)
    cl = automation_client_for_phone(c, phone) if phone else None
    contact = c.execute("SELECT * FROM automation_contacts WHERE phone=?", (phone,)).fetchone() if phone else None
    first_contact = contact is None
    current_step = (contact["current_step"] if contact else "") or ""
    normalized = automation_normalize(text)
    result = {"phone": phone, "client_id": cl["id"] if cl else None, "action": "ignored",
              "rule_id": None, "response": "", "status": "ignored", "outbound_wamid": "",
              "next_step": current_step, "dry_run": bool(dry_run)}
    if len(phone) < 12 or not text:
        result["action"] = "invalid"
        return result
    if inbound_wamid and c.execute("SELECT 1 FROM automation_events WHERE inbound_wamid=?",
                                   (inbound_wamid,)).fetchone():
        result.update(action="duplicate", status="duplicate")
        return result

    def ensure_contact():
        nonlocal contact
        if dry_run: return
        if contact is None:
            c.execute("""INSERT INTO automation_contacts
                (phone,client_id,opt_out,current_step,last_inbound_at,created,updated_at)
                VALUES(?,?,0,'',?,?,?)""", (phone, cl["id"] if cl else None, stamp, stamp, stamp))
        else:
            c.execute("""UPDATE automation_contacts SET client_id=?,last_inbound_at=?,updated_at=?
                WHERE phone=?""", (cl["id"] if cl else contact["client_id"], stamp, stamp, phone))
        contact = c.execute("SELECT * FROM automation_contacts WHERE phone=?", (phone,)).fetchone()

    def log_event(action, status, response="", rule_id=None, outbound="", error=""):
        if dry_run: return None
        cur = c.execute("""INSERT INTO automation_events
            (phone,client_id,inbound_wamid,inbound_text,action,rule_id,response_text,
             outbound_wamid,status,error,created,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""",
            (phone, cl["id"] if cl else None, inbound_wamid or None, text[:1000], action,
             rule_id, response, outbound, status, error[:500], stamp, stamp))
        c.commit()
        return cur.lastrowid

    # Opt-out vale mesmo com automação desligada/fora do horário e não gera resposta.
    if normalized in AUTOMATION_OPT_OUT:
        if not dry_run:
            ensure_contact()
            c.execute("UPDATE automation_contacts SET opt_out=1,current_step='',updated_at=? WHERE phone=?",
                      (stamp, phone))
            if cl:
                c.execute("""UPDATE clients SET whatsapp_opt_out=1,whatsapp_opt_in=0,
                    whatsapp_opt_in_at='' WHERE id=?""", (cl["id"],))
            c.commit()
        result.update(action="opt_out", status="opt_out", next_step="")
        log_event("opt_out", "opt_out")
        return result

    opted_out = bool((contact and contact["opt_out"]) or (cl and cl["whatsapp_opt_out"]))
    if normalized in AUTOMATION_OPT_IN:
        if not dry_run:
            ensure_contact()
            c.execute("UPDATE automation_contacts SET opt_out=0,updated_at=? WHERE phone=?", (stamp, phone))
            if cl:
                c.execute("""UPDATE clients SET whatsapp_opt_out=0,whatsapp_opt_in=1,
                    whatsapp_opt_in_at=? WHERE id=?""", (stamp, cl["id"]))
            c.commit(); opted_out = False
        if not settings["enabled"]:
            result.update(action="opt_in", status="opt_in", next_step="menu")
            log_event("opt_in", "opt_in")
            return result
        action, response, next_step, rule_id = "opt_in", automation_render(
            "Pronto, {nome}! Você voltou a receber nossas mensagens. Responda *menu* para ver as opções.", cl), "menu", None
    elif opted_out:
        result.update(action="opted_out", status="opted_out")
        if not dry_run: ensure_contact(); log_event("opted_out", "opted_out")
        return result
    elif not settings["enabled"]:
        result.update(action="disabled", status="disabled")
        if not dry_run: ensure_contact(); log_event("disabled", "disabled")
        return result
    elif current_step == "humano" and normalized not in ("menu", "inicio"):
        result.update(action="human_pause", status="human_pause")
        if not dry_run: ensure_contact(); log_event("human_pause", "human_pause")
        return result
    elif settings["outside_enabled"] and not automation_business_open(settings, now):
        action, rule_id, next_step = "outside_hours", None, current_step
        response = automation_render(settings["outside_message"], cl)
    else:
        rule = automation_find_rule(c, normalized, current_step)
        if rule:
            action, rule_id = "rule", rule["id"]
            response = automation_render(rule["response"], cl)
            next_step = (rule["next_step"] or "").strip()
        elif first_contact and settings["welcome_enabled"]:
            action, rule_id, next_step = "welcome", None, "menu"
            response = automation_render(settings["welcome_message"], cl)
        elif settings["fallback_enabled"]:
            action, rule_id, next_step = "fallback", None, current_step or "menu"
            response = automation_render(settings["fallback_message"], cl)
        else:
            result.update(action="no_match", status="no_match")
            if not dry_run: ensure_contact(); log_event("no_match", "no_match")
            return result

    result.update(action=action, rule_id=rule_id, response=response, next_step=next_step)
    if not response:
        result["status"] = "empty_response"
        if not dry_run: ensure_contact(); log_event(action, "empty_response", "", rule_id)
        return result

    # Limites anti-spam/custo: teto diário por contato e cooldown da mesma ação/regra.
    day_start = now.replace(hour=0, minute=0, second=0, microsecond=0).isoformat()
    sent_today = c.execute("""SELECT COUNT(*) n FROM automation_events WHERE phone=?
        AND created>=? AND status IN ('accepted','sent','delivered','read')""",
        (phone, day_start)).fetchone()["n"]
    if int(settings["max_replies_per_day"] or 0) and sent_today >= int(settings["max_replies_per_day"]):
        result["status"] = "daily_limit"
        if not dry_run: ensure_contact(); log_event(action, "daily_limit", response, rule_id)
        return result
    cooldown = int(settings["cooldown_minutes"] or 0)
    if cooldown and action != "opt_in":
        since = (now - timedelta(minutes=cooldown)).isoformat()
        recent = c.execute("""SELECT 1 FROM automation_events WHERE phone=? AND action=?
            AND IFNULL(rule_id,0)=IFNULL(?,0) AND created>=?
            AND status IN ('accepted','sent','delivered','read')""",
            (phone, action, rule_id, since)).fetchone()
        if recent:
            result["status"] = "cooldown"
            if not dry_run: ensure_contact(); log_event(action, "cooldown", response, rule_id)
            return result
    if dry_run:
        result["status"] = "preview"
        return result

    ensure_contact()
    event_id = log_event(action, "pending", response, rule_id)
    payload = {"messaging_product": "whatsapp", "recipient_type": "individual",
               "to": phone, "type": "text",
               "text": {"body": response, "preview_url": False}}
    try:
        wamid = whatsapp_api_send(payload)
    except Exception as e:
        c.execute("UPDATE automation_events SET status='failed',error=?,updated_at=? WHERE id=?",
                  (str(e)[:500], stamp, event_id)); c.commit()
        result.update(status="failed", error=str(e))
        return result
    c.execute("""UPDATE automation_events SET outbound_wamid=?,status='accepted',updated_at=?
        WHERE id=?""", (wamid, stamp, event_id))
    c.execute("""UPDATE automation_contacts SET current_step=?,last_reply_at=?,last_rule_id=?,
        updated_at=? WHERE phone=?""", (next_step, stamp, rule_id, stamp, phone))
    c.commit()
    result.update(status="accepted", outbound_wamid=wamid)
    return result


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
    """Atualiza status e roda o autoresponder 1x1 nas mensagens recebidas."""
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
                cur3 = c.execute("""UPDATE automation_events SET status=?,error=?,updated_at=?
                    WHERE outbound_wamid=?""", (status, error, now, wamid))
                if cur.rowcount == 0 and cur2.rowcount == 0 and cur3.rowcount == 0:
                    c.execute("""INSERT OR IGNORE INTO whatsapp_messages
                        (client_id,wamid,to_number,template_name,language,status,error,created,updated_at)
                        VALUES(NULL,?,?, '', '',?,?,?,?)""",
                        (wamid, str(st.get("recipient_id", "")), status, error, now, now))
                updated += 1
            for msg in value.get("messages") or []:
                text = automation_extract_text(msg)
                if not text: continue
                automation_process_inbound(
                    c, msg.get("from", ""), text,
                    inbound_wamid=str(msg.get("id", "") or ""),
                    now=msg.get("timestamp"))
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

CSS = """*{box-sizing:border-box}body{margin:0;font-family:system-ui,Segoe UI,Roboto,sans-serif;background:#050505;color:#eef}
a{color:#d7dde6}header{background:#101114;padding:14px 20px;display:flex;gap:16px;align-items:center;flex-wrap:wrap}
header b{font-size:20px}.logo{color:#ff241f}nav a{margin-right:14px;text-decoration:none}
main{max-width:1100px;margin:22px auto;padding:0 16px}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:14px}
.card{background:#151619;border:1px solid #34383f;border-radius:14px;padding:16px}.card h2{margin:0;font-size:30px}
table{width:100%;border-collapse:collapse;background:#151619;border-radius:12px;overflow:hidden}
td,th{padding:10px;border-bottom:1px solid #34383f;text-align:left;font-size:14px}
input,select,textarea{width:100%;padding:10px;margin:5px 0 12px;border-radius:9px;border:1px solid #4a5058;background:#0b0c0e;color:#eef}
button,.btn{background:#e10600;color:#fff;border:0;padding:10px 16px;border-radius:9px;cursor:pointer;text-decoration:none;display:inline-block}
.btn.green{background:#16a34a}.btn.gray{background:#334155}.small{padding:6px 10px;font-size:13px}
.badge{padding:3px 9px;border-radius:99px;font-size:12px;font-weight:700}
.red{background:#7f1d1d}.orange{background:#9a3412}.yellow{background:#854d0e}.green{background:#14532d}
form.inline{display:inline}.qrbox{text-align:center}.qrbox svg{max-width:100%;height:auto}.statusdot{display:inline-block;width:11px;height:11px;border-radius:50%;background:#64748b;margin-right:7px}.statusdot.connected{background:#22c55e}.statusdot.awaiting_scan,.statusdot.awaiting_configuration{background:#eab308}.err{background:#7f1d1d;padding:10px;border-radius:9px}.ok{background:#14532d;padding:10px;border-radius:9px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px}label{font-size:13px;color:#cbd5e1}.wa-badge{padding:6px 12px;border-radius:99px;font-size:13px;font-weight:800;letter-spacing:.02em;white-space:nowrap}.wa-on{background:#14532d;color:#6ee7a0;border:1px solid #22c55e}.wa-off{background:#7f1d1d;color:#fecaca;border:1px solid #ef4444}nav a.marketing{color:#6ee7a0;font-weight:800}.auth{max-width:420px;margin:6vh auto;padding:34px 30px;border-radius:20px;background:linear-gradient(160deg,#1b1c1f,#0b0c0e);border:1px solid #4a5058;box-shadow:0 24px 60px rgba(0,0,0,.55)}.auth-logo{width:74px;height:74px;margin:0 auto 14px;border-radius:20px;display:flex;align-items:center;justify-content:center;font-size:34px;color:#fff;background:linear-gradient(135deg,#ff241f,#8f0000);box-shadow:0 10px 26px rgba(255,71,87,.4)}.auth-brand{text-align:center;font-size:24px;font-weight:800;letter-spacing:.01em}.auth-brand span{color:#ff241f}.auth-sub{text-align:center;color:#aeb6bf;margin:4px 0 20px;font-size:13px}.auth h1{text-align:center;font-size:20px;margin:0 0 16px}.auth input{padding:13px 14px;border-radius:11px;font-size:15px}.auth input:focus{outline:2px solid #ff241f;border-color:transparent}.auth button{width:100%;padding:13px;font-size:15px;font-weight:700;border-radius:11px;background:linear-gradient(135deg,#ff241f,#d61f3f)}.auth button:hover{filter:brightness(1.08)}.auth p{text-align:center}body{background:radial-gradient(900px 500px at 50% -10%,#26305e,#050505 60%)}.logo{display:inline-block;width:46px;height:41px;border-radius:9px;vertical-align:middle;background:#050505 url("data:image/png;base64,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") center/cover no-repeat;color:transparent;font-size:0}.auth-logo{width:min(300px,88%);height:207px;margin:0 auto 10px;border-radius:16px;background:#050505 url("data:image/png;base64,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") center/cover no-repeat;color:transparent;font-size:0;box-shadow:0 14px 34px rgba(0,0,0,.45)}.auth-brand{display:none}"""

def backup_data(c):
    return {"app": "gerenciador-grupo-play", "version": 2, "exported_at": datetime.now().isoformat(),
        "clients": [dict(r) for r in c.execute("SELECT * FROM clients")],
        "templates": [dict(r) for r in c.execute("SELECT * FROM templates")],
        "payments": [dict(r) for r in c.execute("SELECT * FROM payments")],
        "whatsapp_messages": [dict(r) for r in c.execute("SELECT * FROM whatsapp_messages")],
        "marketing_campaigns": [dict(r) for r in c.execute("SELECT * FROM marketing_campaigns")],
        "marketing_recipients": [dict(r) for r in c.execute("SELECT * FROM marketing_recipients")],
        "internal_resources": [dict(r) for r in c.execute("SELECT * FROM internal_resources")],
        "automation_settings": [dict(r) for r in c.execute("SELECT * FROM automation_settings")],
        "automation_rules": [dict(r) for r in c.execute("SELECT * FROM automation_rules")],
        "automation_contacts": [dict(r) for r in c.execute("SELECT * FROM automation_contacts")],
        "automation_events": [dict(r) for r in c.execute("SELECT * FROM automation_events")]}

def import_backup(c, data, replace=False):
    if not isinstance(data, dict) or data.get("app") != "gerenciador-grupo-play":
        raise ValueError("Arquivo não é backup do Gerenciador Grupo Play.")
    if replace:
        for tbl in ("payments","notifications","whatsapp_messages","marketing_recipients",
                    "marketing_campaigns","whatsapp_connection_sessions","internal_resources",
                    "automation_events","automation_contacts","automation_rules","automation_settings",
                    "clients","templates"):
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
    for r in data.get("internal_resources", []):
        if r.get("type") not in ("servidor","dns","recarga","suporte"): continue
        c.execute("INSERT OR REPLACE INTO internal_resources(id,type,name,reference,status,value,notes,created,updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
                  (r.get("id"), r.get("type"), r.get("name",""), r.get("reference",""),
                   r.get("status","ativo"), r.get("value",0), r.get("notes",""),
                   r.get("created",""), r.get("updated_at","")))
    for st in data.get("automation_settings", []):
        c.execute("""INSERT OR REPLACE INTO automation_settings
            (id,enabled,welcome_enabled,welcome_message,fallback_enabled,fallback_message,
             outside_enabled,outside_message,business_start,business_end,business_days,
             cooldown_minutes,max_replies_per_day,updated_at) VALUES(1,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (st.get("enabled",1), st.get("welcome_enabled",1), st.get("welcome_message",""),
             st.get("fallback_enabled",1), st.get("fallback_message",""),
             st.get("outside_enabled",1), st.get("outside_message",""),
             st.get("business_start","08:00"), st.get("business_end","18:00"),
             st.get("business_days","0,1,2,3,4"), st.get("cooldown_minutes",5),
             st.get("max_replies_per_day",20), st.get("updated_at","")))
    for rule in data.get("automation_rules", []):
        c.execute("""INSERT OR REPLACE INTO automation_rules
            (id,name,keywords,match_type,response,flow_step,next_step,priority,active,created,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
            (rule.get("id"), rule.get("name",""), rule.get("keywords",""),
             rule.get("match_type","contains"), rule.get("response",""),
             rule.get("flow_step",""), rule.get("next_step",""), rule.get("priority",0),
             rule.get("active",1), rule.get("created",""), rule.get("updated_at","")))
    for contact in data.get("automation_contacts", []):
        if not contact.get("phone"): continue
        c.execute("""INSERT OR REPLACE INTO automation_contacts
            (phone,client_id,opt_out,current_step,last_inbound_at,last_reply_at,last_rule_id,created,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?)""",
            (contact.get("phone"), contact.get("client_id"), contact.get("opt_out",0),
             contact.get("current_step",""), contact.get("last_inbound_at",""),
             contact.get("last_reply_at",""), contact.get("last_rule_id"),
             contact.get("created",""), contact.get("updated_at","")))
    for ev in data.get("automation_events", []):
        c.execute("""INSERT OR IGNORE INTO automation_events
            (id,phone,client_id,inbound_wamid,inbound_text,action,rule_id,response_text,
             outbound_wamid,status,error,created,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (ev.get("id"), ev.get("phone",""), ev.get("client_id"), ev.get("inbound_wamid"),
             ev.get("inbound_text",""), ev.get("action",""), ev.get("rule_id"),
             ev.get("response_text",""), ev.get("outbound_wamid",""),
             ev.get("status","received"), ev.get("error",""), ev.get("created",""),
             ev.get("updated_at","")))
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
        <a href="/cliente/novo">+ Novo cliente</a><a href="/planos">Planos</a><a href="/relatorios">Relatórios</a><a href="/historico">Histórico</a><a href="/suporte">Suporte</a><a href="/recursos">Recursos internos</a><a href="/configuracoes">Configurações</a><a href="/mensagens">Mensagens</a><a href="/whatsapp">WhatsApp API</a><a href="/automacao">🤖 Automação WhatsApp</a><a class="marketing" href="/marketing">🚀 Marketing</a><a href="/conta">Conta</a><a href="/backup">Backup</a><a href="/informacoes">ℹ️ Informações</a>
        <a href="/sair">Sair</a></nav>"""
    return f"""<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>{esc(title)} — Gestor Play</title><link rel="icon" href="data:image/png;base64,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">
<style>{CSS}
/* Gestor Play - layout original inspirado em painel de revendas */
body{{background:#050505}}
.auth{{max-width:380px;margin:9vh auto;padding:28px 26px 24px;border-radius:14px;background:#151619;border:1px solid #34383f;box-shadow:0 18px 50px rgba(0,0,0,.5)}}
.auth-logo{{width:min(320px,100%);height:150px;margin:0 auto 18px;border-radius:10px}}
.auth-sub{{display:none}}.auth h1{{font-size:17px;font-weight:700;margin:0 0 14px;color:#f2f4f7}}
.auth label{{font-size:12px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:#aeb6bf}}
.auth input{{background:#08090a;border:1px solid #3a3f46;border-radius:8px;padding:12px}}
.auth input:focus{{outline:none;border-color:#ff241f;box-shadow:0 0 0 3px rgba(255,71,87,.18)}}
.auth button{{border-radius:8px;padding:12px;background:#e10600}}
header{{background:#101114;border-bottom:1px solid #34383f}}
.card{{background:#151619;border-color:#34383f;border-radius:12px}}
.panelnav a,nav a{{border-radius:8px}}

/* Layout interno Gestor Play: header de acoes, status, atalhos, busca/catalogos, suporte */
header{{position:sticky;top:0;z-index:40;gap:12px}}
.header-actions{{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-left:auto}}
.header-actions .btn,.header-actions button{{padding:8px 12px;font-size:13px;border-radius:8px}}
.header-user{{color:var(--gp-silver);font-size:13px;font-weight:700}}
.status-card{{background:linear-gradient(135deg,#1c1d20,#0b0c0e 65%);border:1px solid #3a3f46;border-left:5px solid var(--gp-red);border-radius:14px;padding:18px;margin:14px 0;box-shadow:0 16px 38px rgba(0,0,0,.5)}}
.status-card h2{{margin:2px 0 6px;font-size:22px}}.status-grid{{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-top:14px}}
.status-grid div{{background:#08090a;border:1px solid #34383f;border-radius:10px;padding:12px}}.status-grid b{{display:block;font-size:22px;color:#fff}}.status-grid span{{color:var(--gp-muted);font-size:12px;text-transform:uppercase;letter-spacing:.04em}}
.shortcuts{{display:grid;grid-template-columns:repeat(2,1fr);gap:12px;margin:14px 0}}
.shortcut{{display:flex;gap:12px;align-items:center;background:linear-gradient(160deg,#1a1b1e,var(--gp-panel));border:1px solid #34383f;border-radius:12px;padding:16px;text-decoration:none;color:#f2f4f7;box-shadow:0 10px 26px rgba(0,0,0,.4)}}
.shortcut:hover{{border-color:var(--gp-red-bright)}}.shortcut .ico{{font-size:26px}}.shortcut b{{display:block}}.shortcut small{{color:var(--gp-muted)}}
.searchbar{{display:flex;gap:8px;flex-wrap:wrap;align-items:center}}.searchbar input{{flex:1;min-width:220px;margin:0}}
.catalog{{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}}.catalog button,.catalog a{{background:#08090a;border:1px solid #4a5058;color:var(--gp-silver);box-shadow:none;padding:8px 12px;border-radius:99px;font-size:13px;text-decoration:none;font-weight:700}}
.catalog button.active{{border-color:var(--gp-red-bright);color:#fff;background:linear-gradient(180deg,var(--gp-red-bright),var(--gp-red-dark))}}
.support-float{{position:fixed;right:18px;bottom:18px;z-index:50;background:linear-gradient(180deg,var(--gp-red-bright),var(--gp-red-dark));color:#fff!important;border:1px solid rgba(255,255,255,.25);border-radius:99px;padding:13px 18px;font-weight:800;text-decoration:none;box-shadow:0 14px 34px rgba(225,6,0,.4)}}
@media(max-width:700px){{.status-grid{{grid-template-columns:repeat(2,1fr)}}.shortcuts{{grid-template-columns:repeat(2,1fr)}}.shortcut{{padding:13px}}.header-actions .hide-sm{{display:none}}main{{padding:14px 12px 84px}}}}

/* Organização em coluna Gestor Play */
main{{max-width:760px;margin:0 auto}}header{{padding-left:max(16px,calc((100vw - 760px)/2));padding-right:max(16px,calc((100vw - 760px)/2))}}
.icon-actions{{display:flex;gap:8px;margin-left:auto}}.icon-btn{{position:relative;width:42px;height:42px;display:grid;place-items:center;background:#1a1b1e;border:1px solid #3a3f46;border-radius:12px;color:#fff;text-decoration:none;font-size:19px;padding:0;box-shadow:none}}
.identity-row{{display:flex;gap:10px;align-items:center;margin:16px 0 10px}}.admin-pill{{border-radius:99px;background:#22242a;border:1px solid #4a5058;color:#fff;padding:9px 16px;text-decoration:none;font-weight:800}}.logout-pill{{margin-left:auto;border-radius:99px;background:#5c1016;border:1px solid #e10600;color:#fecaca;padding:9px 16px;text-decoration:none;font-weight:900}}
.user-block{{display:flex;gap:12px;align-items:center;margin:8px 0 16px}}.avatar{{width:46px;height:46px;border-radius:14px;display:grid;place-items:center;background:linear-gradient(145deg,#e10600,#7a0000);font-size:22px}}.user-block b{{display:block;font-size:17px}}.user-block small{{color:var(--gp-muted)}}
.info-backdrop{{position:fixed;inset:0;background:rgba(0,0,0,.72);z-index:90;display:flex;align-items:flex-end;justify-content:center}}.info-sheet{{width:min(760px,100%);max-height:82vh;overflow:auto;background:#17181b;border:1px solid #3a3f46;border-radius:24px 24px 0 0;padding:22px}}.info-sheet header{{position:static;padding:0;background:none;border:0}}.info-sheet h2{{margin:0}}.info-close{{width:40px;height:40px;border-radius:12px;background:#26292e;box-shadow:none;font-size:20px}}.info-body{{color:#d7dde6;line-height:1.55}}.info-support{{display:block;text-align:center;margin-top:18px}}
.status-card{{border-radius:20px}}.status-top{{display:flex;justify-content:space-between;gap:12px;align-items:flex-start}}.active-seal{{background:#123d27;color:#6ee7a0;border:1px solid #22c55e;border-radius:99px;padding:6px 12px;font-weight:900;font-size:12px}}.status-cta{{display:block;text-align:center;margin-top:16px;padding:15px;border-radius:14px;background:linear-gradient(90deg,#7a0000,#e10600,#ff241f);color:#fff;text-decoration:none;font-weight:900}}
.shortcut{{border-radius:18px;position:relative}}.shortcut.wide{{grid-column:1/-1}}.shortcut .ico{{width:48px;height:48px;flex:0 0 48px;display:grid;place-items:center;border-radius:14px;background:#26292e}}.shortcut:after{{content:"›";margin-left:auto;color:#aeb6bf;font-size:24px}}
.section-title{{font-size:21px;margin:26px 0 12px}}.catalog-search{{width:100%;margin:0 0 12px;padding:14px;border-radius:14px}}.catalog-grid{{display:grid;grid-template-columns:repeat(2,1fr);gap:12px}}.catalog-card{{display:flex;gap:12px;align-items:center;background:#151619;border:1px solid #34383f;border-radius:18px;padding:15px;color:#fff;text-decoration:none}}.catalog-card .mono{{width:46px;height:46px;flex:0 0 46px;display:grid;place-items:center;border-radius:14px;background:#26292e;font-weight:900}}.catalog-card b{{display:block}}.catalog-card small{{color:var(--gp-muted)}}.catalog-card .seal{{margin-left:auto;font-size:11px;font-weight:900;border-radius:99px;padding:5px 8px;background:#123d27;color:#6ee7a0}}.catalog-card .seal.bad{{background:#5c1016;color:#fecaca}}.catalog-card .seal.warn{{background:#4a3503;color:#fde68a}}
.support-float{{width:58px;height:58px;padding:0;display:grid;place-items:center;border-radius:50%;font-size:25px}}
body.light{{background:#eef0f3;color:#111}}body.light .card,body.light .shortcut,body.light .catalog-card{{background:#fff;color:#111}}body.light header{{background:#fff}}
@media(max-width:560px){{.catalog-grid{{grid-template-columns:repeat(2,1fr)}}.shortcut{{padding:13px 11px;gap:9px}}.shortcut .ico{{width:42px;height:42px;flex-basis:42px}}.catalog-card{{padding:12px 10px;gap:9px}}.catalog-card .seal{{display:none}}}}

/* Abas de páginas */
header nav{{display:flex;gap:8px;overflow-x:auto;flex-basis:100%;padding:4px 0 8px;scrollbar-width:none}}header nav::-webkit-scrollbar{{display:none}}
header nav a{{flex:0 0 auto;padding:8px 13px;border-radius:99px;background:#151619;border:1px solid #34383f;color:#d7dde6;text-decoration:none;font-weight:800;font-size:13px}}
header nav a:hover{{border-color:#ff241f;color:#fff}}

</style></head><body><header><b><span class="logo" role="img" aria-label="Logo Gestor Play"></span> Gestor Play</b>{whatsapp_badge(user)}{('<span class="icon-actions"><a class="icon-btn" href="/suporte" title="Chamados">🎧</a><a class="icon-btn" href="/marketing" title="Comunidade e marketing">📣</a><button class="icon-btn" title="Alternar tema" onclick="document.body.classList.toggle(\'light\')">◐</button><a class="icon-btn" href="/configuracoes" title="Configurações">⚙️</a></span>') if user else ""}{nav}</header>
<main>{body}</main>{'<a class="support-float" href="/suporte" aria-label="Suporte">💬</a>' if user else ""}</body></html>"""

def automation_page(c, sess, q):
    settings = automation_settings(c)
    rules = c.execute("SELECT * FROM automation_rules ORDER BY priority DESC,id").fetchall()
    events = c.execute("SELECT * FROM automation_events ORDER BY id DESC LIMIT 50").fetchall()
    contacts = c.execute("SELECT COUNT(*) n FROM automation_contacts").fetchone()["n"]
    optouts = c.execute("SELECT COUNT(*) n FROM automation_contacts WHERE opt_out=1").fetchone()["n"]
    aviso = ""
    if q.get("ok"): aviso = f"<p class=ok>{esc(q.get('ok'))}</p>"
    elif q.get("e"): aviso = f"<p class=err>{esc(q.get('e'))}</p>"
    if q.get("preview"):
        aviso += f"<div class=card><h3>Prévia do teste</h3><p><b>Ação:</b> {esc(q.get('action',''))} • <b>Status:</b> {esc(q.get('status',''))}</p><p>{esc(q.get('preview')).replace(chr(10),'<br>')}</p></div>"
    days = {x.strip() for x in str(settings["business_days"] or "").split(",")}
    day_names = ["Seg", "Ter", "Qua", "Qui", "Sex", "Sáb", "Dom"]
    day_inputs = "".join(
        f'<label style="display:inline-block;margin-right:10px"><input type=checkbox name=day_{i} value=1 style="width:auto" {"checked" if str(i) in days else ""}> {name}</label>'
        for i, name in enumerate(day_names))
    def checked(v): return "checked" if v else ""
    rule_blocks = ""
    for rule in rules:
        rule_blocks += f"""<div class=card><h3>{'🟢' if rule['active'] else '⚪'} {esc(rule['name'])}</h3>
        <form method=post action=/automacao/regras/{rule['id']}>
        <input type=hidden name=csrf value={sess['csrf']}>
        <label>Nome da regra</label><input name=name required value="{esc(rule['name'])}">
        <label>Palavras-chave (separadas por vírgula)</label><input name=keywords required value="{esc(rule['keywords'])}">
        <label>Tipo de correspondência</label><select name=match_type>
        {''.join(f'<option value={v} {"selected" if rule["match_type"]==v else ""}>{t}</option>' for v,t in [('contains','Contém a palavra/frase'),('exact','Mensagem exata'),('starts','Começa com')])}</select>
        <label>Resposta automática</label><textarea name=response rows=4 required>{esc(rule['response'])}</textarea>
        <label>Etapa em que vale (vazio = qualquer etapa)</label><input name=flow_step value="{esc(rule['flow_step'])}" placeholder="Ex.: menu">
        <label>Próxima etapa do fluxo</label><input name=next_step value="{esc(rule['next_step'])}" placeholder="Ex.: planos, renovacao, humano">
        <label>Prioridade (maior vence)</label><input name=priority type=number value="{esc(rule['priority'])}">
        <label><input type=checkbox name=active value=1 style="width:auto" {checked(rule['active'])}> Regra ativa</label><br>
        <button name=action value=salvar>Salvar regra</button>
        <button class="btn gray" name=action value=excluir onclick="return confirm('Excluir esta regra?')">Excluir</button>
        </form></div>"""
    if not rule_blocks: rule_blocks = "<div class=card>Nenhuma regra cadastrada.</div>"
    event_rows = "".join(
        f"<tr><td>{esc((ev['created'] or '')[:16].replace('T',' '))}</td><td>{esc(ev['phone'])}</td>"
        f"<td>{esc(ev['inbound_text'])}</td><td>{esc(ev['action'])}</td>"
        f"<td><span class=\"badge {'green' if ev['status'] in ('accepted','sent','delivered','read') else 'red' if ev['status']=='failed' else 'yellow'}\">{esc(ev['status'])}</span>"
        f"{('<br><small>'+esc(ev['error'])+'</small>') if ev['error'] else ''}</td>"
        f"<td>{esc(ev['response_text'])}</td></tr>" for ev in events) or \
        "<tr><td colspan=6>Nenhuma conversa automática ainda.</td></tr>"
    base = PUBLIC_BASE_URL or "https://SEU-DOMINIO"
    return page("Automação WhatsApp", f"""<h1>🤖 Automação WhatsApp</h1><p>{whatsapp_badge(sess)}</p>{aviso}
    <div class=cards>
    <div class=card><h2>{'ON' if settings['enabled'] else 'OFF'}</h2>autoresponder 1x1</div>
    <div class=card><h2>{len(rules)}</h2>regras de palavra-chave</div>
    <div class=card><h2>{contacts}</h2>contatos no fluxo</div>
    <div class=card><h2>{optouts}</h2>opt-outs (PARAR)</div>
    <div class=card><h2>{'MOCK' if WHATSAPP_MOCK else 'API'}</h2>{'teste, nada sai' if WHATSAPP_MOCK else 'Cloud API oficial'}</div></div>
    <div class=card><h2>Como funciona</h2>
    <p>Quem mandar mensagem para o número oficial conectado recebe resposta automática <b>individual (1x1)</b> pela WhatsApp Business Cloud API, dentro da janela de atendimento aberta pela própria pessoa. O fluxo usa boas-vindas, palavras-chave, etapas, horário comercial, fallback, cooldown, teto diário e <b>PARAR/VOLTAR</b>.</p>
    <p><small>Webhook na Meta: <code>{esc(base)}/webhook/whatsapp</code>, campo <b>messages</b>. Não lê grupos, não extrai números e não usa biblioteca não oficial. Variáveis: <code>{{nome}} {{plano}} {{valor}} {{vencimento}} {{dias}}</code>.</small></p></div>
    <div class=card><h2>Configuração geral e horário</h2>
    <form method=post action=/automacao/config><input type=hidden name=csrf value={sess['csrf']}>
    <label><input type=checkbox name=enabled value=1 style="width:auto" {checked(settings['enabled'])}> <b>Autoresponder ligado</b></label><br>
    <label><input type=checkbox name=welcome_enabled value=1 style="width:auto" {checked(settings['welcome_enabled'])}> Boas-vindas no primeiro contato</label>
    <label>Mensagem de boas-vindas</label><textarea name=welcome_message rows=5>{esc(settings['welcome_message'])}</textarea>
    <label><input type=checkbox name=fallback_enabled value=1 style="width:auto" {checked(settings['fallback_enabled'])}> Resposta quando não entender (fallback)</label>
    <label>Mensagem de fallback</label><textarea name=fallback_message rows=4>{esc(settings['fallback_message'])}</textarea>
    <label>Horário comercial ({esc(WHATSAPP_AUTOMATION_TIMEZONE)})</label><div>{day_inputs}</div>
    <label>Início</label><input type=time name=business_start value="{esc(settings['business_start'])}">
    <label>Fim</label><input type=time name=business_end value="{esc(settings['business_end'])}">
    <label><input type=checkbox name=outside_enabled value=1 style="width:auto" {checked(settings['outside_enabled'])}> Responder fora do horário</label>
    <label>Mensagem fora do horário</label><textarea name=outside_message rows=4>{esc(settings['outside_message'])}</textarea>
    <label>Cooldown da mesma resposta (minutos)</label><input name=cooldown_minutes type=number min=0 max=1440 value="{esc(settings['cooldown_minutes'])}">
    <label>Máx. respostas por contato/dia</label><input name=max_replies_per_day type=number min=1 max=100 value="{esc(settings['max_replies_per_day'])}">
    <button>Salvar automação</button></form></div>
    <div class=card><h2>🧪 Testar fluxo {'(MOCK)' if WHATSAPP_MOCK else '(prévia, sem enviar)'}</h2>
    <form method=post action=/automacao/testar><input type=hidden name=csrf value={sess['csrf']}>
    <label>Número de teste (DDD + número)</label><input name=phone required placeholder="35 99999-9999">
    <label>Mensagem recebida</label><input name=message required placeholder="Ex.: oi, planos, renovar, PARAR">
    <label>Data/hora simulada (opcional)</label><input type=datetime-local name=when>
    <button class="btn green">Simular mensagem recebida</button></form>
    <p><small>{'Em MOCK, a resposta é registrada na caixa de saída de teste e no histórico abaixo; nada vai para o WhatsApp real.' if WHATSAPP_MOCK else 'Com a API real conectada, este teste só mostra a prévia e não envia mensagem.'}</small></p></div>
    <div class=card><h2>Nova regra de palavra-chave</h2>
    <form method=post action=/automacao/regras/nova><input type=hidden name=csrf value={sess['csrf']}>
    <label>Nome da regra</label><input name=name required placeholder="Ex.: Promoções">
    <label>Palavras-chave (separadas por vírgula)</label><input name=keywords required placeholder="promoção, oferta, desconto">
    <label>Tipo de correspondência</label><select name=match_type><option value=contains>Contém a palavra/frase</option><option value=exact>Mensagem exata</option><option value=starts>Começa com</option></select>
    <label>Resposta automática</label><textarea name=response rows=4 required placeholder="Olá, {{nome}}! ..."></textarea>
    <label>Etapa em que vale (vazio = qualquer etapa)</label><input name=flow_step placeholder="Ex.: menu">
    <label>Próxima etapa do fluxo</label><input name=next_step placeholder="Ex.: menu">
    <label>Prioridade (maior vence)</label><input name=priority type=number value=10>
    <button>Criar regra</button></form></div>
    <h2>Regras do fluxo</h2><div class=grid>{rule_blocks}</div>
    <h2>Histórico da automação</h2>
    <table><tr><th>Quando</th><th>Número</th><th>Recebido</th><th>Ação</th><th>Status</th><th>Resposta</th></tr>{event_rows}</table>""", sess)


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
            client_cards = "".join(f'<a class="catalog-card" href="/clientes?q={esc(x["name"])}"><span class="mono">{esc((x["name"] or "?")[:2].upper())}</span><span><b>{esc(x["name"])}</b><small>{esc(x["plan"] or "")} • vence {esc(x["due"] or "")}</small></span><span class="seal {"bad" if days_left(x["due"]) < 0 else "warn" if days_left(x["due"]) <= 7 else ""}">{"VENCIDO" if days_left(x["due"]) < 0 else "VENCENDO" if days_left(x["due"]) <= 7 else "EM DIA"}</span></a>' for x in clients) or '<p class="muted">Nenhum cliente cadastrado.</p>'
            plan_groups = {}
            for x in clients:
                k = x["plan"] or "Sem plano"; plan_groups.setdefault(k, [0, 0.0]); plan_groups[k][0] += 1; plan_groups[k][1] += x["value"] or 0
            plan_cards = "".join(f'<a class="catalog-card" href="/planos"><span class="mono">📦</span><span><b>{esc(k)}</b><small>{v[0]} cliente(s) • R$ {brl(v[1])}/mês</small></span><span class="seal">ATIVO</span></a>' for k, v in plan_groups.items()) or '<p class="muted">Nenhum plano em uso.</p>'
            info_modal = """<div class="info-backdrop" id="infoModal" role="dialog" aria-modal="true"><section class="info-sheet"><header><h2>Informativo</h2><button class="info-close" aria-label="Fechar" onclick="closeInfo()">×</button></header><div class="info-body"><p>Bem-vindo ao <b>Gestor Play</b>.</p><p>Acompanhe clientes e vencimentos, conecte o WhatsApp, envie lembretes e campanhas autorizadas, gere cobranças e mantenha backup.</p><p>Confira vencidos e próximos vencimentos no card de status.</p></div><a class="btn green info-support" href="/suporte">Falar com o suporte</a></section></div><script>if(sessionStorage.getItem('ggp_info_seen'))document.getElementById('infoModal').remove();function closeInfo(){sessionStorage.setItem('ggp_info_seen','1');document.getElementById('infoModal')?.remove()}</script>"""
            return self.send_html(page("Dashboard", f"""{info_modal}<div class="identity-row"><a class="admin-pill" href="/configuracoes">🛡️ Área administrativa</a><a class="logout-pill" href="/sair">Sair</a></div><div class="user-block"><span class="avatar">👤</span><span><b>{esc(sess['username'])}</b><small>Gestor Play • painel de clientes</small></span></div><section class="status-card">{whatsapp_badge(sess)}<div class="status-top"><span><h2>Gestor Play</h2><p class="muted">Clientes, vencimentos, cobranças e campanhas em um só painel.</p></span><span class="active-seal">● ATIVO</span></div><div class="status-grid"><div><b>{len(clients)}</b><span>Clientes</span></div><div><b>{len(vencidos)}</b><span>Vencidos</span></div><div><b>{len(semana)}</b><span>Vencem em 7 dias</span></div><div><b>R$ {brl(receita)}</b><span>Valor mensal</span></div></div><a class="status-cta" href="/clientes">Gerenciar vencimentos e renovações</a></section>
            <nav class="shortcuts" aria-label="Atalhos"><a class="shortcut wide" href="/clientes"><span class="ico">👥</span><span><b>Clientes</b><small>Buscar e gerenciar</small></span></a><a class="shortcut" href="/cliente/novo"><span class="ico">➕</span><span><b>Novo cliente</b><small>Cadastrar rápido</small></span></a><a class="shortcut" href="/marketing"><span class="ico">🚀</span><span><b>Marketing</b><small>Imagem/vídeo + texto</small></span></a><a class="shortcut" href="/mensagens"><span class="ico">💬</span><span><b>Mensagens</b><small>Modelos de lembrete</small></span></a><a class="shortcut" href="/whatsapp"><span class="ico">📷</span><span><b>WhatsApp</b><small>Conectar e notificar</small></span></a><a class="shortcut" href="/automacao"><span class="ico">🤖</span><span><b>Automação WhatsApp</b><small>Autoresponder e fluxo</small></span></a><a class="shortcut" href="/backup"><span class="ico">💾</span><span><b>Backup</b><small>Telegram e arquivo</small></span></a><a class="shortcut" href="/recursos?tipo=servidor"><span class="ico">🖥️</span><span><b>Servidores</b><small>Cadastro interno</small></span></a><a class="shortcut" href="/recursos?tipo=dns"><span class="ico">🌐</span><span><b>DNS</b><small>Cadastro interno</small></span></a><a class="shortcut" href="/recursos?tipo=recarga"><span class="ico">🔋</span><span><b>Recargas</b><small>Controle interno</small></span></a><a class="shortcut" href="/recursos?tipo=suporte"><span class="ico">🎧</span><span><b>Suporte interno</b><small>Contatos e registros</small></span></a><a class="shortcut" href="/conta"><span class="ico">👤</span><span><b>Conta</b><small>E-mail de recuperação</small></span></a><a class="shortcut" href="/informacoes"><span class="ico">ℹ️</span><span><b>Informações</b><small>Passo a passo</small></span></a></nav>
            {notif_html}
            <form method=post action=/whatsapp/notificar-vencendo style="margin:16px 0">
            <input type=hidden name=csrf value={sess['csrf']}>
            <button class="btn green">📲 Notificar vencendo/vencidos via WhatsApp API{' (MOCK)' if WHATSAPP_MOCK else ''}</button>
            <small> Template aprovado; quem já foi avisado deste vencimento é pulado.</small></form>
            <h2>Precisam de atenção</h2>
            <table><tr><th>Cliente</th><th>Plano</th><th>Valor</th><th>Vencimento</th><th>Status</th><th>WhatsApp</th><th></th></tr>{rows}</table>""", sess))
        if path in ("/planos", "/relatorios", "/historico", "/suporte", "/configuracoes"):
            clients = c.execute("SELECT * FROM clients WHERE active=1 ORDER BY due").fetchall()
            if path == "/planos":
                planos = {}
                for x in clients:
                    k = x["plan"] or "Sem plano"; planos.setdefault(k, [0, 0.0]); planos[k][0] += 1; planos[k][1] += x["value"] or 0
                items = "".join(f'<a class="shortcut" href="/clientes?q={esc(k)}"><span class="ico">📦</span><span><b>{esc(k)}</b><small>{v[0]} cliente(s) • R$ {brl(v[1])}/mês</small></span></a>' for k, v in planos.items()) or '<p class="muted">Nenhum plano em uso. Cadastre um cliente com o nome do plano.</p>'
                body = f'<h1>📦 Catálogo de planos</h1><div class="shortcuts">{items}</div><p><a class="btn" href="/cliente/novo">+ Novo cliente</a></p>'
                return self.send_html(page("Planos", body, sess))
            if path == "/relatorios":
                venc = [x for x in clients if days_left(x["due"]) < 0]; soon = [x for x in clients if 0 <= days_left(x["due"]) <= 7]
                receita = sum(x["value"] or 0 for x in clients)
                body = f'<h1>📊 Relatórios</h1><section class="status-card"><div class="status-grid"><div><b>{len(clients)}</b><span>Clientes ativos</span></div><div><b>R$ {brl(receita)}</b><span>Receita mensal prevista</span></div><div><b>{len(venc)}</b><span>Vencidos</span></div><div><b>{len(soon)}</b><span>Vencem em 7 dias</span></div></div></section><div class="catalog"><a href="/clientes?f=vencidos">Ver vencidos</a><a href="/clientes?f=vencendo">Ver vencendo</a><a href="/marketing">Campanhas</a></div>'
                return self.send_html(page("Relatórios", body, sess))
            if path == "/historico":
                pays = c.execute("SELECT p.*,cl.name FROM payments p LEFT JOIN clients cl ON cl.id=p.client_id ORDER BY p.id DESC LIMIT 50").fetchall()
                rows = "".join(f"<tr><td>{esc(x['name'] or '-')}</td><td>R$ {brl(x['amount'] or 0)}</td><td>{esc(x['status'])}</td><td>{'sim' if x['renewed'] else 'não'}</td><td>{esc((x['created'] or '')[:16].replace('T',' '))}</td></tr>" for x in pays) or '<tr><td colspan=5>Nenhum pagamento registrado.</td></tr>'
                body = f'<h1>🧾 Histórico de pagamentos e renovações</h1><table><tr><th>Cliente</th><th>Valor</th><th>Status</th><th>Renovou</th><th>Data</th></tr>{rows}</table>'
                return self.send_html(page("Histórico", body, sess))
            if path == "/suporte":
                body = '<h1>🎧 Suporte</h1><div class="card"><p>Central de ajuda do Gestor Play: veja o passo a passo em <a href="/informacoes">Informações</a>, conecte o WhatsApp em <a href="/whatsapp">WhatsApp API</a> e confira vencimentos em <a href="/clientes?f=vencendo">Clientes vencendo</a>.</p></div>'
                return self.send_html(page("Suporte", body, sess))
            body = f'<h1>⚙️ Configurações</h1><div class="shortcuts"><a class="shortcut" href="/conta"><span class="ico">👤</span><span><b>Conta</b><small>E-mail de recuperação</small></span></a><a class="shortcut" href="/whatsapp"><span class="ico">📷</span><span><b>WhatsApp</b><small>Conexão e templates</small></span></a><a class="shortcut" href="/mensagens"><span class="ico">💬</span><span><b>Mensagens</b><small>Modelos de lembrete</small></span></a><a class="shortcut" href="/automacao"><span class="ico">🤖</span><span><b>Automação WhatsApp</b><small>Autoresponder e fluxo</small></span></a><a class="shortcut" href="/backup"><span class="ico">💾</span><span><b>Backup</b><small>Telegram e arquivo</small></span></a></div>'
            return self.send_html(page("Configurações", body, sess))

        if path == "/recursos":
            q = dict(urllib.parse.parse_qsl(u.query)); tipo = q.get("tipo", "todos"); busca = q.get("q", "").strip().lower()
            labels = {"servidor": ("🖥️", "Servidor"), "dns": ("🌐", "DNS"), "recarga": ("🔋", "Recarga"), "suporte": ("🎧", "Suporte")}
            rows = c.execute("SELECT * FROM internal_resources ORDER BY id DESC").fetchall()
            if tipo in labels: rows = [r for r in rows if r["type"] == tipo]
            if busca: rows = [r for r in rows if busca in ((r["name"] or "") + " " + (r["reference"] or "") + " " + (r["notes"] or "")).lower()]
            filters = "".join('<a href="/recursos?tipo=%s">%s %s</a>' % (t, labels[t][0], labels[t][1]) for t in labels)
            cards_list = []
            for r in rows:
                seal_cls = "bad" if r["status"] == "inativo" else "warn" if r["status"] == "pendente" else ""
                valor = (" • R$ " + brl(r["value"])) if r["value"] else ""
                cards_list.append(
                    '<div class="catalog-card"><span class="mono">' + labels[r["type"]][0] + '</span><span><b>' + esc(r["name"]) + '</b><small>'
                    + labels[r["type"]][1] + ' • ' + esc(r["reference"] or "sem referência") + valor + '<br>' + esc(r["notes"] or "") + '</small><br>'
                    + '<form class=inline method=post action=/recursos/' + str(r["id"]) + '/status><input type=hidden name=csrf value=' + sess["csrf"] + '><button class="btn gray small">' + esc(r["status"]) + '</button></form> '
                    + '<form class=inline method=post action=/recursos/' + str(r["id"]) + '/excluir><input type=hidden name=csrf value=' + sess["csrf"] + '><button class="btn gray small">Excluir</button></form></span>'
                    + '<span class="seal ' + seal_cls + '">' + esc((r["status"] or "").upper()) + '</span></div>')
            cards = "".join(cards_list) or '<p class="muted">Nenhum recurso neste filtro.</p>'
            options = "".join('<option value="%s"%s>%s %s</option>' % (t, " selected" if tipo == t else "", labels[t][0], labels[t][1]) for t in labels)
            body = ("<h1>🗂️ Recursos internos</h1><p class=\"muted\">Cadastro administrativo para organizar servidor, DNS, recarga e suporte. "
                    "É só registro interno: não conecta, não importa listas e não guarda senhas.</p>"
                    '<div class="catalog"><a href="/recursos">Todos</a>' + filters + '</div>'
                    '<form method=get action=/recursos style="margin-top:12px"><input type=hidden name=tipo value="' + esc(tipo) + '">'
                    '<input class="catalog-search" name=q type=search value="' + esc(q.get("q", "")) + '" placeholder="Buscar recurso interno..."></form>'
                    '<div class="catalog-grid">' + cards + '</div>'
                    '<div class="card"><h2>Novo recurso interno</h2><form method=post action=/recursos/novo>'
                    '<input type=hidden name=csrf value=' + sess["csrf"] + '>'
                    '<label>Tipo</label><select name=type>' + options + '</select>'
                    '<label>Nome</label><input name=name required placeholder="Ex.: Servidor principal">'
                    '<label>Referência interna (host, contato ou código — sem senha/lista)</label>'
                    '<input name=reference placeholder="Ex.: painel.exemplo.com ou contato do fornecedor">'
                    '<label>Status</label><select name=status><option>ativo</option><option>pendente</option><option>inativo</option></select>'
                    '<label>Valor/saldo de controle (R$, opcional)</label><input name=value type=number step=0.01 min=0>'
                    '<label>Observações</label><textarea name=notes rows=2></textarea>'
                    '<button>Salvar recurso interno</button></form></div>')
            return self.send_html(page("Recursos internos", body, sess))
        if path in ("/automacao", "/whatsapp/automacao"):
            return self.send_html(automation_page(c, sess, q))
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
            Cliente que responder <b>PARAR</b> entra em opt-out; <b>VOLTAR</b> reativa. Mensagens recebidas também acionam o <a href=/automacao>autoresponder 1x1</a>.</small></p>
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

        if path == "/recursos/novo":
            tipo = f.get("type", ""); status = f.get("status", "ativo")
            if tipo not in ("servidor", "dns", "recarga", "suporte") or not f.get("name", "").strip():
                return self.redirect("/recursos")
            if status not in ("ativo", "pendente", "inativo"): status = "ativo"
            try: value = float(f.get("value", "0").replace(",", ".") or 0)
            except ValueError: value = 0
            now = datetime.now().isoformat()
            c.execute("INSERT INTO internal_resources(type,name,reference,status,value,notes,created,updated_at) VALUES(?,?,?,?,?,?,?,?)",
                      (tipo, f["name"].strip(), f.get("reference", "").strip(), status, value,
                       f.get("notes", "").strip(), now, now)); c.commit()
            return self.redirect("/recursos?tipo=" + tipo)
        m = re.fullmatch(r"/recursos/(\d+)/(status|excluir)", path)
        if m:
            rid, act = m.groups()
            if act == "excluir":
                c.execute("DELETE FROM internal_resources WHERE id=?", (rid,))
            else:
                r = c.execute("SELECT status FROM internal_resources WHERE id=?", (rid,)).fetchone()
                if r:
                    nxt = {"ativo": "pendente", "pendente": "inativo", "inativo": "ativo"}.get(r["status"], "ativo")
                    c.execute("UPDATE internal_resources SET status=?,updated_at=? WHERE id=?",
                              (nxt, datetime.now().isoformat(), rid))
            c.commit(); return self.redirect("/recursos")
        if path == "/automacao/config":
            def _time(name, default):
                value = f.get(name, "").strip()
                return value if re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", value) else default
            try: cooldown = max(0, min(1440, int(f.get("cooldown_minutes", 5) or 0)))
            except ValueError: cooldown = 5
            try: max_day = max(1, min(100, int(f.get("max_replies_per_day", 20) or 20)))
            except ValueError: max_day = 20
            days = ",".join(str(i) for i in range(7) if f.get(f"day_{i}"))
            c.execute("""UPDATE automation_settings SET enabled=?,welcome_enabled=?,welcome_message=?,
                fallback_enabled=?,fallback_message=?,outside_enabled=?,outside_message=?,
                business_start=?,business_end=?,business_days=?,cooldown_minutes=?,
                max_replies_per_day=?,updated_at=? WHERE id=1""",
                (1 if f.get("enabled") else 0, 1 if f.get("welcome_enabled") else 0,
                 f.get("welcome_message", "").strip()[:4096],
                 1 if f.get("fallback_enabled") else 0, f.get("fallback_message", "").strip()[:4096],
                 1 if f.get("outside_enabled") else 0, f.get("outside_message", "").strip()[:4096],
                 _time("business_start", "08:00"), _time("business_end", "18:00"), days,
                 cooldown, max_day, datetime.now().isoformat()))
            c.commit(); return self.redirect("/automacao?ok=" + urllib.parse.quote("Automação salva."))
        if path == "/automacao/regras/nova" or re.fullmatch(r"/automacao/regras/\d+", path):
            rid = None if path.endswith("/nova") else int(path.rsplit("/", 1)[1])
            if rid and f.get("action") == "excluir":
                c.execute("DELETE FROM automation_rules WHERE id=?", (rid,)); c.commit()
                return self.redirect("/automacao?ok=" + urllib.parse.quote("Regra excluída."))
            name = f.get("name", "").strip(); keywords = f.get("keywords", "").strip()
            response = f.get("response", "").strip()
            if not name or not keywords or not response:
                return self.redirect("/automacao?e=" + urllib.parse.quote("Preencha nome, palavras-chave e resposta da regra."))
            match_type = f.get("match_type", "contains")
            if match_type not in ("contains", "exact", "starts"): match_type = "contains"
            def _step(name):
                return re.sub(r"[^a-z0-9_-]", "", automation_normalize(f.get(name, "")).replace(" ", "-"))[:40]
            try: priority = max(-100, min(100, int(f.get("priority", 0) or 0)))
            except ValueError: priority = 0
            now = datetime.now().isoformat()
            vals = (name[:120], keywords[:500], match_type, response[:4096],
                    _step("flow_step"), _step("next_step"), priority,
                    1 if (rid is None or f.get("active")) else 0, now)
            if rid is None:
                c.execute("""INSERT INTO automation_rules
                    (name,keywords,match_type,response,flow_step,next_step,priority,active,created,updated_at)
                    VALUES(?,?,?,?,?,?,?,?,?,?)""", vals[:-1] + (now, now))
            else:
                c.execute("""UPDATE automation_rules SET name=?,keywords=?,match_type=?,response=?,
                    flow_step=?,next_step=?,priority=?,active=?,updated_at=? WHERE id=?""",
                    vals + (rid,))
            c.commit(); return self.redirect("/automacao?ok=" + urllib.parse.quote("Regra salva."))
        if path == "/automacao/testar":
            when = f.get("when", "").strip() or None
            result = automation_process_inbound(
                c, f.get("phone", ""), f.get("message", ""),
                inbound_wamid="wamid.simulacao-" + uuid.uuid4().hex,
                now=when, dry_run=not WHATSAPP_MOCK)
            preview = result.get("response") or {
                "opt_out": "Opt-out registrado; nenhuma resposta é enviada.",
                "opted_out": "Contato em opt-out; nenhuma resposta é enviada.",
                "disabled": "Autoresponder desligado; nenhuma resposta é enviada.",
                "human_pause": "Conversa pausada para atendimento humano.",
                "cooldown": "Cooldown ativo; resposta repetida evitada.",
                "daily_limit": "Teto diário do contato atingido.",
                "no_match": "Nenhuma regra/fallback respondeu.",
                "invalid": "Confira número e mensagem do teste.",
            }.get(result.get("status"), "Nenhuma resposta gerada.")
            qs = urllib.parse.urlencode({"preview": preview[:1200], "action": result.get("action", ""),
                                         "status": result.get("status", "")})
            return self.redirect("/automacao?" + qs)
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
