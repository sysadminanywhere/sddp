import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';

const origin=new URL(process.env.SDDP_TEST_ORIGIN);
assert.ok(['app','benchmark','localhost','127.0.0.1'].includes(origin.hostname),'Use a disposable local lab');
const repeats=30;
const warmups=5;
const copies=100;
const journalSize=100;
const snapshot=JSON.parse(await readFile('/qa/snapshot.json','utf8'));
async function request(path,body,options={}) {
  const response=await fetch(new URL(path,origin),{
    method:options.method ?? (body ? 'POST' : 'GET'),
    headers:{'Content-Type':'application/json',...options.headers},
    body:body ? JSON.stringify(body) : undefined,
    signal:AbortSignal.timeout(30000)
  });
  const result=await response.text();
  assert.ok(response.ok,path+' '+response.status+' '+result);
  return {body:JSON.parse(result),etag:response.headers.get('etag')};
}
function cloneTopology() {
  const result={...snapshot,projectName:'E11 benchmark '+randomUUID(),services:[],apis:[],connections:[]};
  for (let n=1;n<=copies;n++) {
    const ids=new Map([...snapshot.services,...snapshot.apis].map(({id})=>[id,randomUUID()]));
    result.services.push(...snapshot.services.map(service=>({...service,id:ids.get(service.id),name:service.name+'-'+n})));
    result.apis.push(...snapshot.apis.map(api=>({...api,id:ids.get(api.id),serviceId:ids.get(api.serviceId)})));
    result.connections.push(...snapshot.connections.map(edge=>({...edge,
      sourceId:ids.get(edge.sourceId),targetId:ids.get(edge.targetId),
      sourceApiId:ids.get(edge.sourceApiId) ?? null,targetApiId:ids.get(edge.targetApiId)})));
  }
  return result;
}
const topology=cloneTopology();
const project=(await request('/api/v1/projects/import',topology)).body;
const base='/api/v1/projects/'+project.id;
const spec=(await request(base+'/specifications',{title:'E11 operations benchmark'})).body;
const specPath=base+'/specifications/'+spec.id;
const document={format:1,blocks:Array.from({length:30},(_,index)=>({
  id:randomUUID(),markdown:'## Requirement '+(index+1)+'\n\n'+'Review the API contract and acceptance examples. '.repeat(42)+'\n'
}))};
const current=await request(specPath);
await request(specPath,document,{method:'PATCH',headers:{'If-Match':current.etag}});
const before=(await request(specPath+'/change-sets?version=2',{})).body.id;
for (let n=0;n<10;n++) await request(base+'/services',{name:'Diff service '+n,serviceType:'CORE'});
const after=(await request(specPath+'/change-sets?version=2',{})).body.id;
const ws=new URL(specPath+'/collaboration/2',origin);
ws.protocol=origin.protocol==='https:' ? 'wss:' : 'ws:';

function journal(initial=false) {
  return new Promise((resolve,reject)=>{
    const socket=new WebSocket(ws);
    let received=0;
    let done=false;
    const timeout=setTimeout(()=>finish(new Error('WebSocket replay timed out')),15000);
    function finish(error) {
      if (done) return;
      done=true;
      clearTimeout(timeout);
      socket.close();
      if (error) reject(error); else resolve();
    }
    socket.onerror=()=>finish(new Error('WebSocket replay failed'));
    socket.onclose=()=>finish(new Error('WebSocket closed before replay completed'));
    socket.onmessage=({data})=>{
      const message=JSON.parse(data);
      if (message.ready) {
        try {
          assert.equal(received,initial ? 0 : journalSize);
          if (!initial) finish();
          else socket.send('AAA=');
        } catch (error) { finish(error); }
      } else if (message.sequence) {
        received++;
        if (initial && received===journalSize) finish();
        else if (initial) socket.send('AAA=');
      }
    };
  });
}
await journal(true);
const preview=base+'/change-sets/'+before+'/preview?environment=DEV';
const health=base+'/change-sets/'+after+'/health?environment=DEV&revision=2';
assert.equal((await request(preview)).body.changes.length,10);
assert.ok((await request(health)).body.findings.some(item=>item.finding.code==='PROJECTED_IR' && item.finding.status==='PASSED'));
const queue=(await request(base+'/rfc-reviews/delivery-health')).body;
assert.equal(Number(queue.pending),0);
assert.equal(Number(queue.expired_claims),0);

async function measure(operation) {
  const samples=[];
  for (let n=0;n<repeats+warmups;n++) {
    const start=performance.now();
    await operation();
    if (n>=warmups) samples.push(performance.now()-start);
  }
  samples.sort((a,b)=>a-b);
  const percentile=p=>Number(samples[Math.ceil(samples.length*p)-1].toFixed(2));
  return {p50:percentile(0.5),p95:percentile(0.95)};
}
const result={
  repeats,warmups,clients:1,documentBytes:Buffer.byteLength(JSON.stringify(document)),
  services:topology.services.length+10,apis:topology.apis.length,connections:topology.connections.length,
  diffChanges:10,journalEntries:journalSize,
  milliseconds:{
    document:await measure(()=>request(specPath)),
    architectureDiff:await measure(()=>request(preview)),
    graphHealth:await measure(()=>request(health)),
    collaborationReplay:await measure(()=>journal())
  },
  jvmMemoryBytes:(await request('/actuator/metrics/jvm.memory.used')).body.measurements[0].value
};
await writeFile('/qa/e11-metrics.json',JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify(result));
