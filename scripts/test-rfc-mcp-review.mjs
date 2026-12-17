import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

const origin=new URL(process.env.SDDP_TEST_ORIGIN);
assert.ok(['127.0.0.1','localhost'].includes(origin.hostname));
const issuer=new URL('http://127.0.0.1:18745');
async function token(subject,project,approval) {
  const url=new URL('/fixture-token',issuer);
  url.searchParams.set('subject',subject);
  if (project) url.searchParams.set('project',project);
  if (approval) url.searchParams.set('approval',approval);
  return (await (await fetch(url)).json()).token;
}
const admin=await token('fixture-owner');
const request=(path,body,access=admin,method=body ? 'POST' : 'GET')=>fetch(new URL(path,origin),{
  method,headers:{Authorization:'Bearer '+access,'Content-Type':'application/json'},
  body:body ? JSON.stringify(body) : undefined
});
const data=async response=>{
  assert.ok(response.ok,await response.clone().text());
  return response.json();
};
const projects='/api/v1/projects';
const project=await data(await request(projects,{name:'review-fixture-'+randomUUID()}));
const base=projects+'/'+project.id;
try {
  const analyst=await token('fixture-analyst',project.id,'approve-analyst');
  const lead=await token('fixture-tech-lead',project.id,'approve-tech-lead');
  const same=await token('fixture-analyst',project.id,'approve-tech-lead');
  const outsider=await token('outside',randomUUID(),'approve-analyst');
  const spec=await data(await request(base+'/specifications',{title:'Spec for review'}));
  const set=await data(await request(base+'/specifications/'+spec.id+'/change-sets?version=1',{}));
  const review=await data(await request(base+'/rfc-reviews',{specification:spec.id,revision:1,changeSet:set.id,environment:'DEV'}));
  assert.equal(review.status,'IN_REVIEW');
  const mcp=access=>request(base+'/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',
    params:{name:'get_approved_rfc',arguments:{specification:spec.id}}},access);
  assert.equal((await data(await mcp(analyst))).result.isError,true);
  assert.equal((await mcp(outsider)).status,403);
  const route=base+'/rfc-reviews/'+review.id+'/decisions';
  const vote=role=>({role,accepted:true,reason:'Reviewed in test'});
  assert.equal((await request(route,vote('TECH_LEAD'),analyst)).status,403);
  assert.equal((await data(await request(route,vote('ANALYST'),analyst))).status,'IN_REVIEW');
  assert.equal((await request(route,vote('TECH_LEAD'),same)).status,409);
  assert.equal((await data(await request(route,vote('TECH_LEAD'),lead))).status,'APPROVED');
  const published=JSON.parse((await data(await mcp(analyst))).result.content[0].text);
  assert.equal(published.revision,1);
  assert.deepEqual(published.blocks,spec.document.blocks);
  const listed=await data(await request(base+'/mcp',{jsonrpc:'2.0',id:2,method:'tools/list'},analyst));
  assert.deepEqual(listed.result.tools.map(tool=>tool.name),['get_approved_rfc']);
  const updated=structuredClone(spec.document);
  updated.blocks[0].markdown='New draft after approval';
  const current=await request(base+'/specifications/'+spec.id);
  const saved=await fetch(new URL(base+'/specifications/'+spec.id,origin),{
    method:'PATCH',headers:{Authorization:'Bearer '+admin,'Content-Type':'application/json','If-Match':current.headers.get('etag')},
    body:JSON.stringify(updated)
  });
  assert.equal(saved.status,200);
  const next=await data(await request(base+'/specifications/'+spec.id+'/change-sets?version=2',{}));
  const nextReview=await data(await request(base+'/rfc-reviews',{specification:spec.id,revision:2,changeSet:next.id,environment:'DEV'}));
  await data(await request(base+'/rfc-reviews/'+nextReview.id+'/decisions',vote('ANALYST'),analyst));
  await data(await request(base+'/rfc-reviews/'+nextReview.id+'/decisions',vote('TECH_LEAD'),lead));
  await data(await request(base+'/services',{name:'Concurrent architecture edit',serviceType:'CORE'}));
  assert.equal((await request(base+'/rfc-reviews/'+nextReview.id+'/apply',{})).status,409);
  assert.equal(JSON.parse((await data(await mcp(analyst))).result.content[0].text).revision,2);
  const source=await data(await request(base+'/services',{name:'Orders',serviceType:'CORE'}));
  const target=await data(await request(base+'/services',{name:'Billing',serviceType:'CORE'}));
  const api=await data(await request(base+'/services/'+target.id+'/apis',{
    name:'pay',version:'1',pattern:'REQUEST_RESPONSE',requestSchema:{type:'object',properties:{}}
  }));
  const protectedSet=await data(await request(base+'/specifications/'+spec.id+'/change-sets?version=2',{}));
  const proposal={connectionId:randomUUID(),connection:{environment:'PROD',sourceServiceId:source.id,
    targetServiceId:target.id,targetApiId:api.id,transportType:'REST',
    connectionSettings:{host:'billing',port:8080,target_endpoint:'/pay'}}};
  await data(await request(base+'/change-sets/'+protectedSet.id+'/operations',proposal));
  const prodReview=await data(await request(base+'/rfc-reviews',{
    specification:spec.id,revision:2,changeSet:protectedSet.id,environment:'PROD'
  }));
  await data(await request(base+'/rfc-reviews/'+prodReview.id+'/decisions',vote('ANALYST'),analyst));
  await data(await request(base+'/rfc-reviews/'+prodReview.id+'/decisions',vote('TECH_LEAD'),lead));
  assert.equal((await request(base+'/change-sets/'+protectedSet.id+'/operations',proposal)).status,409);
  const apply=base+'/rfc-reviews/'+prodReview.id+'/apply';
  assert.equal((await request(apply,{})).status,409);
  assert.deepEqual((await data(await request(base+'/topology?environment=PROD'))).edges,[]);
  const confirmed=await data(await fetch(new URL(apply,origin),{method:'POST',
    headers:{Authorization:'Bearer '+admin,'X-SDDP-Confirm-Protected':'true','Content-Type':'application/json'},body:'{}'}));
  assert.equal(confirmed.application_result.irVerified,true);
  assert.equal((await data(await request(base+'/topology?environment=PROD'))).edges.length,1);
  console.log('RFC candidate review, distinct authenticated reviewers and approved-only MCP passed');
} finally {
  assert.equal((await request(base,undefined,admin,'DELETE')).status,204);
}
