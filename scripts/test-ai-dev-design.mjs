import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const origin=new URL(process.env.SDDP_TEST_ORIGIN);
const issuer=new URL(process.env.SDDP_TEST_IDP_ISSUER ?? 'http://127.0.0.1:18745');
assert.ok([origin,issuer].every(url=>['127.0.0.1','localhost'].includes(url.hostname)));
const proposal={
  sourceService:'Orders',targetService:'Billing',apiName:'charge',apiVersion:'1',
  requestSchema:{type:'object',properties:{amount:{type:'integer'}}},
  responseSchema:{type:'object'},host:'billing',port:8080,path:'/charge',assumptions:'Billing listens on port 8080.',
};
const prompt='Orders must submit charges to Billing';
let calls=0;
let matchedProposal;
let lastContext;
let explainSources=false;
const questions=['Which service initiates the charge?','Which fields must the request include?'];
const fixture=createServer(async (req,res)=>{
  let raw='';
  for await (const chunk of req) raw+=chunk;
  const context=JSON.parse(raw).messages[1].content;
  lastContext=context;
  if (matchedProposal) {
    assert.ok(context.startsWith(prompt+'\n'));
    for (const id of [matchedProposal.sourceServiceId,matchedProposal.targetServiceId,
        matchedProposal.targetApiId,matchedProposal.connectionId]) assert.ok(context.includes(id));
  } else assert.equal(context,prompt);
  let answer=matchedProposal ?? proposal;
  if (explainSources) answer=context.includes('Requester clarification:')
    ? {...answer,evidence:{
      source:{sourceIds:['S1','S3','S4','invented'],assumptions:['Orders initiates each charge.']},
      target:{sourceIds:['architecture','S5'],assumptions:[]},
      api:{sourceIds:['S2'],assumptions:['Reference is optional.']},
      connection:{sourceIds:['prompt','S6'],assumptions:['REST endpoint belongs to DEV.']},
    }}
    : {questions};
  const content=++calls===1 ? 'unusable' : JSON.stringify(answer);
  res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({choices:[{message:{content}}]}));
});
await new Promise((ok,fail)=>fixture.once('error',fail).listen(Number(process.env.SDDP_TEST_AI_PORT ?? 18752),'127.0.0.1',ok));

