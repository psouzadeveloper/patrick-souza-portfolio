'use strict';
/* CredTop backend — Node stdlib only (node:sqlite). Ponytail: zero deps. */
const http=require('http'),https=require('https'),net=require('net'),tls=require('tls'),fs=require('fs'),path=require('path'),crypto=require('crypto'),url=require('url');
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
CREATE TABLE IF NOT EXISTS contract_numbers(number TEXT PRIMARY KEY,owner_id TEXT,contract_id TEXT,created TEXT);
CREATE TABLE IF NOT EXISTS pix_settings(owner_id TEXT,provider TEXT,enabled INTEGER DEFAULT 0,is_default INTEGER DEFAULT 0,environment TEXT DEFAULT 'production',credentials_enc TEXT,meta TEXT,updated TEXT,PRIMARY KEY(owner_id,provider));
CREATE TABLE IF NOT EXISTS pix_charges(id TEXT PRIMARY KEY,owner_id TEXT,contract_id TEXT,provider TEXT,external_id TEXT,amount REAL,status TEXT,qr_payload TEXT,qr_image TEXT,payment_url TEXT,expires_at TEXT,idempotency_key TEXT UNIQUE,created TEXT,updated TEXT);
CREATE TABLE IF NOT EXISTS webhook_events(id TEXT PRIMARY KEY,provider TEXT,owner_id TEXT,external_id TEXT,created TEXT);
CREATE TABLE IF NOT EXISTS email_queue(id TEXT PRIMARY KEY,owner_id TEXT,data TEXT,created TEXT);`);
const PLANS={gratis:{limit:4,value:0},basico:{limit:40,value:44.9},profissional:{limit:100,value:89.9},empresarial:{limit:Infinity,value:159.9}};
const id=()=>crypto.randomUUID(),now=()=>new Date().toISOString(),sha=s=>crypto.createHash('sha256').update(s).digest('hex');
const hashPw=p=>{const s=crypto.randomBytes(16).toString('hex');return s+':'+crypto.scryptSync(p,s,64).toString('hex')};
const okPw=(p,h)=>{if(!h)return false;const[s,x]=h.split(':');return crypto.timingSafeEqual(Buffer.from(x,'hex'),crypto.scryptSync(p,s,64))};
try{db.exec('ALTER TABLE users ADD COLUMN opt_in INTEGER DEFAULT 1')}catch{}
db.exec("UPDATE users SET plan_expires=NULL,plan_value=0 WHERE role='reseller' AND plan='gratis'"); // grátis: sem vencimento
const pub=u=>u&&({id:u.id,username:u.username,email:u.email,name:u.name,whatsapp:u.whatsapp,role:u.role,status:u.status,plan:u.plan,plan_value:u.plan==='gratis'?0:u.plan_value,plan_expires:u.plan==='gratis'?null:u.plan_expires,owner_id:u.owner_id,opt_in:u.opt_in!==0,owner_role:u.owner_id?(db.prepare('SELECT role FROM users WHERE id=?').get(u.owner_id)||{}).role:null});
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
function body(req){return new Promise((res,rej)=>{let n=0,ch=[];req.on('data',d=>{n+=d.length;if(n>30e6){rej(Error('payload'));req.destroy()}ch.push(d)});req.on('end',()=>{req.rawBody=Buffer.concat(ch);try{res(ch.length?JSON.parse(req.rawBody): {})}catch{rej(Error('json'))}});req.on('error',rej)})}
function canAccess(u){if(!u||u.status!=='aprovado'||u.role==='cliente')return false;
 if(u.role==='reseller'&&u.plan!=='gratis'&&u.plan_expires&&u.plan_expires<now().slice(0,10))return false;
 if(['gerente','cobrador'].includes(u.role)&&u.owner_id){const o=db.prepare('SELECT * FROM users WHERE id=?').get(u.owner_id);
  if(!o||o.status!=='aprovado')return false;
  if(o.role==='reseller'&&o.plan!=='gratis'&&o.plan_expires&&o.plan_expires<now().slice(0,10))return false}
 return true}
function auth(req){db.prepare('DELETE FROM sessions WHERE expires<?').run(Date.now());const m=(req.headers.cookie||'').match(/credtop_session=([^;]+)/);if(!m)return null;
 const s=db.prepare('SELECT * FROM sessions WHERE token_hash=?').get(sha(m[1]));if(!s||s.expires<Date.now())return null;
 const u=db.prepare('SELECT * FROM users WHERE id=?').get(s.user_id);
 return canAccess(u)?u:null}
const ownerOf=u=>['admin','reseller'].includes(u.role)?u.id:(u.owner_id||u.id); // revenda isolada; gerente/cobrador/cliente no dono
const ent=(o,t)=>db.prepare('SELECT data FROM entities WHERE owner_id=? AND type=?').all(o,t).map(r=>decJson(r.data));
function saveEnt(o,t,obj){obj.id=obj.id||id();db.prepare('INSERT INTO entities VALUES(?,?,?,?,?,?) ON CONFLICT(owner_id,type,id) DO UPDATE SET data=excluded.data,updated=excluded.updated').run(obj.id,o,t,encJson(obj),now(),now());return obj}

/* Contratos: número único global. Produção: teto legal CET 12%/ano; multa mora 2% + 1%/mês. */
const legalRate=d=>Math.pow(1.12,(+d||0)/365)-1;
const moneyBR=v=>'R$ '+(+v||0).toLocaleString('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2});
const dateBR=d=>d?String(d).slice(0,10).split('-').reverse().join('/'):'';
const dateLong=d=>{if(!d)return'';const dt=new Date(String(d).slice(0,10)+'T12:00:00Z');return dt.toLocaleDateString('pt-BR',{day:'numeric',month:'long',year:'numeric',timeZone:'UTC'})};
function contractCalc(c,todayStr=now().slice(0,10)){
 const valor=+c.valor||0,rate=Math.min(c.taxa!==undefined&&c.taxa!==null?+c.taxa:legalRate(c.prazo),legalRate(c.prazo)),juros=c.juros!==undefined&&c.juros!==null?+c.juros:+(valor*rate).toFixed(2);
 const base=+(c.totalBase??c.total??(valor+juros)).toFixed(2);
 let venc=c.vencimento?String(c.vencimento).slice(0,10):null;
 if(!venc&&c.data){const d=new Date(String(c.data).slice(0,10)+'T12:00:00Z');d.setUTCDate(d.getUTCDate()+(+c.prazo||0));venc=d.toISOString().slice(0,10)}
 const quitado=['quitado','cancelado','excluido','finalizado'].includes(c.status)||c.recebido===true&&!(c.pagamentos||[]).length;
 const diasAtraso=(!quitado&&venc&&venc<todayStr)?Math.round((Date.parse(todayStr)-Date.parse(venc))/864e5):0;
 const multa=diasAtraso?+(base*Math.min(2,c.multaPct??2)/100+base*0.01*diasAtraso/30).toFixed(2):0,totalAtualizado=+(base+multa).toFixed(2);
 const pagamentos=Array.isArray(c.pagamentos)?c.pagamentos:[];
 let pago=+pagamentos.reduce((a,x)=>a+(+x.valor||0),0).toFixed(2);
 if(c.recebido===true&&!pagamentos.length)pago=base;
 const saldo=Math.max(0,+(totalAtualizado-pago).toFixed(2));
 return{juros,totalBase:base,vencimento:venc,diasAtraso,multaDiaria:0,multaPct:Math.min(2,c.multaPct??2),cetAA:c.cetAA??null,multa,totalAtualizado,pago,saldo,parcelas:+c.parcelas||1}}
function enrichContract(c){const k=contractCalc(c);return{...c,...k,total:k.totalBase,whatsapp:c.whatsapp||c.telefone||'',optIn:!!(c.optIn??c.optin)}}
function reserveNumber(owner,contractId,wanted){const existing=db.prepare('SELECT number FROM contract_numbers WHERE contract_id=?').get(contractId);if(existing)return existing.number;
 const tryNum=n=>{try{db.prepare('INSERT INTO contract_numbers VALUES(?,?,?,?)').run(String(n),owner,contractId,now());return String(n)}catch{return null}};
 if(wanted){const row=db.prepare('SELECT * FROM contract_numbers WHERE number=?').get(String(wanted));
  if(row&&row.contract_id===contractId)return String(wanted);
  const got=tryNum(wanted);if(got)return got}
 for(let i=0;i<50;i++){const n=String(crypto.randomInt(100000000,1000000000));const got=tryNum(n);if(got)return got}
 throw Error('Não foi possível gerar número de contrato')}

/* Nota promissória digital c/ garantia (>R$600): juros configurável até teto legal
   12%/ano (mútuo civil), CET explícito, multa de mora 2% (CDC art.52 §1º),
   assinatura eletrônica privada (CPF+selfie+código+IP+hash+trilha), 2 testemunhas.
   Advogado/Contador: acima do teto é BLOQUEADO no servidor. */
const MAX_RATE_AA=12;
const SITE_DEFAULT={brandName:'CredTop',slogan:'Crédito com confiança',logoDataUrl:'',whatsapp:'5535998176644',
 colors:{primary:'#063763',accent:'#ffb020',background:'#f6faff',text:'#16283d'},
 heroEyebrow:'Atendimento humano • Todo o Brasil',heroTitle:'Dinheiro rápido, atendimento humano antes de contratar',
 heroSubtitle:'Empréstimos de R$ 300 a R$ 1.500, pessoal ou com cartão de crédito. Fale com um atendente e receba as condições por escrito.',
 ctaText:'Falar com atendente',tiposText:'Escolha a opção e receba orientação do atendente antes de contratar. Condições, CET e encargos são apresentados por escrito no contrato.',
 documentosText:'Depois do primeiro contato no WhatsApp, o atendente envia um link exclusivo para envio dos documentos. Cada link é de uso único. Sem os documentos, o crédito não é liberado.',
 comoText:'',faqText:'',revendasTitle:'Revendas — contrate o sistema',revendasText:'Gerencie seus próprios contratos em painel isolado, com documentos por link, equipe e lembretes.',
 termosText:'A solicitação não garante aprovação. Antes de contratar, o cliente recebe por escrito valor, prazo, vencimento, juros, CET, multa de mora de até 2%, juros de mora e total devido. Não cobramos taxa antecipada para análise.',
 privacidadeText:'Dados e documentos são usados para análise, contratação, cobrança e obrigações legais, com acesso restrito e links de uso único. Não vendemos dados pessoais.',
 atendimentoMsg:'Olá! Quero fazer uma simulação com um atendente (empréstimo pessoal ou com cartão de crédito). Pode me passar as condições por escrito antes de contratar?',
 planoMsg:'Olá! Quero o sistema.\nPlano escolhido: {plano}\nValor: {valor}\nLimite: {limite}',
 plans:[{name:'Grátis',price:'R$ 0',period:'/sempre',limit:'Até 4 contratos',features:'Checklist de documentos\nDashboard\nRelatórios simples\nWhatsApp\nSuporte por e-mail'},
 {name:'Básico',price:'R$ 44,90',period:'/mês',limit:'Até 40 contratos',features:'Checklist de documentos\nDashboard\nRelatórios completos\nWhatsApp\nSuporte WhatsApp'},
 {name:'Profissional',price:'R$ 89,90',period:'/mês',limit:'Até 100 contratos',features:'Checklist de documentos\nDashboard\nRelatórios completos\nWhatsApp\nSuporte WhatsApp'},
 {name:'Empresarial',price:'R$ 159,90',period:'/mês',limit:'Contratos ilimitados',features:'Checklist de documentos\nDashboard\nRelatórios completos\nWhatsApp\nSuporte WhatsApp'}]};
function siteSettings(owner){const s=ent(owner,'site_settings').find(x=>x.id==='site');return{...SITE_DEFAULT,...(s||{}),colors:{...SITE_DEFAULT.colors,...(s?.colors||{})},plans:s?.plans?.length?s.plans:SITE_DEFAULT.plans}}
function validateSite(b){const str=(v,max)=>String(v??'').slice(0,max),color=v=>/^#[0-9a-fA-F]{6}$/.test(v||'')?v:null;
 const out={id:'site',brandName:str(b.brandName,60)||'CredTop',slogan:str(b.slogan,100),whatsapp:(()=>{let d=digits(b.whatsapp);if(d.length===10||d.length===11)d='55'+d;return d.slice(0,15)})(),
  colors:{primary:color(b.colors?.primary)||SITE_DEFAULT.colors.primary,accent:color(b.colors?.accent)||SITE_DEFAULT.colors.accent,
  background:color(b.colors?.background)||SITE_DEFAULT.colors.background,text:color(b.colors?.text)||SITE_DEFAULT.colors.text},
  heroEyebrow:str(b.heroEyebrow,120),heroTitle:str(b.heroTitle,180),heroSubtitle:str(b.heroSubtitle,500),ctaText:str(b.ctaText,60),
  tiposText:str(b.tiposText,800),documentosText:str(b.documentosText,800),comoText:str(b.comoText,800),faqText:str(b.faqText,800),
  revendasTitle:str(b.revendasTitle,140),revendasText:str(b.revendasText,800),termosText:str(b.termosText,3000),privacidadeText:str(b.privacidadeText,3000),
  atendimentoMsg:str(b.atendimentoMsg,800),planoMsg:str(b.planoMsg,800),logoDataUrl:''};
 if(!/^55\d{10,11}$/.test(out.whatsapp))throw Object.assign(Error('WhatsApp de contato inválido: informe DDD + número'),{status:400});
 if(b.logoDataUrl){const m=String(b.logoDataUrl).match(/^data:(image\/(png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
  if(!m)throw Object.assign(Error('Logo deve ser PNG, JPG ou WebP'),{status:400});
  const buf=Buffer.from(m[3],'base64');if(buf.length>500000)throw Object.assign(Error('Logo acima de 500 KB'),{status:413});
  if(!validMagic(m[1],buf))throw Object.assign(Error('Conteúdo da logo não confere com o tipo'),{status:400});
  out.logoDataUrl='data:'+m[1]+';base64,'+buf.toString('base64')}
 out.plans=(Array.isArray(b.plans)?b.plans:[]).slice(0,8).map(x=>({name:str(x.name,60),price:str(x.price,40),period:str(x.period,30),limit:str(x.limit,80),features:str(x.features,1000)})).filter(x=>x.name);
 if(!out.plans.length)out.plans=SITE_DEFAULT.plans;return out}
function creditorProfile(owner){return ent(owner,'creditor_profile')[0]||{id:'profile',nome:'',documento:'',endereco:'',cidadeUf:''}}
/* Condições de trabalho por dono (ADM/revenda): dias de recebimento + % do período.
   Advogado/Contador: CET anualizado <=12%/ano (mútuo civil), multa de mora 2% (CDC),
   mora 1%/mês. Acima do teto o servidor bloqueia; contrato guarda snapshot. */
const maxPctForDays=d=>(Math.pow(1+MAX_RATE_AA/100,d/365)-1)*100;
const cetFor=(days,percent)=>(Math.pow(1+percent/100,365/days)-1)*100;
function lendingView(owner){const saved=ent(owner,'lending_settings').find(x=>x.id==='lending');
 if(saved&&saved.configured)return{...saved,cardTerms:saved.cardTerms?.length?saved.cardTerms:saved.terms};
 const sug=[15,20,30].map(days=>({days,percent:+maxPctForDays(days).toFixed(3),maxPercent:+maxPctForDays(days).toFixed(3),cetAA:MAX_RATE_AA}));
 return{id:'lending',configured:false,multaPct:2,moraMesPct:1,maxRateAA:MAX_RATE_AA,terms:sug,cardTerms:sug}}
function validateTerms(terms,label){if(!Array.isArray(terms)||!terms.length||terms.length>6)throw Object.assign(Error('Informe de 1 a 6 opções de dias de recebimento ('+label+')'),{status:400});
 const seen=new Set(),out=[];
 for(const t of terms){const days=+t.days,percent=+t.percent;
  if(!Number.isInteger(days)||days<1||days>365)throw Object.assign(Error('Dias de recebimento devem ser inteiro entre 1 e 365'),{status:400});
  if(seen.has(days))throw Object.assign(Error('Dias de recebimento duplicados: '+days),{status:400});seen.add(days);
  if(!(percent>=0))throw Object.assign(Error('Porcentagem inválida para '+days+' dias'),{status:400});
  const max=maxPctForDays(days),cet=cetFor(days,percent);
  if(percent>max+1e-9||cet>MAX_RATE_AA+1e-6)throw Object.assign(Error(`Porcentagem de ${percent}% em ${days} dias equivale a CET de ${cet.toFixed(2)}% ao ano, acima do teto legal de 12% ao ano (máximo ${max.toFixed(3)}% nesse prazo)`),{status:400});
  out.push({days,percent:+percent.toFixed(6),maxPercent:+max.toFixed(6),cetAA:+cet.toFixed(6)})}
 return out.sort((a,b)=>a.days-b.days)}
function validateLending(b){if(b.multaPct!==undefined&&+b.multaPct>2)throw Object.assign(Error('Multa de mora acima de 2% é bloqueada (CDC)'),{status:400});
 const terms=validateTerms(b.terms,'pessoal');
 const cardTerms=validateTerms(b.cardTerms?.length?b.cardTerms:b.terms,'cartão de crédito');
 return{id:'lending',configured:true,terms,cardTerms,multaPct:2,moraMesPct:1,maxRateAA:MAX_RATE_AA,updatedAt:now()}}
function applyLending(owner,c){const cfg=lendingView(owner);
 if(!cfg.configured)throw Object.assign(Error('Primeiro acesso: configure as porcentagens e os dias de recebimento antes de criar contratos'),{status:403,code:'LENDING_SETUP_REQUIRED'});
 const tipo=c.tipo==='cartao'?'cartao':'pessoal';c.tipo=tipo;
 const options=tipo==='cartao'?cfg.cardTerms:cfg.terms;
 const term=options.find(t=>t.days===+c.prazo);
 if(!term)throw Object.assign(Error('Prazo de '+c.prazo+' dias não está nas opções configuradas para '+(tipo==='cartao'?'cartão':'pessoal')+' ('+options.map(t=>t.days).join(', ')+' dias)'),{status:400});
 const valor=+c.valor||0,juros=+(valor*term.percent/100).toFixed(2);
 Object.assign(c,{prazo:term.days,taxa:term.percent/100,percent:term.percent,juros,totalBase:+(valor+juros).toFixed(2),
  total:+(valor+juros).toFixed(2),cetAA:term.cetAA,rateAA:term.cetAA,multaPct:2,moraMesPct:1,
  lendingTerm:{tipo,days:term.days,percent:term.percent,cetAA:term.cetAA}});return c}
function noteCalc(valor,dias,rateAA){const juros=+(valor*(Math.pow(1+rateAA/100,dias/365)-1)).toFixed(2);
 return{juros,total:+(valor+juros).toFixed(2),cetAA:rateAA,multaPct:2,moraMesPct:1}}
function noteText(n){const c=n.credor,d=n.devedor;
 return['NOTA PROMISSORIA DIGITAL COM GARANTIA','',
 'No. '+n.numero+'  Contrato: #'+(n.numeroContrato||'-')+'  Emissao: '+dateBR(n.created),
 'Vencimento: '+dateBR(n.vencimento),'',
 'Credor (beneficiario): '+c.nome+' - '+(digits(c.documento).length>11?'CNPJ ':'CPF ')+(c.documento||'-'),
 c.endereco?('Endereco: '+c.endereco+(c.cidadeUf?' - '+c.cidadeUf:'')):'',
 'Devedor (emitente): '+d.nome+' - CPF '+(d.cpf||'-'),
 d.endereco?('Endereco: '+d.endereco+(d.cidadeUf?' - '+d.cidadeUf:'')):'',
 'Telefone: '+(d.telefone||'-'),'', 
 'Pelo presente instrumento, o devedor promete pagar ao credor, no vencimento acima,',
 'a quantia de '+moneyBR(n.total)+' ('+moneyBR(n.valor)+' de principal + '+moneyBR(n.juros)+' de juros).',
 'Prazo: '+n.dias+' dias. Juros remuneratorios: '+n.rateAA+'% ao ano. CET: '+n.cetAA+'% ao ano',
 '(sem tarifas adicionais; CET = taxa efetiva anual da operacao).',
 'Atraso: multa de mora de 2% sobre a prestacao + juros de mora de 1% ao mes,',
 'sem capitalizacao vedada e sem cobranca constrangedora (CDC).','',
 'Garantia: '+(n.garantia||'-'),
 'Garantia real (hipoteca/alienacao fiduciaria) so vale contra terceiros com forma e',
 'registro proprios; vedado pacto comissorio (ficar automaticamente com o bem).','',
 'Testemunha 1: '+n.testemunhas[0].nome+' - CPF '+n.testemunhas[0].cpf,
 'Testemunha 2: '+n.testemunhas[1].nome+' - CPF '+n.testemunhas[1].cpf,'',
 'Assinatura eletronica privada do devedor (CPF + selfie + codigo + IP + hash + trilha),',
 'nos termos da MP 2.200-2/2001 e da Lei 14.063/2020.',
 n.assinatura?('ASSINADO em '+n.assinatura.at+' IP '+n.assinatura.ip+' CPF '+n.assinatura.cpf):'AGUARDANDO ASSINATURA',
 n.assinatura?('Hash da assinatura: '+n.assinatura.hash):'',
 'Hash do documento: '+n.hash].filter(x=>x!=='').join('\n')}
function makePdf(text){const esc=t=>t.normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/\\/g,'\\\\').replace(/\(/g,'\\(').replace(/\)/g,'\\)');
 const lines=[];for(const raw of text.split('\n')){let l=raw;while(l.length>95){lines.push(l.slice(0,95));l=l.slice(95)}lines.push(l)}
 const stream='BT /F1 11 Tf 50 800 Td 14 TL '+lines.map(l=>'('+esc(l)+') Tj T*').join(' ')+' ET';
 const objs=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
  '<< /Length '+Buffer.byteLength(stream)+' >>\nstream\n'+stream+'\nendstream',
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
 let pdf='%PDF-1.4\n',off=[];objs.forEach((o,i)=>{off.push(Buffer.byteLength(pdf));pdf+=(i+1)+' 0 obj\n'+o+'\nendobj\n'});
 const xref=Buffer.byteLength(pdf);pdf+='xref\n0 '+(objs.length+1)+'\n0000000000 65535 f \n'+off.map(o=>String(o).padStart(10,'0')+' 00000 n ').join('\n')+'\ntrailer\n<< /Size '+(objs.length+1)+' /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF';
 return Buffer.from(pdf)}
function publicBase(req){const base=(process.env.PUBLIC_API||'').replace(/\/$/,'');if(base)return base;
 const proto=req.headers['x-forwarded-proto']||'http';return proto+'://'+(req.headers.host||'localhost')}


/* Minuta DOC editável (>R$600): baixa, edita, sobe de novo; servidor valida
   conteúdo/teto antes de liberar assinatura opcional — editar p/ burlar é recusado. */
function minutaText(n){return ['CONTRATO PARTICULAR DE MUTUO DE DINHEIRO COM GARANTIA','',
 'Credor (Mutuante): '+n.credor.nome+', '+(digits(n.credor.documento).length>11?'CNPJ ':'CPF ')+n.credor.documento+(n.credor.endereco?', residente/sediado em '+n.credor.endereco:'')+(n.credor.cidadeUf?' - '+n.credor.cidadeUf:'')+'.',
 'Devedor (Mutuario): '+n.devedor.nome+', CPF '+(n.devedor.cpf||'-')+(n.devedor.endereco?', residente em '+n.devedor.endereco:'')+(n.devedor.cidadeUf?' - '+n.devedor.cidadeUf:'')+'.','',
 'Clausula 1a - Objeto: o Credor empresta ao Devedor '+moneyBR(n.valor)+', via Pix/TED para conta do Devedor, servindo o comprovante como prova da entrega.',
 'Clausula 2a - Prazo, juros e CET: pagamento de '+moneyBR(n.total)+' em '+n.dias+' dias, vencimento em '+dateBR(n.vencimento)+'. Juros remuneratorios de '+n.rateAA+'% ao ano. CET: '+n.cetAA+'% ao ano (sem tarifas adicionais).',
 'Clausula 3a - Garantia: '+n.garantia+'. Garantia real so vale contra terceiros com forma e registro proprios; vedado pacto comissorio.',
 'Clausula 4a - Atraso: multa de mora de 2% sobre a prestacao + juros de mora de 1% ao mes, sem capitalizacao vedada e sem cobranca constrangedora (CDC).',
 'Clausula 5a - Assinatura eletronica privada (CPF, selfie, codigo, IP, hash e trilha; MP 2.200-2/2001 e Lei 14.063/2020), com 2 testemunhas, buscando os requisitos do CPC art. 784, III. Foro: '+(n.credor.cidadeUf||'domicilio do devedor')+'.','',
 'Testemunha 1: '+n.testemunhas[0].nome+' - CPF '+n.testemunhas[0].cpf,
 'Testemunha 2: '+n.testemunhas[1].nome+' - CPF '+n.testemunhas[1].cpf,'',
 'Numero da minuta: '+n.numero+'  Contrato: #'+(n.numeroContrato||'-')+'  Hash: '+n.hash].join('\n')}
function minutaDoc(n){const esc=t=>String(t).replace(/&/g,'&amp;').replace(/</g,'&lt;');
 return '<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word"><head><meta charset="utf-8"><title>Minuta CredTop</title></head><body style="font-family:Calibri,Arial;font-size:12pt;line-height:1.5">'
 +minutaText(n).split('\n').map((l,i)=>i===0?'<h2 style="text-align:center">'+esc(l)+'</h2>':'<p>'+esc(l)+'</p>').join('')+'</body></html>'}
function stripDoc(t){return String(t||'').replace(/<style[\s\S]*?<\/style>/gi,' ').replace(/<[^>]+>/g,' ')
 .replace(/&nbsp;/g,' ').replace(/&amp;/g,'&').replace(/\s+/g,' ').trim()}
function validateMinuta(min,content){const text=stripDoc(content),low=text.toLowerCase(),erros=[];
 const norm=t=>String(t||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');
 const nlow=norm(text);
 if(text.length<400)erros.push('documento curto demais');
 if(!nlow.includes(norm(min.credor.nome)))erros.push('credor ausente/alterado');
 if(!text.includes(min.credor.documento)&&digits(text).indexOf(digits(min.credor.documento))<0)erros.push('CPF/CNPJ do credor ausente');
 if(!nlow.includes(norm(min.devedor.nome)))erros.push('devedor ausente/alterado');
 if(min.devedor.cpf&&digits(text).indexOf(digits(min.devedor.cpf))<0)erros.push('CPF do devedor ausente');
 if(!nlow.includes('cet'))erros.push('CET ausente (obrigatorio)');
 if(!/multa[^.]{0,40}2\s*%/.test(nlow))erros.push('multa de mora de 2% ausente/alterada');
 if(!nlow.includes(norm(min.garantia).slice(0,30)))erros.push('garantia ausente/alterada');
 for(const t of min.testemunhas)if(digits(text).indexOf(digits(t.cpf))<0)erros.push('testemunha '+t.nome+' ausente');
 // valores R$: nenhum pode passar do total legal da minuta
 const vals=[...text.matchAll(/R\$\s*([\d.]+,\d{2})/g)].map(m=>parseFloat(m[1].replace(/\./g,'').replace(',','.')));
 if(!vals.length)erros.push('nenhum valor R$ encontrado');
 if(vals.some(v=>v>min.total+0.01))erros.push('valor acima do teto legal da minuta ('+moneyBR(min.total)+')');
 if(!vals.some(v=>Math.abs(v-min.total)<=0.01))erros.push('total devido '+moneyBR(min.total)+' ausente/alterado');
 // percentuais: juros/CET <=12%/ano; multa 2%; mora 1%/mes
 for(const m of text.matchAll(/(\d+(?:[.,]\d+)?)\s*%\s*(ao ano|a\.a\.)/gi))
  if(parseFloat(m[1].replace(',','.'))>MAX_RATE_AA)erros.push('taxa anual acima de 12%: '+m[0]);
 for(const m of text.matchAll(/(\d+(?:[.,]\d+)?)\s*%\s*(ao mes|a\.m\.)/gi))
  if(parseFloat(m[1].replace(',','.'))>1)erros.push('taxa mensal acima de 1%: '+m[0]);
 return{ok:!erros.length,erros,text}}

const WA_DEFAULTS={
 confirmacao:`👋 Olá {nome} !\n\nSeu contrato foi criado, veja os detalhes!\n📆 Data: {data}\n\n🔢 Nº do contrato: {contrato}\n💵 Valor: {valor}\n🔢 Nº Parcelas: {parcelas}\n📅 Vencimento: {vencimento}\n💰 Total a pagar: {total}\n\nDINHEIRO EMPRESTADO NAO É DADO, NAO ATRAZE PRA NAO GERAR CONSTRANGIMENTO E MULTA DE MORA DE 2% + JUROS DE MORA DE 1% AO MES`,
 lembrete:`Falaê, {nome}!\n\nEstou entrando em contato sobre a parcela {parcela}/{parcelas} do contrato #{contrato}.\n\n📋 *Detalhes da Parcela*\nValor: {valor}\nVencimento: {vencimentoLongo}\n{atrasoInfo}\nRealize o pagamento até a data de vencimento para evitar juros e multas.\nMantenha seu crédito em dia e continue aproveitando nossos serviços!\n\nLembrando: atraso gera multa de mora de 2% + juros de mora de 1% ao mês\n\nOBRIGADO`,
 pagamento:`👋 Olá {nome}!\n\n✅ Pagamento recebido!\n🔢 Contrato: #{contrato}\n💵 Valor pago: {valorPago}\n📆 Data: {dataPagamento}\n\n💰 Saldo restante da dívida: {saldo}\n{statusPagamento}\n\nObrigado!`,
 pagamento_quitado:`👋 Olá {nome}!\n\n✅ Pagamento recebido e contrato QUITADO! 🎉\n🔢 Contrato: #{contrato}\n💵 Valor pago: {valorPago}\n📆 Data: {dataPagamento}\n\n💰 Saldo restante da dívida: R$ 0,00\nSua dívida foi quitada. Obrigado pela confiança!`,
 plano_7:`👋 Olá {nome}!\n\n⏰ Seu plano CredTop {plano} vence em 7 dias ({vencimento}).\n💵 Valor: {valor}\nRenove para continuar usando o sistema sem interrupção. Obrigado!`,
 plano_3:`👋 Olá {nome}!\n\n⏰ Seu plano CredTop {plano} vence em 3 dias ({vencimento}).\n💵 Valor: {valor}\nRenove para continuar usando o sistema sem interrupção. Obrigado!`,
 plano_1:`👋 Olá {nome}!\n\n🚨 Seu plano CredTop {plano} vence amanhã ({vencimento}).\n💵 Valor: {valor}\nRenove hoje para não perder o acesso. Obrigado!`,
 plano_vencido:`👋 Olá {nome}!\n\n🚨 Seu plano CredTop {plano} venceu em {vencimento}.\n💵 Valor para renovar: {valor}\nFale com a gente para reativar seu acesso. Obrigado!`,
 pagamento_juros:`👋 Olá {nome}!\n\n✅ Pagamento recebido!\n🔢 Contrato: #{contrato}\n💵 Valor pago: {valorPago}\n📆 Data: {dataPagamento}\n\nEsse pagamento cobriu {cobriu} (juros de {juros}{multaInfo}).\n💰 Saldo corrigido restante da dívida: {saldo}\n📅 Vencimento: {vencimento}\n\nLembrando: atraso gera multa de mora de 2% + juros de mora de 1% ao mês.\nObrigado!`};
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
  cobriu:extra.cobriu||'os juros',pixInfo:extra.pixInfo||'',
  statusPagamento:k.saldo<=0?'🎉 Dívida quitada!':`Faltam ${moneyBR(k.saldo)} para quitar.`};
 return tpl.replace(/\{(\w+)\}/g,(m,key)=>vars[key]!==undefined?String(vars[key]):m)}
