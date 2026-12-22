import json, os, re, subprocess, sys, tempfile, time, urllib.request, urllib.parse
from http.cookiejar import CookieJar
base=os.path.dirname(os.path.abspath(__file__)); tmp=tempfile.mkdtemp(); port=8877
env={**os.environ,"PORT":str(port),"GERENCIADOR_DB":os.path.join(tmp,"t.db"),"WHATSAPP_CONNECTION_MOCK":"1","WHATSAPP_MOCK":"1","MP_MOCK":"1"}
proc=subprocess.Popen([sys.executable,os.path.join(base,"app.py")],env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
opener=urllib.request.build_opener(urllib.request.HTTPCookieProcessor(CookieJar()))
def req(path,data=None):
    r=urllib.request.Request(f"http://127.0.0.1:{port}"+path,data=urllib.parse.urlencode(data).encode() if data else None)
    with opener.open(r,timeout=5) as resp:return resp.read().decode()
try:
    for _ in range(50):
        try:req("/login");break
        except Exception:time.sleep(.1)
    req("/setup",{"username":"admin","email":"a@example.com","password":"senha-forte-123"})
    page=req("/whatsapp");assert "Conectar WhatsApp por QR" in page and "Desconectado" in page
    csrf=re.search(r"name=csrf value=([^ >]+)",page).group(1)
    page=req("/whatsapp/conectar/iniciar",{"csrf":csrf})
    assert "Aguardando escaneamento" in page and "QR de integração" in page
    st=json.loads(req("/whatsapp/conectar/status"));assert st["status"]=="awaiting_scan",st
    csrf=re.search(r"name=csrf value=([^ >]+)",page).group(1)
    page=req("/whatsapp/conectar/callback",{"csrf":csrf,"code":"mock-connected","display_phone":"+55 35 99999-0000"})
    assert "Conectado" in page
    st=json.loads(req("/whatsapp/conectar/status"));assert st["status"]=="connected",st
    csrf=re.search(r"name=csrf value=([^ >]+)",page).group(1)
    page=req("/whatsapp/conectar/desconectar",{"csrf":csrf})
    st=json.loads(req("/whatsapp/conectar/status"));assert st["status"]=="disconnected",st
    print("OK WhatsApp QR: gerar -> aguardando -> conectado -> desconectado")
finally:
    proc.terminate();proc.wait(timeout=5)
