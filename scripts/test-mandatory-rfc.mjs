import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';

const origin=process.env.SDDP_TEST_ORIGIN ?? 'http://127.0.0.1:18750';
assert.ok(['localhost','127.0.0.1'].includes(new URL(origin).hostname));
const database=process.env.SDDP_TEST_DB_NAME ?? 'sddp';
function sql(query) {
  return execFileSync('docker',['exec',process.env.SDDP_TEST_DB_CONTAINER ?? 'sddp-e0-policy-db','psql','-U','sddp','-d',database,
    '-v','ON_ERROR_STOP=1','-Atc',query],{encoding:'utf8'}).trim();
}
async function token(subject,project,approval) {
  const params=new URLSearchParams({subject});
  if (project) { params.set('project',project); params.set('approval',approval); }
  return (await (await fetch('http://127.0.0.1:18745/fixture-token?'+params)).json()).token;
}
const admin=await token('mandatory-rfc-owner');
async function api(path,body,method=body ? 'POST' : 'GET',access=admin,expected) {
  const response=await fetch(origin+'/api/v1'+path,{method,headers:{
    Authorization:'Bearer '+access,'Content-Type':'application/json'
  },body:body ? JSON.stringify(body) : undefined});
  const text=await response.text();
  assert.ok(expected ? response.status===expected : response.ok,method+' '+path+' '+response.status+' '+text);
  return text ? JSON.parse(text) : null;
}
const project=await api('/projects',{name:'Mandatory RFC '+randomUUID()});
const path='/projects/'+project.id;
const src=await api(path+'/services',{name:'Orders',serviceType:'CORE'});
const target=await api(path+'/services',{name:'Billing',serviceType:'CORE'});
const extra=await api(path+'/services',{name:'Notifications',serviceType:'CORE'});
const contract={name:'pay',version:'1',pattern:'REQUEST_RESPONSE',requestSchema:{type:'object',properties:{}}};
const apiPath=path+'/services/'+target.id+'/apis';
const first=await api(apiPath,contract);
const spare=await api(apiPath+'/'+first.id+'/versions',{...contract,version:'spare'});
const configuration={environment:'DEV',sourceServiceId:src.id,targetServiceId:target.id,targetApiId:first.id,
  transportType:'REST',connectionSettings:{host:'billing',port:8080,target_endpoint:'/pay'}};
