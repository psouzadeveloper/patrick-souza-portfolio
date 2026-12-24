'use strict';
/* CredTop backend — Node stdlib only (node:sqlite). Ponytail: zero deps. */
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto'),url=require('url');
const {DatabaseSync}=require('node:sqlite');
const PORT=+process.env.PORT||3000,HOST=process.env.HOST||'0.0.0.0';
const DATA=process.env.DATA_DIR||path.join(__dirname,'data'),UP=path.join(DATA,'uploads');
fs.mkdirSync(UP,{recursive:true});
const db=new DatabaseSync(path.join(DATA,'credtop.db'));
db.exec(`PRAGMA journal_mode=WAL;PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,username TEXT UNIQUE,email TEXT UNIQUE,name TEXT,whatsapp TEXT,pass TEXT,role TEXT,status TEXT,plan TEXT,plan_value REAL,plan_expires TEXT,owner_id TEXT,created TEXT);
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY,user_id TEXT,expires INTEGER);
CREATE TABLE IF NOT EXISTS entities(id TEXT,owner_id TEXT,type TEXT,data TEXT,created TEXT,updated TEXT,PRIMARY KEY(owner_id,type,id));
CREATE TABLE IF NOT EXISTS tokens(token_hash TEXT PRIMARY KEY,purpose TEXT,owner_id TEXT,meta TEXT,status TEXT,used_at TEXT,submission TEXT,created TEXT);
CREATE TABLE IF NOT EXISTS queue(id TEXT PRIMARY KEY,owner_id TEXT,data TEXT,created TEXT);`);
const PLANS={gratis:{limit:4,value:0},basico:{limit:40,value:44.9},profissional:{limit:100,value:89.9},empresarial:{limit:Infinity,value:159.9}};
const id=()=>crypto.randomUUID(),now=()=>new Date().toISOString(),sha=s=>crypto.createHash('sha256').update(s).digest('hex');
const hashPw=p=>{const s=crypto.randomBytes(16).toString('hex');return s+':'+crypto.scryptSync(p,s,64).toString('hex')};
const okPw=(p,h)=>{if(!h)return false;const[s,x]=h.split(':');return crypto.timingSafeEqual(Buffer.from(x,'hex'),crypto.scryptSync(p,s,64))};
const pub=u=>u&&({id:u.id,username:u.username,email:u.email,name:u.name,whatsapp:u.whatsapp,role:u.role,status:u.status,plan:u.plan,plan_value:u.plan_value,plan_expires:u.plan_expires,owner_id:u.owner_id});
const ADMIN_USER=process.env.ADMIN_USER||'patrick.adm';
const adminExists=()=>!!db.prepare("SELECT id FROM users WHERE role='admin'").get();
function seed(){const pw=process.env.ADMIN_PASSWORD;
 if(!adminExists()){
  if(!pw){console.warn('ADMIN_PASSWORD não definida: aguardando primeiro acesso para criar o ADM '+ADMIN_USER+'.');return}
  db.prepare('INSERT INTO users VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id(),ADMIN_USER,process.env.ADMIN_EMAIL||null,'Patrick','',hashPw(pw),'admin','aprovado','empresarial',0,null,null,now());console.log('ADM semeado:',ADMIN_USER)}}
seed();
function sessionCookie(req,u){const t=crypto.randomBytes(32).toString('hex');
 db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(sha(t),u.id,Date.now()+7*864e5);
 const https=req.headers['x-forwarded-proto']==='https';return `credtop_session=${t};HttpOnly;Path=/;Max-Age=604800;SameSite=${https?'None':'Lax'}${https?';Secure':''}`}
function send(res,code,obj,headers={}){const b=typeof obj==='string'?obj:JSON.stringify(obj);res.writeHead(code,{'Content-Type':typeof obj==='string'?'text/html;charset=utf-8':'application/json',...headers});res.end(b)}
const err=(res,c,m)=>send(res,c,{error:m});
function body(req){return new Promise((res,rej)=>{let n=0,ch=[];req.on('data',d=>{n+=d.length;if(n>30e6){rej(Error('payload'));req.destroy()}ch.push(d)});req.on('end',()=>{try{res(ch.length?JSON.parse(Buffer.concat(ch)): {})}catch{rej(Error('json'))}});req.on('error',rej)})}
function auth(req){const m=(req.headers.cookie||'').match(/credtop_session=([^;]+)/);if(!m)return null;
 const s=db.prepare('SELECT * FROM sessions WHERE token_hash=?').get(sha(m[1]));if(!s||s.expires<Date.now())return null;
 const u=db.prepare('SELECT * FROM users WHERE id=?').get(s.user_id);
 if(!u||u.status!=='aprovado')return null;
 if(u.role==='reseller'&&u.plan_expires&&u.plan_expires<now().slice(0,10))return null;return u}
const ownerOf=u=>['admin','reseller'].includes(u.role)?u.id:(u.owner_id||u.id); // revenda isolada; gerente/cobrador/cliente no dono
const ent=(o,t)=>db.prepare('SELECT data FROM entities WHERE owner_id=? AND type=?').all(o,t).map(r=>JSON.parse(r.data));
function saveEnt(o,t,obj){obj.id=obj.id||id();db.prepare('INSERT INTO entities VALUES(?,?,?,?,?,?) ON CONFLICT(owner_id,type,id) DO UPDATE SET data=excluded.data,updated=excluded.updated').run(obj.id,o,t,JSON.stringify(obj),now(),now());return obj}
const MIME={'image/jpeg':'.jpg','image/png':'.png','image/webp':'.webp','application/pdf':'.pdf'};
async function api(req,res,p){
 const m=req.method;let b={};if(['POST','PUT','PATCH'].includes(m))b=await body(req);
 if(p==='/api/health')return send(res,200,{ok:true,service:'credtop',time:now()});
 // Primeiro acesso: sem ADM (e sem ADMIN_PASSWORD semeada), Patrick cria a senha uma única vez.
 if(p==='/api/auth/setup'&&m==='GET')return send(res,200,{needsSetup:!adminExists(),username:ADMIN_USER});
 if(p==='/api/auth/setup'&&m==='POST'){
  if(adminExists())return err(res,409,'ADM já criado. Faça login.');
  const pw=b.password||'';
  if(pw.length<8)return err(res,400,'Senha deve ter pelo menos 8 caracteres');
  if(b.confirm!==undefined&&b.confirm!==pw)return err(res,400,'Confirmação de senha não confere');
  let u;
  db.exec('BEGIN IMMEDIATE');
  try{
   if(adminExists()){db.exec('ROLLBACK');return err(res,409,'ADM já criado. Faça login.')}
   const uid=id();
   db.prepare('INSERT INTO users VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(uid,ADMIN_USER,process.env.ADMIN_EMAIL||null,'Patrick','',hashPw(pw),'admin','aprovado','empresarial',0,null,null,now());
   u=db.prepare('SELECT * FROM users WHERE id=?').get(uid);
   db.exec('COMMIT');
  }catch(e){try{db.exec('ROLLBACK')}catch{} return err(res,409,'ADM já criado. Faça login.')}
  console.log('ADM criado no primeiro acesso:',ADMIN_USER);
  return send(res,201,{user:pub(u)},{'Set-Cookie':sessionCookie(req,u)})}
 if(p==='/api/auth/login'&&m==='POST'){const u=db.prepare('SELECT * FROM users WHERE username=? OR email=?').get(b.login,b.login);
  if(!u||!okPw(b.password||'',u.pass))return err(res,401,'Usuário ou senha inválidos');
  if(u.status!=='aprovado')return err(res,403,'Cadastro '+u.status);
  if(u.role==='reseller'&&u.plan_expires&&u.plan_expires<now().slice(0,10))return err(res,403,'Plano expirado');
  return send(res,200,{user:pub(u)},{'Set-Cookie':sessionCookie(req,u)})}
 if(p==='/api/auth/logout'){const mm=(req.headers.cookie||'').match(/credtop_session=([^;]+)/);if(mm)db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha(mm[1]));return send(res,200,{ok:true},{'Set-Cookie':'credtop_session=;HttpOnly;Path=/;Max-Age=0'})}
 // Revendedor: cadastro com token convite uso único
 if(p==='/api/auth/reseller-register'&&m==='POST'){const tk=db.prepare("SELECT * FROM tokens WHERE token_hash=? AND purpose='reseller'").get(sha(b.token||''));
  if(!tk||tk.status!=='ativo')return err(res,400,'Token inválido ou já usado');
  if(!b.name||!b.email||!b.password||!b.whatsapp)return err(res,400,'Nome, e-mail, senha e WhatsApp obrigatórios');
  const plan=PLANS[b.plan]?b.plan:'gratis';
  try{const uid=id();db.prepare('INSERT INTO users VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(uid,b.email,b.email,b.name,b.whatsapp,hashPw(b.password),'reseller','pendente',plan,PLANS[plan].value,null,tk.owner_id,now());
   db.prepare("UPDATE tokens SET status='usado',used_at=? WHERE token_hash=?").run(now(),tk.token_hash);
   return send(res,201,{ok:true,status:'pendente',message:'Aguardando aprovação do ADM'})}catch(e){return err(res,409,'E-mail já cadastrado')}}
 // Documentos: público por token uso único (outro aparelho funciona)
 let mm=p.match(/^\/api\/docs\/([A-Za-z0-9_-]+)$/);
 if(mm){const tk=db.prepare("SELECT * FROM tokens WHERE token_hash=? AND purpose='docs'").get(sha(mm[1]));
  if(!tk)return err(res,404,'Link inválido');
  if(m==='GET')return send(res,200,{status:tk.status,used:tk.status!=='ativo',meta:JSON.parse(tk.meta||'{}')});
  if(m==='POST'){if(tk.status!=='ativo')return err(res,410,'Link já utilizado');
   const contatos=Array.isArray(b.contatos)?b.contatos:[];
   for(let i=0;i<2;i++){const c=contatos[i]||{},tel=String(c.telefone||'').replace(/\D/g,'');
    if(!String(c.nome||'').trim()||!String(c.relacao||'').trim())return err(res,400,`Nome e relação do parente ${i+1} são obrigatórios`);
    if(tel.length<10||tel.length>13)return err(res,400,`Telefone de contato do parente ${i+1} é obrigatório e deve ter DDD`)}
   const files=[];for(const f of(b.files||[])){if(!MIME[f.mime])return err(res,400,'Arquivo não permitido: '+f.name);
    const buf=Buffer.from(f.dataBase64||'','base64');if(buf.length>8e6)return err(res,413,'Arquivo acima de 8MB: '+f.name);
    const fn=crypto.randomBytes(16).toString('hex')+MIME[f.mime];fs.writeFileSync(path.join(UP,fn),buf);
    files.push({field:f.field,name:path.basename(f.name||fn),mime:f.mime,size:buf.length,file:fn})}
   const sub={instagram:b.instagram,pix:b.pix,contatos:contatos.map(c=>({nome:String(c.nome).trim(),telefone:String(c.telefone).trim(),relacao:String(c.relacao).trim()})),files,submittedAt:now()};
   db.prepare("UPDATE tokens SET status='pendente',used_at=?,submission=? WHERE token_hash=?").run(now(),JSON.stringify(sub),tk.token_hash);
   return send(res,201,{ok:true,message:'Documentos enviados'})}}
 const u=auth(req);if(!u)return err(res,401,'Não autenticado');
 if(p==='/api/auth/me')return send(res,200,{user:pub(u)});
 const owner=ownerOf(u);
 // Tokens (docs/convite revendedor)
 if(p==='/api/tokens'&&m==='POST'){if(!['admin','reseller'].includes(u.role))return err(res,403,'Sem permissão');if(b.purpose==='reseller'&&u.role!=='admin')return err(res,403,'Só ADM gera convite de revendedor');
  const t=crypto.randomBytes(24).toString('base64url');
  db.prepare('INSERT INTO tokens VALUES(?,?,?,?,?,?,?,?)').run(sha(t),b.purpose==='reseller'?'reseller':'docs',u.id,JSON.stringify({clientName:b.clientName||'',whatsapp:b.whatsapp||'',plan:b.plan||''}),'ativo',null,null,now());
  return send(res,201,{token:t,purpose:b.purpose||'docs'})}
 if(p==='/api/tokens'&&m==='GET'){const rows=db.prepare('SELECT purpose,meta,status,used_at,submission,created,token_hash FROM tokens WHERE owner_id=? ORDER BY created DESC').all(u.id);
  return send(res,200,rows.map(r=>({...r,meta:JSON.parse(r.meta||'{}'),submission:r.submission?JSON.parse(r.submission):null})))}
 mm=p.match(/^\/api\/tokens\/([a-f0-9]{64})\/(status)$/);
 if(mm&&m==='PATCH'){db.prepare('UPDATE tokens SET status=? WHERE token_hash=? AND owner_id=?').run(b.status,mm[1],u.id);return send(res,200,{ok:true})}
 mm=p.match(/^\/api\/tokens\/([a-f0-9]{64})$/);
 if(mm&&m==='DELETE'){db.prepare('DELETE FROM tokens WHERE token_hash=? AND owner_id=?').run(mm[1],u.id);return send(res,200,{ok:true})}
 mm=p.match(/^\/api\/files\/([a-f0-9]+\.(jpg|png|webp|pdf))$/);
 if(mm&&m==='GET'){const rows=db.prepare("SELECT submission FROM tokens WHERE owner_id=? AND submission IS NOT NULL").all(u.id);
  if(!rows.some(r=>r.submission.includes(mm[1])))return err(res,404,'Arquivo não encontrado');
  const fp=path.join(UP,mm[1]);if(!fs.existsSync(fp))return err(res,404,'Arquivo removido');
  res.writeHead(200,{'Content-Type':Object.keys(MIME).find(k=>MIME[k]==='.'+mm[2]),'Content-Disposition':'inline'});return fs.createReadStream(fp).pipe(res)}
 // Revendedores (ADM)
 if(p==='/api/resellers'&&m==='GET'){if(u.role!=='admin')return err(res,403,'Só ADM');
  return send(res,200,db.prepare("SELECT * FROM users WHERE role='reseller' ORDER BY created DESC").all().map(x=>({...pub(x),contracts:ent(x.id,'contracts').length,limit:PLANS[x.plan]?.limit})))}
 mm=p.match(/^\/api\/resellers\/([^/]+)$/);
 if(mm&&m==='PATCH'){if(u.role!=='admin')return err(res,403,'Só ADM');const r=db.prepare('SELECT * FROM users WHERE id=?').get(mm[1]);if(!r)return err(res,404,'Não encontrado');
  const plan=PLANS[b.plan]?b.plan:r.plan;let exp=b.plan_expires!==undefined?b.plan_expires:r.plan_expires;
  if(b.renewDays){const d=new Date(Math.max(Date.now(),exp?Date.parse(exp):0)+b.renewDays*864e5);exp=d.toISOString().slice(0,10)}
  db.prepare('UPDATE users SET status=?,plan=?,plan_value=?,plan_expires=? WHERE id=?').run(b.status||r.status,plan,b.plan_value!==undefined?b.plan_value:PLANS[plan].value,exp,r.id);
  return send(res,200,{ok:true})}
 // Usuários gerente/cobrador/cliente (ADM/revendedor)
 if(p==='/api/users'&&m==='POST'){if(!['admin','reseller'].includes(u.role))return err(res,403,'Sem permissão');
  const role=['gerente','cobrador','cliente'].includes(b.role)?b.role:'cliente';if(u.role==='reseller'&&role!=='cliente')return err(res,403,'Revendedor só cadastra cliente');const uid=id();try{db.prepare('INSERT INTO users VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(uid,b.username||b.email,b.email||null,b.name||'',b.whatsapp||'',hashPw(b.password||crypto.randomBytes(8).toString('hex')),role,'aprovado',null,0,null,u.id,now())}catch{return err(res,409,'Usuário já existe')}
  return send(res,201,{id:uid})}
 if(p==='/api/users'&&m==='GET')return send(res,200,db.prepare('SELECT * FROM users WHERE owner_id=?').all(u.id).map(pub));
 mm=p.match(/^\/api\/users\/([^/]+)$/);
 if(mm&&(m==='PATCH'||m==='DELETE')){const t=db.prepare('SELECT * FROM users WHERE id=? AND owner_id=?').get(mm[1],u.id);if(!t)return err(res,404,'Não encontrado');
  if(m==='DELETE'){db.prepare('DELETE FROM users WHERE id=?').run(t.id);db.prepare('DELETE FROM sessions WHERE user_id=?').run(t.id);return send(res,200,{ok:true})}
  if(b.status)db.prepare('UPDATE users SET status=? WHERE id=?').run(b.status,t.id);return send(res,200,{ok:true})}
 // CRUD genérico isolado por dono
 mm=p.match(/^\/api\/(clients|contracts|expenses|gerentes|cobradores)(?:\/([^/]+))?$/);
 if(mm){const[,type,eid]=mm;
  if(u.role==='reseller'&&!['clients','contracts'].includes(type))return err(res,403,'Revendedor só gerencia clientes e contratos');
  if(u.role==='cliente'&&!(m==='GET'&&type==='contracts'))return err(res,403,'Cliente só vê os próprios contratos');
  if(m!=='GET'&&!['admin','reseller','gerente'].includes(u.role)&&!(u.role==='cobrador'&&m==='PUT'&&type==='contracts'))return err(res,403,'Sem permissão de escrita');
  if(m==='GET'&&!eid){let rows=ent(owner,type);
   if(u.role==='cliente')rows=rows.filter(c=>String(c.telefone||'')===String(u.username)||String(c.cliente||'').toLowerCase()===String(u.name||'').toLowerCase());
   return send(res,200,rows)}
  if(m==='POST'){if(type==='contracts'&&u.role==='reseller'){const lim=PLANS[u.plan]?.limit??4;
    if(ent(owner,'contracts').filter(c=>!['cancelado','excluido'].includes(c.status)).length>=lim)return err(res,403,'Limite de contratos do plano atingido')}
   return send(res,201,saveEnt(owner,type,b))}
  if(m==='PUT'&&eid)return send(res,200,saveEnt(owner,type,{...b,id:eid}));
  if(m==='DELETE'&&eid){db.prepare('DELETE FROM entities WHERE owner_id=? AND type=? AND id=?').run(owner,type,eid);return send(res,200,{ok:true})}}
 if(p==='/api/reports/summary'){if(u.role==='cliente')return err(res,403,'Sem permissão');const c=ent(owner,'contracts'),e=ent(owner,'expenses');
  const sum=(a,f)=>a.reduce((s,x)=>s+(+f(x)||0),0);
  return send(res,200,{contracts:c.length,capital:sum(c,x=>x.valor),receber:sum(c.filter(x=>x.status!=='quitado'),x=>x.total),despesas:sum(e,x=>x.valor),clientes:ent(owner,'clients').length})}
 // WhatsApp: templates + fila opt-in (envio manual wa.me / automação futura Cloud API)
 if(p==='/api/whatsapp/templates'&&m==='GET')return send(res,200,ent(owner,'wa_templates'));
 if(p==='/api/whatsapp/templates'&&m==='POST')return send(res,201,saveEnt(owner,'wa_templates',b));
 if(p==='/api/whatsapp/queue'&&m==='GET')return send(res,200,db.prepare('SELECT data FROM queue WHERE owner_id=? ORDER BY created DESC').all(owner).map(r=>JSON.parse(r.data)));
 if(p==='/api/whatsapp/queue/generate'&&m==='POST'){const today=now().slice(0,10),out=[];
  for(const c of ent(owner,'contracts')){if(!c.optIn||!c.whatsapp||['quitado','cancelado'].includes(c.status))continue;
   const due=(c.vencimento||'').slice(0,10);const kind=due<today?'atrasado':due===today?'hoje':due===new Date(Date.now()+864e5).toISOString().slice(0,10)?'amanha':null;
   if(!kind)continue;const item={id:id(),contractId:c.id,nome:c.cliente||c.nome,whatsapp:c.whatsapp,valor:c.total,vencimento:due,kind,status:'pendente',optIn:true};
   db.prepare('INSERT INTO queue VALUES(?,?,?,?)').run(item.id,owner,JSON.stringify(item),now());out.push(item)}
  return send(res,201,out)}
 mm=p.match(/^\/api\/whatsapp\/queue\/([^/]+)$/);
 if(mm&&m==='PATCH'){const r=db.prepare('SELECT data FROM queue WHERE id=? AND owner_id=?').get(mm[1],owner);if(!r)return err(res,404,'Não encontrado');
  const item={...JSON.parse(r.data),...b};db.prepare('UPDATE queue SET data=? WHERE id=?').run(JSON.stringify(item),mm[1]);return send(res,200,item)}
 return err(res,404,'Rota não encontrada')}
const CORS=(process.env.CORS_ORIGINS||'https://psouzadeveloper.github.io').split(',');
const server=http.createServer(async(req,res)=>{const p=new URL(req.url,'http://x').pathname;
 res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
 const org=req.headers.origin;if(org&&CORS.includes(org)){res.setHeader('Access-Control-Allow-Origin',org);res.setHeader('Access-Control-Allow-Credentials','true');res.setHeader('Access-Control-Allow-Methods','GET,POST,PUT,PATCH,DELETE,OPTIONS');res.setHeader('Access-Control-Allow-Headers','Content-Type');res.setHeader('Vary','Origin')}
 if(req.method==='OPTIONS'){res.writeHead(204);return res.end()}
 try{if(p.startsWith('/api/'))return await api(req,res,p);
  if(p==='/config.js')return send(res,200,`window.CREDTOP_API=${JSON.stringify(process.env.PUBLIC_API||'')};`,{'Content-Type':'text/javascript'});
  const fp=path.join(__dirname,'public',p==='/'?'index.html':p);
  if(fp.startsWith(path.join(__dirname,'public'))&&fs.existsSync(fp)&&fs.statSync(fp).isFile()){
   const types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png','.svg':'image/svg+xml'};
   res.writeHead(200,{'Content-Type':types[path.extname(fp)]||'application/octet-stream'});return fs.createReadStream(fp).pipe(res)}
  send(res,404,'Não encontrado')}catch(e){console.error(e);err(res,500,e.message==='payload'?'Payload grande demais':'Erro interno')}});
if(require.main===module)server.listen(PORT,HOST,()=>console.log(`CredTop backend http://${HOST}:${PORT}`));
module.exports={server,db};
