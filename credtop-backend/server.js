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
CREATE TABLE IF NOT EXISTS queue(id TEXT PRIMARY KEY,owner_id TEXT,data TEXT,created TEXT);
CREATE TABLE IF NOT EXISTS contract_numbers(number TEXT PRIMARY KEY,owner_id TEXT,contract_id TEXT,created TEXT);`);
const PLANS={gratis:{limit:4,value:0},basico:{limit:40,value:44.9},profissional:{limit:100,value:89.9},empresarial:{limit:Infinity,value:159.9}};
const id=()=>crypto.randomUUID(),now=()=>new Date().toISOString(),sha=s=>crypto.createHash('sha256').update(s).digest('hex');
const hashPw=p=>{const s=crypto.randomBytes(16).toString('hex');return s+':'+crypto.scryptSync(p,s,64).toString('hex')};
const okPw=(p,h)=>{if(!h)return false;const[s,x]=h.split(':');return crypto.timingSafeEqual(Buffer.from(x,'hex'),crypto.scryptSync(p,s,64))};
try{db.exec('ALTER TABLE users ADD COLUMN opt_in INTEGER DEFAULT 1')}catch{}
const pub=u=>u&&({id:u.id,username:u.username,email:u.email,name:u.name,whatsapp:u.whatsapp,role:u.role,status:u.status,plan:u.plan,plan_value:u.plan_value,plan_expires:u.plan_expires,owner_id:u.owner_id,opt_in:u.opt_in!==0,owner_role:u.owner_id?(db.prepare('SELECT role FROM users WHERE id=?').get(u.owner_id)||{}).role:null});
const ADMIN_USER=process.env.ADMIN_USER||'patrick.adm';
const adminExists=()=>!!db.prepare("SELECT id FROM users WHERE role='admin'").get();
function seed(){const pw=process.env.ADMIN_PASSWORD;
 if(!adminExists()){
  if(!pw){console.warn('ADMIN_PASSWORD não definida: aguardando primeiro acesso para criar o ADM '+ADMIN_USER+'.');return}
  db.prepare('INSERT INTO users(id,username,email,name,whatsapp,pass,role,status,plan,plan_value,plan_expires,owner_id,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id(),ADMIN_USER,process.env.ADMIN_EMAIL||null,'Patrick','',hashPw(pw),'admin','aprovado','empresarial',0,null,null,now());console.log('ADM semeado:',ADMIN_USER)}}
seed();
function sessionCookie(req,u){const t=crypto.randomBytes(32).toString('hex');
 db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(sha(t),u.id,Date.now()+7*864e5);
 const https=req.headers['x-forwarded-proto']==='https';return `credtop_session=${t};HttpOnly;Path=/;Max-Age=604800;SameSite=${https?'None':'Lax'}${https?';Secure':''}`}
function send(res,code,obj,headers={}){const b=typeof obj==='string'?obj:JSON.stringify(obj);res.writeHead(code,{'Content-Type':typeof obj==='string'?'text/html;charset=utf-8':'application/json',...headers});res.end(b)}
const err=(res,c,m)=>send(res,c,{error:m});
function body(req){return new Promise((res,rej)=>{let n=0,ch=[];req.on('data',d=>{n+=d.length;if(n>30e6){rej(Error('payload'));req.destroy()}ch.push(d)});req.on('end',()=>{try{res(ch.length?JSON.parse(Buffer.concat(ch)): {})}catch{rej(Error('json'))}});req.on('error',rej)})}
function canAccess(u){if(!u||u.status!=='aprovado'||u.role==='cliente')return false;
 if(u.role==='reseller'&&u.plan_expires&&u.plan_expires<now().slice(0,10))return false;
 if(['gerente','cobrador'].includes(u.role)&&u.owner_id){const o=db.prepare('SELECT * FROM users WHERE id=?').get(u.owner_id);
  if(!o||o.status!=='aprovado')return false;
  if(o.role==='reseller'&&o.plan_expires&&o.plan_expires<now().slice(0,10))return false}
 return true}
function auth(req){const m=(req.headers.cookie||'').match(/credtop_session=([^;]+)/);if(!m)return null;
 const s=db.prepare('SELECT * FROM sessions WHERE token_hash=?').get(sha(m[1]));if(!s||s.expires<Date.now())return null;
 const u=db.prepare('SELECT * FROM users WHERE id=?').get(s.user_id);
 return canAccess(u)?u:null}
const ownerOf=u=>['admin','reseller'].includes(u.role)?u.id:(u.owner_id||u.id); // revenda isolada; gerente/cobrador/cliente no dono
const ent=(o,t)=>db.prepare('SELECT data FROM entities WHERE owner_id=? AND type=?').all(o,t).map(r=>JSON.parse(r.data));
function saveEnt(o,t,obj){obj.id=obj.id||id();db.prepare('INSERT INTO entities VALUES(?,?,?,?,?,?) ON CONFLICT(owner_id,type,id) DO UPDATE SET data=excluded.data,updated=excluded.updated').run(obj.id,o,t,JSON.stringify(obj),now(),now());return obj}

/* Contratos: número único global (nunca repete, mesmo se excluir), multa R$10/dia */
const RATES={15:.20,20:.25,30:.30},MULTA_DIA=10;
const moneyBR=v=>'R$ '+(+v||0).toLocaleString('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2});
const dateBR=d=>d?String(d).slice(0,10).split('-').reverse().join('/'):'';
const dateLong=d=>{if(!d)return'';const dt=new Date(String(d).slice(0,10)+'T12:00:00Z');return dt.toLocaleDateString('pt-BR',{day:'numeric',month:'long',year:'numeric',timeZone:'UTC'})};
function contractCalc(c,todayStr=now().slice(0,10)){
 const valor=+c.valor||0,rate=RATES[c.prazo]??(+c.taxa||0),juros=+(valor*rate).toFixed(2);
 const base=+(c.totalBase??c.total??(valor+juros)).toFixed(2);
 let venc=c.vencimento?String(c.vencimento).slice(0,10):null;
 if(!venc&&c.data){const d=new Date(String(c.data).slice(0,10)+'T12:00:00Z');d.setUTCDate(d.getUTCDate()+(+c.prazo||0));venc=d.toISOString().slice(0,10)}
 const quitado=['quitado','cancelado','excluido','finalizado'].includes(c.status)||c.recebido===true&&!(c.pagamentos||[]).length;
 const diasAtraso=(!quitado&&venc&&venc<todayStr)?Math.round((Date.parse(todayStr)-Date.parse(venc))/864e5):0;
 const multa=diasAtraso*MULTA_DIA,totalAtualizado=+(base+multa).toFixed(2);
 const pagamentos=Array.isArray(c.pagamentos)?c.pagamentos:[];
 let pago=+pagamentos.reduce((a,x)=>a+(+x.valor||0),0).toFixed(2);
 if(c.recebido===true&&!pagamentos.length)pago=base;
 const saldo=Math.max(0,+(totalAtualizado-pago).toFixed(2));
 return{juros,totalBase:base,vencimento:venc,diasAtraso,multaDiaria:MULTA_DIA,multa,totalAtualizado,pago,saldo,parcelas:+c.parcelas||1}}
function enrichContract(c){const k=contractCalc(c);return{...c,...k,total:k.totalBase,whatsapp:c.whatsapp||c.telefone||'',optIn:!!(c.optIn??c.optin)}}
function reserveNumber(owner,contractId,wanted){const existing=db.prepare('SELECT number FROM contract_numbers WHERE contract_id=?').get(contractId);if(existing)return existing.number;
 const tryNum=n=>{try{db.prepare('INSERT INTO contract_numbers VALUES(?,?,?,?)').run(String(n),owner,contractId,now());return String(n)}catch{return null}};
 if(wanted){const row=db.prepare('SELECT * FROM contract_numbers WHERE number=?').get(String(wanted));
  if(row&&row.contract_id===contractId)return String(wanted);
  const got=tryNum(wanted);if(got)return got}
 for(let i=0;i<50;i++){const n=String(crypto.randomInt(100000000,1000000000));const got=tryNum(n);if(got)return got}
 throw Error('Não foi possível gerar número de contrato')}
const WA_DEFAULTS={
 confirmacao:`👋 Olá {nome} !\n\nSeu contrato foi criado, veja os detalhes!\n📆 Data: {data}\n\n🔢 Nº do contrato: {contrato}\n💵 Valor: {valor}\n🔢 Nº Parcelas: {parcelas}\n📅 Vencimento: {vencimento}\n💰 Total a pagar: {total}\n\nDINHEIRO EMPRESTADO NAO É DADO, NAO ATRAZE PRA NAO GERAR CONSTRANGIMENTO E MULTA DIARIA NO VALOR DE R$ 10,00`,
 lembrete:`Falaê, {nome}!\n\nEstou entrando em contato sobre a parcela {parcela}/{parcelas} do contrato #{contrato}.\n\n📋 *Detalhes da Parcela*\nValor: {valor}\nVencimento: {vencimentoLongo}\n{atrasoInfo}\nRealize o pagamento até a data de vencimento para evitar juros e multas.\nMantenha seu crédito em dia e continue aproveitando nossos serviços!\n\nLembrando que a cada dia de atraso gera uma multa de R$10,00\n\nOBRIGADO`,
 pagamento:`👋 Olá {nome}!\n\n✅ Pagamento recebido!\n🔢 Contrato: #{contrato}\n💵 Valor pago: {valorPago}\n📆 Data: {dataPagamento}\n\n💰 Saldo restante da dívida: {saldo}\n{statusPagamento}\n\nObrigado!`,
 pagamento_quitado:`👋 Olá {nome}!\n\n✅ Pagamento recebido e contrato QUITADO! 🎉\n🔢 Contrato: #{contrato}\n💵 Valor pago: {valorPago}\n📆 Data: {dataPagamento}\n\n💰 Saldo restante da dívida: R$ 0,00\nSua dívida foi quitada. Obrigado pela confiança!`,
 plano_7:`👋 Olá {nome}!\n\n⏰ Seu plano CredTop {plano} vence em 7 dias ({vencimento}).\n💵 Valor: {valor}\nRenove para continuar usando o sistema sem interrupção. Obrigado!`,
 plano_3:`👋 Olá {nome}!\n\n⏰ Seu plano CredTop {plano} vence em 3 dias ({vencimento}).\n💵 Valor: {valor}\nRenove para continuar usando o sistema sem interrupção. Obrigado!`,
 plano_1:`👋 Olá {nome}!\n\n🚨 Seu plano CredTop {plano} vence amanhã ({vencimento}).\n💵 Valor: {valor}\nRenove hoje para não perder o acesso. Obrigado!`,
 plano_vencido:`👋 Olá {nome}!\n\n🚨 Seu plano CredTop {plano} venceu em {vencimento}.\n💵 Valor para renovar: {valor}\nFale com a gente para reativar seu acesso. Obrigado!`,
 pagamento_juros:`👋 Olá {nome}!\n\n✅ Pagamento recebido!\n🔢 Contrato: #{contrato}\n💵 Valor pago: {valorPago}\n📆 Data: {dataPagamento}\n\nEsse pagamento cobriu {cobriu} (juros de {juros}{multaInfo}).\n💰 Saldo corrigido restante da dívida: {saldo}\n📅 Vencimento: {vencimento}\n\nLembrando que a cada dia de atraso gera uma multa de R$10,00.\nObrigado!`};
