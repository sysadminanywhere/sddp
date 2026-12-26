import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';

const origin=process.env.SDDP_TEST_ORIGIN;
const issuer=process.env.SDDP_TEST_IDP_ISSUER;
const receiptPath=process.env.SDDP_TEST_ARCHIVE_RECEIPT ?? '/qa/rfc-result.json';
async function token(subject,project,approval) {
  const params=new URLSearchParams({subject});
  if (project) params.set('project',project);
  if (approval) params.set('approval',approval);
  return (await (await fetch(issuer+'/fixture-token?'+params)).json()).token;
}
const admin=await token('archive-owner');
async function api(path,{body,access=admin,method=body ? 'POST' : 'GET',headers={},status}={}) {
  const response=await fetch(origin+'/api/v1'+path,{method,headers:{
    Authorization:'Bearer '+access,'Content-Type':'application/json',...headers
  },body:body ? JSON.stringify(body) : undefined});
  const text=await response.text();
  assert.ok(status===undefined ? response.ok : response.status===status,method+' '+path+' '+response.status+' '+text);
  return {body:text ? JSON.parse(text) : null,etag:response.headers.get('etag')};
}
async function project(name) {
  const {body}=await api('/projects',{body:{name}});
  const path='/projects/'+body.id;
  const source=(await api(path+'/services',{body:{name:'Orders',serviceType:'CORE'}})).body;
  const target=(await api(path+'/services',{body:{name:'Billing',serviceType:'CORE'}})).body;
  const contract=(await api(path+'/services/'+target.id+'/apis',{body:{
    name:'pay',version:'1',pattern:'REQUEST_RESPONSE',requestSchema:{type:'object',properties:{}}
  }})).body;
  const connection=(await api(path+'/connections',{body:{
    environment:'DEV',sourceServiceId:source.id,targetServiceId:target.id,targetApiId:contract.id,
    transportType:'REST',connectionSettings:{host:'billing',port:8080,target_endpoint:'/pay'},
    mappingRules:{target_api:'pay v1',transformations:[]}
  }})).body;
  const edge=(await api(path+'/topology?environment=DEV')).body.edges.find(edge=>edge.source===source.id);
  assert.ok(connection && edge);
  return {id:body.id,path,service:source.id,openapi:contract.id,architecture:edge.id,mapping:edge.id};
}

if (process.argv[2]==='restore') {
  const {source,review,importedPath,baseline,object}=JSON.parse(await readFile(receiptPath,'utf8'));
  const reopened=(await api(source.path+'/rfc-reviews/'+review)).body;
  assert.equal(reopened.status,'APPROVED');
  const state=(await api(source.path+'/rfc-reviews/'+review+'/delivery')).body;
  assert.equal(state.available,false);
  const mapped=(await api(importedPath+'/architecture-blocks/'+baseline+'?kind=service&object='+object)).body;
  assert.equal(mapped.name,'Orders');
  const editor=await fetch(origin+'/specifications.html');
  assert.ok(editor.ok);
  const html=await editor.text();
  for (const [,path] of html.matchAll(/(?:<script[^>]+src|<link[^>]+href)="([^"]+)"/g)) {
    const asset=new URL(path,origin);
    assert.equal(asset.origin,origin);
    assert.ok((await fetch(asset)).ok,asset.pathname);
  }
  console.log('Restored upgraded database reopened approved RFC, remapped service and local editor assets.');
  process.exit(0);
}

const source=await project('RFC archive source');
const destination=await project('RFC archive destination');
const spec=(await api(source.path+'/specifications',{body:{title:'Portable payment RFC'}})).body;
const sourceSpec=source.path+'/specifications/'+spec.id;
const sourceSet=(await api(sourceSpec+'/change-sets?version=1',{body:{}})).body.id;
const doc=structuredClone(spec.document);
const kinds=['service','openapi','architecture','mapping'];
for (const kind of kinds) doc.blocks.push({id:randomUUID(),markdown:'/'+kind+' '+sourceSet+' '+source[kind]+' REQ-001'});
await api(sourceSpec,{method:'PATCH',body:doc,headers:{'If-Match':(await api(sourceSpec)).etag}});
const next=(await api(sourceSpec+'/change-sets?version=2',{body:{}})).body.id;
const review=(await api(source.path+'/rfc-reviews',{body:{specification:spec.id,revision:2,changeSet:next,environment:'DEV'}})).body;
for (const [role,permission] of [['ANALYST','approve-analyst'],['TECH_LEAD','approve-tech-lead']]) {
  const access=await token(role,source.id,permission);
  await api(source.path+'/rfc-reviews/'+review.id+'/decisions',{access,body:{role,accepted:true,reason:'Isolated review'}});
}
const archive=(await api(sourceSpec+'/archive')).body;
const architectureIds=Object.fromEntries(kinds.map(kind=>[source[kind],destination[kind]]));
const route=destination.path+'/specifications/archive';
await api(route,{status:400,body:{...archive,architectureIds:{...architectureIds,[source.service]:source.service}}});
assert.deepEqual((await api(destination.path+'/specifications')).body,[]);
const receipt=(await api(route,{body:{...archive,architectureIds}})).body;
assert.equal(receipt.provenance.reviewHistory[0].status,'APPROVED');
assert.equal(receipt.specificationIds[spec.id],receipt.id);
const importedPath=destination.path+'/specifications/'+receipt.id;
const baseline=receipt.architectureBaselines['2'];
const imported=(await api(importedPath+'?version=2')).body;
for (const kind of kinds) {
  assert.ok(imported.document.blocks.some(block=>block.markdown==='/'+kind+' '+baseline+' '+destination[kind]+' REQ-001'));
  const block=(await api(importedPath+'/architecture-blocks/'+baseline+'?kind='+kind+'&object='+destination[kind])).body;
  assert.ok(block);
}
assert.deepEqual((await api(destination.path+'/rfc-reviews?specification='+receipt.id)).body,[]);
const reopened=(await api(source.path+'/rfc-reviews/'+review.id)).body;
assert.equal(reopened.status,'APPROVED');
const state=(await api(source.path+'/rfc-reviews/'+review.id+'/delivery')).body;
assert.equal(state.available,false);
await writeFile(receiptPath,JSON.stringify({source,sourceSpec,review:review.id,importedPath,baseline,object:destination.service}));
console.log('Imported and opened all four live architecture references. Rejected cross-project mapping atomically and reopened the source approval.');