const edge=await api(path+'/connections',configuration);
const environments=await api(path+'/environments');
const stage=environments.find(item=>item.code==='STAGE');
const openapi=JSON.parse(readFileSync(new URL('../docs/examples/orders.openapi.json',import.meta.url)));
const asyncapi=JSON.parse(readFileSync(new URL('../docs/examples/orders-events.asyncapi.json',import.meta.url)));
const spec=await api(path+'/specifications',{title:'Required reviewed connection'});
assert.match(project.id,/^[a-f0-9-]{36}$/);
assert.match(edge.id,/^[a-f0-9-]{36}$/);
const architecture=path+'/specifications/'+spec.id+'/change-sets';
const revisions="from architecture_revisions where project_id='"+project.id+"'";
assert.equal(sql('select count(*) '+revisions),'0');
assert.deepEqual(await Promise.all([api(architecture),api(architecture)]),[[],[]]);
assert.equal(sql('select count(*) '+revisions),'1');
assert.equal(sql("select jsonb_exists(model->'connections','"+edge.id+"') "+revisions),'t');
const set=await api(architecture+'?version=1',{});
await api(path+'/change-sets/'+set.id+'/operations',{connectionId:randomUUID(),connection:{...configuration,sourceServiceId:extra.id}});
sql("update projects set require_rfc=true where id='"+project.id+"'");
const writes=[
  ['POST',path+'/services',{name:'Blocked',serviceType:'CORE'}],
  ['PUT',path+'/services/'+src.id,{name:'Renamed',serviceType:'CORE'}],
  ['DELETE',path+'/services/'+extra.id],
  ['POST',apiPath,{...contract,name:'other'}],
  ['PUT',apiPath+'/'+first.id,{...contract,description:'Changed'}],
  ['POST',apiPath+'/'+first.id+'/versions',{...contract,version:'2'}],
  ['POST',apiPath+'/openapi/import',{document:openapi,operations:['GET /orders/{id}']}],
  ['POST',apiPath+'/asyncapi/import',{document:asyncapi,operations:['publishOrderCreated']}],
  ['DELETE',apiPath+'/'+spare.id],
  ['POST',path+'/environments',{code:'QA',name:'QA'}],
  ['PUT',path+'/environments/'+stage.id,{name:'Renamed staging'}],
  ['DELETE',path+'/environments/'+stage.id],
  ['POST',path+'/connections',{...configuration,sourceServiceId:extra.id}],
  ['PUT',path+'/connections/'+edge.id,{...configuration,connectionSettings:{...configuration.connectionSettings,port:8081}}],
  ['PUT',path+'/connections/'+edge.id+'/mapping',{mappingRules:{target_api:'pay v1',transformations:[]}}],
  ['PUT',path+'/connections/'+edge.id+'/target-version',{expectedTargetApiId:first.id,targetApiId:spare.id}],
  ['DELETE',path+'/connections/'+edge.id],
  ['POST','/topology/connections',{projectId:project.id,connection:{...configuration,sourceServiceId:extra.id}}],
  ['POST',path+'/connections/copy',{sourceEnvironment:'DEV',targetEnvironment:'STAGE',mode:'MERGE'}],
  ['POST',path+'/connections/copy',{sourceEnvironment:'DEV',targetEnvironment:'STAGE',mode:'REPLACE'}],
  ['DELETE',path]
];
for (const [method,route,body] of writes) {
  const blocked=await api(route,body,method,admin,409);
  assert.match(blocked.detail,/requires an approved RFC/);
}
await api(path+'/services/'+src.id+'/position',{positionX:42,positionY:84},'PATCH');
async function reviewAndApply(changeSet,specification=spec.id) {
  const review=await api(path+'/rfc-reviews',{specification,revision:1,changeSet,environment:'DEV'});
  const submittedChecks=await api(path+'/change-sets/'+changeSet+'/health/runs');
  assert.equal(submittedChecks[0].candidate,review.candidate_hash);
  assert.equal(submittedChecks[0].policyVersion,review.policy_version);
  if (changeSet===set.id) {
    assert.match(review.id,/^[a-f0-9-]{36}$/);
    sql("update rfc_reviews set policy_version='old-policy' where id='"+review.id+"'");
    const analyst=await token('mandatory-rfc-ANALYST',project.id,'approve-analyst');
    await api(path+'/rfc-reviews/'+review.id+'/decisions',{role:'ANALYST',accepted:true,reason:'Obsolete policy'},
      'POST',analyst,409);
    sql("update rfc_reviews set policy_version='rfc-review-v1' where id='"+review.id+"'");
  }
  for (const [role,permission] of [['ANALYST','approve-analyst'],['TECH_LEAD','approve-tech-lead']]) {
    const user=await token('mandatory-rfc-'+role,project.id,permission);
    await api(path+'/rfc-reviews/'+review.id+'/decisions',{role,accepted:true,reason:'Verified architecture'},'POST',user);
  }
  return api(path+'/rfc-reviews/'+review.id+'/apply',{});
}
const applied=await reviewAndApply(set.id);
assert.equal(applied.application_result.irVerified,true);
assert.equal((await api(path+'/topology?environment=DEV')).edges.length,2);
await api(path+'/services',{name:'Still blocked',serviceType:'CORE'},'POST',admin,409);
const rebind=await api(architecture+'?version=1',{});
await api(path+'/change-sets/'+rebind.id+'/operations',{connectionId:edge.id,
  rebind:{expectedTargetApiId:first.id,targetApiId:spare.id}});