function waTemplates(owner){const rows=ent(owner,'wa_templates');const saved=rows.find(x=>x.id==='templates')||rows[0]||{};
 return{...WA_DEFAULTS,...(saved.templates||saved)}}
function renderWa(owner,kind,c,extra={}){const k=contractCalc(c),tpl=waTemplates(owner)[kind]||WA_DEFAULTS.lembrete;
 const pagoAgora=+extra.valorPago||0;
 const vars={nome:c.cliente||c.nome||'',data:dateBR(c.data||now()),contrato:c.numeroContrato||c.numero||c.id,
  valor:moneyBR(k.saldo||k.totalAtualizado),valorContrato:moneyBR(c.valor),total:moneyBR(k.totalAtualizado),
  parcelas:k.parcelas,parcela:extra.parcela||Math.min(k.parcelas,(c.pagamentos||[]).length+1),
  vencimento:dateBR(k.vencimento),vencimentoLongo:dateLong(k.vencimento),juros:moneyBR(k.juros),
  multa:moneyBR(k.multa),diasAtraso:k.diasAtraso,totalAtualizado:moneyBR(k.totalAtualizado),
  valorPago:moneyBR(pagoAgora),saldo:moneyBR(k.saldo),dataPagamento:dateBR(extra.dataPagamento||now()),
  atrasoInfo:k.diasAtraso?`⚠️ Atraso: ${k.diasAtraso} dia(s) • Multa acumulada: ${moneyBR(k.multa)} • Total atualizado: ${moneyBR(k.totalAtualizado)}\n`:'',
  multaInfo:k.multa?` + multa de ${moneyBR(k.multa)}`:'',
  cobriu:extra.cobriu||'os juros',
  statusPagamento:k.saldo<=0?'🎉 Dívida quitada!':`Faltam ${moneyBR(k.saldo)} para quitar.`};
 return tpl.replace(/\{(\w+)\}/g,(m,key)=>vars[key]!==undefined?String(vars[key]):m)}
