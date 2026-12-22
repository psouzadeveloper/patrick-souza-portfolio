#!/usr/bin/env python3
"""Teste mock ponta a ponta: login, cliente, Pix, WhatsApp, webhook, renovação, backup."""
import json, os, re, subprocess, sys, time, urllib.request, urllib.parse, http.cookiejar, tempfile
from datetime import date, timedelta
BASE=os.path.dirname(os.path.abspath(__file__)); PORT="18770"; root=f"http://127.0.0.1:{PORT}"
env={**os.environ,"PORT":PORT,"MP_MOCK":"1","GERENCIADOR_DB":tempfile.mktemp(suffix=".db")}
proc=subprocess.Popen([sys.executable,os.path.join(BASE,"app.py")],env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
cj=http.cookiejar.CookieJar(); op=urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
def req(path,data=None,raw=None,ctype=None):
    r=urllib.request.Request(root+path,data=raw if raw is not None else (urllib.parse.urlencode(data).encode() if data else None),
        headers={"Content-Type":ctype} if ctype else {})
    with op.open(r,timeout=10) as resp: return resp.status,resp.read().decode(),resp.geturl()
try:
    for _ in range(50):
        try: req("/login"); break
        except Exception: time.sleep(.2)
    req("/setup",{"username":"admin","email":"admin@teste.local","password":"senha-teste-123"})
    _,dash,_=req("/"); csrf=re.search(r"name=csrf value=([A-Za-z0-9_-]+)",dash).group(1) if "csrf" in dash else None
    _,form,_=req("/cliente/novo"); csrf=re.search(r"name=csrf value=([A-Za-z0-9_-]+)",form).group(1)
    req("/cliente/novo",{"csrf":csrf,"name":"Cliente Teste","whatsapp":"35999999999","plan":"Mensal","value":"29,90","due":"2026-12-21","email":"c@teste.local","renewal_days":"30"})
    _,clients,_=req("/clientes"); cid=re.search(r"/cliente/(\d+)",clients).group(1)
    _,pay,url=req(f"/cliente/{cid}/pix",{"csrf":csrf})
    assert "copia e cola" in pay and "wa.me/5535999999999" in pay and "000201" in pay, pay[:500]
    token=re.search(r"127\.0\.0\.1:\d+/p/([A-Za-z0-9_-]+)",pay).group(1)
    _,public,_=urllib.request.urlopen(root+"/p/"+token),None,None
    public=urllib.request.urlopen(root+"/p/"+token).read().decode(); assert "Copiar código Pix" in public
    _,exp,_=req("/backup/export.json"); backup=json.loads(exp); ref=backup["payments"][0]["external_reference"]
    payload=json.dumps({"type":"payment","data":{"id":"mock-x"},"status":"approved","external_reference":ref}).encode()
    st,body,_=req("/webhook/mercadopago",raw=payload,ctype="application/json"); assert st==200
    # idempotente: segundo webhook não renova de novo
    req("/webhook/mercadopago",raw=payload,ctype="application/json")
    _,dash,_=req("/"); assert "pagou e renovou" in dash and "Avisar no WhatsApp" in dash
    _,exp2,_=req("/backup/export.json"); b2=json.loads(exp2)
    expected=(max(date(2026,12,21),date.today())+timedelta(days=30)).isoformat()
    assert b2["clients"][0]["due"]==expected, b2["clients"][0]["due"]
    assert b2["payments"][0]["status"]=="approved" and b2["payments"][0]["renewed"]==1
    _,form,_=req("/backup"); csrf=re.search(r"name=csrf value=([A-Za-z0-9_-]+)",form).group(1)
    req("/backup/import",{"csrf":csrf,"data":exp2,"replace":"1"})
    _,clients,_=req("/clientes"); assert "Cliente Teste" in clients
    print("TESTE MOCK OK: Pix+WhatsApp+webhook+renovação idempotente+backup export/import")
finally:
    proc.terminate()
