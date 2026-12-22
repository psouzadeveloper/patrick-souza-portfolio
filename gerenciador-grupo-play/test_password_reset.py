#!/usr/bin/env python3
"""Cadastro com e-mail, troca de e-mail no painel e esqueci-senha por e-mail (outbox local)."""
import http.cookiejar, json, os, re, subprocess, sys, tempfile, time, urllib.parse, urllib.request
BASE=os.path.dirname(os.path.abspath(__file__)); PORT="18772"; ROOT=f"http://127.0.0.1:{PORT}"
DB=tempfile.mktemp(suffix=".db"); OUT=tempfile.mktemp(suffix=".jsonl")
env={**os.environ,"PORT":PORT,"MP_MOCK":"1","GERENCIADOR_DB":DB,"EMAIL_OUTBOX_FILE":OUT}
proc=subprocess.Popen([sys.executable,os.path.join(BASE,"app.py")],env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
def opener(): return urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
def req(op,path,data=None):
 r=urllib.request.Request(ROOT+path,data=urllib.parse.urlencode(data).encode() if data else None)
 with op.open(r,timeout=10) as resp: return resp.status,resp.read().decode(),resp.geturl()
try:
 op=opener()
 for _ in range(50):
  try: req(op,"/login"); break
  except Exception: time.sleep(.2)
 _,setup,_=req(op,"/setup"); assert 'name=email' in setup and 'value="Playtvconnect"' not in setup
 req(op,"/setup",{"username":"admin","email":"admin@teste.local","password":"senha-teste-123"})
 _,conta,_=req(op,"/conta"); assert "admin@teste.local" in conta
 csrf=re.search(r"name=csrf value=([A-Za-z0-9_-]+)",conta).group(1)
 req(op,"/conta",{"csrf":csrf,"email":"novo@teste.local","password":"senha-teste-123"})
 _,conta,_=req(op,"/conta"); assert "novo@teste.local" in conta
 anon=opener(); _,login,_=req(anon,"/login")
 assert 'value=' not in login.split('name=username')[1].split('>')[0] and 'Esqueci minha senha' in login
 req(anon,"/esqueci-senha",{"email":"novo@teste.local"})
 mail=json.loads(open(OUT).read().strip().splitlines()[-1]); assert mail["to"]=="novo@teste.local"
 token=re.search(r"token=([A-Za-z0-9_-]+)",mail["body"]).group(1)
 req(anon,"/redefinir-senha",{"token":token,"password":"nova-senha-456","password2":"nova-senha-456"})
 _,dash,url=req(anon,"/login",{"username":"admin","password":"nova-senha-456"})
 assert "Olá, admin" in dash, url
 print("TESTE SENHA OK: cadastro e-mail + painel Conta + link esqueci-senha + nova senha")
finally:
 proc.terminate()
 for f in (DB,OUT):
  try: os.remove(f)
  except OSError: pass
