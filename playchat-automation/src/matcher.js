const norm=s=>String(s??'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim();
export function matchKeyword(text,keywords=[],mode='contains'){
  const t=norm(text); if(!t) return null;
  for(const k of keywords){const kw=norm(k); if(!kw) continue;
    if(mode==='exact'&&t===kw) return k;
    if(mode==='word'&&new RegExp(`(^|\\W)${kw.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}($|\\W)`).test(t)) return k;
    if(mode==='contains'&&t.includes(kw)) return k;}
  return null;}
export {norm};
