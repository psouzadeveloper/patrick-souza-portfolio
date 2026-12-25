export class SendQueue{
  constructor({ratePerHour=700}={}){this.ratePerHour=ratePerHour;this.jobs=[];this.seen=new Set();this.sentAt=[];}
  enqueue(job){const id=job.id??`${job.channel}:${job.to}:${job.dedupeKey??''}`;
    if(this.seen.has(id)) return {queued:false,reason:'duplicado',id};
    this.seen.add(id);this.jobs.push({attempts:0,...job,id});return {queued:true,id};}
  async drain(sendFn,now=Date.now()){
    this.sentAt=this.sentAt.filter(t=>now-t<3600*1000);const results=[];
    while(this.jobs.length&&this.sentAt.length<this.ratePerHour){
      const job=this.jobs.shift();
      try{const r=await sendFn(job);this.sentAt.push(now);results.push({id:job.id,status:'enviado',result:r});}
      catch(e){job.attempts++;if(job.attempts<3){this.jobs.push(job);results.push({id:job.id,status:'retry',error:String(e.message??e)});}
        else results.push({id:job.id,status:'falhou',error:String(e.message??e)});}}
    return results;}
}