function planAlert(r,owner){if(r.plan==='gratis'||!r.plan_expires)return null;const today=now().slice(0,10);
 const dias=Math.round((Date.parse(r.plan_expires)-Date.parse(today))/864e5);
 const kind=dias<0?'plano_vencido':dias<=1?'plano_1':dias<=3?'plano_3':dias<=7?'plano_7':null;if(!kind)return null;
 const vars={nome:r.name||'',plano:(r.plan||'').toUpperCase(),valor:moneyBR(r.plan_value),vencimento:dateBR(r.plan_expires),diasRestantes:dias};
 const tpl=waTemplates(owner)[kind]||WA_DEFAULTS[kind];
 const mensagem=tpl.replace(/\{(\w+)\}/g,(m,k)=>vars[k]!==undefined?String(vars[k]):m);
 return{resellerId:r.id,nome:r.name,whatsapp:r.whatsapp,plan:r.plan,plan_value:r.plan_value,plan_expires:r.plan_expires,diasRestantes:dias,kind,optIn:r.opt_in!==0,mensagem,whatsappLink:r.opt_in!==0?waLink(r.whatsapp,mensagem):null}}
function waLink(phone,msg){let tel=String(phone||'').replace(/\D/g,'');if(!tel)return null;if(tel.length<=11)tel='55'+tel;
 return 'https://wa.me/'+tel+'?text='+encodeURIComponent(msg)}

/* Fila WhatsApp criptografada em repouso + envio oficial opcional (Meta Cloud API).
   Pagamento via API: webhook/refresh credita 1x, atualiza contrato e enfileira
   a mensagem de pagamento (opt-in) na mesma transação; envio oficial só se o
   dono configurou credenciais próprias. Sem config: fila pendente p/ wa.me. */
const queueParse=r=>decJson(r.data,null)||{};
const queueAll=owner=>db.prepare('SELECT data FROM queue WHERE owner_id=? ORDER BY created DESC').all(owner).map(queueParse);
const queueInsert=(owner,item)=>db.prepare('INSERT OR IGNORE INTO queue VALUES(?,?,?,?)').run(item.id,owner,encJson(item),item.createdAt||now());
const queueSave=(owner,item)=>db.prepare('UPDATE queue SET data=? WHERE id=? AND owner_id=?').run(encJson(item),item.id,owner);
const queueGet=(owner,idq)=>{const r=db.prepare('SELECT data FROM queue WHERE id=? AND owner_id=?').get(idq,owner);return r?queueParse(r):null};
const WA_TEMPLATE_KINDS=['pagamento','lembrete','contrato','hoje','atrasado'];
const WA_SUGGESTED_TEMPLATES=[
 {kind:'pagamento',name:'credtop_pagamento_confirmado',body:'Olá {{1}}! Pagamento recebido do contrato #{{2}}: {{3}}. Saldo restante: {{4}}. Obrigado!',example:['Maria','123456789','R$ 100,00','R$ 0,00']},
 {kind:'lembrete',name:'credtop_lembrete_vencimento',body:'Olá {{1}}! Lembrete do contrato #{{2}}: valor {{3}}, vencimento em {{4}}. Se já pagou, desconsidere. Para parar de receber, responda SAIR.',example:['Maria','123456789','R$ 100,00','25/12/2026']},
 {kind:'contrato',name:'credtop_contrato_criado',body:'Olá {{1}}! Seu contrato #{{2}} foi criado: total {{3}}, vencimento {{4}}. Guarde este número. Para parar de receber, responda SAIR.',example:['Maria','123456789','R$ 706,55','25/01/2027']},
 {kind:'hoje',name:'credtop_vencimento_hoje',body:'Olá {{1}}! Seu contrato #{{2}} vence hoje: valor {{3}}, vencimento {{4}}. Se já pagou, desconsidere. Para parar de receber, responda SAIR.',example:['Maria','123456789','R$ 100,00','25/12/2026']}];
function waSettings(owner){const saved=ent(owner,'wa_settings').find(x=>x.id==='settings')||{};
 const templates={};for(const k of WA_TEMPLATE_KINDS)templates[k]=String(saved.templates?.[k]||'');
 if(!templates.pagamento&&saved.templateName)templates.pagamento=String(saved.templateName);
 const cfg={enabled:!!saved.enabled,phoneNumberId:String(saved.phoneNumberId||''),accessToken:String(saved.accessToken||''),
  wabaId:String(saved.wabaId||''),appSecret:String(saved.appSecret||''),verifyToken:String(saved.verifyToken||''),
  templateName:templates.pagamento,templates,templateLanguage:String(saved.templateLanguage||'pt_BR'),
  apiVersion:String(saved.apiVersion||'v21.0'),updatedAt:saved.updatedAt||null};
 if(!cfg.accessToken&&process.env.WHATSAPP_ACCESS_TOKEN&&process.env.WHATSAPP_PHONE_NUMBER_ID){
  const u=db.prepare('SELECT role FROM users WHERE id=?').get(owner);
  if(u?.role==='admin')Object.assign(cfg,{enabled:process.env.WHATSAPP_ENABLED!=='0',
   phoneNumberId:process.env.WHATSAPP_PHONE_NUMBER_ID,accessToken:process.env.WHATSAPP_ACCESS_TOKEN,
   wabaId:process.env.WHATSAPP_WABA_ID||cfg.wabaId,appSecret:process.env.WHATSAPP_APP_SECRET||cfg.appSecret,
   verifyToken:process.env.WHATSAPP_VERIFY_TOKEN||cfg.verifyToken,
   templateName:process.env.WHATSAPP_TEMPLATE_NAME||cfg.templateName,
   templateLanguage:process.env.WHATSAPP_TEMPLATE_LANGUAGE||cfg.templateLanguage,
   apiVersion:process.env.WHATSAPP_API_VERSION||cfg.apiVersion})}
 cfg.templates.pagamento=cfg.templateName;return cfg}
