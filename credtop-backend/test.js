const fs=require('fs'),os=require('os'),path=require('path');process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'credtop-'));delete process.env.ADMIN_PASSWORD;process.env.PORT='0';
const {server}=require('./server');let cookie='';
async function req(p,o={}){const r=await fetch(base+p,{...o,headers:{'Content-Type':'application/json',Cookie:cookie,...o.headers}});const c=r.headers.get('set-cookie');if(c)cookie=c.split(';')[0];const d=await r.json().catch(()=>({}));return{r,d}}
let base;(async()=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));base='http://127.0.0.1:'+server.address().port;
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
const png=Buffer.from([137,80,78,71]).toString('base64');
x=await req('/api/docs/'+token,{method:'POST',body:JSON.stringify({instagram:'@teste',pix:'teste@pix',contatos:[{nome:'Mae',telefone:'',relacao:'mae'},{nome:'Pai',telefone:'35999999999',relacao:'pai'}],files:[]})});console.assert(x.r.status===400&&/Telefone de contato do parente 1/.test(x.d.error),'telefone parente obrigatorio '+JSON.stringify(x.d));
x=await req('/api/docs/'+token);console.assert(x.d.status==='ativo','token nao consumido sem telefone');
x=await req('/api/docs/'+token,{method:'POST',body:JSON.stringify({instagram:'@teste',pix:'teste@pix',contatos:[{nome:'Mae',telefone:'(35) 99999-1111',relacao:'mae'},{nome:'Pai',telefone:'(35) 99999-2222',relacao:'pai'}],files:[{field:'rosto',name:'rosto.png',mime:'image/png',dataBase64:png}]})});console.assert(x.r.status===201,'submit '+JSON.stringify(x.d));
x=await req('/api/docs/'+token,{method:'POST',body:JSON.stringify({files:[]})});console.assert(x.r.status===410,'uso unico');
x=await req('/api/auth/login',{method:'POST',body:JSON.stringify({login:'patrick.adm',password:'teste-forte-123'})});
x=await req('/api/tokens');console.assert(x.d[0].submission.instagram==='@teste','ADM analisa');
x=await req('/api/clients',{method:'POST',body:JSON.stringify({nome:'Cliente Teste'})});console.assert(x.r.status===201,'client');
x=await req('/api/reports/summary');console.assert(x.d.clientes===1,'report');
console.log('TESTES OK: setup ADM uso único, login, token outro aparelho, uso único, ADM análise, CRUD, relatório');server.close()})().catch(e=>{console.error(e);process.exit(1)});