function planAlert(r,owner){if(!r.plan_expires)return null;const today=now().slice(0,10);
 const dias=Math.round((Date.parse(r.plan_expires)-Date.parse(today))/864e5);
 const kind=dias<0?'plano_vencido':dias<=1?'plano_1':dias<=3?'plano_3':dias<=7?'plano_7':null;if(!kind)return null;
 const vars={nome:r.name||'',plano:(r.plan||'').toUpperCase(),valor:moneyBR(r.plan_value),vencimento:dateBR(r.plan_expires),diasRestantes:dias};
 const tpl=waTemplates(owner)[kind]||WA_DEFAULTS[kind];
 const mensagem=tpl.replace(/\{(\w+)\}/g,(m,k)=>vars[k]!==undefined?String(vars[k]):m);
 return{resellerId:r.id,nome:r.name,whatsapp:r.whatsapp,plan:r.plan,plan_value:r.plan_value,plan_expires:r.plan_expires,diasRestantes:dias,kind,optIn:r.opt_in!==0,mensagem,whatsappLink:r.opt_in!==0?waLink(r.whatsapp,mensagem):null}}
function waLink(phone,msg){let tel=String(phone||'').replace(/\D/g,'');if(!tel)return null;if(tel.length<=11)tel='55'+tel;
 return 'https://wa.me/'+tel+'?text='+encodeURIComponent(msg)}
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
   db.prepare('INSERT INTO users(id,username,email,name,whatsapp,pass,role,status,plan,plan_value,plan_expires,owner_id,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(uid,ADMIN_USER,process.env.ADMIN_EMAIL||null,'Patrick','',hashPw(pw),'admin','aprovado','empresarial',0,null,null,now());
   u=db.prepare('SELECT * FROM users WHERE id=?').get(uid);
   db.exec('COMMIT');
  }catch(e){try{db.exec('ROLLBACK')}catch{} return err(res,409,'ADM já criado. Faça login.')}
  console.log('ADM criado no primeiro acesso:',ADMIN_USER);
  return send(res,201,{user:pub(u)},{'Set-Cookie':sessionCookie(req,u)})}
 if(p==='/api/auth/login'&&m==='POST'){const login=String(b.login||'').trim().toLowerCase();
  const u=db.prepare('SELECT * FROM users WHERE lower(username)=? OR lower(email)=?').get(login,login);
  if(!u||!okPw(b.password||'',u.pass))return err(res,401,'Usuário ou senha inválidos');
  if(u.role==='cliente')return err(res,403,'Cliente não acessa o painel');
  if(u.status!=='aprovado')return err(res,403,'Cadastro '+u.status);
  if(!canAccess(u))return err(res,403,'Plano expirado ou acesso do responsável bloqueado');
  return send(res,200,{user:pub(u)},{'Set-Cookie':sessionCookie(req,u)})}
 if(p==='/api/auth/logout'){const mm=(req.headers.cookie||'').match(/credtop_session=([^;]+)/);if(mm)db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha(mm[1]));return send(res,200,{ok:true},{'Set-Cookie':'credtop_session=;HttpOnly;Path=/;Max-Age=0'})}
 // Revendedor: cadastro com token convite uso único
 if(p==='/api/auth/reseller-register'&&m==='POST'){const tk=db.prepare("SELECT * FROM tokens WHERE token_hash=? AND purpose='reseller'").get(sha(b.token||''));
  if(!tk||tk.status!=='ativo')return err(res,400,'Token inválido ou já usado');
  if(!b.name||!b.email||!b.password||!b.whatsapp)return err(res,400,'Nome, e-mail, senha e WhatsApp obrigatórios');
  const plan=PLANS[b.plan]?b.plan:'gratis';
  try{const uid=id();db.prepare('INSERT INTO users(id,username,email,name,whatsapp,pass,role,status,plan,plan_value,plan_expires,owner_id,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(uid,b.email,b.email,b.name,b.whatsapp,hashPw(b.password),'reseller','pendente',plan,PLANS[plan].value,null,tk.owner_id,now());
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
 if(p==='/api/tokens'&&m==='POST'){if(!['admin','reseller','gerente'].includes(u.role))return err(res,403,'Sem permissão');if(b.purpose==='reseller'&&u.role!=='admin')return err(res,403,'Só ADM gera convite de revendedor');
  const t=crypto.randomBytes(24).toString('base64url');
  db.prepare('INSERT INTO tokens VALUES(?,?,?,?,?,?,?,?)').run(sha(t),b.purpose==='reseller'?'reseller':'docs',owner,JSON.stringify({clientName:b.clientName||'',whatsapp:b.whatsapp||'',plan:b.plan||''}),'ativo',null,null,now());
  return send(res,201,{token:t,purpose:b.purpose||'docs'})}
 if(p==='/api/tokens'&&m==='GET'){const rows=db.prepare('SELECT purpose,meta,status,used_at,submission,created,token_hash FROM tokens WHERE owner_id=? ORDER BY created DESC').all(owner);
  return send(res,200,rows.map(r=>({...r,meta:JSON.parse(r.meta||'{}'),submission:r.submission?JSON.parse(r.submission):null})))}
 mm=p.match(/^\/api\/tokens\/([a-f0-9]{64})\/(status)$/);
 if(mm&&m==='PATCH'){db.prepare('UPDATE tokens SET status=? WHERE token_hash=? AND owner_id=?').run(b.status,mm[1],owner);return send(res,200,{ok:true})}
 mm=p.match(/^\/api\/tokens\/([a-f0-9]{64})$/);
 if(mm&&m==='DELETE'){db.prepare('DELETE FROM tokens WHERE token_hash=? AND owner_id=?').run(mm[1],owner);return send(res,200,{ok:true})}
 mm=p.match(/^\/api\/files\/([a-f0-9]+\.(jpg|png|webp|pdf))$/);
 if(mm&&m==='GET'){const rows=db.prepare("SELECT submission FROM tokens WHERE owner_id=? AND submission IS NOT NULL").all(owner);
  if(!rows.some(r=>r.submission.includes(mm[1])))return err(res,404,'Arquivo não encontrado');
  const fp=path.join(UP,mm[1]);if(!fs.existsSync(fp))return err(res,404,'Arquivo removido');
  res.writeHead(200,{'Content-Type':Object.keys(MIME).find(k=>MIME[k]==='.'+mm[2]),'Content-Disposition':'inline'});return fs.createReadStream(fp).pipe(res)}
 // Revendedores (ADM): alertas de plano vencendo 7/3/1/vencido
 if(p==='/api/resellers/alerts'&&m==='GET'){if(u.role!=='admin')return err(res,403,'Só ADM');
  return send(res,200,db.prepare("SELECT * FROM users WHERE role='reseller' AND status='aprovado'").all().map(r=>planAlert(r,owner)).filter(Boolean).sort((a,b)=>a.diasRestantes-b.diasRestantes))}
 if(p==='/api/whatsapp/queue/generate-resellers'&&m==='POST'){if(u.role!=='admin')return err(res,403,'Só ADM');
  const existing=db.prepare('SELECT data FROM queue WHERE owner_id=?').all(owner).map(r=>JSON.parse(r.data)),out=[];
  for(const r of db.prepare("SELECT * FROM users WHERE role='reseller' AND status='aprovado'").all()){
   const a=planAlert(r,owner);if(!a||!a.optIn||!a.whatsapp)continue;
   if(existing.some(x=>x.type==='plano'&&x.resellerId===r.id&&x.kind===a.kind&&x.plan_expires===a.plan_expires))continue;
   const item={id:id(),type:'plano',...a,status:'pendente',createdAt:now()};
   db.prepare('INSERT INTO queue VALUES(?,?,?,?)').run(item.id,owner,JSON.stringify(item),now());out.push(item)}
  return send(res,201,out)}
 if(p==='/api/resellers'&&m==='GET'){if(u.role!=='admin')return err(res,403,'Só ADM');
  return send(res,200,db.prepare("SELECT * FROM users WHERE role='reseller' ORDER BY created DESC").all().map(x=>({...pub(x),contracts:ent(x.id,'contracts').length,limit:PLANS[x.plan]?.limit})))}
 mm=p.match(/^\/api\/resellers\/([^/]+)$/);
 if(mm&&m==='PATCH'){if(u.role!=='admin')return err(res,403,'Só ADM');const r=db.prepare('SELECT * FROM users WHERE id=?').get(mm[1]);if(!r)return err(res,404,'Não encontrado');
  const plan=PLANS[b.plan]?b.plan:r.plan;let exp=b.plan_expires!==undefined?b.plan_expires:r.plan_expires;
  if(b.renewDays){const d=new Date(Math.max(Date.now(),exp?Date.parse(exp):0)+b.renewDays*864e5);exp=d.toISOString().slice(0,10)}
  db.prepare('UPDATE users SET status=?,plan=?,plan_value=?,plan_expires=?,opt_in=? WHERE id=?').run(b.status||r.status,plan,b.plan_value!==undefined?b.plan_value:PLANS[plan].value,exp,b.opt_in!==undefined?(b.opt_in?1:0):(r.opt_in??1),r.id);
  return send(res,200,{ok:true})}
 // Usuários gerente/cobrador (ADM e revendedor criam os próprios, isolados por dono)
 if(p==='/api/users'&&m==='POST'){if(!['admin','reseller'].includes(u.role))return err(res,403,'Sem permissão');
  const role=b.role;if(!['gerente','cobrador'].includes(role))return err(res,400,'Função deve ser gerente ou cobrador');
  const username=String(b.username||b.email||'').trim().toLowerCase();
  if(!username||!String(b.name||'').trim())return err(res,400,'Nome e usuário de login obrigatórios');
  if(!b.password||String(b.password).length<6)return err(res,400,'Senha deve ter pelo menos 6 caracteres');
  const uid=id();try{db.prepare('INSERT INTO users(id,username,email,name,whatsapp,pass,role,status,plan,plan_value,plan_expires,owner_id,created,opt_in) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,1)').run(uid,username,b.email?String(b.email).trim().toLowerCase():null,String(b.name).trim(),b.whatsapp||'',hashPw(String(b.password)),role,'aprovado',null,0,null,u.id,now())}catch{return err(res,409,'Usuário já existe')}
  return send(res,201,pub(db.prepare('SELECT * FROM users WHERE id=?').get(uid)))}
 if(p==='/api/users'&&m==='GET'){if(!['admin','reseller','gerente'].includes(u.role))return err(res,403,'Sem permissão');
  let rows=db.prepare("SELECT * FROM users WHERE owner_id=? AND role IN ('gerente','cobrador') ORDER BY created DESC").all(owner);
  if(u.role==='gerente')rows=rows.filter(x=>x.role==='cobrador');
  return send(res,200,rows.map(pub))}
 mm=p.match(/^\/api\/users\/([^/]+)$/);
 if(mm&&(m==='PATCH'||m==='DELETE')){const t=db.prepare("SELECT * FROM users WHERE id=? AND owner_id=? AND role IN ('gerente','cobrador')").get(mm[1],owner);
  if(!t)return err(res,404,'Não encontrado');
  if(u.role==='gerente'&&t.role!=='cobrador')return err(res,403,'Gerente só gerencia cobradores');
  if(!['admin','reseller','gerente'].includes(u.role))return err(res,403,'Sem permissão');
  if(m==='DELETE'){db.prepare('DELETE FROM users WHERE id=?').run(t.id);db.prepare('DELETE FROM sessions WHERE user_id=?').run(t.id);return send(res,200,{ok:true})}
  if(b.password&&String(b.password).length<6)return err(res,400,'Senha deve ter pelo menos 6 caracteres');
  db.prepare('UPDATE users SET name=?,whatsapp=?,status=?,pass=? WHERE id=?').run(b.name||t.name,b.whatsapp!==undefined?b.whatsapp:t.whatsapp,b.status||t.status,b.password?hashPw(String(b.password)):t.pass,t.id);
  if(b.status&&b.status!=='aprovado')db.prepare('DELETE FROM sessions WHERE user_id=?').run(t.id);
  return send(res,200,pub(db.prepare('SELECT * FROM users WHERE id=?').get(t.id)))}
 // CRUD genérico isolado por dono
 mm=p.match(/^\/api\/(clients|contracts|expenses|gerentes|cobradores)(?:\/([^/]+))?$/);
 if(mm){const[,type,eid]=mm;
  if(u.role==='reseller'&&!['clients','contracts'].includes(type))return err(res,403,'Revendedor só gerencia clientes e contratos');
  if(u.role==='gerente'&&!['clients','contracts','expenses','cobradores'].includes(type))return err(res,403,'Sem permissão');
  if(u.role==='cobrador'&&!['clients','contracts'].includes(type))return err(res,403,'Sem permissão');
  if(m!=='GET'&&!['admin','reseller','gerente'].includes(u.role)&&!(u.role==='cobrador'&&m==='PUT'&&type==='contracts'))return err(res,403,'Sem permissão de escrita');
  if(m==='GET'&&!eid){let rows=ent(owner,type);if(type==='contracts')rows=rows.map(enrichContract);
   return send(res,200,rows)}
  if(m==='POST'){if(type==='contracts'&&u.role==='reseller'){const lim=PLANS[u.plan]?.limit??4;
    if(ent(owner,'contracts').filter(c=>!['cancelado','excluido'].includes(c.status)).length>=lim)return err(res,403,'Limite de contratos do plano atingido')}
   if(type==='contracts'){b.id=b.id||id();b.numeroContrato=reserveNumber(owner,b.id,b.numeroContrato);b.parcelas=+b.parcelas||1;
    if(b.optIn===undefined)b.optIn=!!b.optin;const saved=saveEnt(owner,type,b);
    if(b.cliente&&!ent(owner,'clients').some(c=>String(c.telefone||'')===String(b.telefone||'')&&b.telefone||String(c.nome||'').toLowerCase()===String(b.cliente).toLowerCase()))
     saveEnt(owner,'clients',{id:id(),nome:b.cliente,telefone:b.telefone||'',instagram:b.instagram||'',origem:'contrato'});const full=enrichContract(saved);
    return send(res,201,{...full,mensagemConfirmacao:renderWa(owner,'confirmacao',saved),whatsappLink:waLink(saved.telefone||saved.whatsapp,renderWa(owner,'confirmacao',saved))})}
   return send(res,201,saveEnt(owner,type,b))}
  if(m==='PUT'&&eid){if(type==='contracts'){const old=ent(owner,type).find(x=>x.id===eid);
     b.numeroContrato=reserveNumber(owner,eid,old?.numeroContrato||b.numeroContrato)}
    const saved=saveEnt(owner,type,{...b,id:eid});return send(res,200,type==='contracts'?enrichContract(saved):saved)}
  if(m==='DELETE'&&eid){db.prepare('DELETE FROM entities WHERE owner_id=? AND type=? AND id=?').run(owner,type,eid);return send(res,200,{ok:true})}}

 // Pagamento (parcial/juros/quitação) com saldo corrigido + mensagem
 mm=p.match(/^\/api\/contracts\/([^/]+)\/payments$/);
 if(mm&&m==='POST'){
  const c=ent(owner,'contracts').find(x=>x.id===mm[1]);if(!c)return err(res,404,'Contrato não encontrado');
  const valor=+b.valor;if(!(valor>0))return err(res,400,'Valor do pagamento obrigatório');
  const antes=contractCalc(c);const pag={id:id(),valor:+valor.toFixed(2),data:(b.data||now()).slice(0,10),createdAt:now()};
  c.pagamentos=[...(c.pagamentos||[]),pag];const depois=contractCalc(c);
  const jurosMulta=+(antes.juros+antes.multa).toFixed(2);
  const soJuros=valor<=jurosMulta&&depois.saldo>0;
  pag.cobriu=valor<=antes.multa?'a multa por atraso':soJuros?'os juros':'parte do saldo';
  if(depois.saldo<=0){c.status='quitado';c.recebido=true;c.recebidoEm=pag.data}
  else{c.status=c.status==='quitado'?'em dia':(c.status||'em dia');c.recebido=false}
  saveEnt(owner,'contracts',c);const full=enrichContract(c);
  const kind=depois.saldo<=0?'pagamento_quitado':soJuros?'pagamento_juros':'pagamento';
  const msg=renderWa(owner,kind,c,{valorPago:valor,dataPagamento:pag.data,cobriu:pag.cobriu});
  return send(res,201,{contract:full,pagamento:pag,soJuros,quitou:depois.saldo<=0,mensagem:msg,whatsappLink:waLink(c.telefone||c.whatsapp,msg)})}
 // Renderizar mensagem WhatsApp (confirmação/lembrete/pagamento)
 if(p==='/api/whatsapp/render'&&m==='POST'){const c=ent(owner,'contracts').find(x=>x.id===b.contractId);
  if(!c)return err(res,404,'Contrato não encontrado');
  const msg=renderWa(owner,b.kind||'lembrete',c,b);
  return send(res,200,{mensagem:msg,whatsappLink:waLink(c.telefone||c.whatsapp,msg),contract:enrichContract(c)})}
 if(p==='/api/reports/summary'){if(u.role==='cobrador')return err(res,403,'Sem permissão');const c=ent(owner,'contracts'),e=ent(owner,'expenses');
  const sum=(a,f)=>a.reduce((s,x)=>s+(+f(x)||0),0);
  return send(res,200,{contracts:c.length,capital:sum(c,x=>x.valor),receber:sum(c.filter(x=>x.status!=='quitado'),x=>contractCalc(x).saldo),multas:sum(c,x=>contractCalc(x).multa),despesas:sum(e,x=>x.valor),clientes:ent(owner,'clients').length})}
 // WhatsApp: templates + fila opt-in (envio manual wa.me / automação futura Cloud API)
 if(p==='/api/whatsapp/templates'&&m==='GET')return send(res,200,waTemplates(owner));
 if(p==='/api/whatsapp/templates'&&m==='POST'){const t={...waTemplates(owner),...(b.templates||b)};saveEnt(owner,'wa_templates',{id:'templates',templates:t});return send(res,201,t)}
 if(p==='/api/whatsapp/queue'&&m==='GET')return send(res,200,db.prepare('SELECT data FROM queue WHERE owner_id=? ORDER BY created DESC').all(owner).map(r=>JSON.parse(r.data)));
 if(p==='/api/whatsapp/queue/generate'&&m==='POST'){const today=now().slice(0,10),out=[];
  const existing=db.prepare('SELECT data FROM queue WHERE owner_id=?').all(owner).map(r=>JSON.parse(r.data));
  for(const c0 of ent(owner,'contracts')){const c=enrichContract(c0);
   if(!c.optIn||!c.whatsapp||['quitado','cancelado','excluido'].includes(c.status)||c.saldo<=0)continue;
   const due=c.vencimento;if(!due)continue;
   const kind=due<today?'atrasado':due===today?'hoje':due===new Date(Date.now()+864e5).toISOString().slice(0,10)?'amanha':null;
   if(!kind)continue;
   if(existing.some(x=>x.contractId===c.id&&x.kind===kind&&String(x.createdAt||'').slice(0,10)===today))continue;
   const msg=renderWa(owner,'lembrete',c0);
   const item={id:id(),contractId:c.id,numeroContrato:c.numeroContrato,nome:c.cliente||c.nome,whatsapp:c.whatsapp,
    valor:c.saldo,multa:c.multa,diasAtraso:c.diasAtraso,totalAtualizado:c.totalAtualizado,vencimento:due,kind,
    mensagem:msg,whatsappLink:waLink(c.whatsapp,msg),status:'pendente',optIn:true,createdAt:now()};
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