function waWebhookUrl(req,owner){const base=(process.env.PUBLIC_API||'').replace(/\/$/,'');
 if(base)return `${base}/api/webhooks/whatsapp/${owner}`;
 const proto=req.headers['x-forwarded-proto']||'https',host=req.headers['x-forwarded-host']||req.headers.host;
 return `${proto}://${host}/api/webhooks/whatsapp/${owner}`}
const waSettingsView=(owner,req,role)=>{const c=waSettings(owner);const canSee=['admin','reseller'].includes(role);
 return{enabled:c.enabled,phoneNumberId:c.phoneNumberId,wabaId:c.wabaId,
 hasAccessToken:!!c.accessToken,hasAppSecret:!!c.appSecret,hasVerifyToken:!!c.verifyToken,
 verifyToken:canSee?c.verifyToken:'',templateName:c.templateName,templates:c.templates,
 templateLanguage:c.templateLanguage,apiVersion:c.apiVersion,
 configured:!!(c.enabled&&c.phoneNumberId&&c.accessToken),
 webhookConfigured:!!(c.verifyToken&&c.appSecret),
 webhookUrl:req?waWebhookUrl(req,owner):null,updatedAt:c.updatedAt}};
function validateWaSettings(owner,b){const old=waSettings(owner);
 const templates={...old.templates};
 if(b.templates&&typeof b.templates==='object')for(const k of WA_TEMPLATE_KINDS)
  if(b.templates[k]!==undefined)templates[k]=String(b.templates[k]||'').trim().slice(0,120);
 if(b.templateName!==undefined)templates.pagamento=String(b.templateName||'').trim().slice(0,120);
 const cfg={id:'settings',enabled:b.enabled!==undefined?!!b.enabled:old.enabled,
  phoneNumberId:digits(b.phoneNumberId!==undefined?b.phoneNumberId:old.phoneNumberId).slice(0,20),
  wabaId:digits(b.wabaId!==undefined?b.wabaId:old.wabaId).slice(0,20),
  accessToken:b.clearCredentials?'':(String(b.accessToken||'').trim()||old.accessToken),
  appSecret:b.clearCredentials?'':(String(b.appSecret||'').trim()||old.appSecret),
  verifyToken:String(b.verifyToken!==undefined?b.verifyToken:old.verifyToken).trim().slice(0,128),
  templateName:templates.pagamento,templates,
  templateLanguage:String(b.templateLanguage!==undefined?b.templateLanguage:old.templateLanguage).trim().slice(0,20)||'pt_BR',
  apiVersion:String(b.apiVersion!==undefined?b.apiVersion:old.apiVersion).trim().slice(0,12)||'v21.0',updatedAt:now()};
 if(cfg.phoneNumberId&&!/^\d{5,20}$/.test(cfg.phoneNumberId))throw Object.assign(Error('Phone Number ID deve conter só números'),{status:400});
 if(cfg.wabaId&&!/^\d{5,20}$/.test(cfg.wabaId))throw Object.assign(Error('WABA ID deve conter só números'),{status:400});
 if(cfg.verifyToken&&!/^[A-Za-z0-9_-]{8,128}$/.test(cfg.verifyToken))throw Object.assign(Error('Verify Token: 8–128 caracteres (letras, números, _ ou -)'),{status:400});
 for(const k of WA_TEMPLATE_KINDS)if(templates[k]&&!/^[a-z0-9_]+$/.test(templates[k]))
  throw Object.assign(Error('Nome do template Meta ('+k+'): letras minúsculas, números e _'),{status:400});
 if(!/^v\d+\.\d+$/.test(cfg.apiVersion))throw Object.assign(Error('Versão da Graph API inválida (ex.: v21.0)'),{status:400});
 if(cfg.enabled&&(!cfg.phoneNumberId||!cfg.accessToken))throw Object.assign(Error('Para ativar: informe Phone Number ID e Access Token da Meta'),{status:400});
 return cfg}
const waApiBase=()=>(process.env.WHATSAPP_API_BASE||'https://graph.facebook.com').replace(/\/$/,'');
const waSending=new Set();
async function sendWaOfficial(owner,itemId){
 if(waSending.has(itemId))return{sent:false,reason:'enviando',item:queueGet(owner,itemId)};
 const item=queueGet(owner,itemId);if(!item)return{sent:false,reason:'nao_encontrado'};
 if(item.status==='enviado_oficial')return{sent:false,duplicate:true,item};
 if(!item.optIn||!digits(item.whatsapp))return{sent:false,reason:'sem_optin_ou_telefone',item};
 const cfg=waSettings(owner);
 if(!(cfg.enabled&&cfg.phoneNumberId&&cfg.accessToken))return{sent:false,reason:'nao_configurado',item};
 waSending.add(itemId);
 try{item.status='enviando_oficial';item.attempts=(item.attempts||0)+1;item.lastAttemptAt=now();queueSave(owner,item);
  const to=digits(item.whatsapp).length<=11?'55'+digits(item.whatsapp):digits(item.whatsapp);
  const kindMap={pagamento_api:'pagamento',pagamento:'pagamento',confirmacao:'contrato',contrato:'contrato',
   amanha:'lembrete',lembrete:'lembrete',hoje:'hoje',atrasado:'atrasado'};
  const tplName=item.templateName||cfg.templates[kindMap[item.kind]||'lembrete']||cfg.templates.lembrete||cfg.templateName;
  const payload=tplName
   ?{messaging_product:'whatsapp',to,type:'template',template:{name:tplName,language:{code:cfg.templateLanguage},
     components:[{type:'body',parameters:(item.templateParams||[item.nome||'',item.numeroContrato||'',moneyBR(item.valorPago||item.valor||0),moneyBR(item.saldo||0)])
      .map(v=>({type:'text',text:String(v)}))}]}}
   :{messaging_product:'whatsapp',to,type:'text',text:{preview_url:false,body:item.mensagem}};
  const r=await providerReq('POST',`${waApiBase()}/${cfg.apiVersion}/${cfg.phoneNumberId}/messages`,
   {Authorization:'Bearer '+cfg.accessToken},payload);
  if(r.status>=400){const msg=r.json?.error?.message||('HTTP '+r.status);
   throw Object.assign(Error('WhatsApp oficial: '+sanitize(msg,{accessToken:cfg.accessToken})),{status:502})}
  item.status='enviado_oficial';item.sentAt=now();item.providerMessageId=r.json?.messages?.[0]?.id||null;
  delete item.lastError;queueSave(owner,item);
  return{sent:true,item}}
 catch(e){item.status='erro_oficial';item.lastError=sanitize(e.message,{accessToken:cfg.accessToken});queueSave(owner,item);
  return{sent:false,reason:'erro',error:item.lastError,item}}
 finally{waSending.delete(itemId)}}

/* Webhook oficial Meta: verify (hub.challenge) + assinatura X-Hub-Signature-256
   com App Secret + status delivered/read/failed + SAIR desliga opt-in.
   Sem QR/aparelho conectado: número dedicado na WABA de cada ADM/revenda. */
const waPhoneNorm=v=>{let d=digits(v);if(d.length>11&&d.startsWith('55'))d=d.slice(2);return d};
const waOptedOut=(owner,phone)=>{const n=waPhoneNorm(phone);return !!n&&ent(owner,'wa_optouts').some(x=>waPhoneNorm(x.phone)===n)};
function waApplyOptOut(owner,phone){const n=waPhoneNorm(phone);if(!n)return{contracts:0,queue:0};
 saveEnt(owner,'wa_optouts',{id:sha(n),phone:n,at:now(),source:'whatsapp_sair'});
 let contracts=0;for(const c of ent(owner,'contracts'))
  if(waPhoneNorm(c.whatsapp||c.telefone)===n&&c.optIn!==false){c.optIn=false;saveEnt(owner,'contracts',c);contracts++}
 for(const c of ent(owner,'clients'))
  if(waPhoneNorm(c.telefone||c.whatsapp)===n&&c.optIn!==false){c.optIn=false;saveEnt(owner,'clients',c)}
 let queue=0;for(const item of queueAll(owner))
  if(waPhoneNorm(item.whatsapp)===n&&['pendente','erro_oficial'].includes(item.status)){
   item.status='bloqueado_sem_optin';item.optIn=false;item.whatsappLink=null;queueSave(owner,item);queue++}
 return{contracts,queue}}
function waWebhook(req,res,ownerId,b){
 const ownerUser=db.prepare('SELECT id FROM users WHERE id=?').get(ownerId);
 if(!ownerUser)return err(res,404,'Conta não encontrada');
 const cfg=waSettings(ownerId);
 if(req.method==='GET'){const q=new URL(req.url,'http://x').searchParams;
  if(q.get('hub.mode')==='subscribe'&&cfg.verifyToken&&timingEq(q.get('hub.verify_token')||'',cfg.verifyToken))
   return send(res,200,String(q.get('hub.challenge')||''),{'Content-Type':'text/plain;charset=utf-8'});
  return err(res,403,'Verify Token inválido')}
 if(req.method!=='POST')return err(res,405,'Método inválido');
 if(!cfg.appSecret)return err(res,403,'Webhook não configurado: salve o App Secret no painel');
 const expected='sha256='+crypto.createHmac('sha256',cfg.appSecret).update(req.rawBody||Buffer.from(JSON.stringify(b))).digest('hex');
 if(!timingEq(req.headers['x-hub-signature-256']||'',expected))return err(res,403,'Assinatura do webhook inválida');
 let processed=0,optouts=0;
 for(const entry of b.entry||[])for(const change of entry.changes||[]){
  const v=change.value||{};
  if(cfg.phoneNumberId&&v.metadata?.phone_number_id&&String(v.metadata.phone_number_id)!==cfg.phoneNumberId)continue;
  for(const st of v.statuses||[]){const eid='wa:status:'+st.id+':'+st.status;
   if(db.prepare('SELECT id FROM webhook_events WHERE id=?').get(eid))continue;
   db.prepare('INSERT OR IGNORE INTO webhook_events VALUES(?,?,?,?,?)').run(eid,'whatsapp',ownerId,String(st.id),now());
   const item=queueAll(ownerId).find(x=>x.providerMessageId===st.id);
   if(item){item.deliveryStatus=st.status;item.deliveryAt=now();
    if(st.status==='delivered')item.deliveredAt=now();
    if(st.status==='read')item.readAt=now();
    if(st.status==='failed')item.lastError=sanitize(st.errors?.[0]?.title||st.errors?.[0]?.message||'Falha na entrega Meta',{accessToken:cfg.accessToken,appSecret:cfg.appSecret});
    queueSave(ownerId,item)}processed++}
  for(const msg of v.messages||[]){const eid='wa:msg:'+msg.id;
   if(db.prepare('SELECT id FROM webhook_events WHERE id=?').get(eid))continue;
   db.prepare('INSERT OR IGNORE INTO webhook_events VALUES(?,?,?,?,?)').run(eid,'whatsapp',ownerId,String(msg.id),now());
   const text=String(msg.text?.body||msg.button?.text||msg.interactive?.button_reply?.title||'').slice(0,1000);
   const contact=(v.contacts||[]).find(c=>c.wa_id===msg.from);
   saveEnt(ownerId,'wa_inbox',{id:sha(String(msg.id)),from:msg.from,name:contact?.profile?.name||'',
    type:msg.type||'text',text,at:now()});
   const norm=text.normalize('NFD').replace(/[\u0300-\u036f]/g,'').trim().toLowerCase();
   if(/^(sair|parar|cancelar|stop|descadastrar|remover)\b/.test(norm)){waApplyOptOut(ownerId,msg.from);optouts++}
   processed++}}
 return send(res,200,{ok:true,processed,optouts})}

/* Notificações por e-mail (SMTP por dono ADM/revenda; equipe do painel recebe).
   Eventos: cliente a vencer/vencido, contrato novo, lembrete, cliente cadastrado.
   Fila criptografada + id determinístico = idempotente. Senha SMTP nunca volta. */
const EMAIL_RE=/^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const emailQueueAll=owner=>db.prepare('SELECT data FROM email_queue WHERE owner_id=? ORDER BY created DESC').all(owner).map(r=>decJson(r.data,null)||{});
const emailQueueGet=(owner,idq)=>{const r=db.prepare('SELECT data FROM email_queue WHERE id=? AND owner_id=?').get(idq,owner);return r?decJson(r.data,null):null};
const emailQueueSave=(owner,item)=>db.prepare('UPDATE email_queue SET data=? WHERE id=? AND owner_id=?').run(encJson(item),item.id,owner);
function emailSettings(owner){const saved=ent(owner,'email_settings').find(x=>x.id==='settings')||{};
 const cfg={enabled:!!saved.enabled,host:String(saved.host||''),port:+saved.port||587,secure:!!saved.secure,
  username:String(saved.username||''),password:String(saved.password||''),fromName:String(saved.fromName||'CredTop'),
  fromEmail:String(saved.fromEmail||''),notifyEmail:String(saved.notifyEmail||''),updatedAt:saved.updatedAt||null};
 if(!cfg.host&&process.env.SMTP_HOST){const u=db.prepare('SELECT role FROM users WHERE id=?').get(owner);
  if(u?.role==='admin')Object.assign(cfg,{enabled:process.env.SMTP_ENABLED!=='0',host:process.env.SMTP_HOST,
   port:+process.env.SMTP_PORT||587,secure:process.env.SMTP_SECURE==='1',username:process.env.SMTP_USER||'',
   password:process.env.SMTP_PASS||'',fromName:process.env.SMTP_FROM_NAME||cfg.fromName,
   fromEmail:process.env.SMTP_FROM||process.env.SMTP_USER||'',notifyEmail:process.env.ADMIN_EMAIL||''})}
 return cfg}
const emailSettingsView=owner=>{const c=emailSettings(owner);const me=db.prepare('SELECT email,role FROM users WHERE id=?').get(owner)||{};
 return{enabled:c.enabled,host:c.host,port:c.port,secure:c.secure,username:c.username,hasPassword:!!c.password,
  fromName:c.fromName,fromEmail:c.fromEmail,notifyEmail:c.notifyEmail||me.email||'',
  configured:!!(c.enabled&&c.host&&c.fromEmail),updatedAt:c.updatedAt}};
function validateEmailSettings(owner,b){const old=emailSettings(owner);
 const cfg={id:'settings',enabled:b.enabled!==undefined?!!b.enabled:old.enabled,
  host:String(b.host!==undefined?b.host:old.host).trim().slice(0,200),port:+((b.port!==undefined?b.port:old.port)||587),
  secure:b.secure!==undefined?!!b.secure:old.secure,username:String(b.username!==undefined?b.username:old.username).trim().slice(0,200),
  password:b.clearPassword?'':(String(b.password||'')||old.password),
  fromName:String(b.fromName!==undefined?b.fromName:old.fromName).trim().slice(0,80)||'CredTop',
  fromEmail:String(b.fromEmail!==undefined?b.fromEmail:old.fromEmail).trim().toLowerCase().slice(0,200),
  notifyEmail:String(b.notifyEmail!==undefined?b.notifyEmail:old.notifyEmail).trim().toLowerCase().slice(0,200),updatedAt:now()};
 if(cfg.host&&!/^[a-z0-9.-]+$/i.test(cfg.host))throw Object.assign(Error('Host SMTP inválido'),{status:400});
 if(!(cfg.port>=1&&cfg.port<=65535))throw Object.assign(Error('Porta SMTP inválida'),{status:400});
 if(cfg.fromEmail&&!EMAIL_RE.test(cfg.fromEmail))throw Object.assign(Error('E-mail remetente inválido'),{status:400});
 if(cfg.notifyEmail&&!EMAIL_RE.test(cfg.notifyEmail))throw Object.assign(Error('E-mail de notificação inválido'),{status:400});
 if(cfg.enabled&&(!cfg.host||!cfg.fromEmail))throw Object.assign(Error('Para ativar: host SMTP e e-mail remetente'),{status:400});
 return cfg}
function emailRecipients(owner){const cfg=emailSettings(owner);const rows=db.prepare(
 "SELECT * FROM users WHERE (id=? OR owner_id=?) AND status='aprovado' AND role IN ('admin','reseller','gerente','cobrador')").all(owner,owner);
 const seen=new Set(),out=[];
 for(const r of rows){let em=String(r.email||'').trim().toLowerCase();
  if(r.id===owner&&cfg.notifyEmail)em=cfg.notifyEmail;
  if(!EMAIL_RE.test(em)||seen.has(em))continue;seen.add(em);
  out.push({userId:r.id,name:r.name||'',role:r.role,email:em})}
 if(cfg.notifyEmail&&EMAIL_RE.test(cfg.notifyEmail)&&!seen.has(cfg.notifyEmail))
  out.push({userId:owner,name:'Responsável',role:'admin',email:cfg.notifyEmail});
 return out}
const EMAIL_LABEL={cliente_a_vencer:'Cliente a vencer',cliente_vencido:'Cliente vencido',contrato_novo:'Contrato novo criado',
 lembrete_vencimento:'Lembrete de vencimento',cliente_cadastrado:'Cliente cadastrado'};
function emailBody(owner,event,c,extra={}){const k=c?contractCalc(c):null;
 const lines=[EMAIL_LABEL[event]||event,''];
 if(c){lines.push('Cliente: '+(c.cliente||c.nome||'-'),'Contrato: #'+(c.numeroContrato||'-'),
  'Valor: '+moneyBR(c.valor),'Total atualizado: '+moneyBR(k.totalAtualizado),'Saldo: '+moneyBR(k.saldo),
  'Vencimento: '+dateBR(k.vencimento),'Telefone/WhatsApp: '+(c.telefone||c.whatsapp||'-'));
  if(k.diasAtraso)lines.push('Atraso: '+k.diasAtraso+' dia(s) • Multa/mora: '+moneyBR(k.multa));
  if(c.gerente)lines.push('Gerente: '+c.gerente);if(c.cobrador)lines.push('Cobrador: '+c.cobrador)}
 if(extra.cliente&&!c)lines.push('Cliente: '+(extra.cliente.nome||extra.cliente.cliente||'-'),
  'Telefone/WhatsApp: '+(extra.cliente.telefone||'-'));
 lines.push('','Acesse o painel CredTop para agir. Lembrete ao cliente: botão manual no contrato (wa.me, opt-in).');
 return lines.join('\n')}
