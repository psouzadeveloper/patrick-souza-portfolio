import {createHmac,timingSafeEqual} from 'node:crypto';
export function verifyChallenge(query,expectedToken){
  if(query?.['hub.mode']==='subscribe'&&query?.['hub.verify_token']===expectedToken) return query['hub.challenge'];
  return null;}
export function verifySignature(rawBody,signatureHeader,appSecret){
  if(!rawBody||!signatureHeader||!appSecret) return false;
  const expected='sha256='+createHmac('sha256',appSecret).update(rawBody).digest('hex');
  const a=Buffer.from(expected),b=Buffer.from(String(signatureHeader));
  return a.length===b.length&&timingSafeEqual(a,b);}
