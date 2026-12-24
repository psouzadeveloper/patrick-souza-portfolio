console.assert=(c,m)=>{if(!c)throw Error('ASSERT: '+m)};
const fs=require('fs'),os=require('os'),path=require('path'),http=require('http'),crypto=require('crypto');
const DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'credtop-'));process.env.DATA_DIR=DATA_DIR;
delete process.env.ADMIN_PASSWORD;delete process.env.CREDTOP_SECRET;delete process.env.PIX_CONFIG_KEY;process.env.PORT='0';
const {server,db}=require('./server');let cookie='';
// Mock Pix: Asaas+MP+Efí+InfinitePay no mesmo servidor local (paths distintos)
const mock={asaasPayments:0,asaasAmount:0,mpAmount:0,efiAmount:0,infCentavos:0,waSends:0,last:{}};
const mockServer=http.createServer((req,res)=>{let ch=[];req.on('data',d=>ch.push(d));req.on('end',()=>{
 let body={};try{body=ch.length?JSON.parse(Buffer.concat(ch)):{}}catch{body={raw:Buffer.concat(ch).toString()}}const p=req.url;
 const j=(code,o)=>{res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(o))};
 mock.last[p]={method:req.method,headers:req.headers,body};
 if(p==='/customers')return j(200,{id:'cus_1'});
 if(p==='/lean/payments'){mock.asaasPayments++;mock.asaasAmount=body.value;
  console.assert(req.headers.access_token==='asaas-secret-123','mock asaas header');
  return j(200,{id:'pay_asaas1',status:'PENDING',invoiceUrl:'https://asaas.example/i/1'})}
 if(p==='/payments/pay_asaas1/pixQrCode')return j(200,{payload:'ASAAS-PIX-PAYLOAD',encodedImage:Buffer.from('png').toString('base64')});
 if(p==='/myAccount')return j(200,{id:'acc_1'});
 if(p==='/payments/pay_asaas1')return j(200,{id:'pay_asaas1',status:'PENDING',value:mock.asaasAmount});
 if(p==='/v1/payments'){mock.mpAmount=body.transaction_amount;
  console.assert(req.headers.authorization==='Bearer mp-secret-123'&&req.headers['x-idempotency-key'],'mock mp headers');
  return j(201,{id:12345,status:'pending',point_of_interaction:{transaction_data:{qr_code:'MP-PIX-PAYLOAD',qr_code_base64:Buffer.from('png').toString('base64'),ticket_url:'https://mp.example/t'}}})}
 if(p==='/users/me')return j(200,{id:999});
 if(p==='/v1/payments/12345')return j(200,{id:12345,status:'approved',transaction_amount:mock.mpAmount});
 if(p==='/oauth/token'){console.assert(/^Basic /.test(req.headers.authorization||''),'mock efi basic');
  return j(200,{access_token:'efi-token-mock'})}
 if(p.startsWith('/v2/cob/')&&req.method==='PUT'){mock.efiAmount=+body.valor.original;mock.efiTxid=p.split('/')[3];
  console.assert(body.chave==='chave@efi.example','mock efi chave');
  return j(201,{txid:mock.efiTxid,status:'ATIVA',loc:{id:77},pixCopiaECola:'EFI-PIX-PAYLOAD'})}
 if(p==='/v2/loc/77/qrcode')return j(200,{qrcode:'EFI-PIX-PAYLOAD',imagemQrcode:'data:image/png;base64,cG5n'});
 if(p.startsWith('/v2/cob/'))return j(200,{txid:p.split('/')[3],status:'CONCLUIDA',valor:{original:mock.efiAmount.toFixed(2)}});
 if(p==='/links'){mock.infCentavos=body.items[0].price;mock.infOrder=body.order_nsu;
  console.assert(req.headers['x-api-key']==='inf-secret-123'&&body.options?.single_payment===true,'mock infinite options');
  return j(200,{url:'https://infinite.example/checkout/1'})}
 if(p==='/v1/oauth2/token'){console.assert(/^Basic /.test(req.headers.authorization||''),'mock paypal basic');
  return j(200,{access_token:'pp-token-mock'})}
 if(p==='/v2/checkout/orders'&&req.method==='POST'){mock.ppAmount=+body.purchase_units[0].amount.value;
  console.assert(body.intent==='CAPTURE'&&body.purchase_units[0].amount.currency_code==='BRL','mock paypal order');
  return j(201,{id:'PPORDER1',status:'CREATED',links:[{rel:'approve',href:'https://paypal.example/checkout/PPORDER1'}]})}
 if(p==='/v2/checkout/orders/PPORDER1/capture')return j(201,{id:'PPORDER1',status:'COMPLETED',
  purchase_units:[{amount:{currency_code:'BRL',value:mock.ppAmount.toFixed(2)},payments:{captures:[{id:'CAP1',status:'COMPLETED',amount:{currency_code:'BRL',value:mock.ppAmount.toFixed(2)}}]}}]});
 if(p==='/v2/checkout/orders/PPORDER1')return j(200,{id:'PPORDER1',status:'APPROVED',
  purchase_units:[{amount:{currency_code:'BRL',value:mock.ppAmount.toFixed(2)}}]});
 if(p==='/payment_check')return j(200,{paid:true,amount:mock.infCentavos,paid_amount:mock.infCentavos});
 if(p.startsWith('/v21.0/987654321/message_templates')&&req.method==='GET')
  return j(200,{data:[{name:'credtop_pagamento_confirmado',status:'APPROVED',category:'UTILITY',language:'pt_BR'}]});
 if(p.startsWith('/v21.0/987654321/message_templates')&&req.method==='POST'){
  console.assert(body.category==='UTILITY'&&body.components[0].example.body_text[0].length===4,'mock criar template Meta');
  return j(200,{id:'tpl_'+body.name,status:'PENDING'})}
 if(p.startsWith('/v21.0/987654321'))return j(200,{name:'CredTop WABA Teste'});
 if(p.startsWith('/v21.0/123456789/messages')&&req.method==='POST'){mock.waSends++;mock.lastWaTemplate=body.template?.name;
  console.assert(req.headers.authorization==='Bearer wa-secret-123'&&body.type==='template'&&/^(pagamento_recebido|credtop_)/.test(body.template.name)&&body.template.components[0].parameters.length===4,'mock WhatsApp oficial template '+body.template?.name);
  return j(200,{messages:[{id:'wamid.'+mock.waSends}]})}
 if(p.startsWith('/v21.0/123456789'))return j(200,{verified_name:'CredTop Teste',display_phone_number:'+55 35 99999-0000',quality_rating:'GREEN'});
 return j(404,{message:'mock rota '+p})})});
