export function runFlow(flow,context={}){
  const actions=[];let nodeId=flow.start;const nodes=new Map((flow.nodes??[]).map(n=>[n.id,n]));let guard=0;
  while(nodeId&&guard++<100){const n=nodes.get(nodeId);if(!n) break;
    if(n.type==='condition'){nodeId=context[n.field]===n.equals?n.then:n.else;continue;}
    if(n.type==='human'){actions.push({type:'human'});break;}
    actions.push({...n,next:undefined});nodeId=n.next;}
  return actions;}
