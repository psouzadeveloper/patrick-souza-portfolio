export function duePosts(posts=[],now=Date.now()){
  return posts.filter(p=>p.status==='agendado'&&new Date(p.scheduledAt).getTime()<=now)
    .sort((a,b)=>new Date(a.scheduledAt)-new Date(b.scheduledAt));}