function enqueueEmail(owner,event,c,extra={}){const day=extra.day||now().slice(0,10);
 const subject='[CredTop] '+(EMAIL_LABEL[event]||event)+(c?' — '+(c.cliente||'')+' #'+(c.numeroContrato||''):'');
 const body=emailBody(owner,event,c,extra),recipients=emailRecipients(owner),out=[];
 if(!recipients.length){const item={id:'email-'+sha(owner+'|'+event+'|'+(c?.id||extra.cliente?.id||'')+'|'+day+'|sem-email'),
   type:'email',event,contractId:c?.id||null,numeroContrato:c?.numeroContrato||null,nome:c?.cliente||extra.cliente?.nome||'',
   to:null,role:null,subject,body,status:'sem_email',attempts:0,createdAt:now()};
  const r=db.prepare('INSERT OR IGNORE INTO email_queue VALUES(?,?,?,?)').run(item.id,owner,encJson(item),item.createdAt);
  if(r.changes)out.push(item);return out}
 for(const rc of recipients){const item={id:'email-'+sha(owner+'|'+event+'|'+(c?.id||extra.cliente?.id||extra.cliente?.nome||'')+'|'+day+'|'+rc.email),
   type:'email',event,contractId:c?.id||null,numeroContrato:c?.numeroContrato||null,nome:c?.cliente||extra.cliente?.nome||'',
   to:rc.email,role:rc.role,userId:rc.userId,subject,body,status:'pendente',attempts:0,createdAt:now()};
  const r=db.prepare('INSERT OR IGNORE INTO email_queue VALUES(?,?,?,?)').run(item.id,owner,encJson(item),item.createdAt);
  if(r.changes)out.push(item)}
 for(const item of out)if(item.to)sendEmailItem(owner,item.id).catch(e=>console.error('E-mail:',e.message));
 return out}
function smtpSend(cfg,item){return new Promise((resolve,reject)=>{
 const host=cfg.host,port=cfg.port,timeout=15000;let sock,buf='',step=0,done=false,ext='';
 const fail=e=>{if(done)return;done=true;try{sock&&sock.destroy()}catch{}reject(e)};
 const timer=setTimeout(()=>fail(Error('SMTP timeout')),timeout);
 const sendLine=l=>sock.write(l+'\r\n');
 const expect=(codes,next)=>{step={codes,next}};
 function onData(d){buf+=d.toString('utf8');let lines=buf.split(/\r\n/);buf=lines.pop();
  for(const line of lines){if(!/^\d{3}[ -]/.test(line))continue;ext+=line+'\n';if(line[3]==='-')continue;
   const code=+line.slice(0,3);
   if(step&&step.codes.includes(code)){const n=step.next;step=0;n(line)}
   else if(code>=400)fail(Error('SMTP '+code+': '+line.slice(4,160)))}}
 function wire(s){sock=s;sock.setTimeout(timeout,()=>fail(Error('SMTP timeout')));
  sock.on('data',onData);sock.on('error',fail)}
 const ehlo=()=>{expect([250],()=>{if(!cfg.secure&&port!==465&&!ehlo.done&&/STARTTLS/i.test(ext)){ehlo.done=true;ext='';
   expect([220],()=>{const ts=tls.connect({socket:sock,servername:host},()=>{wire(ts);ehlo2()});
     ts.on('error',fail)});sendLine('STARTTLS')}else auth()});sendLine('EHLO credtop.local')};
 const ehlo2=()=>{expect([250],auth);sendLine('EHLO credtop.local')};
 const auth=()=>{if(!cfg.username)return mail();
  expect([334],()=>{expect([334],()=>{expect([235],mail);
   sendLine(Buffer.from(cfg.password||'').toString('base64'))});
   sendLine(Buffer.from(cfg.username).toString('base64'))});sendLine('AUTH LOGIN')};
 const mail=()=>{expect([250],()=>{expect([250,251],()=>{expect([354],()=>{
   const headers=['From: '+cfg.fromName.replace(/[\r\n<>]/g,'')+' <'+cfg.fromEmail+'>','To: <'+item.to+'>',
    'Subject: =?UTF-8?B?'+Buffer.from(item.subject).toString('base64')+'?=','MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8','Date: '+new Date().toUTCString(),''].join('\r\n');
   sock.write(headers+'\r\n'+String(item.body).replace(/\r?\n/g,'\r\n').replace(/^\./gm,'..')+'\r\n.\r\n');
   expect([250],()=>{expect([221],()=>{done=true;clearTimeout(timer);try{sock.end()}catch{}resolve(true)});sendLine('QUIT')})});
   sendLine('DATA')});sendLine('RCPT TO:<'+item.to+'>')});sendLine('MAIL FROM:<'+cfg.fromEmail+'>')};
 if(cfg.secure||port===465){const ts=tls.connect({host,port,servername:host},()=>{wire(ts);
   expect([220],ehlo)});ts.on('error',fail)}
 else{const s=net.connect({host,port},()=>{wire(s);expect([220],ehlo)});s.on('error',fail)}})}
const emailSending=new Set();
async function sendEmailItem(owner,itemId){if(emailSending.has(itemId))return{sent:false,reason:'enviando'};
 const item=emailQueueGet(owner,itemId);if(!item)return{sent:false,reason:'nao_encontrado'};
 if(item.status==='enviado')return{sent:false,duplicate:true,item};
 if(!item.to)return{sent:false,reason:'sem_email',item};
 const cfg=emailSettings(owner);
 if(!(cfg.enabled&&cfg.host&&cfg.fromEmail)){item.status='pendente_sem_smtp';emailQueueSave(owner,item);
  return{sent:false,reason:'smtp_nao_configurado',item}}
 emailSending.add(itemId);
 try{item.attempts=(item.attempts||0)+1;item.lastAttemptAt=now();item.status='enviando';emailQueueSave(owner,item);
  await smtpSend(cfg,item);item.status='enviado';item.sentAt=now();delete item.lastError;emailQueueSave(owner,item);
  return{sent:true,item}}
 catch(e){item.status='erro';item.lastError=sanitize(e.message,{password:cfg.password});emailQueueSave(owner,item);
  return{sent:false,reason:'erro',error:item.lastError,item}}
 finally{emailSending.delete(itemId)}}
function scanDueEmails(owner){const today=now().slice(0,10),tom=new Date(Date.now()+864e5).toISOString().slice(0,10),out=[];
 for(const c0 of ent(owner,'contracts')){const c=enrichContract(c0);
  if(['quitado','cancelado','excluido','finalizado'].includes(c.status)||c.saldo<=0||!c.vencimento)continue;
  if(c.vencimento<today)out.push(...enqueueEmail(owner,'cliente_vencido',c0));
  else if(c.vencimento===today||c.vencimento===tom)out.push(...enqueueEmail(owner,'cliente_a_vencer',c0))}
 return out}
function scanAllDueEmails(){try{for(const u of db.prepare("SELECT id FROM users WHERE role IN ('admin','reseller') AND status='aprovado'").all())
  scanDueEmails(u.id)}catch(e){console.error('Scan e-mails vencimento:',e.message)}}

/* Pix opcional por dono (ADM/revenda isolados; gerente/cobrador usam o dono).
   Credenciais AES-256-GCM; chave de env ou DATA/.pix-key (0600). Nunca logar/retornar segredo. */
const PIX_PROVIDERS=['asaas','efi','infinitepay','mercadopago','paypal'];
const PIX_LABEL={asaas:'Asaas',efi:'Efí',infinitepay:'InfinitePay',mercadopago:'Mercado Pago',paypal:'PayPal'};
const normProvider=p=>({asaas:'asaas',efi:'efi',gerencianet:'efi',infinitepay:'infinitepay',infinite:'infinitepay',mercadopago:'mercadopago',mercado_pago:'mercadopago',mp:'mercadopago',paypal:'paypal',pay_pal:'paypal'}[String(p||'').toLowerCase()]||null);
let _pixKey=null;
function pixKey(){if(_pixKey)return _pixKey;
 const env=process.env.CREDTOP_SECRET||process.env.PIX_CONFIG_KEY;
 if(env)return _pixKey=crypto.createHash('sha256').update(env).digest();
 const fp=path.join(DATA,'.pix-key');
 try{const raw=fs.readFileSync(fp,'utf8').trim();const buf=Buffer.from(raw,'base64');
  if(buf.length===32){try{fs.chmodSync(fp,0o600)}catch{} return _pixKey=buf}}catch{}
 const buf=crypto.randomBytes(32);
 fs.writeFileSync(fp,buf.toString('base64'),{mode:0o600});try{fs.chmodSync(fp,0o600)}catch{}
 return _pixKey=buf}
function encCreds(obj){const iv=crypto.randomBytes(12),c=crypto.createCipheriv('aes-256-gcm',pixKey(),iv);
 const ct=Buffer.concat([c.update(JSON.stringify(obj),'utf8'),c.final()]);
 return [iv,c.getAuthTag(),ct].map(x=>x.toString('base64url')).join('.')}
function decCreds(s){if(!s)return{};try{const[iv,tag,ct]=s.split('.').map(x=>Buffer.from(x,'base64url'));
 const d=crypto.createDecipheriv('aes-256-gcm',pixKey(),iv);d.setAuthTag(tag);
 return JSON.parse(Buffer.concat([d.update(ct),d.final()]).toString('utf8'))}catch{return{}}}
function encText(s){if(s==null)return s;const iv=crypto.randomBytes(12),c=crypto.createCipheriv('aes-256-gcm',pixKey(),iv);
 const ct=Buffer.concat([c.update(String(s),'utf8'),c.final()]);return 'enc:v1:'+[iv,c.getAuthTag(),ct].map(x=>x.toString('base64url')).join('.')}
function decText(s){if(s==null||!String(s).startsWith('enc:v1:'))return s;const[iv,tag,ct]=String(s).slice(7).split('.').map(x=>Buffer.from(x,'base64url'));
 const d=crypto.createDecipheriv('aes-256-gcm',pixKey(),iv);d.setAuthTag(tag);return Buffer.concat([d.update(ct),d.final()]).toString('utf8')}
const encJson=o=>encText(JSON.stringify(o)),decJson=(s,f={})=>{try{return JSON.parse(decText(s)||JSON.stringify(f))}catch{return f}};
function encFile(buf){const iv=crypto.randomBytes(12),c=crypto.createCipheriv('aes-256-gcm',pixKey(),iv);
 const ct=Buffer.concat([c.update(buf),c.final()]);return Buffer.concat([Buffer.from('CTENC1'),iv,c.getAuthTag(),ct])}
function decFile(buf){if(!buf.subarray(0,6).equals(Buffer.from('CTENC1')))return buf;
 const iv=buf.subarray(6,18),tag=buf.subarray(18,34),ct=buf.subarray(34),d=crypto.createDecipheriv('aes-256-gcm',pixKey(),iv);
 d.setAuthTag(tag);return Buffer.concat([d.update(ct),d.final()])}
function migrateEncryption(){try{
  for(const r of db.prepare('SELECT owner_id,type,id,data FROM entities').all())
   if(!String(r.data).startsWith('enc:v1:'))db.prepare('UPDATE entities SET data=? WHERE owner_id=? AND type=? AND id=?').run(encText(r.data),r.owner_id,r.type,r.id);
  for(const r of db.prepare('SELECT id,data FROM queue').all())
   if(!String(r.data).startsWith('enc:v1:'))db.prepare('UPDATE queue SET data=? WHERE id=?').run(encText(r.data),r.id);
  for(const r of db.prepare('SELECT token_hash,meta,submission FROM tokens').all())
   db.prepare('UPDATE tokens SET meta=?,submission=? WHERE token_hash=?').run(
    r.meta&&!String(r.meta).startsWith('enc:v1:')?encText(r.meta):r.meta,
    r.submission&&!String(r.submission).startsWith('enc:v1:')?encText(r.submission):r.submission,r.token_hash);
  for(const fn of fs.readdirSync(UP)){const fp=path.join(UP,fn);if(!fs.statSync(fp).isFile())continue;
   const buf=fs.readFileSync(fp);if(!buf.subarray(0,6).equals(Buffer.from('CTENC1')))fs.writeFileSync(fp,encFile(buf),{mode:0o600})}
 }catch(e){console.error('Migração de criptografia falhou:',e.message)}}
migrateEncryption();
const pixRow=(owner,provider)=>db.prepare('SELECT * FROM pix_settings WHERE owner_id=? AND provider=?').get(owner,provider);
const pixCreds=row=>row?decCreds(row.credentials_enc):{};
const hasCreds=creds=>Object.values(creds||{}).some(v=>typeof v==='string'&&v.trim());
const maskVal=v=>{v=String(v||'');if(!v)return null;
 if(v.includes('@')){const[a,b]=v.split('@');return (a.slice(0,2)||'*')+'***@'+b}
 return v.length<=4?v[0]+'***':v.slice(0,2)+'***'+v.slice(-2)};
function webhookUrlFor(req,provider,owner){const base=(process.env.PUBLIC_API||'').replace(/\/$/,'');
 if(base)return `${base}/api/webhooks/pix/${provider}/${owner}`;
 const proto=req?.headers['x-forwarded-proto']||'http',host=req?.headers.host||('localhost:'+PORT);
 return `${proto}://${host}/api/webhooks/pix/${provider}/${owner}`}
function pixSettingsView(owner,req){return PIX_PROVIDERS.map(provider=>{const row=pixRow(owner,provider),creds=pixCreds(row);
 const publicFields={};for(const k of['handle','pixKey','payerEmail'])if(creds[k])publicFields[k]=maskVal(creds[k]);
 return{provider,label:PIX_LABEL[provider],enabled:!!row?.enabled,isDefault:!!row?.is_default,
  environment:row?.environment||'production',hasCredentials:hasCreds(creds),publicFields,
  webhookUrl:webhookUrlFor(req,provider,owner),updatedAt:row?.updated||null}})}
function pixBase(provider,environment){const sandbox=environment==='sandbox';
 const env={asaas:process.env.PIX_ASAAS_BASE,efi:process.env.PIX_EFI_BASE,infinitepay:process.env.PIX_INFINITE_BASE,mercadopago:process.env.PIX_MP_BASE,paypal:process.env.PIX_PAYPAL_BASE}[provider];
 if(env)return env.replace(/\/$/,'');
 return{asaas:sandbox?'https://api-sandbox.asaas.com/v3':'https://api.asaas.com/v3',
  efi:sandbox?'https://pix-h.api.efipay.com.br':'https://pix.api.efipay.com.br',
  infinitepay:'https://api.checkout.infinitepay.io',mercadopago:'https://api.mercadopago.com',paypal:sandbox?'https://api-m.sandbox.paypal.com':'https://api-m.paypal.com'}[provider]}
const sanitize=(msg,creds)=>{let s=String(msg||'Erro no provedor Pix').slice(0,300);
 for(const v of Object.values(creds||{}))if(typeof v==='string'&&v.length>=4)s=s.split(v).join('***');return s};
function providerReq(method,urlStr,headers,bodyObj,agent){return new Promise((resolve,reject)=>{
 const u=new URL(urlStr),lib=u.protocol==='https:'?https:http;
 const data=bodyObj===undefined?null:(typeof bodyObj==='string'?bodyObj:JSON.stringify(bodyObj));
 const opts={method,hostname:u.hostname,port:u.port||undefined,path:u.pathname+u.search,
  headers:{'Content-Type':'application/json','User-Agent':'CredTop',...headers}};
 if(agent&&u.protocol==='https:')opts.agent=agent; // mTLS só em https (mock http ignora certificado)
 const r=lib.request(opts,res=>{let ch=[];res.on('data',d=>ch.push(d));res.on('end',()=>{
  const text=Buffer.concat(ch).toString('utf8');let json={};try{json=text?JSON.parse(text):{}}catch{}
  resolve({status:res.statusCode,json,text})})});
 r.setTimeout(15000,()=>r.destroy(Error('timeout')));
 r.on('error',e=>reject(Object.assign(Error('Falha de conexão com o provedor Pix'+(e.code?' ('+e.code+')':'')),{status:502})));
 if(data)r.write(data);r.end()})}
async function providerCall(provider,creds,method,urlStr,headers,bodyObj,agent){
 const r=await providerReq(method,urlStr,headers,bodyObj,agent);
 if(r.status>=400){const j=r.json||{};
  const msg=j.errors?.[0]?.description||j.message||j.error_description||j.error||j.cause?.[0]?.description||('HTTP '+r.status);
  throw Object.assign(Error(sanitize(`${PIX_LABEL[provider]}: ${msg}`,creds)),{status:502,providerStatus:r.status})}
 return r.json}
const digits=v=>String(v||'').replace(/\D/g,'');
const qrImg=v=>!v?null:(String(v).startsWith('data:')?String(v):'data:image/png;base64,'+v);
const in3d=()=>new Date(Date.now()+3*864e5);
function efiAgent(creds,base){const cert=creds.certificateP12Base64||creds.certificateBase64;if(!base.startsWith('https:')||!cert)return undefined;
 try{return new https.Agent({pfx:Buffer.from(cert,'base64'),passphrase:creds.certificatePassword||undefined})}
 catch{throw Object.assign(Error('Efí: certificado P12 inválido'),{status:400})}}
async function efiAuth(creds,environment){const base=pixBase('efi',environment),agent=efiAgent(creds,base);
 if(!creds.clientId||!creds.clientSecret)throw Object.assign(Error('Efí: clientId/clientSecret não configurados'),{status:400});
 const basic=Buffer.from(creds.clientId+':'+creds.clientSecret).toString('base64');
 const j=await providerCall('efi',creds,'POST',base+'/oauth/token',{Authorization:'Basic '+basic},{grant_type:'client_credentials'},agent);
 if(!j.access_token)throw Object.assign(Error('Efí: OAuth sem access_token'),{status:502});
 return{base,agent,headers:{Authorization:'Bearer '+j.access_token}}}
const chargeView=r=>r&&({id:r.id,contractId:r.contract_id,provider:r.provider,externalId:r.external_id,
 amount:r.amount,status:r.status,qrPayload:r.qr_payload||null,qrImage:r.qr_image||null,
 paymentUrl:r.payment_url||null,expiresAt:r.expires_at,idempotencyKey:r.idempotency_key,createdAt:r.created,updatedAt:r.updated});