try {
  async function token(subject,project,permission,read=true) {
    const query=new URLSearchParams({subject});
    if (project) { query.set('project',project); query.set('approval',permission); }
    if (!read) query.set('read','false');
    return (await (await fetch(new URL('/fixture-token?'+query,issuer))).json()).token;
  }
  const admin=await token('design-admin');
  async function api(route,body,access=admin,expected=200,headers={},method=body===undefined?'GET':'POST') {
    const response=await fetch(new URL('/api/v1/projects'+route,origin),{
      method,
      headers:{Authorization:'Bearer '+access,'Content-Type':'application/json',...headers},
      body:body===undefined?undefined:JSON.stringify(body),
    });
    const text=await response.text();
    assert.equal(response.status,expected,route+' '+text);
    return text ? JSON.parse(text) : undefined;
  }
  const project=(await api('',{name:'AI DEV design '+randomUUID()},admin,201)).id;
  const base='/'+project;
  const rfc=await api(base+'/specifications',{title:'Charges in DEV'});
  const set=await api(base+'/specifications/'+rfc.id+'/change-sets?version=1',{});
  const route=base+'/change-sets/'+set.id;
  const designer=await token('integration-designer',project,'design');
  const reader=await token('integration-reader',project,'unused');
  const promptRequest={revision:1,prompt,allowRemote:false};
  await api(route+'/design-preview',promptRequest,reader,403);
  await api(route+'/design-preview',{...promptRequest,revision:2},designer,409);
  assert.equal(calls,0);
  await api(route+'/design-preview',promptRequest,designer,502);
  const preview=await api(route+'/design-preview',promptRequest,designer);
  assert.deepEqual(preview,proposal);
  assert.deepEqual((await api(route+'/preview')).proposals,[]);
  assert.deepEqual(await api(base+'/services'),[]);
  await api(route+'/design',{revision:1,design:{...preview,targetService:'Orders'}},designer,409);
  await api(route+'/design',{revision:1,design:{...preview,requestSchema:{type:'bogus'}}},designer,400);
  assert.deepEqual((await api(route+'/preview')).proposals,[]);
  const edited={...preview,targetService:'Payments',host:'payments:8080',path:'/capture'};
  await api(route+'/design',{revision:1,design:edited},reader,403);
  let health;
  if (process.env.SDDP_TEST_BROWSER==='1') {
    const {chromium}=createRequire(import.meta.url)('playwright');
    const browser=await chromium.launch({channel:process.env.SDDP_BROWSER_CHANNEL});
    try {
      const page=await browser.newPage({baseURL:origin.origin});
      page.setDefaultTimeout(12_000);
      await page.goto('/oauth2/authorization/sddp');
      await page.goto('/specifications.html?'+new URLSearchParams({projectId:project,specification:rfc.id}));
      await page.locator('#architecture').click();
      await page.locator('#compare').click();
      await page.getByText('Design a DEV integration with AI',{exact:true}).click();
      await page.getByLabel('Describe the two services and their interaction').fill(prompt);
      await page.getByRole('button',{name:'Generate design preview'}).click();
      await page.getByLabel('Target service',{exact:true}).fill(edited.targetService);
      await page.getByLabel('Host',{exact:true}).fill(edited.host);
      await page.getByLabel('Path',{exact:true}).fill(edited.path);
      await page.locator('[data-design-matches]').getByText('Addition · Target service · Payments',{exact:true}).waitFor();
      await page.getByRole('button',{name:'Add design to Change Set'}).click();
      await page.locator('[data-change-summary]').filter({hasText:'Payments'}).waitFor();
      [health]=await api(route+'/health/runs');
    } finally {
      await browser.close();
    }
  } else {
    health=await api(route+'/design',{revision:1,design:edited},designer);
  }
  assert.ok(health.findings.some(row=>row.finding.code==='PROJECTED_IR' && row.finding.status==='PASSED'));
  await api(route+'/design',{revision:1,design:edited},designer,409);
  const [operation]=(await api(route+'/preview')).proposals;
  assert.equal(operation.operation,'ADD_DEV_INTEGRATION');
  assert.deepEqual(operation.design,edited);
  assert.deepEqual(await api(base+'/services'),[]);
  const review=await api(base+'/rfc-reviews',{specification:rfc.id,revision:1,changeSet:set.id,environment:'DEV'},admin,201);
  const reviewRoute=base+'/rfc-reviews/'+review.id;
  await api(reviewRoute+'/apply',{},designer,409);
  for (const [role,permission] of [['ANALYST','approve-analyst'],['TECH_LEAD','approve-tech-lead']])
    await api(reviewRoute+'/decisions',{role,accepted:true,reason:'Reviewed'},await token(role,project,permission));
  await api(reviewRoute+'/apply',{},designer);
  const services=await api(base+'/services');
  assert.deepEqual(services.map(service=>service.name).sort(),['Orders','Payments']);
  const apis=await api(base+'/apis');
  assert.equal(apis.length,1);
  assert.equal(apis[0].name,'charge');
  const dev=await api(base+'/topology?environment=DEV');
  assert.equal(dev.edges.length,1);
  assert.equal(dev.edges[0].connectionSettings.target_endpoint,'/capture');
  assert.equal(dev.edges[0].connectionSettings.host,'payments');
  assert.deepEqual((await api(base+'/topology?environment=PROD')).edges,[]);
  await api(reviewRoute+'/apply',{},designer);
  assert.equal((await api(base+'/services')).length,2);
  const [edge]=dev.edges;
  const prod=await api(base+'/connections',{environment:'PROD',sourceServiceId:edge.source,
    targetServiceId:edge.target,targetApiId:edge.targetApiId,transportType:'REST',connectionSettings:edge.connectionSettings},
    admin,201,{'X-SDDP-Confirm-Protected':'true'});
  const updatedRfc=await api(base+'/specifications',{title:'Adjust DEV charge endpoint'});
  const updatedSet=await api(base+'/specifications/'+updatedRfc.id+'/change-sets?version=1',{});
  const updateRoute=base+'/change-sets/'+updatedSet.id;
  const match=(design,access=designer,expected=200)=>api(updateRoute+'/design-match',{revision:1,design},access,expected);
  const matched={...edited,sourceServiceId:edge.source,targetServiceId:edge.target,
    targetApiId:edge.targetApiId,connectionId:edge.id,host:'payments',path:'/capture-v2'};
  matchedProposal=matched;
  assert.deepEqual(await api(updateRoute+'/design-preview',promptRequest,designer),matched);
  assert.deepEqual((await match(matched)).map(item=>item.kind),['REUSE','REUSE','REUSE','UPDATE']);
  const [, , , change]=await match(matched);
  assert.equal(change.before.target_endpoint,'/capture');
  assert.equal(change.after.target_endpoint,'/capture-v2');
  assert.deepEqual((await match({...matched,sourceService:'Invoicing',sourceServiceId:null,connectionId:null}))
    .map(item=>item.kind),['ADD','REUSE','REUSE','ADD']);
  assert.equal((await match({...matched,sourceServiceId:null}))[0].reason,'CHOOSE_ID');
  assert.equal((await match({...matched,sourceServiceId:randomUUID()}))[0].reason,'UNKNOWN_ID');
  assert.equal((await match({...matched,targetApiId:null}))[2].reason,'CHOOSE_ID');
  assert.equal((await match({...matched,requestSchema:{type:'string'}}))[2].reason,'API_CHANGE');
  assert.equal((await match({...matched,connectionId:prod.id}))[3].reason,'CONNECTION_SCOPE');
  assert.equal((await match({...matched,connectionId:null,path:'/capture'}))[3].reason,'CHOOSE_ID');
  await match(matched,reader,403);
  await api(updateRoute+'/design',{revision:1,design:{...matched,connectionId:prod.id}},designer,409);
  await api(updateRoute+'/design',{revision:1,design:{...matched,path:'/capture'}},designer,409);
  assert.deepEqual((await api(updateRoute+'/preview')).proposals,[]);
  if (process.env.SDDP_TEST_BROWSER==='1') {
    const {chromium}=createRequire(import.meta.url)('playwright');
    const browser=await chromium.launch({channel:process.env.SDDP_BROWSER_CHANNEL});
    try {
      const page=await browser.newPage({baseURL:origin.origin});
      page.setDefaultTimeout(12_000);
      await page.goto('/oauth2/authorization/sddp');
      await page.goto('/specifications.html?'+new URLSearchParams({projectId:project,specification:updatedRfc.id}));
      await page.locator('#architecture').click();
      await page.locator('#compare').click();
      await page.getByText('Design a DEV integration with AI',{exact:true}).click();
      await page.getByLabel('Describe the two services and their interaction').fill(prompt);
      await page.getByRole('button',{name:'Generate design preview'}).click();
      const results=page.locator('[data-design-matches]');
      await results.getByText('Change · DEV connection',{exact:false}).waitFor();
      await results.getByText('target_endpoint · /capture → /capture-v2',{exact:true}).waitFor();
      await page.getByLabel('Source service UUID',{exact:true}).fill('');
      await results.getByText('Conflict · Source service',{exact:false}).waitFor();
      const stage=page.getByRole('button',{name:'Add design to Change Set'});
      assert.equal(await stage.isDisabled(),true);
      await results.getByRole('button',{name:'Use existing source service'}).click();
      await results.getByText('Reuse · Source service',{exact:false}).waitFor();
      await stage.click();
      await page.locator('[data-change-summary]').getByText('Change · DEV connection',{exact:false}).waitFor();
    } finally {
      await browser.close();
    }
  } else {
    await api(updateRoute+'/design',{revision:1,design:matched},designer);
  }
  const [stored]=(await api(updateRoute+'/preview')).proposals;
  assert.equal(stored.id,edge.id);
  assert.equal(stored.matches.at(-1).kind,'UPDATE');
  assert.equal((await api(base+'/topology?environment=DEV')).edges[0].connectionSettings.target_endpoint,'/capture');
  const updateReview=await api(base+'/rfc-reviews',{specification:updatedRfc.id,revision:1,
    changeSet:updatedSet.id,environment:'DEV'},admin,201);
  for (const [role,permission] of [['ANALYST','approve-analyst'],['TECH_LEAD','approve-tech-lead']])
    await api(base+'/rfc-reviews/'+updateReview.id+'/decisions',{role,accepted:true,reason:'Reviewed'},
      await token(role,project,permission));
  await api(base+'/rfc-reviews/'+updateReview.id+'/apply',{},designer);
  const [appliedEdge]=(await api(base+'/topology?environment=DEV')).edges;
  assert.equal(appliedEdge.id,edge.id);
  assert.equal(appliedEdge.connectionSettings.target_endpoint,'/capture-v2');
  assert.deepEqual((await api(base+'/topology?environment=PROD')).edges,[prod]);
  assert.equal((await api(base+'/services')).length,2);
  assert.equal((await api(base+'/apis')).length,1);
  const ambiguousRfc=await api(base+'/specifications',{title:'Select an existing DEV connection'});
  const ambiguousSet=await api(base+'/specifications/'+ambiguousRfc.id+'/change-sets?version=1',{});
  const ambiguousMatch=(set,expected=200)=>api(base+'/change-sets/'+set+'/design-match',
    {revision:1,design:{...matched,connectionId:null}},designer,expected);
  await api(base+'/connections',{environment:'DEV',sourceServiceId:edge.source,targetServiceId:edge.target,
    targetApiId:edge.targetApiId,transportType:'REST',connectionSettings:appliedEdge.connectionSettings},admin,201);
  await ambiguousMatch(ambiguousSet.id,409);
  const freshSet=await api(base+'/specifications/'+ambiguousRfc.id+'/change-sets?version=1',{});
  assert.equal((await ambiguousMatch(freshSet.id)).at(-1).reason,'AMBIGUOUS_CONNECTION');

  const partialRfc=await api(base+'/specifications',{title:'Accept only the new target and its API'});
  const partialSet=await api(base+'/specifications/'+partialRfc.id+'/change-sets?version=1',{});
  const partialRoute=base+'/change-sets/'+partialSet.id;
  const partialDesign={...matched,sourceService:'Discarded source',sourceServiceId:null,targetService:'Ledger',
    targetServiceId:null,targetApiId:null,connectionId:null};
  const partial={revision:1,design:partialDesign,accepted:['TARGET','API']};
  assert.deepEqual((await api(partialRoute+'/design-match',partial,designer)).map(item=>item.kind),
    ['REJECTED','ADD','ADD','REJECTED']);
  const missingTarget={...partial,accepted:['API']};
  const missingSource={...partial,accepted:['TARGET','API','CONNECTION']};
  assert.equal((await api(partialRoute+'/design-match',missingTarget,designer))[2].reason,'REQUIRES_TARGET');
  assert.equal((await api(partialRoute+'/design-match',missingSource,designer))[3].reason,'REQUIRES_CONNECTION_INPUTS');
  for (const invalid of [missingTarget,missingSource,{...partial,accepted:[]}])
    await api(partialRoute+'/design',invalid,designer,409);
  assert.deepEqual((await api(partialRoute+'/preview')).proposals,[]);

  if (process.env.SDDP_TEST_BROWSER==='1') {
    const {chromium}=createRequire(import.meta.url)('playwright');
    const browser=await chromium.launch({channel:process.env.SDDP_BROWSER_CHANNEL});
    try {
      const page=await browser.newPage({baseURL:origin.origin});
      page.setDefaultTimeout(12_000);
      await page.goto('/oauth2/authorization/sddp');
      await page.goto('/specifications.html?'+new URLSearchParams({projectId:project,specification:partialRfc.id}));
      await page.locator('#architecture').click();
      await page.locator('#compare').click();
      await page.getByText('Design a DEV integration with AI',{exact:true}).click();
      await page.getByLabel('Describe the two services and their interaction').fill(prompt);
      await page.getByRole('button',{name:'Generate design preview'}).click();
      const results=page.locator('[data-design-matches]');
      const stage=page.getByRole('button',{name:'Add design to Change Set'});
      const source=page.getByRole('checkbox',{name:'Accept source service'});
      const connection=page.getByRole('checkbox',{name:'Accept DEV connection'});
      await source.uncheck();
      await results.getByText('Accept both services and the target API to include this connection.',{exact:false}).waitFor();
      assert.equal(await stage.isDisabled(),true);
      await source.check();
      await results.getByText('Reuse · Source service',{exact:false}).waitFor();
      await source.uncheck();
      await connection.uncheck();
      await page.getByLabel('Target service',{exact:true}).fill('Ledger');
      await page.getByLabel('Target service UUID',{exact:true}).fill('');
      await page.getByLabel('Target API UUID',{exact:true}).fill('');
      await results.getByText('Addition · Target service · Ledger',{exact:true}).waitFor();
      await results.getByText('Rejected · DEV connection',{exact:false}).waitFor();
      await stage.click();
      await page.locator('[data-change-summary]').getByText('Rejected · DEV connection',{exact:false}).waitFor();
    } finally {
      await browser.close();
    }
  } else {
    await api(partialRoute+'/design',partial,designer);
  }
  const [picked]=(await api(partialRoute+'/preview')).proposals;
  assert.equal(picked.hasConnection,false);
  assert.equal(picked.source,undefined);
  assert.deepEqual(picked.matches.map(item=>item.kind),['REJECTED','ADD','ADD','REJECTED']);
  const projected=await api(partialRoute+'/ir?environment=DEV');
  const ledger=projected.services.find(service=>service.service_name==='Ledger');
  assert.deepEqual(ledger.outbound_connections,[]);
  assert.ok(!(await api(base+'/services')).some(service=>service.name==='Ledger'));
  const priorDev=(await api(base+'/topology?environment=DEV')).edges;
  const priorApis=await api(base+'/apis');
  await api(base+'/services',{name:'Independent catalog change',serviceType:'CORE'},admin,201);
  const rebased=await api(partialRoute+'/rebase',{},designer);
  const [rebasedProposal]=(await api(base+'/change-sets/'+rebased.id+'/preview')).proposals;
  assert.deepEqual(rebasedProposal.matches,picked.matches);
  const partialReview=await api(base+'/rfc-reviews',{specification:partialRfc.id,revision:1,
    changeSet:rebased.id,environment:'DEV'},admin,201);
  for (const [role,permission] of [['ANALYST','approve-analyst'],['TECH_LEAD','approve-tech-lead']])
    await api(base+'/rfc-reviews/'+partialReview.id+'/decisions',{role,accepted:true,reason:'Reviewed'},
      await token(role,project,permission));
  await api(base+'/rfc-reviews/'+partialReview.id+'/apply',{},designer);
  const afterServices=await api(base+'/services');
  assert.deepEqual(afterServices.map(service=>service.name).sort(),['Independent catalog change','Ledger','Orders','Payments']);
  const afterApis=await api(base+'/apis');
  assert.equal(afterApis.length,priorApis.length+1);
  assert.ok(afterApis.some(api=>api.serviceId===afterServices.find(service=>service.name==='Ledger').id));
  assert.deepEqual((await api(base+'/topology?environment=DEV')).edges,priorDev);
  assert.deepEqual((await api(base+'/topology?environment=PROD')).edges,[prod]);

  const devEnvironment=(await api(base+'/environments')).find(environment=>environment.code==='DEV');
  await api(base+'/connections/'+edge.id+'/mapping',{mappingRules:{target_api:'charge v1',
    transformations:[{type:'HARDCODED_VALUE',to:'$.amount',value:100}]}},admin,200,{},'PUT');
  await api(base+'/environments/'+devEnvironment.id,{name:devEnvironment.name,isProtected:true},admin,200,{},'PUT');
  const existingContracts=await api(base+'/apis');
  const evolutionRfc=await api(base+'/specifications',{title:'Add compatible API version and rebind DEV'});
  const evolutionSet=await api(base+'/specifications/'+evolutionRfc.id+'/change-sets?version=1',{});
  const evolutionRoute=base+'/change-sets/'+evolutionSet.id;
  const version={...matched,apiVersion:'2',requestSchema:{type:'object',
    properties:{...matched.requestSchema.properties,reference:{type:'string'}}}};
  matchedProposal=version;
  const checkVersion=design=>api(evolutionRoute+'/design-match',{revision:1,design},designer);
  const required={...version,requestSchema:{...version.requestSchema,required:['reference']}};
  assert.equal((await checkVersion(required))[2].reason,'API_INCOMPATIBLE');
  await api(evolutionRoute+'/design',{revision:1,design:required},designer,409);
  const missingMappingField={...version,requestSchema:{type:'object',properties:{reference:{type:'string'}}}};
  assert.equal((await checkVersion(missingMappingField))[3].reason,'REBIND_INCOMPATIBLE');
  await api(evolutionRoute+'/design',{revision:1,design:missingMappingField},designer,409);
  const comparison=await checkVersion(version);
  assert.deepEqual(comparison.map(item=>item.kind),['REUSE','REUSE','UPDATE','UPDATE']);
  assert.equal(comparison[2].before.apiVersion,'1');
  assert.equal(comparison[2].after.apiVersion,'2');
  assert.equal(comparison[3].before.targetApi,'charge v1');
  assert.equal(comparison[3].after.targetApi,'charge v2');
  if (process.env.SDDP_TEST_BROWSER==='1') {
    const {chromium}=createRequire(import.meta.url)('playwright');
    const browser=await chromium.launch({channel:process.env.SDDP_BROWSER_CHANNEL});
    try {
      const page=await browser.newPage({baseURL:origin.origin});
      page.setDefaultTimeout(12_000);
      await page.goto('/oauth2/authorization/sddp');
      await page.goto('/specifications.html?'+new URLSearchParams({projectId:project,specification:evolutionRfc.id}));
      await page.locator('#architecture').click();
      await page.locator('#compare').click();
      await page.getByText('Design a DEV integration with AI',{exact:true}).click();
      await page.getByLabel('Describe the two services and their interaction').fill(prompt);
      await page.getByRole('button',{name:'Generate design preview'}).click();
      const results=page.locator('[data-design-matches]');
      await results.getByText('Target API · charge v1 → charge v2',{exact:true}).waitFor();
      await results.getByText('API version and schema changes',{exact:true}).click();
      await results.getByText('v1 → v2',{exact:true}).waitFor();
      await page.getByRole('button',{name:'Add design to Change Set'}).click();
      await page.locator('[data-change-summary]').getByText('Target API · charge v1 → charge v2',{exact:true}).waitFor();
    } finally {
      await browser.close();
    }
  } else {
    await api(evolutionRoute+'/design',{revision:1,design:version},designer);
  }
  const [versionOperation]=(await api(evolutionRoute+'/preview')).proposals;
  assert.equal(versionOperation.id,edge.id);
  assert.equal(versionOperation.versionDraft.version,'2');
  assert.equal(versionOperation.mappingRules.target_api,'charge v2');
  const duplicateVersion={connectionId:randomUUID(),version:{serviceId:edge.target,apiId:edge.targetApiId,
    request:{version:'2',pattern:'REQUEST_RESPONSE',requestSchema:version.requestSchema,responseSchema:version.responseSchema}}};
  await api(evolutionRoute+'/operations',duplicateVersion,designer,409);
  const evolutionReview=await api(base+'/rfc-reviews',{specification:evolutionRfc.id,revision:1,
    changeSet:evolutionSet.id,environment:'DEV'},admin,201);
  for (const [role,permission] of [['ANALYST','approve-analyst'],['TECH_LEAD','approve-tech-lead']])
    await api(base+'/rfc-reviews/'+evolutionReview.id+'/decisions',{role,accepted:true,reason:'Reviewed'},
      await token(role,project,permission));
  const applyVersion=base+'/rfc-reviews/'+evolutionReview.id+'/apply';
  const refused=await api(applyVersion,{},designer,409);
  assert.match(refused.detail,/X-SDDP-Confirm-Protected/);
  assert.deepEqual(await api(base+'/apis'),existingContracts);
  assert.equal((await api(base+'/topology?environment=DEV')).edges.find(item=>item.id===edge.id).targetApiId,edge.targetApiId);
  await api(applyVersion,{},designer,200,{'X-SDDP-Confirm-Protected':'true'});
  const versioned=await api(base+'/apis');
  const createdVersion=versioned.find(item=>item.serviceId===edge.target && item.version==='2');
  assert.deepEqual(versioned.filter(item=>item.id!==createdVersion.id),existingContracts);
  const rebound=(await api(base+'/topology?environment=DEV')).edges.find(item=>item.id===edge.id);
  assert.equal(rebound.targetApiId,createdVersion.id);
  assert.deepEqual(rebound.mappingRules,{target_api:'charge v2',
    transformations:[{type:'HARDCODED_VALUE',to:'$.amount',value:100}]});
  assert.deepEqual((await api(base+'/topology?environment=PROD')).edges,[prod]);

  const reuseRfc=await api(base+'/specifications',{title:'Rebind DEV to an existing version'});
  const reuseSet=await api(base+'/specifications/'+reuseRfc.id+'/change-sets?version=1',{});
  const reuseRoute=base+'/change-sets/'+reuseSet.id;
  const reuse={revision:1,design:matched};
  assert.deepEqual((await api(reuseRoute+'/design-match',reuse,designer)).map(item=>item.kind),
    ['REUSE','REUSE','REUSE','UPDATE']);
  await api(reuseRoute+'/design',reuse,designer);
  const [reuseOperation]=(await api(reuseRoute+'/preview')).proposals;
  assert.equal(reuseOperation.versionDraft,undefined);
  assert.equal(reuseOperation.targetApiId,edge.targetApiId);
  const reuseReview=await api(base+'/rfc-reviews',{specification:reuseRfc.id,revision:1,
    changeSet:reuseSet.id,environment:'DEV'},admin,201);
  for (const [role,permission] of [['ANALYST','approve-analyst'],['TECH_LEAD','approve-tech-lead']])
    await api(base+'/rfc-reviews/'+reuseReview.id+'/decisions',{role,accepted:true,reason:'Reviewed'},
      await token(role,project,permission));
  await api(base+'/rfc-reviews/'+reuseReview.id+'/apply',{},designer,200,{'X-SDDP-Confirm-Protected':'true'});
  const revertedBinding=(await api(base+'/topology?environment=DEV')).edges.find(item=>item.id===edge.id);
  assert.equal(revertedBinding.targetApiId,edge.targetApiId);
  assert.equal(revertedBinding.mappingRules.target_api,'charge v1');
  assert.deepEqual(await api(base+'/apis'),versioned);
  assert.deepEqual((await api(base+'/topology?environment=PROD')).edges,[prod]);
  const designRfc=await api(base+'/specifications',{title:'Design using saved sources'});
  const designSet=await api(base+'/specifications/'+designRfc.id+'/change-sets?version=1',{});
  const sourceRoute=base+'/change-sets/'+designSet.id+'/design-preview';
  const sourceRfc=await api(base+'/specifications',{title:'Selected source '+randomUUID()});
  await api(base+'/knowledge/payment-standard',{kind:'STANDARD',title:'Payment standard',
    content:'Payments use integer minor currency units.'},admin,204,{},'PUT');
  await api(base+'/knowledge/billing-term',{kind:'GLOSSARY',title:'Billing glossary',
    content:'A charge is a request to debit an invoice.'},admin,204,{},'PUT');
  const graphSources=[{kind:'SERVICE',id:edge.source},{kind:'CONNECTION',id:edge.id}];
  const selected={...promptRequest,rfcs:[{id:sourceRfc.id,revision:1}],apiContracts:[createdVersion.id],
    knowledgeEntries:['payment-standard','billing-term'],graphSources};
  const foreignProject=await api('',{name:'Foreign sources '+randomUUID()},admin,201);
  const foreignBase='/'+foreignProject.id;
  await api(foreignBase+'/knowledge/foreign-standard',{kind:'STANDARD',title:'Foreign standard',content:'Foreign content.'},
    admin,204,{},'PUT');
  const foreignRfc=await api(foreignBase+'/specifications',{title:'Foreign RFC'});
  const foreignService=await api(foreignBase+'/services',{name:'Foreign service',serviceType:'CORE'},admin,201);
  const foreignApi=await api(foreignBase+'/services/'+foreignService.id+'/apis',{
    name:'Foreign API',version:'1',pattern:'REQUEST_RESPONSE',requestSchema:{type:'object'},
  },admin,201);
  const beforeSourceCalls=calls;
  const designOnly=await token('design-without-read',project,'design',false);
  await api(base+'/knowledge',undefined,designOnly,403);
  await api(sourceRoute,{...promptRequest,knowledgeEntries:['payment-standard']},designOnly,403);
  await api(sourceRoute,{...promptRequest,graphSources},designOnly,403);
  await api(sourceRoute,selected,reader,403);
  await api(sourceRoute,{...selected,rfcs:[{id:foreignRfc.id,revision:1}]},admin,404);
  await api(sourceRoute,{...selected,apiContracts:[foreignApi.id]},admin,404);
  await api(sourceRoute,{...selected,rfcs:[{id:sourceRfc.id,revision:99}]},designer,404);
  await api(sourceRoute,{...selected,apiContracts:Array(4).fill(createdVersion.id)},designer,400);
  await api(sourceRoute,{...selected,knowledgeEntries:['foreign-standard']},admin,404);
  await api(sourceRoute,{...selected,knowledgeEntries:['../payment-standard']},designer,400);
  await api(sourceRoute,{...selected,graphSources:[{kind:'SERVICE',id:foreignService.id}]},admin,404);
  await api(sourceRoute,{...selected,graphSources:[{kind:'CONNECTION',id:prod.id}]},designer,404);
  assert.equal(calls,beforeSourceCalls);
  assert.deepEqual(await api(base+'/knowledge?q=payment',undefined,designer),
    [{slug:'payment-standard',kind:'STANDARD',title:'Payment standard'}]);
  const updatedSource=structuredClone(sourceRfc.document);
  updatedSource.blocks[0].markdown='## New revision of the source';
  await api(base+'/specifications/'+sourceRfc.id,updatedSource,admin,200,{'If-Match':'"'+sourceRfc.id+'-1"'},'PATCH');
  await api(sourceRoute,selected,designer);
  assert.ok(lastContext.includes('RFC '+sourceRfc.id+' revision 1\n'+sourceRfc.title));
  assert.ok(lastContext.includes('## Business goal'));
  assert.ok(!lastContext.includes('New revision of the source'));
  assert.ok(lastContext.includes('API contract '+createdVersion.id));
  assert.match(lastContext,/"reference"\s*:/);
  assert.ok(!lastContext.includes('API contract '+edge.targetApiId));
  assert.ok(lastContext.includes('Payments use integer minor currency units.'));
  assert.ok(lastContext.includes('A charge is a request to debit an invoice.'));
  assert.ok(lastContext.includes('Service '+edge.source));
  assert.ok(lastContext.includes('Connection '+edge.id));
  assert.ok(!lastContext.includes('connection_settings'));
  explainSources=true;
  assert.deepEqual(await api(sourceRoute,selected,designer),{questions});
  const clarification='Orders initiates the charge. The request requires an amount.';
  const explained=await api(sourceRoute,{...selected,clarification},designer);
  assert.deepEqual(explained.evidence.source.sources.map(source=>[source.kind,source.id]),
    [['RFC',sourceRfc.id],['STANDARD','payment-standard'],['GLOSSARY','billing-term']]);
  assert.equal(explained.evidence.target.sources[1].id,edge.source);
  assert.equal(explained.evidence.connection.sources[1].id,edge.id);
  assert.deepEqual(explained.evidence.source.assumptions,['Orders initiates each charge.']);
  assert.equal(explained.evidence.api.sources[0].id,createdVersion.id);
  assert.ok(lastContext.includes(clarification));
  if (process.env.SDDP_TEST_BROWSER==='1') {
    const {chromium}=createRequire(import.meta.url)('playwright');
    const browser=await chromium.launch({channel:process.env.SDDP_BROWSER_CHANNEL});
    try {
      const page=await browser.newPage({baseURL:origin.origin});
      page.setDefaultTimeout(12_000);
      await page.goto('/oauth2/authorization/sddp');
      await page.goto('/specifications.html?'+new URLSearchParams({projectId:project,specification:designRfc.id}));
      await page.locator('#architecture').click();
      await page.locator('#compare').click();
      await page.getByText('Design a DEV integration with AI',{exact:true}).click();
      await page.getByText('Select project sources',{exact:true}).click();
      const rfcOptions=page.getByLabel('RFC sources',{exact:true});
      await rfcOptions.selectOption({label:sourceRfc.title+' · v2'});
      assert.equal(await rfcOptions.locator('option').filter({hasText:'Foreign RFC'}).count(),0);
      const contractOptions=page.getByLabel('API contract sources',{exact:true});
      await contractOptions.locator('option[value="'+createdVersion.id+'"]').waitFor({state:'attached'});
      assert.equal(await contractOptions.locator('option').filter({hasText:'Foreign API'}).count(),0);
      await contractOptions.selectOption(createdVersion.id);
      const knowledgeOptions=page.getByLabel('Glossary and standards sources',{exact:true});
      await knowledgeOptions.selectOption(['payment-standard','billing-term']);
      assert.equal(await knowledgeOptions.locator('option[value="foreign-standard"]').count(),0);
      await page.getByLabel('Service and connection sources',{exact:true}).selectOption(graphSources.map(item=>JSON.stringify(item)));
      await page.getByLabel('Describe the two services and their interaction').fill(prompt);
      await page.getByRole('button',{name:'Generate design preview'}).click();
      await page.getByText(questions[0],{exact:true}).waitFor();
      assert.equal(await page.getByRole('button',{name:'Add design to Change Set'}).count(),0);
      await page.getByLabel('Your clarification',{exact:true}).fill(clarification);
      await page.getByRole('button',{name:'Continue with clarification'}).click();
      await page.getByRole('checkbox',{name:'Accept target API'}).waitFor();
      assert.equal(calls,beforeSourceCalls+5);
      await page.locator('[data-design-evidence="source"]').getByText(/Orders initiates each charge/).waitFor();
      await page.locator('[data-design-evidence="source"]').getByText(new RegExp(sourceRfc.title)).waitFor();
      await page.locator('[data-design-evidence="api"]').getByText(/Reference is optional/).waitFor();
      await page.locator('[data-design-evidence="target"]').getByText(/Compared architecture/).waitFor();
      await page.locator('[data-design-evidence="connection"]').getByText(/Request and clarifications/).waitFor();
      await page.locator('[data-design-evidence="source"]').getByText(/Payment standard/).waitFor();
      await page.locator('[data-design-evidence="connection"]').getByText(new RegExp(edge.id)).waitFor();
      assert.ok(lastContext.includes('RFC '+sourceRfc.id+' revision 2'));
      assert.ok(lastContext.includes('## New revision of the source'));
      assert.ok(lastContext.includes('API contract '+createdVersion.id));
    } finally { await browser.close(); }
  }
  assert.deepEqual((await api(base+'/change-sets/'+designSet.id+'/preview')).proposals,[]);
  explainSources=false;
  const prodDesign={...matched,environment:'PROD',connectionId:prod.id,path:'/capture',
    mappingRules:{transformations:[{type:'HARDCODED_VALUE',to:'$.amount',value:100}]}};
  matchedProposal=prodDesign;
  const prodRoute=base+'/change-sets/'+designSet.id;
  assert.deepEqual(await api(prodRoute+'/design-preview',{...promptRequest,environment:'PROD'},designer),prodDesign);
  const invalidMapping={...prodDesign,mappingRules:{transformations:[{type:'HARDCODED_VALUE',to:'$.missing',value:100}]}};
  assert.equal((await api(prodRoute+'/design-match',{revision:1,design:invalidMapping},designer))[3].reason,'MAPPING_INCOMPATIBLE');
  await api(prodRoute+'/design',{revision:1,design:invalidMapping},designer,409);
  const devBefore=(await api(base+'/topology?environment=DEV')).edges;
  if (process.env.SDDP_TEST_BROWSER==='1') {
    const {chromium}=createRequire(import.meta.url)('playwright');
    const browser=await chromium.launch({channel:process.env.SDDP_BROWSER_CHANNEL});
    try {
      const page=await browser.newPage({baseURL:origin.origin});
      page.setDefaultTimeout(12_000);
      await page.goto('/oauth2/authorization/sddp');
      await page.goto('/specifications.html?'+new URLSearchParams({projectId:project,
        specification:designRfc.id,environment:'PROD'}));
      await page.locator('#architecture').click();
      await page.locator('#compare').click();
      await page.getByText('Design a PROD integration with AI',{exact:true}).click();
      await page.getByLabel('Describe the two services and their interaction').fill(prompt);
      await page.getByRole('button',{name:'Generate design preview'}).click();
      const mapping=page.getByLabel('Mapping rules (JSON)',{exact:true}).and(page.locator('[name="mappingRules"]'));
      const results=page.locator('[data-design-matches]');
      await results.getByText(/Mapping changes/).waitFor();
      await mapping.fill(JSON.stringify(invalidMapping.mappingRules));
      await results.getByText(/Check the mapping rules against the target request schema/).waitFor();
      const stage=page.getByRole('button',{name:'Add design to Change Set'});
      assert.equal(await stage.isDisabled(),true);
      await mapping.fill(JSON.stringify(prodDesign.mappingRules));
      await stage.click();
      await page.getByText('Proposed design for PROD',{exact:true}).waitFor();
    } finally { await browser.close(); }
  } else {
    await api(prodRoute+'/design',{revision:1,design:prodDesign},designer);
  }
  const [prodOperation]=(await api(prodRoute+'/preview')).proposals;
  assert.equal(prodOperation.environment,'PROD');
  assert.equal(prodOperation.mappingRules.target_api,'charge v1');
  const stagedProd=await api(base+'/rfc-reviews',{specification:designRfc.id,revision:1,
    changeSet:designSet.id,environment:'PROD'},admin,201);
  for (const [role,permission] of [['ANALYST','approve-analyst'],['TECH_LEAD','approve-tech-lead']])
    await api(base+'/rfc-reviews/'+stagedProd.id+'/decisions',{role,accepted:true,reason:'Reviewed'},await token(role,project,permission));
  const applyProd=base+'/rfc-reviews/'+stagedProd.id+'/apply';
  const protectedError=await api(applyProd,{},designer,409);
  assert.match(protectedError.detail,/X-SDDP-Confirm-Protected/);
  assert.deepEqual((await api(base+'/topology?environment=PROD')).edges,[prod]);
  await api(applyProd,{},designer,200,{'X-SDDP-Confirm-Protected':'true'});
  const [mappedProd]=(await api(base+'/topology?environment=PROD')).edges;
  assert.equal(mappedProd.id,prod.id);
  assert.deepEqual(mappedProd.mappingRules.transformations,prodDesign.mappingRules.transformations);
  assert.deepEqual((await api(base+'/topology?environment=DEV')).edges,devBefore);
  console.log('AI DEV design preview, authorized sources, selection, compatible API versions, protected apply and atomic application passed');
} finally {
  fixture.closeAllConnections();
  fixture.close();
}