async function req(p,o={}){const r=await fetch(base+p,{...o,headers:{'Content-Type':'application/json',Cookie:cookie,...o.headers}});const c=r.headers.get('set-cookie');if(c)cookie=c.split(';')[0];const d=await r.json().catch(()=>({}));return{r,d}}
let base;(async()=>{await new Promise(r=>mockServer.listen(0,'127.0.0.1',r));
 const mockBase='http://127.0.0.1:'+mockServer.address().port;
 process.env.PIX_ASAAS_BASE=mockBase;process.env.PIX_MP_BASE=mockBase;
 process.env.PIX_EFI_BASE=mockBase;process.env.PIX_INFINITE_BASE=mockBase;process.env.PIX_PAYPAL_BASE=mockBase;process.env.WHATSAPP_API_BASE=mockBase;
 await new Promise(r=>server.listen(0,'127.0.0.1',r));base='http://127.0.0.1:'+server.address().port;
let x=await req('/api/health');console.assert(x.d.ok,'health');
x=await req('/api/auth/setup');console.assert(x.d.needsSetup===true&&x.d.username==='patrick.adm','needsSetup');
x=await req('/api/auth/setup',{method:'POST',body:JSON.stringify({password:'curta',confirm:'curta'})});console.assert(x.r.status===400,'senha curta');
x=await req('/api/auth/setup',{method:'POST',body:JSON.stringify({password:'teste-forte-123',confirm:'teste-forte-123'})});console.assert(x.r.status===201&&x.d.user.username==='patrick.adm'&&x.d.user.role==='admin','setup cria ADM');
x=await req('/api/auth/setup');console.assert(x.d.needsSetup===false,'setup bloqueado status');
cookie='';
x=await req('/api/auth/setup',{method:'POST',body:JSON.stringify({password:'outra-senha-123',confirm:'outra-senha-123'})});console.assert(x.r.status===409,'setup uso unico');
x=await req('/api/auth/login',{method:'POST',body:JSON.stringify({login:'patrick.adm',password:'teste-forte-123'})});console.assert(x.d.user.role==='admin','login');
x=await req('/api/tokens',{method:'POST',body:JSON.stringify({purpose:'docs',clientName:'Cliente Teste',whatsapp:'5535999999999'})});const token=x.d.token;console.assert(token,'token');
cookie=''; // outro aparelho, sem sessão
x=await req('/api/docs/'+token);console.assert(x.d.status==='ativo','token outro aparelho');
const png=Buffer.from([137,80,78,71,13,10,26,10,0,0,0,13]).toString('base64');
x=await req('/api/docs/'+token,{method:'POST',body:JSON.stringify({instagram:'@teste',pix:'teste@pix',contatos:[{nome:'Mae',telefone:'',relacao:'mae'},{nome:'Pai',telefone:'35999999999',relacao:'pai'}],files:[]})});console.assert(x.r.status===400&&/Telefone de contato do parente 1/.test(x.d.error),'telefone parente obrigatorio '+JSON.stringify(x.d));
x=await req('/api/docs/'+token);console.assert(x.d.status==='ativo','token nao consumido sem telefone');
x=await req('/api/docs/'+token,{method:'POST',body:JSON.stringify({instagram:'@teste',pix:'teste@pix',contatos:[{nome:'Mae',telefone:'(35) 99999-1111',relacao:'mae'},{nome:'Pai',telefone:'(35) 99999-2222',relacao:'pai'}],files:[{field:'rosto',name:'rosto.png',mime:'image/png',dataBase64:png}]})});console.assert(x.r.status===201,'submit '+JSON.stringify(x.d));
x=await req('/api/docs/'+token,{method:'POST',body:JSON.stringify({files:[]})});console.assert(x.r.status===410,'uso unico');
x=await req('/api/auth/login',{method:'POST',body:JSON.stringify({login:'patrick.adm',password:'teste-forte-123'})});
x=await req('/api/tokens');console.assert(x.d[0].submission.instagram==='@teste','ADM analisa');
let csrf=await fetch(base+'/api/clients',{method:'POST',headers:{'Content-Type':'application/json',Cookie:cookie,Origin:'https://evil.example'},body:JSON.stringify({nome:'CSRF'})});
console.assert(csrf.status===403,'pentest CSRF origem bloqueada');
let rawEnt=db.prepare("SELECT data FROM entities LIMIT 1").get();console.assert(!rawEnt||String(rawEnt.data).startsWith('enc:v1:'),'pentest entidade criptografada repouso');
let rawTok=db.prepare("SELECT meta,submission FROM tokens WHERE submission IS NOT NULL LIMIT 1").get();
console.assert(rawTok&&String(rawTok.meta).startsWith('enc:v1:')&&String(rawTok.submission).startsWith('enc:v1:'),'pentest token/docs criptografados repouso');
let upFiles=fs.readdirSync(path.join(DATA_DIR,'uploads'));console.assert(upFiles.length&&fs.readFileSync(path.join(DATA_DIR,'uploads',upFiles[0])).subarray(0,6).toString()==='CTENC1','pentest upload criptografado repouso');
x=await req('/api/clients',{method:'POST',body:JSON.stringify({nome:'Cliente Teste'})});console.assert(x.r.status===201,'client');
x=await req('/api/reports/summary');console.assert(x.d.clientes===1,'report');
// CORS GitHub Pages + revenda isolada (só clientes/contratos/documentos próprios)
let admCookie=cookie;
let rc=await fetch(base+'/api/health',{headers:{Origin:'https://psouzadeveloper.github.io'}});
console.assert(rc.headers.get('access-control-allow-origin')==='https://psouzadeveloper.github.io','CORS origin');
let ro=await fetch(base+'/api/clients',{method:'OPTIONS',headers:{Origin:'https://psouzadeveloper.github.io'}});
console.assert(ro.status===204,'CORS preflight');
x=await req('/api/tokens',{method:'POST',body:JSON.stringify({purpose:'reseller',plan:'basico'})});const inv=x.d.token;console.assert(inv,'convite revenda');
cookie='';
x=await req('/api/auth/reseller-register',{method:'POST',body:JSON.stringify({name:'Rev Teste',email:'rev@teste.com',password:'rev-senha-123',whatsapp:'35988887777',plan:'basico',token:inv})});
console.assert(x.r.status===201&&x.d.status==='pendente','revenda pendente');
x=await req('/api/auth/login',{method:'POST',body:JSON.stringify({login:'rev@teste.com',password:'rev-senha-123'})});
console.assert(x.r.status===403,'revenda pendente nao entra');
cookie=admCookie;
x=await req('/api/resellers');const rev=x.d.find(r=>r.email==='rev@teste.com');console.assert(rev,'ADM lista revenda');
x=await req('/api/resellers/'+rev.id,{method:'PATCH',body:JSON.stringify({status:'aprovado',renewDays:30})});console.assert(x.d.ok,'ADM aprova+renova');
cookie='';
x=await req('/api/auth/login',{method:'POST',body:JSON.stringify({login:'rev@teste.com',password:'rev-senha-123'})});
console.assert(x.d.user.role==='reseller','revenda entra apos aprovacao');
// Primeiro acesso revenda: condições obrigatórias, teto legal, isolamento por revenda
x=await req('/api/lending-settings');console.assert(x.d.configured===false&&x.d.multaPct===2,'revenda primeiro acesso sem condicoes '+JSON.stringify(x.d));
x=await req('/api/contracts',{method:'POST',body:JSON.stringify({cliente:'Sem Config',valor:300,prazo:15,data:new Date().toISOString().slice(0,10)})});
console.assert(x.r.status===403&&/Primeiro acesso/.test(x.d.error),'contrato bloqueado sem configurar '+JSON.stringify(x.d));
x=await req('/api/lending-settings',{method:'PUT',body:JSON.stringify({terms:[{days:15,percent:20}]})});
console.assert(x.r.status===400&&/teto legal de 12%/.test(x.d.error),'20% em 15d bloqueado CET '+JSON.stringify(x.d));
x=await req('/api/lending-settings',{method:'PUT',body:JSON.stringify({terms:[{days:15,percent:0.4},{days:20,percent:0.6},{days:30,percent:0.9}],multaPct:10})});
console.assert(x.r.status===400&&/Multa de mora acima de 2%/.test(x.d.error),'multa acima 2 bloqueada');
x=await req('/api/lending-settings',{method:'PUT',body:JSON.stringify({terms:[{days:15,percent:0.4}],cardTerms:[{days:30,percent:37}]})});
console.assert(x.r.status===400&&/teto legal de 12%/.test(x.d.error),'cartao 37% bloqueado CET '+JSON.stringify(x.d));
x=await req('/api/lending-settings',{method:'PUT',body:JSON.stringify({terms:[{days:15,percent:0.4},{days:20,percent:0.6},{days:30,percent:0.9}],cardTerms:[{days:15,percent:0.45},{days:30,percent:0.85}],multaPct:2})});
console.assert(x.r.status===200&&x.d.configured===true&&x.d.terms[0].cetAA<12&&x.d.cardTerms[1].percent===0.85,'revenda salva pessoal+cartao legais '+JSON.stringify(x.d));
x=await req('/api/contracts',{method:'POST',body:JSON.stringify({cliente:'Cliente Cartao',telefone:'35977775555',valor:700,tipo:'cartao',prazo:30,data:new Date().toISOString().slice(0,10),optIn:true})});
console.assert(x.r.status===201&&x.d.tipo==='cartao'&&x.d.juros===5.95&&x.d.totalBase===705.95&&x.d.cetAA<12,'contrato cartao usa % cartao configurada '+JSON.stringify(x.d));
const cardCt=x.d;x=await req('/api/contracts/'+cardCt.id,{method:'DELETE'});console.assert(x.d.ok,'limpa contrato cartao teste');
x=await req('/api/contracts',{method:'POST',body:JSON.stringify({cliente:'Cliente Revenda Ct',telefone:'35977776666',valor:700,prazo:30,data:new Date().toISOString().slice(0,10),optIn:true})});
console.assert(x.r.status===201&&x.d.juros===6.3&&x.d.totalBase===706.3&&x.d.multaPct===2&&x.d.cetAA<12,'contrato revenda usa % configurada '+JSON.stringify(x.d));
const revCt=x.d;x=await req('/api/contracts/'+revCt.id,{method:'DELETE'});console.assert(x.d.ok,'limpa contrato teste revenda');
x=await req('/api/clients',{method:'POST',body:JSON.stringify({nome:'Cliente da Revenda'})});console.assert(x.r.status===201,'revenda cria cliente proprio');
x=await req('/api/clients');console.assert(x.d.some(c=>c.nome==='Cliente da Revenda')&&!x.d.some(c=>c.nome==='Cliente Teste'),'isolamento: nao ve cliente do ADM');
x=await req('/api/expenses');console.assert(x.r.status===403,'revenda sem despesas/caixa');
x=await req('/api/resellers');console.assert(x.r.status===403,'revenda sem revendedores');
x=await req('/api/tokens',{method:'POST',body:JSON.stringify({purpose:'reseller'})});console.assert(x.r.status===403,'revenda nao convida revenda');
x=await req('/api/tokens',{method:'POST',body:JSON.stringify({purpose:'docs',clientName:'Cliente da Revenda',whatsapp:'35977776666'})});
console.assert(x.r.status===201&&x.d.token,'revenda gera token documentos proprio');
x=await req('/api/users',{method:'POST',body:JSON.stringify({name:'Ger Rev',username:'gerente-x',password:'gerente-123',role:'gerente'})});
console.assert(x.r.status===201&&x.d.role==='gerente','revenda cria gerente proprio '+JSON.stringify(x.d));
const revGerente=x.d;
x=await req('/api/users',{method:'POST',body:JSON.stringify({name:'Cob Rev',username:'cob-rev',password:'cobrador-123',role:'cobrador',whatsapp:'35911112222'})});
console.assert(x.r.status===201&&x.d.role==='cobrador','revenda cria cobrador proprio');
x=await req('/api/users',{method:'POST',body:JSON.stringify({name:'Cli',username:'cli-x',password:'cliente-123',role:'cliente'})});
console.assert(x.r.status===400,'cliente nao e usuario do painel');
let revCookie=cookie;cookie='';
x=await req('/api/auth/login',{method:'POST',body:JSON.stringify({login:'GERENTE-X',password:'gerente-123'})});
console.assert(x.r.status===200&&x.d.user.role==='gerente'&&x.d.user.owner_role==='reseller','gerente da revenda entra '+JSON.stringify(x.d));
x=await req('/api/clients');console.assert(x.d.some(c=>c.nome==='Cliente da Revenda')&&!x.d.some(c=>c.nome==='Cliente Teste'),'gerente ve dados isolados da revenda');
x=await req('/api/users');console.assert(x.d.length===1&&x.d[0].role==='cobrador','gerente lista cobradores do dono');
cookie='';
x=await req('/api/auth/login',{method:'POST',body:JSON.stringify({login:'cob-rev',password:'cobrador-123'})});
console.assert(x.r.status===200&&x.d.user.role==='cobrador','cobrador da revenda entra');
cookie=revCookie;
cookie=admCookie;
x=await req('/api/clients');console.assert(x.d.length===1&&x.d[0].nome==='Cliente Teste','ADM nao mistura cliente da revenda');

// ADM cria gerente/cobrador que entram; alertas plano revenda 7/3/1/vencido
x=await req('/api/users',{method:'POST',body:JSON.stringify({name:'Ger ADM',username:'ger-adm',password:'gerente-123',role:'gerente'})});
console.assert(x.r.status===201,'ADM cria gerente');
let admCookie2=cookie;cookie='';
x=await req('/api/auth/login',{method:'POST',body:JSON.stringify({login:'ger-adm',password:'gerente-123'})});
console.assert(x.r.status===200&&x.d.user.role==='gerente','gerente ADM entra');
cookie=admCookie2;
const inDays=n=>new Date(Date.now()+n*864e5).toISOString().slice(0,10);
x=await req('/api/resellers/'+rev.id,{method:'PATCH',body:JSON.stringify({plan_expires:inDays(3),opt_in:true})});
x=await req('/api/resellers/alerts');console.assert(x.d.some(a=>a.resellerId===rev.id&&a.kind==='plano_3'&&/vence em 3 dias/.test(a.mensagem)&&a.whatsappLink.includes('wa.me')),'alerta plano 3 dias '+JSON.stringify(x.d));
x=await req('/api/whatsapp/queue/generate-resellers',{method:'POST',body:'{}'});
console.assert(x.d.some(q=>q.type==='plano'&&q.kind==='plano_3'&&q.optIn),'fila WhatsApp plano opt-in');
x=await req('/api/whatsapp/queue/generate-resellers',{method:'POST',body:'{}'});
console.assert(!x.d.some(q=>q.resellerId===rev.id),'fila plano sem duplicar');
x=await req('/api/resellers/'+rev.id,{method:'PATCH',body:JSON.stringify({plan_expires:inDays(-1)})});
x=await req('/api/resellers/alerts');console.assert(x.d.some(a=>a.kind==='plano_vencido'),'alerta plano vencido');
x=await req('/api/resellers/'+rev.id,{method:'PATCH',body:JSON.stringify({plan:'gratis',plan_expires:inDays(-5),plan_value:99})});
x=await req('/api/resellers/alerts');console.assert(!x.d.some(a=>a.resellerId===rev.id),'gratis sem alerta vencimento');
x=await req('/api/resellers');const revG=x.d.find(r=>r.id===rev.id);
console.assert(revG.plan==='gratis'&&revG.plan_expires===null&&revG.plan_value===0&&revG.limit===4,'gratis sem vencimento limite 4 '+JSON.stringify(revG));
cookie='';x=await req('/api/auth/login',{method:'POST',body:JSON.stringify({login:rev.email,password:'rev-senha-123'})});
console.assert(x.r.status===200,'gratis vencido antigo nao bloqueia login '+JSON.stringify(x.d));
cookie=admCookie2;
// ADM também configura no primeiro acesso (isolado da revenda)
x=await req('/api/lending-settings');console.assert(x.d.configured===false,'ADM condicoes isoladas da revenda');
x=await req('/api/lending-settings',{method:'PUT',body:JSON.stringify({terms:[{days:15,percent:0.4},{days:20,percent:0.6},{days:30,percent:0.9}],cardTerms:[{days:15,percent:0.45},{days:30,percent:0.85}],multaPct:2})});
console.assert(x.r.status===200&&x.d.configured===true,'ADM salva condicoes pessoal+cartao');
let pubCookie=cookie;cookie='';x=await req('/api/public/lending-settings');
console.assert(x.r.status===200&&x.d.configured===true&&x.d.terms.length===3&&x.d.cardTerms.length===2,'site publico le condicoes ADM sem login '+JSON.stringify(x.d));cookie=pubCookie;
// Contrato: número único, multa legal 2%+mora, templates, pagamento juros/quitação
const dAgo=n=>new Date(Date.now()-n*864e5).toISOString().slice(0,10);
x=await req('/api/contracts',{method:'POST',body:JSON.stringify({cliente:'Patrick Souza Dos Santos',telefone:'35999998888',whatsapp:'35999998888',valor:600,prazo:15,parcelas:1,data:dAgo(18),optIn:true,status:'em dia'})});
console.assert(x.r.status===201&&/^\d{9}$/.test(x.d.numeroContrato),'numero contrato '+JSON.stringify(x.d));
console.assert(x.d.diasAtraso===3&&x.d.juros===2.4&&x.d.totalBase===602.4&&x.d.multa===12.65&&x.d.totalAtualizado===615.05&&x.d.saldo===615.05,'multa legal 2%+mora '+JSON.stringify(x.d));
console.assert(/Seu contrato foi criado/.test(x.d.mensagemConfirmacao)&&x.d.mensagemConfirmacao.includes(x.d.numeroContrato)&&/MULTA DE MORA DE 2%/.test(x.d.mensagemConfirmacao),'msg confirmacao');
const ct1=x.d;
x=await req('/api/contracts',{method:'POST',body:JSON.stringify({cliente:'Outro',telefone:'35999997777',valor:300,prazo:15,data:dAgo(0),numeroContrato:ct1.numeroContrato,optIn:true})});
console.assert(x.d.numeroContrato!==ct1.numeroContrato,'numero nunca repete');
const ct2=x.d;
x=await req('/api/contracts/'+ct2.id,{method:'DELETE'});console.assert(x.d.ok,'exclui contrato');
x=await req('/api/contracts',{method:'POST',body:JSON.stringify({cliente:'Terceiro',telefone:'35999996666',valor:300,prazo:15,data:dAgo(0),numeroContrato:ct2.numeroContrato})});
console.assert(x.d.numeroContrato!==ct2.numeroContrato,'numero excluido nao reutiliza');
x=await req('/api/whatsapp/templates');console.assert(/parcela \{parcela\}/.test(x.d.lembrete)&&x.d.pagamento_juros,'templates padrao');
x=await req('/api/whatsapp/queue/generate',{method:'POST',body:'{}'});
console.assert(x.d.some(q=>q.contractId===ct1.id&&q.multa===12.65&&/multa de mora de 2%/.test(q.mensagem)&&q.whatsappLink.includes('wa.me')),'fila lembrete multa');
x=await req('/api/whatsapp/queue/generate',{method:'POST',body:'{}'});
console.assert(!x.d.some(q=>q.contractId===ct1.id),'fila sem duplicar no dia');
x=await req('/api/contracts/'+ct1.id+'/payments',{method:'POST',body:JSON.stringify({valor:15.05})});
console.assert(x.r.status===201&&x.d.soJuros===true&&x.d.contract.saldo===600&&/Saldo corrigido/.test(x.d.mensagem),'pagou so juros+multa saldo corrigido '+JSON.stringify(x.d));
x=await req('/api/contracts/'+ct1.id+'/payments',{method:'POST',body:JSON.stringify({valor:600})});
console.assert(x.d.quitou===true&&x.d.contract.saldo===0&&x.d.contract.status==='quitado'&&/QUITADO/.test(x.d.mensagem),'quitacao');
x=await req('/api/contracts');const savedCt=x.d.find(c=>c.id===ct1.id);
console.assert(savedCt.pago===615.05&&savedCt.saldo===0,'saldo persistido');
// ---- Pix opcional: settings criptografadas, cobrança QR, lembrete, webhooks idempotentes ----
x=await req('/api/pix/settings');
console.assert(x.d.length===5&&x.d.every(s=>!s.hasCredentials&&s.webhookUrl.includes('/api/webhooks/pix/'+s.provider+'/')),'pix settings 5 provedores '+JSON.stringify(x.d));
const ownerId=x.d[0].webhookUrl.split('/').pop();
x=await req('/api/contracts',{method:'POST',body:JSON.stringify({cliente:'Pix Cliente',telefone:'35999995555',whatsapp:'35999995555',email:'pix@cliente.com',cpf:'12345678901',valor:100,prazo:15,data:dAgo(15),optIn:true,status:'em dia'})});
const ctPix=x.d;console.assert(ctPix.saldo===100.4,'ctPix saldo legal '+JSON.stringify(ctPix));
x=await req('/api/whatsapp/render',{method:'POST',body:JSON.stringify({contractId:ctPix.id,kind:'lembrete'})});
console.assert(x.d.pix===null&&x.d.pixError&&!/copia e cola/i.test(x.d.mensagem),'lembrete sem config = padrao sem Pix '+JSON.stringify(x.d));
// gerente não edita settings
let admCookie3=cookie;cookie='';
x=await req('/api/auth/login',{method:'POST',body:JSON.stringify({login:'ger-adm',password:'gerente-123'})});
x=await req('/api/pix/settings/asaas',{method:'PUT',body:JSON.stringify({enabled:true,credentials:{apiKey:'x'}})});
console.assert(x.r.status===403,'gerente nao edita Pix');
x=await req('/api/pix/settings');console.assert(x.d.length===5,'gerente ve settings mascaradas');
cookie=admCookie3;
// Asaas padrão + segredo nunca vaza (resposta, GET, banco) + chave 0600
x=await req('/api/pix/settings/asaas',{method:'PUT',body:JSON.stringify({enabled:true,isDefault:true,environment:'sandbox',credentials:{apiKey:'asaas-secret-123',webhookToken:'wh-secret-123'}})});
console.assert(x.d.hasCredentials&&x.d.isDefault&&x.d.enabled&&!JSON.stringify(x.d).includes('asaas-secret'),'asaas settings sem vazar '+JSON.stringify(x.d));
x=await req('/api/pix/settings');console.assert(!JSON.stringify(x.d).includes('secret-123'),'GET settings sem segredo');
const encRow=db.prepare("SELECT credentials_enc FROM pix_settings WHERE provider='asaas'").get();
console.assert(encRow.credentials_enc&&!encRow.credentials_enc.includes('asaas-secret'),'credencial criptografada no banco');
console.assert((fs.statSync(path.join(DATA_DIR,'.pix-key')).mode&0o777)===0o600,'.pix-key 0600');
x=await req('/api/pix/settings/asaas',{method:'PUT',body:JSON.stringify({enabled:true,credentials:{apiKey:''}})});
console.assert(x.d.hasCredentials,'credencial vazia mantem a salva');
x=await req('/api/pix/settings/asaas/test',{method:'POST',body:'{}'});
console.assert(x.d.ok===true,'teste Asaas sem cobranca '+JSON.stringify(x.d));
// cobrança saldo + idempotência (reutiliza pendente)
x=await req('/api/pix/charges',{method:'POST',body:JSON.stringify({contractId:ctPix.id})});
const chAsaas=x.d;console.assert(x.r.status===201&&chAsaas.provider==='asaas'&&chAsaas.amount===100.4&&chAsaas.qrPayload==='ASAAS-PIX-PAYLOAD'&&chAsaas.qrImage.startsWith('data:image/png'),'cobranca Asaas QR '+JSON.stringify(chAsaas));
x=await req('/api/pix/charges',{method:'POST',body:JSON.stringify({contractId:ctPix.id})});
console.assert(x.d.id===chAsaas.id&&mock.asaasPayments===1,'cobranca idempotente reutiliza');
x=await req('/api/pix/charges?contractId='+ctPix.id);
console.assert(x.d.length===1,'lista charges do contrato');
// lembrete na fila com Pix
x=await req('/api/whatsapp/queue/generate',{method:'POST',body:'{}'});
const qPix=x.d.find(q=>q.contractId===ctPix.id);
console.assert(qPix&&qPix.pix.provider==='asaas'&&qPix.pix.qrPayload==='ASAAS-PIX-PAYLOAD'&&qPix.mensagem.includes('ASAAS-PIX-PAYLOAD'),'fila lembrete com Pix '+JSON.stringify(qPix));
// WhatsApp oficial opcional: settings criptografadas, segredo nao vaza, teste Meta
x=await req('/api/whatsapp/settings',{method:'PUT',body:JSON.stringify({enabled:true,phoneNumberId:'123456789',accessToken:'wa-secret-123',templateName:'pagamento_recebido',templateLanguage:'pt_BR',apiVersion:'v21.0'})});
console.assert(x.d.configured&&x.d.hasAccessToken&&!JSON.stringify(x.d).includes('wa-secret'),'WhatsApp settings sem vazar '+JSON.stringify(x.d));
x=await req('/api/whatsapp/settings/test',{method:'POST',body:'{}'});
console.assert(x.d.ok&&x.d.verifiedName==='CredTop Teste','teste WhatsApp oficial '+JSON.stringify(x.d));
// webhook Asaas: token errado 401; certo credita 1x mesmo repetindo
cookie='';
x=await req('/api/webhooks/pix/asaas/'+ownerId,{method:'POST',headers:{'asaas-access-token':'errado'},body:JSON.stringify({id:'evt1',event:'PAYMENT_RECEIVED',payment:{id:'pay_asaas1',value:100.4}})});
console.assert(x.r.status===401,'webhook Asaas token invalido');
x=await req('/api/webhooks/pix/asaas/'+ownerId,{method:'POST',headers:{'asaas-access-token':'wh-secret-123'},body:JSON.stringify({id:'evt1',event:'PAYMENT_RECEIVED',payment:{id:'pay_asaas1',value:100.4}})});
console.assert(x.d.ok&&x.d.credited,'webhook Asaas credita '+JSON.stringify(x.d));
x=await req('/api/webhooks/pix/asaas/'+ownerId,{method:'POST',headers:{'asaas-access-token':'wh-secret-123'},body:JSON.stringify({id:'evt1',event:'PAYMENT_RECEIVED',payment:{id:'pay_asaas1',value:100.4}})});
console.assert(x.d.duplicate,'webhook Asaas duplicado');
x=await req('/api/webhooks/pix/asaas/'+ownerId,{method:'POST',headers:{'asaas-access-token':'wh-secret-123'},body:JSON.stringify({id:'evt2',event:'PAYMENT_CONFIRMED',payment:{id:'pay_asaas1',value:100.4}})});
console.assert(x.d.ok&&!x.d.credited,'webhook Asaas 2o evento nao credita de novo');
cookie=admCookie3;
x=await req('/api/contracts');let savedPix=x.d.find(c=>c.id===ctPix.id);
console.assert(savedPix.saldo===0&&savedPix.status==='quitado'&&savedPix.pagamentos.length===1&&savedPix.pagamentos[0].origem==='pix-webhook','webhook quitou 1x '+JSON.stringify(savedPix.pagamentos));
// pagamento API identificado -> mensagem automatica opt-in na fila + envio oficial 1x
let payMsg=null;for(let i=0;i<20&&payMsg?.status!=='enviado_oficial';i++){await new Promise(r=>setTimeout(r,50));
 x=await req('/api/whatsapp/queue');payMsg=x.d.find(q=>q.type==='pagamento_api'&&q.contractId===ctPix.id)}
console.assert(payMsg&&payMsg.status==='enviado_oficial'&&payMsg.quitou&&payMsg.saldo===0&&/QUITADO/.test(payMsg.mensagem)&&payMsg.providerMessageId==='wamid.1'&&mock.waSends===1,'msg pagamento API enviada oficial 1x '+JSON.stringify(payMsg));
console.assert(x.d.filter(q=>q.type==='pagamento_api'&&q.contractId===ctPix.id).length===1,'fila pagamento sem duplicar');
const rawQueue=db.prepare("SELECT data FROM queue WHERE id=?").get(payMsg.id);
console.assert(String(rawQueue.data).startsWith('enc:v1:')&&!String(rawQueue.data).includes('Pix Cliente'),'fila WhatsApp criptografada repouso');
x=await req('/api/whatsapp/queue/'+payMsg.id+'/send-official',{method:'POST',body:'{}'});
console.assert(x.d.duplicate&&mock.waSends===1,'reenvio oficial duplicado bloqueado');
// Mercado Pago + assinatura HMAC + confirmação no provedor
x=await req('/api/pix/settings/mercadopago',{method:'PUT',body:JSON.stringify({enabled:true,credentials:{accessToken:'mp-secret-123',webhookSecret:'mp-wh-secret',payerEmail:'pagador@teste.com'}})});
console.assert(x.d.hasCredentials&&x.d.publicFields.payerEmail.includes('***'),'MP settings mascaradas');
x=await req('/api/pix/settings/mercadopago/test',{method:'POST',body:'{}'});console.assert(x.d.ok===true,'teste MP');
x=await req('/api/contracts',{method:'POST',body:JSON.stringify({cliente:'MP Cliente',telefone:'35999994444',valor:200,prazo:15,data:dAgo(0),optIn:true})});
const ctMp=x.d;
x=await req('/api/pix/charges',{method:'POST',body:JSON.stringify({contractId:ctMp.id,provider:'mercadopago'})});
console.assert(x.d.qrPayload==='MP-PIX-PAYLOAD'&&x.d.amount===200.8&&x.d.paymentUrl.includes('mp.example'),'cobranca MP QR '+JSON.stringify(x.d));
const ts=String(Date.now());
const manifest=`id:12345;request-id:req-1;ts:${ts};`;
const sig=crypto.createHmac('sha256','mp-wh-secret').update(manifest).digest('hex');
cookie='';
x=await req('/api/webhooks/pix/mercadopago/'+ownerId,{method:'POST',headers:{'x-signature':`ts=${ts},v1=${sig}`,'x-request-id':'req-1'},body:JSON.stringify({id:'mp-evt1',type:'payment',action:'payment.updated',data:{id:'12345'}})});
console.assert(x.d.ok&&x.d.credited,'webhook MP credita apos consultar '+JSON.stringify(x.d));
x=await req('/api/webhooks/pix/mercadopago/'+ownerId,{method:'POST',headers:{'x-signature':`ts=${ts},v1=${sig}`,'x-request-id':'req-1'},body:JSON.stringify({id:'mp-evt1',type:'payment',action:'payment.updated',data:{id:'12345'}})});
console.assert(x.d.duplicate,'webhook MP duplicado');
cookie=admCookie3;
x=await req('/api/contracts');savedPix=x.d.find(c=>c.id===ctMp.id);
console.assert(savedPix.pagamentos.length===1&&savedPix.saldo===0,'MP creditou 1x');
// Efí (mock http: certificado dummy ignorado; https usaria mTLS pfx)
x=await req('/api/pix/settings/efi',{method:'PUT',body:JSON.stringify({enabled:true,environment:'sandbox',credentials:{clientId:'efi-id',clientSecret:'efi-secret-123',pixKey:'chave@efi.example',certificateP12Base64:Buffer.from('dummy').toString('base64'),certificatePassword:'cert-senha'}})});
console.assert(x.d.hasCredentials&&x.d.publicFields.pixKey.includes('***')&&!JSON.stringify(x.d).includes('efi-secret'),'Efi settings sem vazar');
x=await req('/api/pix/settings/efi/test',{method:'POST',body:'{}'});console.assert(x.d.ok===true,'teste Efi OAuth');
x=await req('/api/contracts',{method:'POST',body:JSON.stringify({cliente:'Efi Cliente',telefone:'35999993333',cpf:'12345678901',valor:50,prazo:15,data:dAgo(0),optIn:true})});
const ctEfi=x.d;
x=await req('/api/pix/charges',{method:'POST',body:JSON.stringify({contractId:ctEfi.id,provider:'efi'})});
const chEfi=x.d;console.assert(chEfi.qrPayload==='EFI-PIX-PAYLOAD'&&chEfi.amount===50.2,'cobranca Efi QR '+JSON.stringify(chEfi));
cookie='';
x=await req('/api/webhooks/pix/efi/'+ownerId,{method:'POST',body:JSON.stringify({pix:[{txid:chEfi.externalId,endToEndId:'E123456',valor:'50.20'}]})});
console.assert(x.d.ok&&x.d.credited,'webhook Efi credita apos GET cob '+JSON.stringify(x.d));
x=await req('/api/webhooks/pix/efi/'+ownerId,{method:'POST',body:JSON.stringify({pix:[{txid:chEfi.externalId,endToEndId:'E123456',valor:'50.20'}]})});
console.assert(x.d.duplicate&&!x.d.credited,'webhook Efi duplicado');
cookie=admCookie3;
x=await req('/api/pix/charges/'+chEfi.id+'/refresh',{method:'POST',body:'{}'});
console.assert(x.d.status==='paid','refresh Efi paid');
x=await req('/api/contracts');savedPix=x.d.find(c=>c.id===ctEfi.id);
console.assert(savedPix.pagamentos.length===1&&savedPix.saldo===0,'Efi creditou 1x');
// sem opt-in: pagamento credita/atualiza, mas mensagem fica bloqueada e nao envia oficial
x=await req('/api/contracts',{method:'POST',body:JSON.stringify({cliente:'Sem Optin',telefone:'35999993232',cpf:'12345678901',valor:60,prazo:15,data:dAgo(0),optIn:false})});
const ctSemOptin=x.d;
x=await req('/api/pix/charges',{method:'POST',body:JSON.stringify({contractId:ctSemOptin.id,provider:'efi'})});
const chSemOptin=x.d,waAntes=mock.waSends;
cookie='';
x=await req('/api/webhooks/pix/efi/'+ownerId,{method:'POST',body:JSON.stringify({pix:[{txid:chSemOptin.externalId,endToEndId:'E-SEM-OPTIN',valor:chSemOptin.amount.toFixed(2)}]})});
console.assert(x.d.credited,'webhook sem optin credita');
cookie=admCookie3;await new Promise(r=>setTimeout(r,100));
x=await req('/api/whatsapp/queue');const qSemOptin=x.d.find(q=>q.type==='pagamento_api'&&q.contractId===ctSemOptin.id);
console.assert(qSemOptin&&qSemOptin.status==='bloqueado_sem_optin'&&!qSemOptin.whatsappLink&&mock.waSends===waAntes,'sem optin nao envia '+JSON.stringify(qSemOptin));
// pagamento API parcial identificado: saldo/status atualizam e mensagem mostra restante
x=await req('/api/contracts',{method:'POST',body:JSON.stringify({cliente:'Parcial API',telefone:'35999993131',valor:100,prazo:15,data:dAgo(0),optIn:true})});
const ctParcial=x.d;
db.prepare('INSERT INTO pix_charges VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('ch-parcial',ownerId,ctParcial.id,'efi','txparcial',40,'pending',null,null,null,null,'idem-parcial',new Date().toISOString(),new Date().toISOString());
cookie='';
x=await req('/api/webhooks/pix/efi/'+ownerId,{method:'POST',body:JSON.stringify({pix:[{txid:'txparcial',endToEndId:'E-PARCIAL',valor:'40.00'}]})});
console.assert(x.d.credited,'webhook parcial credita');
cookie=admCookie3;
x=await req('/api/contracts');savedPix=x.d.find(c=>c.id===ctParcial.id);
console.assert(savedPix.saldo===60.4&&savedPix.status!=='quitado'&&savedPix.pagamentos.length===1,'parcial atualiza saldo/status '+JSON.stringify(savedPix));
let qParcial=null;for(let i=0;i<20&&qParcial?.status!=='enviado_oficial';i++){await new Promise(r=>setTimeout(r,50));
 x=await req('/api/whatsapp/queue');qParcial=x.d.find(q=>q.type==='pagamento_api'&&q.contractId===ctParcial.id)}
console.assert(qParcial&&qParcial.valorPago===40&&qParcial.saldo===60.4&&/Saldo restante/.test(qParcial.mensagem)&&qParcial.status==='enviado_oficial','msg parcial automatica '+JSON.stringify(qParcial));
// InfinitePay: link sem QR, teste honesto, webhook confirma via payment_check
x=await req('/api/pix/settings/infinitepay',{method:'PUT',body:JSON.stringify({enabled:true,credentials:{handle:'loja.teste',apiKey:'inf-secret-123'}})});
console.assert(x.d.hasCredentials&&x.d.publicFields.handle.includes('***'),'Infinite settings');
x=await req('/api/pix/settings/infinitepay/test',{method:'POST',body:'{}'});
console.assert(x.d.ok===false&&x.d.needsRealCharge===true,'teste Infinite honesto '+JSON.stringify(x.d));
x=await req('/api/contracts',{method:'POST',body:JSON.stringify({cliente:'Inf Cliente',telefone:'35999992222',valor:80,prazo:15,data:dAgo(0),optIn:true})});
const ctInf=x.d;
x=await req('/api/pix/charges',{method:'POST',body:JSON.stringify({contractId:ctInf.id,provider:'infinitepay'})});
const chInf=x.d;console.assert(chInf.paymentUrl.includes('infinite.example')&&chInf.qrPayload===null&&mock.infCentavos===8032,'cobranca Infinite link sem QR '+JSON.stringify(chInf));
cookie='';
x=await req('/api/webhooks/pix/infinitepay/'+ownerId,{method:'POST',body:JSON.stringify({order_nsu:chInf.idempotencyKey,transaction_nsu:'txn-1',slug:'slug-1',paid_amount:8032})});
console.assert(x.d.ok&&x.d.credited,'webhook Infinite credita apos payment_check '+JSON.stringify(x.d));
x=await req('/api/webhooks/pix/infinitepay/'+ownerId,{method:'POST',body:JSON.stringify({order_nsu:chInf.idempotencyKey,transaction_nsu:'txn-1',slug:'slug-1',paid_amount:8032})});
console.assert(x.d.duplicate,'webhook Infinite duplicado');
cookie=admCookie3;
x=await req('/api/contracts');savedPix=x.d.find(c=>c.id===ctInf.id);
console.assert(savedPix.pagamentos.length===1&&savedPix.saldo===0,'Infinite creditou 1x');
// template com {pixInfo}: substitui (não anexa duplicado)
x=await req('/api/whatsapp/templates');const tplOrig=x.d.lembrete;
x=await req('/api/whatsapp/templates',{method:'POST',body:JSON.stringify({templates:{lembrete:'Oi {nome}, saldo {saldo}.\n{pixInfo}'}})});
x=await req('/api/contracts',{method:'POST',body:JSON.stringify({cliente:'Tpl Cliente',telefone:'35999991111',valor:10,prazo:15,data:dAgo(0),optIn:true})});
const ctTpl=x.d;
x=await req('/api/whatsapp/render',{method:'POST',body:JSON.stringify({contractId:ctTpl.id,kind:'lembrete'})});
console.assert(x.d.mensagem.split('ASAAS-PIX-PAYLOAD').length===2&&!x.d.mensagem.includes('{pixInfo}'),'template {pixInfo} substitui 1x '+x.d.mensagem);
x=await req('/api/whatsapp/templates',{method:'POST',body:JSON.stringify({templates:{lembrete:tplOrig}})});
// PayPal: checkout link, webhook APPROVED captura e credita 1x
x=await req('/api/pix/settings/paypal',{method:'PUT',body:JSON.stringify({enabled:true,environment:'sandbox',credentials:{clientId:'pp-client',clientSecret:'pp-secret-123'}})});
console.assert(x.d.hasCredentials&&!JSON.stringify(x.d).includes('pp-secret'),'PayPal settings sem vazar');
x=await req('/api/pix/settings/paypal/test',{method:'POST',body:'{}'});console.assert(x.d.ok===true,'teste PayPal');
x=await req('/api/contracts',{method:'POST',body:JSON.stringify({cliente:'PP Cliente',telefone:'35999990000',valor:50,prazo:15,data:dAgo(0),optIn:true})});
const ctPp=x.d;
x=await req('/api/pix/charges',{method:'POST',body:JSON.stringify({contractId:ctPp.id,provider:'paypal'})});
const chPp=x.d;console.assert(chPp.paymentUrl.includes('paypal.example')&&chPp.qrPayload===null&&mock.ppAmount===50.2,'cobranca PayPal link '+JSON.stringify(chPp));
cookie='';x=await req('/api/webhooks/pix/paypal/'+ownerId,{method:'POST',body:JSON.stringify({id:'pp-evt1',event_type:'CHECKOUT.ORDER.APPROVED',resource:{id:'PPORDER1'}})});
console.assert(x.d.ok&&x.d.credited,'webhook PayPal captura e credita '+JSON.stringify(x.d));
x=await req('/api/webhooks/pix/paypal/'+ownerId,{method:'POST',body:JSON.stringify({id:'pp-evt1',event_type:'CHECKOUT.ORDER.APPROVED',resource:{id:'PPORDER1'}})});
console.assert(x.d.duplicate,'webhook PayPal duplicado');
cookie=admCookie2;x=await req('/api/contracts');savedPix=x.d.find(c=>c.id===ctPp.id);
console.assert(savedPix.pagamentos.length===1&&savedPix.saldo===0,'PayPal creditou 1x');
// revenda isolada: settings próprias, não vê as do ADM; clearCredentials apaga
cookie=revCookie;
x=await req('/api/pix/settings');
console.assert(x.d.every(s=>!s.hasCredentials),'revenda settings isoladas do ADM');
x=await req('/api/pix/settings/asaas',{method:'PUT',body:JSON.stringify({enabled:true,isDefault:true,credentials:{apiKey:'rev-secret-999'}})});
console.assert(x.d.hasCredentials,'revenda configura Pix proprio');
x=await req('/api/pix/settings/asaas',{method:'PUT',body:JSON.stringify({clearCredentials:true})});
console.assert(!x.d.hasCredentials,'clearCredentials apaga');
cookie=admCookie3;
x=await req('/api/pix/settings');
console.assert(x.d.find(s=>s.provider==='asaas').hasCredentials,'ADM intacto apos revenda mexer no dela');

// Nota promissória digital c/ garantia: >600, teto 12%/ano, CET, multa 2%, assinatura, PDF
x=await req('/api/creditor-profile',{method:'PUT',body:JSON.stringify({nome:'CredTop Servicos LTDA',documento:'12.345.678/0001-90',endereco:'Rua A, 100',cidadeUf:'Caldas/MG'})});
console.assert(x.d.tipo==='CNPJ','credor CNPJ '+JSON.stringify(x.d));
x=await req('/api/contracts',{method:'POST',body:JSON.stringify({cliente:'Devedor Nota',telefone:'35999998888',cpf:'123.456.789-09',endereco:'Rua B, 200',cidadeUf:'Caldas/MG',valor:700,prazo:30,data:dAgo(0),garantia:'Moto Honda placa ABC1D23',optIn:true})});
const ctNota=x.d;
x=await req('/api/contracts/'+ctNota.id+'/promissory',{method:'POST',body:JSON.stringify({rateAA:30,testemunhas:[{nome:'T1',cpf:'11111111111'},{nome:'T2',cpf:'22222222222'}]})});
console.assert(x.r.status===400&&/teto legal/.test(x.d.error),'acima 12% bloqueado '+JSON.stringify(x.d));
x=await req('/api/contracts/'+ctNota.id+'/promissory',{method:'POST',body:JSON.stringify({testemunhas:[{nome:'T1',cpf:'11111111111'}]})});
console.assert(x.r.status===400,'2 testemunhas obrigatorias');
x=await req('/api/contracts/'+ctNota.id+'/promissory',{method:'POST',body:JSON.stringify({testemunhas:[{nome:'Testemunha Um',cpf:'111.111.111-11'},{nome:'Testemunha Dois',cpf:'222.222.222-22'}]})});
console.assert(x.r.status===201&&x.d.note.total===706.3&&x.d.note.cetAA<12&&x.d.note.multaPct===2,'nota 700/30d CET configurado = 706.30 '+JSON.stringify(x.d.note));
console.assert(x.d.note.credor.nome.includes('CredTop')&&x.d.note.devedor.cpf==='123.456.789-09'&&x.d.signUrl.includes('/assinatura.html?token='),'credor/devedor auto + link');
const nota=x.d,signToken=nota.signUrl.split('token=')[1];
const savedCookie=cookie;cookie='';
x=await req('/api/sign/'+signToken);console.assert(x.d.note.total===706.3&&x.d.note.texto.includes('CET'),'sign GET texto/CET');
const selfie='data:image/jpeg;base64,'+Buffer.from('fake-jpeg-selfie').toString('base64');
x=await req('/api/sign/'+signToken,{method:'POST',body:JSON.stringify({cpf:'12345678909',code:'000000',selfie})});
console.assert(x.r.status===400,'codigo errado bloqueia');
x=await req('/api/sign/'+signToken,{method:'POST',body:JSON.stringify({cpf:'99999999999',code:nota.code,selfie})});
console.assert(x.r.status===400,'cpf divergente bloqueia');
x=await req('/api/sign/'+signToken,{method:'POST',body:JSON.stringify({cpf:'123.456.789-09',code:nota.code,selfie})});
console.assert(x.r.status===201&&x.d.hash,'assinatura ok hash');
x=await req('/api/sign/'+signToken,{method:'POST',body:JSON.stringify({cpf:'12345678909',code:nota.code,selfie})});
console.assert(x.r.status===410,'token assinatura uso unico');
cookie=savedCookie;
x=await req('/api/contracts/'+ctNota.id+'/promissory');
console.assert(x.d[0].status==='assinada'&&x.d[0].assinatura.ip!==undefined&&x.d[0].assinatura.selfieHash,'trilha assinatura IP/selfie');
const pdfRes=await fetch(base+'/api/promissory/'+nota.note.id+'/pdf',{headers:{Cookie:cookie}});
const pdfBuf=Buffer.from(await pdfRes.arrayBuffer());
console.assert(pdfRes.status===200&&pdfBuf.slice(0,4).toString()==='%PDF'&&pdfBuf.includes('NOTA PROMISSORIA'),'PDF promissoria');
x=await req('/api/contracts',{method:'POST',body:JSON.stringify({cliente:'Pequeno',telefone:'35999997777',valor:600,prazo:15,data:dAgo(0),optIn:true})});
x=await req('/api/contracts/'+x.d.id+'/promissory',{method:'POST',body:JSON.stringify({rateAA:12,garantia:'bem',testemunhas:[{nome:'T1',cpf:'11111111111'},{nome:'T2',cpf:'22222222222'}]})});
console.assert(x.r.status===400&&/acima de R\$ 600/.test(x.d.error),'<=600 sem promissoria garantia');


// Minuta DOC editável: baixar, subir editada, validar teto/conteúdo, assinatura opcional
x=await req('/api/contracts/'+ctNota.id+'/minuta',{method:'POST',body:JSON.stringify({testemunhas:[{nome:'Testemunha Um',cpf:'111.111.111-11'},{nome:'Testemunha Dois',cpf:'222.222.222-22'}]})});
console.assert(x.r.status===201&&x.d.minuta.total===706.3&&x.d.docUrl.includes('/doc'),'minuta gerada '+JSON.stringify(x.d));
const minutaId=x.d.minuta.id;
const docRes=await fetch(base+x.d.docUrl,{headers:{Cookie:cookie}});
const docText=await docRes.text();
console.assert(docRes.status===200&&docText.includes('MUTUO')&&docText.includes('706,30')&&docText.includes('CET'),'DOC editavel baixa');
const burlada=docText.replace('706,30','910,00').replace(/11,517371% ao ano/g,'30% ao ano');
x=await req('/api/minuta/'+minutaId+'/upload',{method:'POST',body:JSON.stringify({content:burlada,assinar:true})});
console.assert(x.r.status===422&&/recusada/.test(x.d.error),'minuta burlada recusada '+JSON.stringify(x.d));
const semCet=docText.replace(/CET[^<]*/g,'');
x=await req('/api/minuta/'+minutaId+'/upload',{method:'POST',body:JSON.stringify({content:semCet})});
console.assert(x.r.status===422,'sem CET recusada');
x=await req('/api/minuta/'+minutaId+'/upload',{method:'POST',body:JSON.stringify({content:docText,assinar:false})});
console.assert(x.r.status===200&&x.d.minuta.status==='validada'&&!x.d.sign,'minuta valida sem assinatura opcional');
x=await req('/api/minuta/'+minutaId+'/upload',{method:'POST',body:JSON.stringify({content:docText,assinar:true})});
console.assert(x.r.status===200&&x.d.sign.signUrl.includes('/assinatura.html?token=')&&x.d.sign.code,'assinatura opcional apos validar');

// E-mail SMTP: fila idempotente, eventos, destinatários equipe, sem vazar senha
const net=require('net');const smtpMsgs=[];let smtpAuth=0;
const smtpMock=net.createServer(sock=>{let buf='',dataMode=false,cur='',auth=0;
 sock.write('220 mock ESMTP\r\n');
 sock.on('data',d=>{buf+=d.toString();let lines=buf.split(/\r\n/);buf=lines.pop();
  for(const line of lines){if(dataMode){if(line==='.'){dataMode=false;smtpMsgs.push(cur);cur='';sock.write('250 OK queued\r\n')}
    else cur+=line+'\n';continue}
   const up=line.toUpperCase();
   if(up.startsWith('EHLO'))sock.write('250-mock\r\n250 AUTH LOGIN\r\n');
   else if(up==='AUTH LOGIN'){auth++;sock.write('334 VXNlcm5hbWU6\r\n')}
   else if(auth===1){auth=2;sock.write('334 UGFzc3dvcmQ6\r\n')}
   else if(auth===2){auth=3;sock.write('235 OK\r\n')}
   else if(up.startsWith('MAIL FROM')||up.startsWith('RCPT TO')){cur+=line+'\n';sock.write('250 OK\r\n')}
   else if(up==='DATA'){dataMode=true;sock.write('354 End with .\r\n')}
   else if(up==='QUIT')sock.write('221 Bye\r\n');
   else sock.write('250 OK\r\n')}})});
await new Promise(r=>smtpMock.listen(0,'127.0.0.1',r));
const smtpPort=smtpMock.address().port;
x=await req('/api/users',{method:'POST',body:JSON.stringify({name:'Cob Email',username:'cob-email',password:'cobrador-123',role:'cobrador',email:'cobrador@teste.com',whatsapp:'35911113333'})});
console.assert(x.r.status===201&&x.d.email==='cobrador@teste.com','cobrador com email cadastrado');
x=await req('/api/email/settings',{method:'PUT',body:JSON.stringify({enabled:true,host:'127.0.0.1',port:smtpPort,secure:false,username:'smtp-user',password:'smtp-secret-123',fromEmail:'credtop@teste.com',fromName:'CredTop',notifyEmail:'adm@teste.com'})});
console.assert(x.r.status===200&&x.d.configured&&x.d.hasPassword&&!JSON.stringify(x.d).includes('smtp-secret-123'),'SMTP salvo sem vazar senha');
console.assert(x.d.recipients.some(r=>r.email==='adm@teste.com')&&x.d.recipients.some(r=>r.email==='cobrador@teste.com'),'destinatarios ADM+cobrador '+JSON.stringify(x.d.recipients));
x=await req('/api/email/settings/test',{method:'POST',body:JSON.stringify({to:'adm@teste.com'})});
console.assert(x.d.ok&&smtpMsgs.some(m=>m.includes('SMTP CredTop funcionando')),'SMTP teste envia');
x=await req('/api/contracts',{method:'POST',body:JSON.stringify({cliente:'Email Novo',telefone:'35999990001',valor:300,prazo:15,data:dAgo(0),optIn:true})});
const ctEmail=x.d;await new Promise(r=>setTimeout(r,300));
x=await req('/api/email/queue');
console.assert(x.d.some(q=>q.event==='contrato_novo'&&q.contractId===ctEmail.id&&q.to==='adm@teste.com'&&q.status==='enviado'),'email contrato novo ADM');
console.assert(x.d.some(q=>q.event==='contrato_novo'&&q.to==='cobrador@teste.com'&&q.status==='enviado'),'email contrato novo cobrador');
console.assert(x.d.some(q=>q.event==='cliente_cadastrado'&&q.nome==='Email Novo'),'email cliente cadastrado');
const rawEmail=db.prepare('SELECT data FROM email_queue LIMIT 1').get();
console.assert(String(rawEmail.data).startsWith('enc:v1:'),'fila email criptografada');
x=await req('/api/contracts',{method:'POST',body:JSON.stringify({cliente:'Email Vencido',telefone:'35999990002',valor:300,prazo:15,data:dAgo(20),optIn:true})});
const ctVenc=x.d;await new Promise(r=>setTimeout(r,300));
x=await req('/api/email/queue/generate',{method:'POST',body:'{}'});
const gen1=x.d.generated;
x=await req('/api/email/queue/generate',{method:'POST',body:'{}'});
console.assert(x.d.generated===0,'scan vencimento idempotente');
x=await req('/api/email/queue');
console.assert(x.d.some(q=>q.event==='cliente_vencido'&&q.contractId===ctVenc.id&&q.status==='enviado'),'email cliente vencido');
x=await req('/api/whatsapp/render',{method:'POST',body:JSON.stringify({contractId:ctVenc.id,kind:'lembrete'})});
console.assert(x.d.whatsappLink.includes('wa.me')&&x.d.mensagem.includes('Email Vencido'),'lembrete manual wa.me mensagem certa');
await new Promise(r=>setTimeout(r,300));
x=await req('/api/email/queue');
console.assert(x.d.some(q=>q.event==='lembrete_vencimento'&&q.contractId===ctVenc.id&&q.status==='enviado'),'email lembrete vencimento');
const qEmail=x.d.find(q=>q.event==='lembrete_vencimento'&&q.contractId===ctVenc.id);
const msgsAntes=smtpMsgs.length;
x=await req('/api/email/queue/'+qEmail.id+'/send',{method:'POST',body:'{}'});
console.assert(x.d.duplicate&&smtpMsgs.length===msgsAntes,'reenvio email duplicado bloqueado');
x=await req('/api/clients',{method:'POST',body:JSON.stringify({nome:'Cliente Avulso Email',telefone:'35999990003'})});
await new Promise(r=>setTimeout(r,300));
x=await req('/api/email/queue');
console.assert(x.d.some(q=>q.event==='cliente_cadastrado'&&q.nome==='Cliente Avulso Email'&&q.status==='enviado'),'email cliente avulso cadastrado');
// WhatsApp Cloud API oficial completa: WABA/App Secret/Verify Token/webhook/status/SAIR/templates
x=await req('/api/whatsapp/settings',{method:'PUT',body:JSON.stringify({enabled:true,phoneNumberId:'123456789',wabaId:'987654321',appSecret:'app-secret-123',verifyToken:'verify-credtop-123',templateLanguage:'pt_BR'})});
console.assert(x.d.configured&&x.d.webhookConfigured&&x.d.hasAppSecret&&x.d.verifyToken==='verify-credtop-123'&&x.d.webhookUrl.endsWith('/api/webhooks/whatsapp/'+ownerId)&&!JSON.stringify(x.d).includes('app-secret')&&!JSON.stringify(x.d).includes('wa-secret'),'settings WABA/secret sem vazar '+JSON.stringify(x.d));
x=await req('/api/whatsapp/settings/test',{method:'POST',body:'{}'});
console.assert(x.d.ok&&x.d.wabaName==='CredTop WABA Teste'&&x.d.webhookConfigured,'teste WABA '+JSON.stringify(x.d));
let wh=await fetch(base+'/api/webhooks/whatsapp/'+ownerId+'?hub.mode=subscribe&hub.verify_token=errado&hub.challenge=42');
console.assert(wh.status===403,'webhook verify token errado 403');
wh=await fetch(base+'/api/webhooks/whatsapp/'+ownerId+'?hub.mode=subscribe&hub.verify_token=verify-credtop-123&hub.challenge=42');
console.assert(wh.status===200&&(await wh.text())==='42','webhook verify devolve challenge');
const waHook=async payload=>{const raw=JSON.stringify(payload);
 const sig='sha256='+crypto.createHmac('sha256','app-secret-123').update(raw).digest('hex');
 const r=await fetch(base+'/api/webhooks/whatsapp/'+ownerId,{method:'POST',headers:{'Content-Type':'application/json','x-hub-signature-256':sig},body:raw});
 return{r,d:await r.json().catch(()=>({}))}};
let badSig=await fetch(base+'/api/webhooks/whatsapp/'+ownerId,{method:'POST',headers:{'Content-Type':'application/json','x-hub-signature-256':'sha256=deadbeef'},body:JSON.stringify({entry:[]})});
console.assert(badSig.status===403,'webhook assinatura invalida 403');
let stPayload={entry:[{changes:[{value:{metadata:{phone_number_id:'123456789'},statuses:[{id:'wamid.1',status:'delivered',recipient_id:'5535999995555'}]}}]}]};
x=await waHook(stPayload);console.assert(x.r.status===200&&x.d.processed===1,'webhook status delivered '+JSON.stringify(x.d));
x=await waHook(stPayload);console.assert(x.d.processed===0,'webhook status duplicado idempotente');
x=await req('/api/whatsapp/queue');
console.assert(x.d.find(q=>q.providerMessageId==='wamid.1')?.deliveryStatus==='delivered','fila deliveryStatus delivered');
x=await req('/api/whatsapp/meta-templates');
console.assert(x.d.ok&&x.d.templates[0].name==='credtop_pagamento_confirmado'&&x.d.suggested.length===4,'listar templates Meta');
x=await req('/api/whatsapp/meta-templates/create',{method:'POST',body:'{}'});
console.assert(x.d.ok&&x.d.results.length===4&&x.d.settings.templates.contrato==='credtop_contrato_criado'&&x.d.settings.templates.lembrete==='credtop_lembrete_vencimento','criar templates sugeridos '+JSON.stringify(x.d.results));
// contrato novo -> confirmacao oficial automatica com template de contrato
const waAntesConf=mock.waSends;
x=await req('/api/contracts',{method:'POST',body:JSON.stringify({cliente:'Cliente Oficial',telefone:'35999990007',valor:300,prazo:15,data:dAgo(0),optIn:true})});
const ctOficial=x.d;console.assert(x.r.status===201,'contrato oficial criado');
for(let i=0;i<20&&mock.waSends===waAntesConf;i++)await new Promise(r=>setTimeout(r,50));
console.assert(mock.waSends===waAntesConf+1&&mock.lastWaTemplate==='credtop_contrato_criado','confirmacao contrato enviada template oficial');
x=await req('/api/whatsapp/queue');
console.assert(x.d.find(q=>q.id==='conf-'+ctOficial.id)?.status==='enviado_oficial','fila confirmacao enviado_oficial');
// SAIR: desliga opt-in do contrato, bloqueia fila pendente e vale p/ contrato futuro
x=await req('/api/whatsapp/settings',{method:'PUT',body:JSON.stringify({enabled:false})});
x=await req('/api/contracts',{method:'POST',body:JSON.stringify({cliente:'Cliente Sair',telefone:'35999990009',valor:300,prazo:15,data:dAgo(0),optIn:true})});
const ctSair=x.d;
x=await waHook({entry:[{changes:[{value:{metadata:{phone_number_id:'123456789'},contacts:[{wa_id:'5535999990009',profile:{name:'Cliente Sair'}}],messages:[{id:'wamid.in1',from:'5535999990009',type:'text',text:{body:'SAIR'}}]}}]}]});
console.assert(x.d.optouts===1,'webhook SAIR optout '+JSON.stringify(x.d));
x=await req('/api/contracts');console.assert(x.d.find(c=>c.id===ctSair.id)?.optIn===false,'SAIR desligou opt-in contrato');
x=await req('/api/whatsapp/queue');
console.assert(x.d.find(q=>q.id==='conf-'+ctSair.id)?.status==='bloqueado_sem_optin','SAIR bloqueou fila pendente');
x=await req('/api/contracts',{method:'POST',body:JSON.stringify({cliente:'Cliente Sair Novo',telefone:'35999990009',valor:300,prazo:15,data:dAgo(0),optIn:true})});
console.assert(x.d.optIn===false,'opt-out anterior forca optIn false em contrato novo');
x=await req('/api/whatsapp/inbox');
console.assert(x.d.messages.some(m=>m.text==='SAIR')&&x.d.optouts.length>=1,'inbox/optouts registrados');
smtpMock.close();

console.log('TESTES OK: contrato numero unico, condicoes primeiro acesso revenda/ADM teto12/CET/multa2, multa legal, templates/fila WhatsApp, pagamento juros/quitação, setup ADM, login, token outro aparelho, uso único, análise, CRUD, relatório, CORS, revenda isolada/aprovação/permissões, Pix Asaas/MP/Efi/InfinitePay/PayPal, plano grátis sem vencimento, promissória/minuta DOC editável validação anti-burla teto12/CET/multa2/assinatura/PDF (settings criptografadas, QR/link, lembrete, webhooks idempotentes + msg pagamento automatica opt-in/oficial, email SMTP eventos/fila idempotente/destinatarios, WhatsApp oficial WABA/webhook verify+assinatura/status/SAIR/templates Meta, isolamento)');server.close();mockServer.close()})().catch(e=>{console.error(e);process.exit(1)});