async function paypalAuth(creds,environment){const base=pixBase('paypal',environment);
 if(!creds.clientId||!creds.clientSecret)throw Object.assign(Error('PayPal: clientId/clientSecret não configurados'),{status:400});
 const basic=Buffer.from(creds.clientId+':'+creds.clientSecret).toString('base64');
 const j=await providerCall('paypal',creds,'POST',base+'/v1/oauth2/token',
  {Authorization:'Basic '+basic,'Content-Type':'application/x-www-form-urlencoded'},'grant_type=client_credentials');
 if(!j.access_token)throw Object.assign(Error('PayPal: OAuth sem access_token'),{status:502});
 return{base,headers:{Authorization:'Bearer '+j.access_token}}}
async function adapterCreate(provider,creds,environment,c,amount,idem,webhookUrl){
 const desc=`Contrato ${c.numeroContrato||c.numero||c.id} - CredTop`,exp=in3d();
 if(provider==='asaas'){const base=pixBase(provider,environment),key=creds.apiKey||creds.accessToken;
  if(!key)throw Object.assign(Error('Asaas: apiKey não configurada'),{status:400});
  const h={access_token:key,'User-Agent':'CredTop'};
  const cpf=digits(c.cpf||c.documento||c.cpfCnpj);
  const cust=await providerCall(provider,creds,'POST',base+'/customers',h,
   {name:c.cliente||c.nome||'Cliente',...([11,14].includes(cpf.length)?{cpfCnpj:cpf}:{}),
    ...(c.email?{email:c.email}:{}),...(digits(c.whatsapp||c.telefone)?{mobilePhone:digits(c.whatsapp||c.telefone)}:{}),
    externalReference:c.id});
  const venc=contractCalc(c).vencimento,today=now().slice(0,10);
  const due=venc&&venc>today?venc:today;
  const pay=await providerCall(provider,creds,'POST',base+'/lean/payments',h,
   {customer:cust.id,billingType:'PIX',value:amount,dueDate:due,description:desc,externalReference:idem});
  const qr=await providerCall(provider,creds,'GET',`${base}/payments/${pay.id}/pixQrCode`,h);
  return{external_id:String(pay.id),qr_payload:qr.payload||null,qr_image:qrImg(qr.encodedImage),
   payment_url:pay.invoiceUrl||null,expires_at:due+'T23:59:59.000Z',status:'pending'}}
 if(provider==='mercadopago'){const base=pixBase(provider,environment),key=creds.accessToken||creds.apiKey;
  if(!key)throw Object.assign(Error('Mercado Pago: accessToken não configurado'),{status:400});
  const email=c.email||creds.payerEmail;
  if(!email)throw Object.assign(Error('Mercado Pago: informe e-mail no contrato ou payerEmail nas configurações'),{status:400});
  const j=await providerCall(provider,creds,'POST',base+'/v1/payments',
   {Authorization:'Bearer '+key,'X-Idempotency-Key':idem},
   {transaction_amount:amount,payment_method_id:'pix',description:desc,external_reference:idem,
    payer:{email,first_name:String(c.cliente||c.nome||'Cliente').split(' ')[0]},
    notification_url:webhookUrl,date_of_expiration:exp.toISOString().replace('Z','+00:00')});
  const td=j.point_of_interaction?.transaction_data||{};
  return{external_id:String(j.id),qr_payload:td.qr_code||null,qr_image:qrImg(td.qr_code_base64),
   payment_url:td.ticket_url||null,expires_at:exp.toISOString(),status:j.status==='approved'?'paid':'pending'}}
 if(provider==='efi'){if(!creds.pixKey)throw Object.assign(Error('Efí: pixKey não configurada'),{status:400});
  const{base,agent,headers}=await efiAuth(creds,environment);
  const txid=sha(idem).slice(0,32),cpf=digits(c.cpf||c.documento||c.cpfCnpj);
  const cob=await providerCall(provider,creds,'PUT',`${base}/v2/cob/${txid}`,headers,
   {calendario:{expiracao:259200},valor:{original:amount.toFixed(2)},chave:creds.pixKey,
    solicitacaoPagador:desc.slice(0,140),
    ...(cpf.length===11&&c.cliente?{devedor:{cpf,nome:String(c.cliente).slice(0,200)}}:{})},agent);
  let qrPayload=cob.pixCopiaECola||null,qrImage=null;
  if(cob.loc?.id){const q=await providerCall(provider,creds,'GET',`${base}/v2/loc/${cob.loc.id}/qrcode`,headers,undefined,agent);
   qrPayload=q.qrcode||qrPayload;qrImage=qrImg(q.imagemQrcode)}
  return{external_id:txid,qr_payload:qrPayload,qr_image:qrImage,payment_url:null,
   expires_at:exp.toISOString(),status:cob.status==='CONCLUIDA'?'paid':'pending'}}
 if(provider==='paypal'){const{base,headers}=await paypalAuth(creds,environment);
  const j=await providerCall(provider,creds,'POST',base+'/v2/checkout/orders',
   {...headers,'PayPal-Request-Id':idem},
   {intent:'CAPTURE',purchase_units:[{reference_id:idem,custom_id:idem,description:desc.slice(0,127),
     amount:{currency_code:'BRL',value:amount.toFixed(2)}}],
    application_context:{brand_name:'CredTop',user_action:'PAY_NOW',shipping_preference:'NO_SHIPPING'}});
  const link=(j.links||[]).find(l=>['approve','payer-action'].includes(l.rel))?.href;
  if(!j.id||!link)throw Object.assign(Error('PayPal: resposta sem link de checkout'),{status:502});
  return{external_id:String(j.id),qr_payload:null,qr_image:null,payment_url:link,
   expires_at:exp.toISOString(),status:j.status==='COMPLETED'?'paid':'pending'}}
 // InfinitePay: API devolve link de checkout, NÃO devolve QR/copia-e-cola.
 if(!creds.handle)throw Object.assign(Error('InfinitePay: handle não configurado'),{status:400});
 const base=pixBase(provider,environment),h=creds.apiKey?{'X-Api-Key':creds.apiKey}:{};
 const j=await providerCall(provider,creds,'POST',base+'/links',h,
  {handle:creds.handle,items:[{description:desc,price:Math.round(amount*100),quantity:1}],
   order_nsu:idem,webhook_url:webhookUrl,
   customer:{name:c.cliente||c.nome||'Cliente',...(c.email?{email:c.email}:{}),
    ...(digits(c.whatsapp||c.telefone)?{phone_number:digits(c.whatsapp||c.telefone)}:{})},
   ...(creds.apiKey?{options:{single_payment:true,valid_until:exp.toISOString()}}:{})});
 const link=j.url||j.link||j.checkout_url;
 if(!link)throw Object.assign(Error('InfinitePay: resposta sem link de pagamento'),{status:502});
 return{external_id:idem,qr_payload:null,qr_image:null,payment_url:link,expires_at:exp.toISOString(),status:'pending'}}
