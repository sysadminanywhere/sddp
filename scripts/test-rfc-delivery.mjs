import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const project = process.env.SDDP_TEST_DELIVERY_PROJECT;
assert.match(project, /^[0-9a-f-]{36}$/);
const base = '/api/v1/projects/'+project;
const origin = process.env.SDDP_TEST_ORIGIN ?? 'http://127.0.0.1:18760';
const gitlabOnly = process.argv[2] === 'gitlab-only';
const live = process.argv[2] === 'live' || gitlabOnly;
assert.match(origin, /^http:\/\/127\.0\.0\.1:(18746|18760)$/);
async function token(subject, approval) {
  const params = new URLSearchParams({subject});
  if (approval) {
    params.set('project',project);
    params.set('approval',approval);
  }
  return (await (await fetch('http://127.0.0.1:18745/fixture-token?'+params)).json()).token;
}
const admin = await token('delivery-owner');
async function api(path, body, access=admin, expected=200) {
  const response = await fetch(origin+base+path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {Authorization:'Bearer '+access,'Content-Type':'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const result = await response.text();
  assert.ok(expected === 200 ? response.ok : response.status === expected, path+' '+response.status+' '+result);
  return result ? JSON.parse(result) : null;
}
async function seed() {
  const spec = await api('/specifications',{title:'Billing delivery test'});
  const specPath = '/specifications/'+spec.id;
  const current = await fetch(origin+base+specPath,{headers:{Authorization:'Bearer '+admin}});
  const document = spec.document;
  const fence = String.fromCharCode(96).repeat(3);
  document.blocks[0].markdown += '\n\n'+fence+'openapi\npaths:\n  /pay:\n    post:\n      summary: Create payment\n      requestBody:\n        content:\n          application/json:\n            schema:\n              type: object\n              properties:\n                amount: {type: integer}\n      responses:\n        "201": {description: Created}\n'+fence+'\n';
  const saved = await fetch(origin+base+specPath,{
    method:'PATCH',headers:{Authorization:'Bearer '+admin,'Content-Type':'application/json','If-Match':current.headers.get('etag')},
    body:JSON.stringify(document)
  });
  assert.equal(saved.status,200,await saved.text());
  const source = await api('/services',{name:'Orders '+randomUUID(),serviceType:'CORE'});
  const target = await api('/services',{name:'Billing '+randomUUID(),serviceType:'CORE'});
  const contract = await api('/services/'+target.id+'/apis',{
    name:'pay',version:'1',pattern:'REQUEST_RESPONSE',requestSchema:{type:'object',properties:{}}
  });
  const set = await api(specPath+'/change-sets?version=2',{});
  await api('/change-sets/'+set.id+'/operations',{connectionId:randomUUID(),connection:{
    environment:'DEV',sourceServiceId:source.id,targetServiceId:target.id,targetApiId:contract.id,
    transportType:'REST',connectionSettings:{host:'billing',port:8080,target_endpoint:'/pay'}
  }});
  const review = await api('/rfc-reviews',{specification:spec.id,revision:2,changeSet:set.id,environment:'DEV'});
  const route = '/rfc-reviews/'+review.id;
  for (const [role,permission] of [['ANALYST','approve-analyst'],['TECH_LEAD','approve-tech-lead']]) {
    const reviewer = await token('delivery-'+role,permission);
    await api(route+'/decisions',{role,accepted:true,reason:'Delivery fixture'},reviewer);
  }
  await api(route+'/apply',{});
  return {specification:spec.id, review:review.id, source:source.id, delivery:route+'/delivery'};
}

async function submit() {
  const {delivery,source,review} = await seed();
  const tasks = gitlabOnly ? [] : ['Contract','Payment','Notification','Integration tests']
    .map((summary,index)=>({summary,requirement:'REQ-00'+(index+1)}));
  await api(delivery+'/plans',{tasks},await token('delivery-reader','read'),403);
  const draft = await api(delivery+'/plans',{tasks});
  const plan = delivery+'/plans/'+draft.plan.id;
  assert.match(draft.plan.payload.destination.baseSha,live ? /^[a-f0-9]{40,64}$/ : /^a{40}$/);
  assert.equal(draft.actions.length,0);
  const openapi=draft.plan.payload.files.find(file=>file.path==='openapi.yaml');
  assert.ok(openapi.before);
  assert.match(openapi.content,/Create payment/);
  await api(plan+'/actions/0/run',{},admin,409);
  await api(plan+'/confirm',{digest:'0'.repeat(64)},admin,409);
  const confirm = () => api(plan+'/confirm',{digest:draft.plan.digest});
  const actionCount=tasks.length+1;
  assert.equal((await confirm()).actions.length,actionCount);
  assert.equal((await confirm()).actions.length,actionCount);
  const run = async index => (await api(plan+'/actions/'+index+'/run',{})).actions[index];
  if (live) {
    for (let index=0;index<actionCount;index++) {
      const action=await run(index);
      assert.equal(action.status,'SUCCEEDED',JSON.stringify(action));
    }
  } else {
    assert.equal((await run(0)).status,'UNKNOWN');
    for (const index of [1,2]) assert.equal((await run(index)).status,'SUCCEEDED');
    assert.equal((await run(3)).status,'FAILED');
  }
  return { delivery, plan, source, review, actionCount, candidate:draft.plan.payload.candidate, contract:openapi.content };
}

const checkpoint = process.env.SDDP_TEST_DELIVERY_CHECKPOINT;
if (process.argv[2] === 'browser-seed') {
  writeFileSync(checkpoint, JSON.stringify(await seed()));
  process.exit(0);
}
if (process.argv[2] === 'prepare') {
  writeFileSync(checkpoint, JSON.stringify(await submit()));
  console.log('Restart the application before resuming the delivery test');
  process.exit(0);
}
const {delivery, plan, source, review, actionCount, candidate, contract} = process.argv[2] === 'resume'
  ? JSON.parse(readFileSync(checkpoint,'utf8')) : await submit();
const run = async index => (await api(plan+'/actions/'+index+'/run',{})).actions[index];
assert.equal((await run(0)).status,'SUCCEEDED');
for (let index=0;index<actionCount;index++) assert.equal((await run(index)).status,'SUCCEEDED');
const trace = await api(delivery+'/trace');
assert.equal(new Set(trace.map(row=>row.external_url)).size,actionCount);
if (!gitlabOnly) assert.equal(trace.find(row=>row.requirement==='REQ-001').revision,2);
assert.ok(trace.every(row=>row.candidate_hash===candidate));
const matrix = await api(delivery+'/matrix');
assert.equal(matrix.candidate,candidate);
assert.equal(matrix.unexplainedOperations.length,1);
assert.ok((await api('/rfc-reviews/by-service/'+source)).some(row=>row.id===review && row.candidate_hash===candidate));
const ci = await token('delivery-ci','verify-ci');
const sourceSha=(await run(0)).source_sha;
assert.match(sourceSha,/^[a-f0-9]{40,64}$/);
const built = {runId:'test-pass',sha:sourceSha,candidate,testsPassed:true,openapi:contract};
await api(plan+'/ci',{...built,sha:'0'.repeat(40)},ci,409);
await api(plan+'/ci',{...built,candidate:'0'.repeat(64)},ci,409);
assert.equal((await api(plan+'/ci',built,ci)).result.contract,'MATCH');
assert.equal((await api(plan+'/ci',built,ci)).result.tests,'PASSED');
await api(plan+'/ci',{...built,testsPassed:false},ci,409);
const drift = await api(plan+'/ci',{...built,runId:'mismatch',testsPassed:false,
  openapi:contract.replace(/(["']?)integer\1/,'number')},ci);
assert.equal(drift.result.tests,'FAILED');
assert.deepEqual(drift.result.paths,['/paths/~1pay/post/requestBody/content/application~1json/schema/properties/amount/type']);
assert.equal((await api(plan+'/ci',{...built,runId:'missing',openapi:null},ci)).result.contract,'MISSING');
if (!gitlabOnly) {
  const checks=[{name:'Payment contract test',requirement:'REQ-001',passed:true,
    url:trace.find(row=>row.kind==='GITLAB').external_url+'#payment-test'}];
  const linked=await api(plan+'/ci',{...built,runId:'linked-test',checks},ci);
  assert.deepEqual(linked.result.checks,checks);
  await api(plan+'/ci',{...built,runId:'outside-test',checks:[{...checks[0],url:'https://example.invalid/test'}]},ci,400);
}
console.log('Delivery confirmation, lost MR response, tracker retry, and revision trace passed');
