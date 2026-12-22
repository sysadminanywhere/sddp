// Both instances must use the same database, provider, model and revision.
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';

const [id,size,requests='20'] = process.argv.slice(2);
assert.match(id,/^[a-f0-9-]{36}$/i);
assert.match(size,/^[1-9][0-9]*$/);
const samples = Number(requests);
assert.ok(Number.isSafeInteger(samples) && samples >= 20);
const origins = [process.env.SDDP_TEST_ORIGIN,process.env.SDDP_COMPARE_ORIGIN].map(value=>new URL(value));
assert.notEqual(origins[0].origin,origins[1].origin);
const times = [[],[]];
const path = '/api/v1/projects/'+id+'/knowledge/';
async function get(server,route) {
  const response = await fetch(new URL(path+route,server),{redirect:'error',signal:AbortSignal.timeout(180000)});
  assert.equal(response.status,200);
  return response.json();
}
for (const server of origins) {
  assert.ok(['127.0.0.1','localhost'].includes(server.hostname));
  const status = await get(server,'semantic');
  assert.equal(status.jobState,'IDLE');
  assert.equal(status.pending,0);
  assert.equal(status.total,Number(size));
}
let reference;
let maxScoreDelta = 0;
for (let round=-2; round<samples; round++) {
  for (const i of (round%2 ? [1,0] : [0,1])) {
    const start = performance.now();
    const results = await get(origins[i],'search?mode=SEMANTIC&q=payment');
    if (round>=0) times[i].push(performance.now()-start);
    assert.equal(results.length,40);
    assert.equal(new Set(results.map(row=>row.id)).size,40);
    assert.ok(results.every((row,index)=>Number.isFinite(row.score) && (!index || row.score<=results[index-1].score)));
    reference ??= results;
    results.forEach(({score,...item},index)=>{
      const {score:expected,...target} = reference[index];
      assert.deepEqual(item,target);
      assert.ok(Math.abs(score-expected)<1e-5);
      maxScoreDelta = Math.max(maxScoreDelta,Math.abs(score-expected));
    });
  }
}
function summary(values) {
  values.sort((a,b)=>a-b);
  const p = fraction => Number(values[Math.ceil(samples*fraction)-1].toFixed(2));
  return {p50Ms:p(.5),p95Ms:p(.95)};
}
console.log(JSON.stringify({size:Number(size),samples,array:summary(times[0]),pgvector:summary(times[1]),maxScoreDelta}));