async function createPixCharge(owner,c,providerOpt,req){
 const saldo=contractCalc(c).saldo;
 if(!(saldo>0))throw Object.assign(Error('Contrato sem saldo para cobrar'),{status:400});
 let provider=providerOpt?normProvider(providerOpt):null;
 if(providerOpt&&!provider)throw Object.assign(Error('Provedor Pix inválido'),{status:400});
 let row=provider?pixRow(owner,provider)
  :db.prepare('SELECT * FROM pix_settings WHERE owner_id=? AND is_default=1 AND enabled=1').get(owner);
 if(!row)throw Object.assign(Error(provider?'Provedor Pix não configurado':'Nenhum provedor Pix padrão configurado'),{status:400,code:'PIX_NOT_CONFIGURED'});
 provider=row.provider;const creds=pixCreds(row);
 if(!row.enabled||!hasCreds(creds))throw Object.assign(Error(`${PIX_LABEL[provider]} não está ativo/configurado`),{status:400,code:'PIX_NOT_CONFIGURED'});
 const amount=+saldo.toFixed(2);
 const existing=db.prepare("SELECT * FROM pix_charges WHERE owner_id=? AND contract_id=? AND provider=? AND amount=? AND status='pending' ORDER BY created DESC").get(owner,c.id,provider,amount);
 if(existing&&(!existing.expires_at||existing.expires_at>now()))return chargeView(existing);
 if(existing)db.prepare("UPDATE pix_charges SET status='expired',updated=? WHERE id=?").run(now(),existing.id);
 const count=db.prepare('SELECT COUNT(*) n FROM pix_charges WHERE owner_id=? AND contract_id=? AND provider=? AND amount=?').get(owner,c.id,provider,amount).n;
 const idem=sha([owner,c.id,provider,amount].join('|')).slice(0,32)+'-'+count;
 const chargeId=id();
 db.prepare('INSERT INTO pix_charges VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
  .run(chargeId,owner,c.id,provider,null,amount,'pending',null,null,null,null,idem,now(),now());
 try{const out=await adapterCreate(provider,creds,row.environment,c,amount,idem,webhookUrlFor(req,provider,owner));
  db.prepare('UPDATE pix_charges SET external_id=?,status=?,qr_payload=?,qr_image=?,payment_url=?,expires_at=?,updated=? WHERE id=?')
   .run(out.external_id,out.status,out.qr_payload,out.qr_image,out.payment_url,out.expires_at,now(),chargeId);
  const saved=db.prepare('SELECT * FROM pix_charges WHERE id=?').get(chargeId);
  if(out.status==='paid')creditCharge(saved,'pix-refresh');
  return chargeView(db.prepare('SELECT * FROM pix_charges WHERE id=?').get(chargeId))}
 catch(e){db.prepare("UPDATE pix_charges SET status='failed',updated=? WHERE id=?").run(now(),chargeId);
  e.message=sanitize(e.message,creds);throw e}}
function creditCharge(charge,origem='pix-webhook'){ // credita 1x por charge + mensagem automática na fila
 db.exec('BEGIN IMMEDIATE');
 try{const row=db.prepare('SELECT * FROM pix_charges WHERE id=?').get(charge.id);
  const c=ent(row.owner_id,'contracts').find(x=>x.id===row.contract_id);
  let credited=false,queueItem=null;
  if(c&&!(c.pagamentos||[]).some(p=>p.chargeId===row.id)){
   const antes=contractCalc(c);
   const pag={id:id(),valor:+row.amount,data:now().slice(0,10),createdAt:now(),origem,chargeId:row.id,provider:row.provider};
   c.pagamentos=[...(c.pagamentos||[]),pag];
   const depois=contractCalc(c);
   const jurosMulta=+(antes.juros+antes.multa).toFixed(2);
   const soJuros=+row.amount<=jurosMulta&&depois.saldo>0;
   pag.cobriu=+row.amount<=antes.multa?'a multa por atraso':soJuros?'os juros':'parte do saldo';
   if(depois.saldo<=0){c.status='quitado';c.recebido=true;c.recebidoEm=pag.data}
   else{c.recebido=false;if(c.status==='quitado')c.status='em dia'}
   saveEnt(row.owner_id,'contracts',c);credited=true;
   const kind=depois.saldo<=0?'pagamento_quitado':soJuros?'pagamento_juros':'pagamento';
   const mensagem=renderWa(row.owner_id,kind,c,{valorPago:+row.amount,dataPagamento:pag.data,cobriu:pag.cobriu});
   const phone=c.whatsapp||c.telefone||'',optIn=!!(c.optIn??c.optin);
   queueItem={id:'paymsg-'+row.id,type:'pagamento_api',kind,contractId:c.id,numeroContrato:c.numeroContrato||c.numero||c.id,
    nome:c.cliente||c.nome||'',whatsapp:phone,valorPago:+row.amount,saldo:depois.saldo,quitou:depois.saldo<=0,
    provider:row.provider,chargeId:row.id,mensagem,
    whatsappLink:optIn&&phone?waLink(phone,mensagem):null,
    templateParams:[c.cliente||c.nome||'',String(c.numeroContrato||c.numero||c.id),moneyBR(row.amount),moneyBR(depois.saldo)],
    status:optIn&&phone?'pendente':'bloqueado_sem_optin',optIn,createdAt:now()};
   queueInsert(row.owner_id,queueItem)}
  db.prepare("UPDATE pix_charges SET status='paid',updated=? WHERE id=?").run(now(),row.id);
  db.exec('COMMIT');
  if(credited&&queueItem?.status==='pendente')
   sendWaOfficial(row.owner_id,queueItem.id).catch(e=>console.error('WhatsApp oficial:',e.message));
  return credited}
 catch(e){try{db.exec('ROLLBACK')}catch{} throw e}}
async function adapterStatus(charge){const row=pixRow(charge.owner_id,charge.provider),creds=pixCreds(row);
 const environment=row?.environment||'production',base=pixBase(charge.provider,environment);
 if(charge.provider==='asaas'){const j=await providerCall('asaas',creds,'GET',`${base}/payments/${charge.external_id}`,
   {access_token:creds.apiKey||creds.accessToken,'User-Agent':'CredTop'});
  return{status:{RECEIVED:'paid',CONFIRMED:'paid',RECEIVED_IN_CASH:'paid',PENDING:'pending',OVERDUE:'overdue',REFUNDED:'refunded',DELETED:'cancelled'}[j.status]||'pending',amount:j.value}}
 if(charge.provider==='mercadopago'){const j=await providerCall('mercadopago',creds,'GET',`${base}/v1/payments/${charge.external_id}`,
   {Authorization:'Bearer '+(creds.accessToken||creds.apiKey)});
  return{status:j.status==='approved'?'paid':['refunded','charged_back'].includes(j.status)?'refunded':['cancelled','rejected'].includes(j.status)?'cancelled':'pending',amount:j.transaction_amount}}
 if(charge.provider==='efi'){const a=await efiAuth(creds,environment);
  const j=await providerCall('efi',creds,'GET',`${base}/v2/cob/${charge.external_id}`,a.headers,undefined,a.agent);
  return{status:j.status==='CONCLUIDA'?'paid':String(j.status||'').startsWith('REMOVIDA')?'cancelled':'pending',amount:+(j.valor?.original||0)||undefined}}
 if(charge.provider==='paypal'){const a=await paypalAuth(creds,environment);
  let j=await providerCall('paypal',creds,'GET',`${a.base}/v2/checkout/orders/${charge.external_id}`,a.headers);
  if(j.status==='APPROVED')j=await providerCall('paypal',creds,'POST',`${a.base}/v2/checkout/orders/${charge.external_id}/capture`,a.headers,{});
  const pu=j.purchase_units?.[0]||{},cap=pu.payments?.captures?.find(x=>x.status==='COMPLETED');
  return{status:j.status==='COMPLETED'||cap?'paid':['VOIDED','CANCELLED'].includes(j.status)?'cancelled':'pending',
   amount:+(cap?.amount?.value||pu.amount?.value||0)||undefined}}
 return{status:charge.status,note:'InfinitePay não permite consultar por order_nsu sem transaction_nsu/slug; confirmação vem pelo webhook (/payment_check).'}}
async function testProvider(owner,provider){const row=pixRow(owner,provider),creds=pixCreds(row);
 if(!row||!hasCreds(creds))throw Object.assign(Error('Provedor não configurado'),{status:400});
 const base=pixBase(provider,row.environment);
 if(provider==='asaas')await providerCall(provider,creds,'GET',base+'/myAccount',{access_token:creds.apiKey||creds.accessToken,'User-Agent':'CredTop'});
 else if(provider==='mercadopago')await providerCall(provider,creds,'GET',base+'/users/me',{Authorization:'Bearer '+(creds.accessToken||creds.apiKey)});
 else if(provider==='efi')await efiAuth(creds,row.environment);
 else if(provider==='paypal')await paypalAuth(creds,row.environment);
 else{ // InfinitePay não tem endpoint de consulta/teste: validar formato, sem criar link real.
  if(!/^[A-Za-z0-9_.-]{2,}$/.test(creds.handle||''))return{ok:false,provider,error:'Handle InfinitePay inválido'};
  return{ok:false,provider,needsRealCharge:true,
   message:'InfinitePay não oferece endpoint de teste/consulta sem cobrança; handle válido no formato, mas a confirmação real só acontece criando um link de pagamento.'}}
 return{ok:true,provider,environment:row.environment,message:'Credenciais aceitas pelo provedor (sem criar cobrança).'}}
async function lembreteComPix(owner,c0,req){const tpl=waTemplates(owner).lembrete||WA_DEFAULTS.lembrete;
 if(!(contractCalc(c0).saldo>0))return{mensagem:renderWa(owner,'lembrete',c0),pix:null,pixError:'Contrato sem saldo'};
 try{const ch=await createPixCharge(owner,c0,null,req);
  const bloco=`${ch.qrPayload?'💠 *Pagamento Pix*':'💳 *Pagamento*'} (${PIX_LABEL[ch.provider]})\nValor: ${moneyBR(ch.amount)}\n`+
   (ch.qrPayload?`Pix copia e cola:\n${ch.qrPayload}`:`Pague pelo link:\n${ch.paymentUrl}`)+
   (ch.qrPayload&&ch.paymentUrl?`\nLink: ${ch.paymentUrl}`:'');
  const mensagem=tpl.includes('{pixInfo}')?renderWa(owner,'lembrete',c0,{pixInfo:bloco})
   :renderWa(owner,'lembrete',c0)+'\n\n'+bloco;
  return{mensagem,pix:{chargeId:ch.id,provider:ch.provider,qrPayload:ch.qrPayload,qrImage:ch.qrImage,
   paymentUrl:ch.paymentUrl,amount:ch.amount,status:ch.status},pixError:null}}
 catch(e){return{mensagem:renderWa(owner,'lembrete',c0),pix:null,pixError:sanitize(e.message,{})}}}
const timingEq=(a,b)=>{const x=Buffer.from(String(a||'')),y=Buffer.from(String(b||''));
 return x.length===y.length&&crypto.timingSafeEqual(x,y)};
async function pixWebhook(req,res,providerRaw,ownerId,b){
 const provider=normProvider(providerRaw);
 if(!provider)return err(res,404,'Provedor inválido');
 const ownerUser=db.prepare('SELECT id FROM users WHERE id=?').get(ownerId);
 if(!ownerUser)return err(res,404,'Dono não encontrado');
 const row=pixRow(ownerId,provider),creds=pixCreds(row);
 const seen=eid=>eid&&db.prepare('SELECT id FROM webhook_events WHERE id=?').get(provider+':'+eid);
 const record=(eid,ext)=>{if(eid)db.prepare('INSERT OR IGNORE INTO webhook_events VALUES(?,?,?,?,?)').run(provider+':'+eid,provider,ownerId,ext?String(ext):null,now())};
 const findCharge=ext=>ext&&db.prepare('SELECT * FROM pix_charges WHERE owner_id=? AND provider=? AND (external_id=? OR idempotency_key=?)').get(ownerId,provider,String(ext),String(ext));
 const amountOk=(charge,val)=>val===undefined||val===null||Math.abs(+val-charge.amount)<0.01;
 try{
  if(provider==='asaas'){if(creds.webhookToken&&!timingEq(req.headers['asaas-access-token'],creds.webhookToken))
    return err(res,401,'Webhook token inválido');
   const eid=b.id||((b.payment?.id||'')+':'+(b.event||''));
   if(seen(eid))return send(res,200,{ok:true,duplicate:true});
   const charge=findCharge(b.payment?.id);let credited=false;
   if(charge&&['PAYMENT_RECEIVED','PAYMENT_CONFIRMED'].includes(b.event)&&amountOk(charge,b.payment?.value))
    credited=creditCharge(charge);
   else if(charge&&b.event==='PAYMENT_OVERDUE')
    db.prepare("UPDATE pix_charges SET status='overdue',updated=? WHERE id=? AND status='pending'").run(now(),charge.id);
   record(eid,b.payment?.id);return send(res,200,{ok:true,credited,ignored:!charge})}
  if(provider==='mercadopago'){const dataId=b.data?.id||new URL(req.url,'http://x').searchParams.get('data.id');
   if(creds.webhookSecret){const sig=String(req.headers['x-signature']||'');
    const ts=(sig.match(/ts=([^,]+)/)||[])[1],v1=(sig.match(/v1=([^,]+)/)||[])[1];
    const manifest=`id:${dataId};request-id:${req.headers['x-request-id']||''};ts:${ts};`;
    const expected=crypto.createHmac('sha256',creds.webhookSecret).update(manifest).digest('hex');
    if(!v1||!timingEq(v1,expected))return err(res,401,'Assinatura inválida')}
   const eid=b.id||(dataId+':'+(b.action||b.type||'')+':'+(b.date_created||''));
   if(seen(eid))return send(res,200,{ok:true,duplicate:true});
   const charge=findCharge(dataId);let credited=false;
   if(charge){const st=await adapterStatus(charge); // confirma no provedor antes de creditar
    if(st.status==='paid'&&amountOk(charge,st.amount))credited=creditCharge(charge);
    else if(st.status!=='pending')db.prepare('UPDATE pix_charges SET status=?,updated=? WHERE id=?').run(st.status,now(),charge.id)}
   record(eid,dataId);return send(res,200,{ok:true,credited,ignored:!charge})}
  if(provider==='efi'){let credited=false,any=false,duplicates=0;
   for(const px of(b.pix||[])){const eid=px.endToEndId||(px.txid+':'+(px.horario||''));
    if(seen(eid)){duplicates++;continue}
    const charge=findCharge(px.txid);
    if(charge&&hasCreds(creds)){const st=await adapterStatus(charge);
     if(st.status==='paid'&&amountOk(charge,px.valor))credited=creditCharge(charge)||credited}
    record(eid,px.txid);any=any||!!charge}
   return send(res,200,{ok:true,credited,duplicate:duplicates>0&&!credited,ignored:!any})}
  if(provider==='paypal'){
   if(creds.webhookId){const a=await paypalAuth(creds,row?.environment);
    const v=await providerCall(provider,creds,'POST',a.base+'/v1/notifications/verify-webhook-signature',a.headers,
     {auth_algo:req.headers['paypal-auth-algo'],cert_url:req.headers['paypal-cert-url'],
      transmission_id:req.headers['paypal-transmission-id'],transmission_sig:req.headers['paypal-transmission-sig'],
      transmission_time:req.headers['paypal-transmission-time'],webhook_id:creds.webhookId,webhook_event:b});
    if(v.verification_status!=='SUCCESS')return err(res,401,'Assinatura PayPal inválida')}
   const eid=b.id||(b.event_type+':'+(b.resource?.id||''));
   if(seen(eid))return send(res,200,{ok:true,duplicate:true});
   const orderId=b.resource?.supplementary_data?.related_ids?.order_id||
     (String(b.event_type||'').startsWith('CHECKOUT.ORDER')?b.resource?.id:null);
   const charge=findCharge(orderId)||findCharge(b.resource?.custom_id);let credited=false;
   if(charge&&['CHECKOUT.ORDER.APPROVED','PAYMENT.CAPTURE.COMPLETED','CHECKOUT.ORDER.COMPLETED'].includes(b.event_type)){
    const st=await adapterStatus(charge); // captura/confirma no PayPal antes de creditar
    if(st.status==='paid'&&amountOk(charge,st.amount))credited=creditCharge(charge)}
   record(eid,orderId);return send(res,200,{ok:true,credited,ignored:!charge})}
  // InfinitePay: sem assinatura; confirmar via /payment_check antes de creditar.
  const eid=b.transaction_nsu||((b.order_nsu||'')+':'+(b.slug||b.invoice_slug||''));
  if(seen(eid))return send(res,200,{ok:true,duplicate:true});
  const charge=findCharge(b.order_nsu);let credited=false;
  if(charge){const handle=creds.handle||b.handle;
   const j=await providerCall(provider,creds,'POST',pixBase(provider,row?.environment)+'/payment_check',
    creds.apiKey?{'X-Api-Key':creds.apiKey}:{},
    {handle,order_nsu:b.order_nsu,transaction_nsu:b.transaction_nsu,slug:b.slug||b.invoice_slug});
   const paidVal=j.paid_amount??j.amount;
   if(j.paid===true&&(paidVal===undefined||Math.abs(paidVal-Math.round(charge.amount*100))<1))
    credited=creditCharge(charge)}
  record(eid,b.order_nsu);return send(res,200,{ok:true,credited,ignored:!charge})}
 catch(e){return err(res,e.status&&e.status<500?e.status:502,sanitize(e.message,creds))}}
function validMagic(mime,buf){if(mime==='image/jpeg')return buf[0]===0xff&&buf[1]===0xd8&&buf[2]===0xff;
 if(mime==='image/png')return buf.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
 if(mime==='image/webp')return buf.subarray(0,4).toString()==='RIFF'&&buf.subarray(8,12).toString()==='WEBP';
 if(mime==='application/pdf')return buf.subarray(0,5).toString()==='%PDF-';return false}
const MIME={'image/jpeg':'.jpg','image/png':'.png','image/webp':'.webp','application/pdf':'.pdf'};
async function api(req,res,p){
 const m=req.method;let b={};if(['POST','PUT','PATCH'].includes(m))b=await body(req);
 if(p==='/api/health')return send(res,200,{ok:true,service:'credtop',environment:'production',version:'1.0.0',time:now()});
 if(p==='/api/public/site-settings'&&m==='GET'){const adm=db.prepare("SELECT id FROM users WHERE role='admin'").get();
  return send(res,200,adm?siteSettings(adm.id):SITE_DEFAULT)}
 if(p==='/api/public/lending-settings'&&m==='GET'){const adm=db.prepare("SELECT id FROM users WHERE role='admin'").get();
  if(!adm)return send(res,200,{configured:false,terms:[],cardTerms:[]});
  const cfg=lendingView(adm.id);
  return send(res,200,{configured:cfg.configured,terms:cfg.terms,cardTerms:cfg.cardTerms,multaPct:2,moraMesPct:1,maxRateAA:MAX_RATE_AA})}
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
   const claimed=db.prepare("UPDATE tokens SET status='usado',used_at=? WHERE token_hash=? AND status='ativo'").run(now(),tk.token_hash);if(!claimed.changes)return err(res,400,'Token inválido ou já usado');
   return send(res,201,{ok:true,status:'pendente',message:'Aguardando aprovação do ADM'})}catch(e){return err(res,409,'E-mail já cadastrado')}}
 // Documentos: público por token uso único (outro aparelho funciona)
 let mm=p.match(/^\/api\/docs\/([A-Za-z0-9_-]+)$/);
 if(mm){const tk=db.prepare("SELECT * FROM tokens WHERE token_hash=? AND purpose='docs'").get(sha(mm[1]));
  if(!tk)return err(res,404,'Link inválido');
  if(m==='GET')return send(res,200,{status:tk.status,used:tk.status!=='ativo',meta:decJson(tk.meta)});
  if(m==='POST'){if(tk.status!=='ativo')return err(res,410,'Link já utilizado');
   const contatos=Array.isArray(b.contatos)?b.contatos:[];
   for(let i=0;i<2;i++){const c=contatos[i]||{},tel=String(c.telefone||'').replace(/\D/g,'');
    if(!String(c.nome||'').trim()||!String(c.relacao||'').trim())return err(res,400,`Nome e relação do parente ${i+1} são obrigatórios`);
    if(tel.length<10||tel.length>13)return err(res,400,`Telefone de contato do parente ${i+1} é obrigatório e deve ter DDD`)}
   const files=[];for(const f of(b.files||[])){if(!MIME[f.mime])return err(res,400,'Arquivo não permitido: '+f.name);
    const buf=Buffer.from(f.dataBase64||'','base64');if(buf.length>8e6)return err(res,413,'Arquivo acima de 8MB: '+f.name);if(!validMagic(f.mime,buf))return err(res,400,'Conteúdo do arquivo não confere com o tipo: '+f.name);
    const fn=crypto.randomBytes(16).toString('hex')+MIME[f.mime];fs.writeFileSync(path.join(UP,fn),encFile(buf),{mode:0o600});
    files.push({field:f.field,name:path.basename(f.name||fn),mime:f.mime,size:buf.length,file:fn})}
   const sub={instagram:b.instagram,pix:b.pix,contatos:contatos.map(c=>({nome:String(c.nome).trim(),telefone:String(c.telefone).trim(),relacao:String(c.relacao).trim()})),files,submittedAt:now()};
   const claimed=db.prepare("UPDATE tokens SET status='pendente',used_at=?,submission=? WHERE token_hash=? AND status='ativo'").run(now(),encJson(sub),tk.token_hash);if(!claimed.changes)return err(res,410,'Link já utilizado');
   return send(res,201,{ok:true,message:'Documentos enviados'})}}

 // Assinatura eletrônica da promissória: público por token uso único + código
 mm=p.match(/^\/api\/sign\/([A-Za-z0-9_-]+)$/);
 if(mm){const tk=db.prepare("SELECT * FROM tokens WHERE token_hash=? AND purpose='promissory_sign'").get(sha(mm[1]));
  if(!tk)return err(res,404,'Link inválido');
  const meta=decJson(tk.meta);
  const note=ent(tk.owner_id,'promissory_notes').find(x=>x.id===meta.noteId);
  if(!note)return err(res,404,'Nota não encontrada');
  if(m==='GET')return send(res,200,{status:tk.status,used:tk.status!=='ativo',note:{numero:note.numero,credor:note.credor.nome,devedor:note.devedor.nome,valor:note.valor,juros:note.juros,total:note.total,rateAA:note.rateAA,cetAA:note.cetAA,vencimento:note.vencimento,garantia:note.garantia,hash:note.hash,texto:noteText(note)}});
  if(m==='POST'){if(tk.status!=='ativo')return err(res,410,'Link já utilizado');
   if(sha(String(b.code||''))!==meta.codeHash)return err(res,400,'Código de assinatura inválido');
   const cpf=digits(b.cpf);if(cpf.length!==11)return err(res,400,'CPF do devedor obrigatório (11 dígitos)');
   if(note.devedor.cpf&&digits(note.devedor.cpf)!==cpf)return err(res,400,'CPF não confere com o cadastro do cliente');
   const mSelfie=String(b.selfie||'').match(/^data:(image\/(jpeg|png|webp));base64,(.+)$/);
   if(!mSelfie)return err(res,400,'Selfie obrigatória para assinar');
   const buf=Buffer.from(mSelfie[3],'base64');if(buf.length>3e6)return err(res,413,'Selfie acima de 3MB');
   const fn='selfie-'+crypto.randomBytes(16).toString('hex')+MIME[mSelfie[1]];
   fs.writeFileSync(path.join(UP,fn),encFile(buf),{mode:0o600});
   const ip=String(req.headers['x-forwarded-for']||req.socket.remoteAddress||'').split(',')[0].trim();
   const at=now(),selfieHash=sha(buf);
   note.assinatura={cpf,ip,userAgent:String(req.headers['user-agent']||'').slice(0,300),at,selfieFile:fn,selfieHash,
    hash:sha(note.hash+'|'+cpf+'|'+ip+'|'+at+'|'+selfieHash)};
   note.status='assinada';saveEnt(tk.owner_id,'promissory_notes',note);
   db.prepare("UPDATE tokens SET status='usado',used_at=?,submission=? WHERE token_hash=? AND status='ativo'")
    .run(at,encJson({noteId:note.id,assinatura:note.assinatura}),tk.token_hash);
   return send(res,201,{ok:true,message:'Nota promissória assinada',hash:note.assinatura.hash})}}
 mm=p.match(/^\/api\/webhooks\/pix\/([^/]+)\/([^/]+)$/);
 if(mm&&m==='POST')return pixWebhook(req,res,mm[1],decodeURIComponent(mm[2]),b);
 mm=p.match(/^\/api\/webhooks\/whatsapp\/([^/]+)$/);
 if(mm)return waWebhook(req,res,decodeURIComponent(mm[1]),b);
 const u=auth(req);if(!u)return err(res,401,'Não autenticado');
 if(p==='/api/auth/me')return send(res,200,{user:pub(u)});
 const owner=ownerOf(u);
 // Pix: settings por dono (só ADM/revenda editam/testam), cobranças do saldo, refresh
 if(p==='/api/pix/settings'&&m==='GET')return send(res,200,pixSettingsView(owner,req));
 mm=p.match(/^\/api\/pix\/settings\/([^/]+)(\/test)?$/);
 if(mm&&(m==='PUT'||m==='POST')){if(!['admin','reseller'].includes(u.role))return err(res,403,'Só ADM/revendedor configura Pix');
  const provider=normProvider(mm[1]);if(!provider)return err(res,400,'Provedor Pix inválido');
  if(mm[2]){try{return send(res,200,await testProvider(owner,provider))}
   catch(e){return send(res,200,{ok:false,provider,error:sanitize(e.message,pixCreds(pixRow(owner,provider)))})}}
  if(m!=='PUT')return err(res,404,'Rota não encontrada');
  const old=pixRow(owner,provider),oldCreds=pixCreds(old);
  let creds=b.clearCredentials?{}:{...oldCreds};
  const alias={access_token:'accessToken',api_key:'apiKey',client_id:'clientId',client_secret:'clientSecret',pix_key:'pixKey',webhook_token:'webhookToken',webhook_secret:'webhookSecret',payer_email:'payerEmail'};
  for(const[k,v]of Object.entries(b.credentials||{})){if(typeof v!=='string'||!v.trim())continue; // vazio mantém
   creds[alias[k]||k]=v.trim()}
  const environment=['sandbox','homologacao','homologação'].includes(String(b.environment||'').toLowerCase())?'sandbox'
   :b.environment?'production':(old?.environment||'production');
  const enabled=b.enabled!==undefined?!!b.enabled:!!old?.enabled;
  let isDefault=b.isDefault!==undefined?!!b.isDefault:!!old?.is_default;
  if(enabled&&b.isDefault===undefined&&!db.prepare('SELECT provider FROM pix_settings WHERE owner_id=? AND is_default=1').get(owner))isDefault=true;
  if(!enabled&&b.isDefault===undefined)isDefault=false;
  if(isDefault)db.prepare('UPDATE pix_settings SET is_default=0 WHERE owner_id=?').run(owner);
  db.prepare(`INSERT INTO pix_settings VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(owner_id,provider) DO UPDATE SET
   enabled=excluded.enabled,is_default=excluded.is_default,environment=excluded.environment,
   credentials_enc=excluded.credentials_enc,meta=excluded.meta,updated=excluded.updated`)
   .run(owner,provider,enabled?1:0,isDefault?1:0,environment,hasCreds(creds)?encCreds(creds):null,'{}',now());
  return send(res,200,pixSettingsView(owner,req).find(x=>x.provider===provider))}
 if(p==='/api/pix/charges'&&m==='POST'){const c=ent(owner,'contracts').find(x=>x.id===b.contractId);
  if(!c)return err(res,404,'Contrato não encontrado');
  try{return send(res,201,await createPixCharge(owner,c,b.provider,req))}
  catch(e){return err(res,e.status||502,sanitize(e.message,{}))}}
 if(p==='/api/pix/charges'&&m==='GET'){const cid=new URL(req.url,'http://x').searchParams.get('contractId');
  const rows=cid?db.prepare('SELECT * FROM pix_charges WHERE owner_id=? AND contract_id=? ORDER BY created DESC').all(owner,cid)
   :db.prepare('SELECT * FROM pix_charges WHERE owner_id=? ORDER BY created DESC LIMIT 100').all(owner);
  return send(res,200,rows.map(chargeView))}
 mm=p.match(/^\/api\/pix\/charges\/([^/]+)\/refresh$/);
 if(mm&&m==='POST'){const charge=db.prepare('SELECT * FROM pix_charges WHERE id=? AND owner_id=?').get(mm[1],owner);
  if(!charge)return err(res,404,'Cobrança não encontrada');
  try{const st=await adapterStatus(charge);
   if(st.status==='paid'&&(st.amount===undefined||Math.abs(st.amount-charge.amount)<0.01))creditCharge(charge,'pix-refresh');
   else if(st.status!==charge.status)db.prepare('UPDATE pix_charges SET status=?,updated=? WHERE id=?').run(st.status,now(),charge.id);
   const out=chargeView(db.prepare('SELECT * FROM pix_charges WHERE id=?').get(charge.id));
   return send(res,200,st.note?{...out,refreshNote:st.note}:out)}
  catch(e){return err(res,e.status||502,sanitize(e.message,{}))}}
 // Tokens (docs/convite revendedor)
 if(p==='/api/tokens'&&m==='POST'){if(!['admin','reseller','gerente'].includes(u.role))return err(res,403,'Sem permissão');if(b.purpose==='reseller'&&u.role!=='admin')return err(res,403,'Só ADM gera convite de revendedor');
  const t=crypto.randomBytes(24).toString('base64url');
  db.prepare('INSERT INTO tokens VALUES(?,?,?,?,?,?,?,?)').run(sha(t),b.purpose==='reseller'?'reseller':'docs',owner,encJson({clientName:b.clientName||'',whatsapp:b.whatsapp||'',plan:b.plan||''}),'ativo',null,null,now());
  return send(res,201,{token:t,purpose:b.purpose||'docs'})}
 if(p==='/api/tokens'&&m==='GET'){const rows=db.prepare('SELECT purpose,meta,status,used_at,submission,created,token_hash FROM tokens WHERE owner_id=? ORDER BY created DESC').all(owner);
  return send(res,200,rows.map(r=>({...r,meta:decJson(r.meta),submission:r.submission?decJson(r.submission,null):null})))}
 mm=p.match(/^\/api\/tokens\/([a-f0-9]{64})\/(status)$/);
 if(mm&&m==='PATCH'){if(!['pendente','aprovado','recusado'].includes(b.status))return err(res,400,'Status inválido');
  const r=db.prepare("UPDATE tokens SET status=? WHERE token_hash=? AND owner_id=? AND status IN ('pendente','aprovado','recusado')").run(b.status,mm[1],owner);
  if(!r.changes)return err(res,409,'Token ainda não enviado ou já encerrado');return send(res,200,{ok:true})}
 mm=p.match(/^\/api\/tokens\/([a-f0-9]{64})$/);
 if(mm&&m==='DELETE'){db.prepare('DELETE FROM tokens WHERE token_hash=? AND owner_id=?').run(mm[1],owner);return send(res,200,{ok:true})}
 mm=p.match(/^\/api\/files\/([a-f0-9]+\.(jpg|png|webp|pdf))$/);
 if(mm&&m==='GET'){const rows=db.prepare("SELECT submission FROM tokens WHERE owner_id=? AND submission IS NOT NULL").all(owner);
  if(!rows.some(r=>JSON.stringify(decJson(r.submission,null)||{}).includes(mm[1])))return err(res,404,'Arquivo não encontrado');
  const fp=path.join(UP,mm[1]);if(!fs.existsSync(fp))return err(res,404,'Arquivo removido');
  let data;try{data=decFile(fs.readFileSync(fp))}catch{return err(res,500,'Arquivo ilegível')}
  res.writeHead(200,{'Content-Type':Object.keys(MIME).find(k=>MIME[k]==='.'+mm[2]),'Content-Disposition':mm[2]==='pdf'?'attachment':'inline','Content-Security-Policy':"sandbox",'X-Content-Type-Options':'nosniff','Cache-Control':'private,no-store'});return res.end(data)}
 // Revendedores (ADM): alertas de plano vencendo 7/3/1/vencido
 if(p==='/api/resellers/alerts'&&m==='GET'){if(u.role!=='admin')return err(res,403,'Só ADM');
  return send(res,200,db.prepare("SELECT * FROM users WHERE role='reseller' AND status='aprovado'").all().map(r=>planAlert(r,owner)).filter(Boolean).sort((a,b)=>a.diasRestantes-b.diasRestantes))}
 if(p==='/api/whatsapp/queue/generate-resellers'&&m==='POST'){if(u.role!=='admin')return err(res,403,'Só ADM');
  const existing=queueAll(owner),out=[];
  for(const r of db.prepare("SELECT * FROM users WHERE role='reseller' AND status='aprovado'").all()){
   const a=planAlert(r,owner);if(!a||!a.optIn||!a.whatsapp)continue;
   if(existing.some(x=>x.type==='plano'&&x.resellerId===r.id&&x.kind===a.kind&&x.plan_expires===a.plan_expires))continue;
   const item={id:id(),type:'plano',...a,status:'pendente',createdAt:now()};
   queueInsert(owner,item);out.push(item)}
  return send(res,201,out)}
 if(p==='/api/resellers'&&m==='GET'){if(u.role!=='admin')return err(res,403,'Só ADM');
  return send(res,200,db.prepare("SELECT * FROM users WHERE role='reseller' ORDER BY created DESC").all().map(x=>({...pub(x),contracts:ent(x.id,'contracts').length,limit:PLANS[x.plan]?.limit})))}
 mm=p.match(/^\/api\/resellers\/([^/]+)$/);
 if(mm&&m==='PATCH'){if(u.role!=='admin')return err(res,403,'Só ADM');const r=db.prepare('SELECT * FROM users WHERE id=?').get(mm[1]);if(!r)return err(res,404,'Não encontrado');
  const plan=PLANS[b.plan]?b.plan:r.plan;let exp=plan==='gratis'?null:(b.plan_expires!==undefined?b.plan_expires:r.plan_expires);
  if(b.renewDays&&plan!=='gratis'){const d=new Date(Math.max(Date.now(),exp?Date.parse(exp):0)+b.renewDays*864e5);exp=d.toISOString().slice(0,10)}
  db.prepare('UPDATE users SET status=?,plan=?,plan_value=?,plan_expires=?,opt_in=? WHERE id=?').run(b.status||r.status,plan,plan==='gratis'?0:(b.plan_value!==undefined?b.plan_value:PLANS[plan].value),exp,b.opt_in!==undefined?(b.opt_in?1:0):(r.opt_in??1),r.id);
  return send(res,200,{ok:true})}
 // Usuários gerente/cobrador (ADM e revendedor criam os próprios, isolados por dono)
 if(p==='/api/users'&&m==='POST'){if(!['admin','reseller'].includes(u.role))return err(res,403,'Sem permissão');
  const role=b.role;if(!['gerente','cobrador'].includes(role))return err(res,400,'Função deve ser gerente ou cobrador');
  const username=String(b.username||b.email||'').trim().toLowerCase();
  if(!username||!String(b.name||'').trim())return err(res,400,'Nome e usuário de login obrigatórios');
  if(!b.password||String(b.password).length<8)return err(res,400,'Senha deve ter pelo menos 8 caracteres');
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
  if(b.password&&String(b.password).length<8)return err(res,400,'Senha deve ter pelo menos 8 caracteres');
  if(b.email!==undefined&&b.email&&!EMAIL_RE.test(String(b.email).trim()))return err(res,400,'E-mail inválido');
  try{db.prepare('UPDATE users SET name=?,whatsapp=?,status=?,pass=?,email=? WHERE id=?').run(b.name||t.name,b.whatsapp!==undefined?b.whatsapp:t.whatsapp,b.status||t.status,b.password?hashPw(String(b.password)):t.pass,b.email!==undefined?(String(b.email).trim().toLowerCase()||null):t.email,t.id)}catch{return err(res,409,'E-mail já em uso')}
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
  if(m==='POST'){let existing=null;if(type==='contracts'){existing=b.id?ent(owner,type).find(x=>x.id===b.id):null;
    if(existing){for(const k of['valor','prazo','tipo','taxa','percent','juros','totalBase','total','cetAA','rateAA','multaPct','moraMesPct','lendingTerm'])if(existing[k]!==undefined)b[k]=existing[k]}
    else{try{applyLending(owner,b)}catch(e){return err(res,e.status||400,e.message)}}}
   if(type==='contracts'&&u.role==='reseller'){const lim=PLANS[u.plan]?.limit??4;
    if(ent(owner,'contracts').filter(c=>!['cancelado','excluido'].includes(c.status)).length>=lim)return err(res,403,'Limite de contratos do plano atingido')}
   if(type==='contracts'){b.id=b.id||id();b.numeroContrato=reserveNumber(owner,b.id,b.numeroContrato);b.parcelas=+b.parcelas||1;
    if(b.optIn===undefined)b.optIn=!!b.optin;
    if(b.optIn&&waOptedOut(owner,b.whatsapp||b.telefone))b.optIn=false; // SAIR anterior vale
    const saved=saveEnt(owner,type,b);
    let novoCliente=null;
    if(b.cliente&&!ent(owner,'clients').some(c=>String(c.telefone||'')===String(b.telefone||'')&&b.telefone||String(c.nome||'').toLowerCase()===String(b.cliente).toLowerCase()))
     novoCliente=saveEnt(owner,'clients',{id:id(),nome:b.cliente,telefone:b.telefone||'',instagram:b.instagram||'',origem:'contrato'});
    if(!existing){const full0=enrichContract(saved),phone0=saved.whatsapp||saved.telefone||'';
     if(saved.optIn&&phone0){const msg0=renderWa(owner,'confirmacao',saved);
      const item0={id:'conf-'+saved.id,type:'confirmacao',kind:'confirmacao',contractId:saved.id,
       numeroContrato:saved.numeroContrato,nome:saved.cliente||saved.nome||'',whatsapp:phone0,
       valor:full0.totalBase,saldo:full0.saldo,vencimento:full0.vencimento,mensagem:msg0,
       whatsappLink:waLink(phone0,msg0),optIn:true,status:'pendente',createdAt:now(),
       templateParams:[saved.cliente||saved.nome||'',String(saved.numeroContrato||''),moneyBR(full0.totalBase),dateBR(full0.vencimento)]};
      queueInsert(owner,item0);
      const cfg0=waSettings(owner);
      if(cfg0.enabled&&cfg0.phoneNumberId&&cfg0.accessToken)
       sendWaOfficial(owner,item0.id).catch(e=>console.error('WhatsApp oficial:',e.message))}
     enqueueEmail(owner,'contrato_novo',saved);
     if(novoCliente)enqueueEmail(owner,'cliente_cadastrado',null,{cliente:novoCliente,day:'cliente-'+novoCliente.id});
     scanDueEmails(owner)}
    const full=enrichContract(saved);
    return send(res,201,{...full,mensagemConfirmacao:renderWa(owner,'confirmacao',saved),whatsappLink:waLink(saved.telefone||saved.whatsapp,renderWa(owner,'confirmacao',saved))})}
   const savedEnt=saveEnt(owner,type,b);if(type==='clients')enqueueEmail(owner,'cliente_cadastrado',null,{cliente:savedEnt,day:'cliente-'+savedEnt.id});
   return send(res,201,savedEnt)}
  if(m==='PUT'&&eid){if(type==='contracts'){const old=ent(owner,type).find(x=>x.id===eid);
     if(old)for(const k of['valor','prazo','tipo','taxa','percent','juros','totalBase','total','cetAA','rateAA','multaPct','moraMesPct','lendingTerm'])if(old[k]!==undefined)b[k]=old[k];
     b.numeroContrato=reserveNumber(owner,eid,old?.numeroContrato||b.numeroContrato)}
    const saved=saveEnt(owner,type,{...b,id:eid});return send(res,200,type==='contracts'?enrichContract(saved):saved)}
  if(m==='DELETE'&&eid){db.prepare('DELETE FROM entities WHERE owner_id=? AND type=? AND id=?').run(owner,type,eid);return send(res,200,{ok:true})}}


 if(p==='/api/site-settings'&&m==='GET')return send(res,200,siteSettings(owner));
 if(p==='/api/site-settings'&&m==='PUT'){if(!['admin','reseller'].includes(u.role))return err(res,403,'Só ADM/revendedor edita marca e site');
  try{return send(res,200,saveEnt(owner,'site_settings',validateSite(b)))}catch(e){return err(res,e.status||400,e.message)}}
 // Condições de trabalho: primeiro acesso ADM/revenda (obrigatório p/ contratos)
 if(p==='/api/lending-settings'&&m==='GET')return send(res,200,lendingView(owner));
 if(p==='/api/lending-settings'&&m==='PUT'){if(!['admin','reseller'].includes(u.role))return err(res,403,'Só ADM/revendedor configura porcentagens e dias');
  try{return send(res,200,saveEnt(owner,'lending_settings',validateLending(b)))}catch(e){return err(res,e.status||400,e.message)}}
 // Credor (CNPJ empresa ou CPF nome) do cadastro do painel — ADM/revenda editam
 if(p==='/api/creditor-profile'&&m==='GET')return send(res,200,creditorProfile(owner));
 if(p==='/api/creditor-profile'&&m==='PUT'){if(!['admin','reseller'].includes(u.role))return err(res,403,'Só ADM/revendedor edita o credor');
  const doc=digits(b.documento);if(!String(b.nome||'').trim()||![11,14].includes(doc.length))
   return err(res,400,'Credor: nome e CPF (11) ou CNPJ (14) obrigatórios');
  return send(res,200,saveEnt(owner,'creditor_profile',{id:'profile',nome:String(b.nome).trim(),
   documento:String(b.documento).trim(),tipo:doc.length===14?'CNPJ':'CPF',
   endereco:String(b.endereco||'').trim(),cidadeUf:String(b.cidadeUf||'').trim()}))}
 // Nota promissória digital c/ garantia: só contrato >R$600, % até 12%/ano
 mm=p.match(/^\/api\/contracts\/([^/]+)\/promissory$/);
 if(mm&&m==='GET')return send(res,200,ent(owner,'promissory_notes').filter(x=>x.contractId===mm[1]));
 if(mm&&m==='POST'){if(!['admin','reseller','gerente'].includes(u.role))return err(res,403,'Sem permissão');
  const c=ent(owner,'contracts').find(x=>x.id===mm[1]);if(!c)return err(res,404,'Contrato não encontrado');
  if(!(+c.valor>600))return err(res,400,'Nota promissória com garantia é só para valor acima de R$ 600');
  const cfgTerm=lendingView(owner).terms.find(t=>t.days===+c.prazo);
  const rateCap=Math.min(MAX_RATE_AA,c.cetAA??cfgTerm?.cetAA??MAX_RATE_AA);
  const rateAA=b.rateAA===undefined?rateCap:+b.rateAA;
  if(!(rateAA>=0)||rateAA>rateCap+1e-9)return err(res,400,'Juros acima do configurado/teto legal de '+rateCap.toFixed(2)+'% ao ano são bloqueados');
  const credor=creditorProfile(owner);
  if(!credor.nome||![11,14].includes(digits(credor.documento).length))
   return err(res,400,'Cadastre o credor (nome + CPF/CNPJ) em Configurações antes de gerar');
  const cli=ent(owner,'clients').find(x=>String(x.nome||'').toLowerCase()===String(c.cliente||'').toLowerCase())||{};
  const devedor={nome:c.cliente||cli.nome||'',cpf:c.cpf||cli.cpf||'',telefone:c.telefone||c.whatsapp||cli.telefone||'',
   endereco:c.endereco||cli.endereco||'',cidadeUf:c.cidadeUf||cli.cidadeUf||''};
  if(!devedor.nome)return err(res,400,'Cliente do contrato sem nome');
  const garantia=String(b.garantia||c.garantia||'').trim();
  if(!garantia)return err(res,400,'Descreva a garantia (bem que cobre o valor)');
  const test=Array.isArray(b.testemunhas)?b.testemunhas:[];
  if(test.length!==2||test.some(t=>!String(t.nome||'').trim()||digits(t.cpf).length!==11))
   return err(res,400,'2 testemunhas com nome e CPF são obrigatórias');
  const dias=+c.prazo||30,k=contractCalc(c),calc=noteCalc(+c.valor,dias,rateAA);
  const note={id:id(),contractId:c.id,numeroContrato:c.numeroContrato,numero:String(crypto.randomInt(100000000,1000000000)),
   valor:+c.valor,dias,rateAA,...calc,vencimento:k.vencimento,garantia,credor,devedor,
   testemunhas:test.map(t=>({nome:String(t.nome).trim(),cpf:String(t.cpf).trim()})),
   status:'aguardando_assinatura',created:now()};
  note.hash=sha(JSON.stringify({...note,hash:undefined}));
  saveEnt(owner,'promissory_notes',note);
  const token=crypto.randomBytes(24).toString('base64url');
  const code=String(crypto.randomInt(100000,1000000));
  db.prepare('INSERT INTO tokens VALUES(?,?,?,?,?,?,?,?)').run(sha(token),'promissory_sign',owner,
   encJson({noteId:note.id,codeHash:sha(code)}),'ativo',null,null,now());
  const signUrl=publicBase(req)+'/assinatura.html?token='+token;
  const msg='Olá '+devedor.nome+'! Segue sua nota promissória digital com garantia para assinatura: '+signUrl+' Código de assinatura: '+code+' Total: '+moneyBR(note.total)+' (CET '+rateAA+'% ao ano).';
  return send(res,201,{note,signUrl,code,mensagem:msg,whatsappLink:waLink(devedor.telefone,msg),
   pdfUrl:'/api/promissory/'+note.id+'/pdf'})}

 // Minuta DOC editável: gerar/baixar, subir editada, validar, assinatura opcional
 mm=p.match(/^\/api\/contracts\/([^/]+)\/minuta$/);
 if(mm&&m==='POST'){if(!['admin','reseller','gerente'].includes(u.role))return err(res,403,'Sem permissão');
  const c=ent(owner,'contracts').find(x=>x.id===mm[1]);if(!c)return err(res,404,'Contrato não encontrado');
  if(!(+c.valor>600))return err(res,400,'Minuta com garantia é só para valor acima de R$ 600');
  const cfgTerm=lendingView(owner).terms.find(t=>t.days===+c.prazo);
  const rateCap=Math.min(MAX_RATE_AA,c.cetAA??cfgTerm?.cetAA??MAX_RATE_AA);
  const rateAA=b.rateAA===undefined?rateCap:+b.rateAA;
  if(!(rateAA>=0)||rateAA>rateCap+1e-9)return err(res,400,'Juros acima do configurado/teto legal de '+rateCap.toFixed(2)+'% ao ano são bloqueados');
  const credor=creditorProfile(owner);
  if(!credor.nome||![11,14].includes(digits(credor.documento).length))
   return err(res,400,'Cadastre o credor (nome + CPF/CNPJ) em Configurações antes de gerar');
  const cli=ent(owner,'clients').find(x=>String(x.nome||'').toLowerCase()===String(c.cliente||'').toLowerCase())||{};
  const devedor={nome:c.cliente||cli.nome||'',cpf:c.cpf||cli.cpf||'',telefone:c.telefone||c.whatsapp||cli.telefone||'',
   endereco:c.endereco||cli.endereco||'',cidadeUf:c.cidadeUf||cli.cidadeUf||''};
  const garantia=String(b.garantia||c.garantia||'').trim();if(!garantia)return err(res,400,'Descreva a garantia');
  const test=Array.isArray(b.testemunhas)?b.testemunhas:[];
  if(test.length!==2||test.some(t=>!String(t.nome||'').trim()||digits(t.cpf).length!==11))
   return err(res,400,'2 testemunhas com nome e CPF são obrigatórias');
  const dias=+c.prazo||30,k=contractCalc(c),calc=noteCalc(+c.valor,dias,rateAA);
  const min={id:id(),contractId:c.id,numeroContrato:c.numeroContrato,numero:String(crypto.randomInt(100000000,1000000000)),
   valor:+c.valor,dias,rateAA,...calc,vencimento:k.vencimento,garantia,credor,devedor,
   testemunhas:test.map(t=>({nome:String(t.nome).trim(),cpf:String(t.cpf).trim()})),
   status:'gerada',created:now()};
  min.hash=sha(JSON.stringify({...min,hash:undefined}));
  saveEnt(owner,'minutas',min);
  return send(res,201,{minuta:min,docUrl:'/api/minuta/'+min.id+'/doc'})}
 mm=p.match(/^\/api\/minuta\/([^/]+)\/doc$/);
 if(mm&&m==='GET'){const min=ent(owner,'minutas').find(x=>x.id===mm[1]);
  if(!min)return err(res,404,'Minuta não encontrada');
  const doc=minutaDoc(min);
  res.writeHead(200,{'Content-Type':'application/msword','Content-Disposition':'attachment; filename="minuta-credtop-'+min.numero+'.doc"','Content-Length':Buffer.byteLength(doc)});
  return res.end(doc)}
 mm=p.match(/^\/api\/minuta\/([^/]+)\/upload$/);
 if(mm&&m==='POST'){if(!['admin','reseller','gerente'].includes(u.role))return err(res,403,'Sem permissão');
  const min=ent(owner,'minutas').find(x=>x.id===mm[1]);
  if(!min)return err(res,404,'Minuta não encontrada');
  const content=String(b.content||'');
  if(content.length>2e6)return err(res,413,'Arquivo grande demais');
  const v=validateMinuta(min,content);
  if(!v.ok)return err(res,422,'Minuta recusada na validação: '+v.erros.join('; '));
  min.status='validada';min.uploadHash=sha(content);min.uploadedAt=now();min.uploadedText=v.text.slice(0,20000);
  saveEnt(owner,'minutas',min);
  let sign=null;
  if(b.assinar){ // assinatura opcional do cliente sobre a minuta validada
   const note={...min,id:id(),status:'aguardando_assinatura',minutaId:min.id,created:now()};
   note.hash=sha(JSON.stringify({...note,hash:undefined,uploadedText:undefined}));
   saveEnt(owner,'promissory_notes',note);
   const token=crypto.randomBytes(24).toString('base64url');
   const code=String(crypto.randomInt(100000,1000000));
   db.prepare('INSERT INTO tokens VALUES(?,?,?,?,?,?,?,?)').run(sha(token),'promissory_sign',owner,
    encJson({noteId:note.id,codeHash:sha(code)}),'ativo',null,null,now());
   const signUrl=publicBase(req)+'/assinatura.html?token='+token;
   const msg='Olá '+min.devedor.nome+'! Segue o contrato/minuta validada para assinatura: '+signUrl+' Código: '+code+' Total: '+moneyBR(min.total)+' (CET '+min.rateAA+'% ao ano).';
   sign={noteId:note.id,signUrl,code,mensagem:msg,whatsappLink:waLink(min.devedor.telefone,msg),
    pdfUrl:'/api/promissory/'+note.id+'/pdf'}}
  return send(res,200,{ok:true,minuta:{id:min.id,status:min.status,uploadHash:min.uploadHash,total:min.total},sign})}
 mm=p.match(/^\/api\/promissory\/([^/]+)\/pdf$/);
 if(mm&&m==='GET'){const note=ent(owner,'promissory_notes').find(x=>x.id===mm[1]);
  if(!note)return err(res,404,'Nota não encontrada');
  const pdf=makePdf(noteText(note));
  res.writeHead(200,{'Content-Type':'application/pdf','Content-Disposition':'attachment; filename="nota-promissoria-'+note.numero+'.pdf"','Content-Length':pdf.length});
  return res.end(pdf)}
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
  if((b.kind||'lembrete')==='lembrete'){enqueueEmail(owner,'lembrete_vencimento',c);const r=await lembreteComPix(owner,c,req);
   return send(res,200,{mensagem:r.mensagem,whatsappLink:waLink(c.telefone||c.whatsapp,r.mensagem),
    contract:enrichContract(c),pix:r.pix,pixError:r.pixError})}
  const msg=renderWa(owner,b.kind,c,b);
  return send(res,200,{mensagem:msg,whatsappLink:waLink(c.telefone||c.whatsapp,msg),contract:enrichContract(c)})}
 if(p==='/api/reports/summary'){if(u.role==='cobrador')return err(res,403,'Sem permissão');const c=ent(owner,'contracts'),e=ent(owner,'expenses');
  const sum=(a,f)=>a.reduce((s,x)=>s+(+f(x)||0),0);
  return send(res,200,{contracts:c.length,capital:sum(c,x=>x.valor),receber:sum(c.filter(x=>x.status!=='quitado'),x=>contractCalc(x).saldo),multas:sum(c,x=>contractCalc(x).multa),despesas:sum(e,x=>x.valor),clientes:ent(owner,'clients').length})}

 // E-mail: SMTP seguro por dono + fila idempotente + scan vencimentos
 if(p==='/api/email/settings'&&m==='GET'){if(u.role==='cobrador')return err(res,403,'Sem permissão');
  return send(res,200,{...emailSettingsView(owner),recipients:emailRecipients(owner)})}
 if(p==='/api/email/settings'&&m==='PUT'){if(!['admin','reseller'].includes(u.role))return err(res,403,'Só ADM/revendedor configura e-mail');
  try{saveEnt(owner,'email_settings',validateEmailSettings(owner,b));
   return send(res,200,{...emailSettingsView(owner),recipients:emailRecipients(owner)})}
  catch(e){return err(res,e.status||400,e.message)}}
 if(p==='/api/email/settings/test'&&m==='POST'){if(!['admin','reseller'].includes(u.role))return err(res,403,'Só ADM/revendedor testa e-mail');
  const cfg=emailSettings(owner),to=String(b.to||cfg.notifyEmail||u.email||'').trim().toLowerCase();
  if(!EMAIL_RE.test(to))return send(res,200,{ok:false,error:'Informe um e-mail de destino válido'});
  if(!(cfg.enabled&&cfg.host&&cfg.fromEmail))return send(res,200,{ok:false,error:'SMTP não configurado/ativado'});
  try{await smtpSend(cfg,{to,subject:'[CredTop] Teste de e-mail',body:'SMTP CredTop funcionando.\nEventos: cliente a vencer/vencido, contrato novo, lembrete e cliente cadastrado.'});
   return send(res,200,{ok:true,to})}catch(e){return send(res,200,{ok:false,error:sanitize(e.message,{password:cfg.password})})}}
 if(p==='/api/email/queue'&&m==='GET')return send(res,200,emailQueueAll(owner));
 if(p==='/api/email/queue/generate'&&m==='POST'){const out=scanDueEmails(owner);
  return send(res,201,{generated:out.length,items:out,queue:emailQueueAll(owner)})}
 mm=p.match(/^\/api\/email\/queue\/([^/]+)\/send$/);
 if(mm&&m==='POST'){const item=emailQueueGet(owner,decodeURIComponent(mm[1]));if(!item)return err(res,404,'Não encontrado');
  return send(res,200,await sendEmailItem(owner,item.id))}
 // WhatsApp: templates + fila opt-in (envio manual wa.me / automação futura Cloud API)
 if(p==='/api/whatsapp/templates'&&m==='GET')return send(res,200,waTemplates(owner));
 if(p==='/api/whatsapp/templates'&&m==='POST'){const t={...waTemplates(owner),...(b.templates||b)};saveEnt(owner,'wa_templates',{id:'templates',templates:t});return send(res,201,t)}
 if(p==='/api/whatsapp/queue'&&m==='GET')return send(res,200,queueAll(owner));
 if(p==='/api/whatsapp/queue/generate'&&m==='POST'){const today=now().slice(0,10),out=[];
  const existing=queueAll(owner);
  for(const c0 of ent(owner,'contracts')){const c=enrichContract(c0);
   if(!c.optIn||!c.whatsapp||['quitado','cancelado','excluido'].includes(c.status)||c.saldo<=0)continue;
   const due=c.vencimento;if(!due)continue;
   const kind=due<today?'atrasado':due===today?'hoje':due===new Date(Date.now()+864e5).toISOString().slice(0,10)?'amanha':null;
   if(!kind)continue;
   if(existing.some(x=>x.contractId===c.id&&x.kind===kind&&String(x.createdAt||'').slice(0,10)===today))continue;
   const r=await lembreteComPix(owner,c0,req); // falha Pix não quebra a fila
   const item={id:id(),contractId:c.id,numeroContrato:c.numeroContrato,nome:c.cliente||c.nome,whatsapp:c.whatsapp,
    valor:c.saldo,multa:c.multa,diasAtraso:c.diasAtraso,totalAtualizado:c.totalAtualizado,vencimento:due,kind,
    mensagem:r.mensagem,whatsappLink:waLink(c.whatsapp,r.mensagem),pix:r.pix,pixError:r.pixError,
    templateParams:[c.cliente||c.nome||'',String(c.numeroContrato||''),moneyBR(c.saldo),dateBR(due)],
    status:'pendente',optIn:true,createdAt:now()};
   queueInsert(owner,item);out.push(item);enqueueEmail(owner,'lembrete_vencimento',c0)}
  return send(res,201,out)}
 if(p==='/api/whatsapp/settings'&&m==='GET'){if(u.role==='cobrador')return err(res,403,'Sem permissão');
  return send(res,200,waSettingsView(owner,req,u.role))}
 if(p==='/api/whatsapp/settings'&&m==='PUT'){if(!['admin','reseller'].includes(u.role))return err(res,403,'Só ADM/revendedor configura WhatsApp oficial');
  try{saveEnt(owner,'wa_settings',validateWaSettings(owner,b));return send(res,200,waSettingsView(owner,req,u.role))}
  catch(e){return err(res,e.status||400,e.message)}}
 if(p==='/api/whatsapp/inbox'&&m==='GET'){if(u.role==='cobrador')return err(res,403,'Sem permissão');
  return send(res,200,{messages:ent(owner,'wa_inbox').sort((a,b)=>String(b.at).localeCompare(String(a.at))).slice(0,100),
   optouts:ent(owner,'wa_optouts').sort((a,b)=>String(b.at).localeCompare(String(a.at))).slice(0,100)})}
 if(p==='/api/whatsapp/meta-templates'&&m==='GET'){if(!['admin','reseller'].includes(u.role))return err(res,403,'Só ADM/revendedor');
  const cfg=waSettings(owner);
  if(!(cfg.wabaId&&cfg.accessToken))return send(res,200,{ok:false,error:'Informe WABA ID e Access Token para listar templates',suggested:WA_SUGGESTED_TEMPLATES});
  try{const r=await providerReq('GET',`${waApiBase()}/${cfg.apiVersion}/${cfg.wabaId}/message_templates?fields=name,status,category,language&limit=100`,
    {Authorization:'Bearer '+cfg.accessToken});
   if(r.status>=400)return send(res,200,{ok:false,error:sanitize(r.json?.error?.message||('HTTP '+r.status),{accessToken:cfg.accessToken}),suggested:WA_SUGGESTED_TEMPLATES});
   return send(res,200,{ok:true,templates:r.json.data||[],suggested:WA_SUGGESTED_TEMPLATES})}
  catch(e){return send(res,200,{ok:false,error:sanitize(e.message,{accessToken:cfg.accessToken}),suggested:WA_SUGGESTED_TEMPLATES})}}
 if(p==='/api/whatsapp/meta-templates/create'&&m==='POST'){if(!['admin','reseller'].includes(u.role))return err(res,403,'Só ADM/revendedor');
  const cfg=waSettings(owner);
  if(!(cfg.wabaId&&cfg.accessToken))return err(res,400,'Informe WABA ID e Access Token antes de criar templates');
  const results=[];
  for(const t of WA_SUGGESTED_TEMPLATES){
   try{const r=await providerReq('POST',`${waApiBase()}/${cfg.apiVersion}/${cfg.wabaId}/message_templates`,
     {Authorization:'Bearer '+cfg.accessToken},
     {name:t.name,language:cfg.templateLanguage,category:'UTILITY',
      components:[{type:'BODY',text:t.body,example:{body_text:[t.example]}}]});
    if(r.status>=400){const msg=r.json?.error?.message||('HTTP '+r.status);
     results.push({kind:t.kind,name:t.name,ok:/exist/i.test(msg),error:sanitize(msg,{accessToken:cfg.accessToken})})}
    else results.push({kind:t.kind,name:t.name,ok:true,id:r.json.id||null,status:r.json.status||'PENDING'})}
   catch(e){results.push({kind:t.kind,name:t.name,ok:false,error:sanitize(e.message,{accessToken:cfg.accessToken})})}}
  const okNames=results.filter(r=>r.ok);
  if(okNames.length){const cur=waSettings(owner);const templates={...cur.templates};
   for(const r of okNames)templates[r.kind]=r.name;
   saveEnt(owner,'wa_settings',{id:'settings',enabled:cur.enabled,phoneNumberId:cur.phoneNumberId,
    accessToken:cur.accessToken,wabaId:cur.wabaId,appSecret:cur.appSecret,verifyToken:cur.verifyToken,
    templateName:templates.pagamento,templates,templateLanguage:cur.templateLanguage,
    apiVersion:cur.apiVersion,updatedAt:now()})}
  return send(res,200,{ok:results.every(r=>r.ok),results,settings:waSettingsView(owner,req,u.role)})}
 if(p==='/api/whatsapp/settings/test'&&m==='POST'){if(!['admin','reseller'].includes(u.role))return err(res,403,'Só ADM/revendedor testa WhatsApp oficial');
  const cfg=waSettings(owner);
  if(!(cfg.phoneNumberId&&cfg.accessToken))return send(res,200,{ok:false,error:'Phone Number ID/Access Token não configurados'});
  try{const r=await providerReq('GET',`${waApiBase()}/${cfg.apiVersion}/${cfg.phoneNumberId}?fields=verified_name,display_phone_number,quality_rating`,
    {Authorization:'Bearer '+cfg.accessToken});
   if(r.status>=400)return send(res,200,{ok:false,error:sanitize(r.json?.error?.message||('HTTP '+r.status),{accessToken:cfg.accessToken})});
   let wabaName=null,wabaError=null;
   if(cfg.wabaId){try{const w=await providerReq('GET',`${waApiBase()}/${cfg.apiVersion}/${cfg.wabaId}?fields=name`,
     {Authorization:'Bearer '+cfg.accessToken});
    if(w.status>=400)wabaError=sanitize(w.json?.error?.message||('HTTP '+w.status),{accessToken:cfg.accessToken});
    else wabaName=w.json.name||null}catch(e){wabaError=sanitize(e.message,{accessToken:cfg.accessToken})}}
   return send(res,200,{ok:true,verifiedName:r.json.verified_name||null,displayPhoneNumber:r.json.display_phone_number||null,
    qualityRating:r.json.quality_rating||null,wabaName,wabaError,webhookConfigured:!!(cfg.verifyToken&&cfg.appSecret)})}
  catch(e){return send(res,200,{ok:false,error:sanitize(e.message,{accessToken:cfg.accessToken})})}}
 mm=p.match(/^\/api\/whatsapp\/queue\/([^/]+)\/send-official$/);
 if(mm&&m==='POST'){if(u.role==='cobrador')return err(res,403,'Sem permissão');
  const item=queueGet(owner,decodeURIComponent(mm[1]));if(!item)return err(res,404,'Não encontrado');
  return send(res,200,await sendWaOfficial(owner,item.id))}
 mm=p.match(/^\/api\/whatsapp\/queue\/([^/]+)$/);
 if(mm&&m==='PATCH'){const item=queueGet(owner,decodeURIComponent(mm[1]));if(!item)return err(res,404,'Não encontrado');
  if(b.status!==undefined){if(!['pendente','enviado_manual','cancelado'].includes(b.status))return err(res,400,'Status inválido');
   item.status=b.status;if(b.status==='enviado_manual')item.sentAt=now()}
  queueSave(owner,item);return send(res,200,item)}
 return err(res,404,'Rota não encontrada')}