await reviewAndApply(rebind.id);
const compensation=await api(path+'/change-sets/'+rebind.id+'/compensate',{});
const liveEdge=async ()=>(await api(path+'/topology?environment=DEV')).edges.find(item=>item.id===edge.id);
assert.equal((await liveEdge()).targetApiId,spare.id);
const inverse=await api(path+'/change-sets/'+compensation.id+'/preview?environment=DEV');
assert.equal(inverse.proposals[0].targetApiId,first.id);
await reviewAndApply(compensation.id);
assert.equal((await liveEdge()).targetApiId,first.id);
const stale=await api(path+'/change-sets/'+rebind.id+'/compensate',{},'POST',admin,409);
assert.match(stale.detail,/Changed reference/);
const mappingSpec=await api(path+'/specifications',{title:'Required reviewed mapping'});
const mappingSet=await api(path+'/specifications/'+mappingSpec.id+'/change-sets?version=1',{});
await api(path+'/change-sets/'+mappingSet.id+'/operations',{connectionId:edge.id,
  mapping:{mappingRules:{target_api:'pay v1',transformations:[]}}});
await reviewAndApply(mappingSet.id,mappingSpec.id);
assert.ok((await liveEdge()).mappingRules);
const undoMapping=await api(path+'/change-sets/'+mappingSet.id+'/compensate',{});
await reviewAndApply(undoMapping.id,mappingSpec.id);
assert.equal((await liveEdge()).mappingRules,null);
const additionSpec=await api(path+'/specifications',{title:'Add and compensate an API and its connection'});
const addition=await api(path+'/specifications/'+additionSpec.id+'/change-sets?version=1',{});
const additionRoute=path+'/change-sets/'+addition.id;
const plannedApi=randomUUID();
const plannedEdge=randomUUID();
await api(additionRoute+'/operations',{connectionId:plannedApi,
  version:{serviceId:target.id,apiId:first.id,request:{...contract,version:'temporary'}}});
await api(additionRoute+'/operations',{connectionId:plannedEdge,
  connection:{...configuration,targetApiId:plannedApi,sourceServiceId:extra.id,
    connectionSettings:{...configuration.connectionSettings,target_endpoint:'/temporary'}}});
const added=await reviewAndApply(addition.id,additionSpec.id);
const realApi=added.application_result.resolvedIds[plannedApi];
const realEdge=added.application_result.resolvedIds[plannedEdge];
const removalSpec=await api(path+'/specifications',{title:'Reject deleting a consumed API'});
const removal=await api(path+'/specifications/'+removalSpec.id+'/change-sets?version=1',{});
const inUse=await api(path+'/change-sets/'+removal.id+'/operations',
  {connectionId:realApi,deletion:'DELETE_API_VERSION'},'POST',admin,409);
assert.match(inUse.detail,new RegExp(realEdge+' in DEV'));
const rollback=await api(additionRoute+'/compensate',{});
const rollbackRoute=path+'/change-sets/'+rollback.id;
const proposedRemoval=await api(rollbackRoute+'/preview');
assert.deepEqual(new Set(proposedRemoval.proposals.map(p=>p.operation)),
  new Set(['DELETE_API_VERSION','DELETE_CONNECTION']));
assert.ok((await api(path+'/topology?environment=DEV')).edges.some(item=>item.id===realEdge));
assert.doesNotMatch(JSON.stringify(await api(rollbackRoute+'/ir?environment=DEV')),/\/temporary/);
const rolledBack=await reviewAndApply(rollback.id,additionSpec.id);
assert.equal(rolledBack.application_result.irVerified,true);
assert.ok(!(await api(path+'/topology?environment=DEV')).edges.some(item=>item.id===realEdge));
await api(apiPath+'/'+realApi,undefined,'GET',admin,404);
console.log('Verified RFC policy, initial revision, reviewed compensation of rebind/mapping/additions, dependencies and IR');
