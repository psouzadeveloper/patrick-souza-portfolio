/* IPTV Orilley */
(function(){var b=document.querySelector('.burger'),n=document.getElementById('nav');if(!b||!n)return;
b.addEventListener('click',function(){var o=b.getAttribute('aria-expanded')!=='true';b.setAttribute('aria-expanded',o?'true':'false');b.setAttribute('aria-label',o?'Fechar menu':'Abrir menu');n.classList.toggle('is-open',o);});
document.addEventListener('keydown',function(e){if(e.key==='Escape'&&n.classList.contains('is-open')){b.click();b.focus();}});})();