const CORS=(process.env.CORS_ORIGINS||'https://psouzadeveloper.github.io,https://credtop.pages.dev').split(',');
const hits=new Map();
function csrfBlocked(req,p){if(!['POST','PUT','PATCH','DELETE'].includes(req.method)||p.startsWith('/api/webhooks/'))return false;
 const org=req.headers.origin;if(org&&!CORS.includes(org)&&org!=='https://'+req.headers.host&&org!=='http://'+req.headers.host)return true;
 return !String(req.headers['content-type']||'').toLowerCase().startsWith('application/json')}
function rateLimited(req,p){if(!/^\/api\/(auth\/(login|setup|reseller-register)|docs\/|sign\/)/.test(p)||req.method!=='POST')return false;
 const ip=String(req.headers['x-forwarded-for']||req.socket.remoteAddress||'').split(',')[0].trim(),k=ip+':'+p.split('/').slice(0,4).join('/'),nowMs=Date.now();
 const a=(hits.get(k)||[]).filter(x=>nowMs-x<15*60e3);a.push(nowMs);hits.set(k,a);return a.length>30}
const server=http.createServer(async(req,res)=>{const p=new URL(req.url,'http://x').pathname;
 res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Frame-Options','DENY');res.setHeader('Permissions-Policy','camera=(self), microphone=(), geolocation=()');res.setHeader('Content-Security-Policy',"default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self' https://psouzadeveloper.github.io https://credtop.pages.dev; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");if(req.headers['x-forwarded-proto']==='https')res.setHeader('Strict-Transport-Security','max-age=31536000; includeSubDomains');
 const org=req.headers.origin;if(org&&CORS.includes(org)){res.setHeader('Access-Control-Allow-Origin',org);res.setHeader('Access-Control-Allow-Credentials','true');res.setHeader('Access-Control-Allow-Methods','GET,POST,PUT,PATCH,DELETE,OPTIONS');res.setHeader('Access-Control-Allow-Headers','Content-Type');res.setHeader('Vary','Origin')}
 if(req.method==='OPTIONS'){res.writeHead(204);return res.end()}
 try{if(csrfBlocked(req,p))return err(res,403,'Origem ou Content-Type inválido');if(rateLimited(req,p))return err(res,429,'Muitas tentativas. Aguarde 15 minutos.');if(p.startsWith('/api/'))return await api(req,res,p);
  if(p==='/config.js')return send(res,200,`window.CREDTOP_API=${JSON.stringify(process.env.PUBLIC_API||'')};`,{'Content-Type':'text/javascript'});
  const fp=path.join(__dirname,'public',p==='/'?'index.html':p);
  if(fp.startsWith(path.join(__dirname,'public'))&&fs.existsSync(fp)&&fs.statSync(fp).isFile()){
   const types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png','.svg':'image/svg+xml'};
   res.writeHead(200,{'Content-Type':types[path.extname(fp)]||'application/octet-stream'});return fs.createReadStream(fp).pipe(res)}
  send(res,404,'Não encontrado')}catch(e){console.error(e);err(res,500,e.message==='payload'?'Payload grande demais':'Erro interno')}});
if(require.main===module){server.listen(PORT,HOST,()=>console.log(`CredTop backend http://${HOST}:${PORT}`));
 setTimeout(scanAllDueEmails,30000).unref?.();setInterval(scanAllDueEmails,3600e3).unref?.()}
module.exports={server,db};
