import assert from 'node:assert/strict';
import https from 'node:https';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';

const origin=new URL(process.env.SDDP_TEST_ORIGIN);
assert.ok(['127.0.0.1','localhost'].includes(origin.hostname));
const project=process.env.SDDP_TEST_DELIVERY_PROJECT;
assert.match(project,/^[a-f0-9-]{36}$/);
const target='https://127.0.0.1:18781';
const baseSha='a'.repeat(40),treeSha='b'.repeat(40),headSha='c'.repeat(40);
let ref,commit,pull,issue,tree,prWrites=0,issueWrites=0;
const fixture=https.createServer({pfx:readFileSync(process.env.SDDP_TEST_TLS_PFX),passphrase:'changeit'},async(req,res)=>{
  const url=new URL(req.url,target);
  const path=decodeURIComponent(url.pathname);
  const prefix='/repos/fixture/billing';
  const send=(value,status=200)=>res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(value));
  if (req.headers.authorization!=='Bearer delivery-fixture') return send({},401);
  if (req.method==='GET') {
    if (path===prefix+'/git/ref/heads/main') return send({object:{sha:baseSha}});
    if (path.startsWith(prefix+'/git/ref/heads/sddp/')) return ref ? send(ref) : send({},404);
    if (path===prefix+'/git/commits/'+baseSha) return send({tree:{sha:treeSha}});
    if (path===prefix+'/git/commits/'+headSha) return send(commit);
    if (path===prefix+'/pulls') return send(pull ? [pull] : []);
    return send({},404);
  }
  let raw='';
  for await (const chunk of req) raw+=chunk;
  const body=JSON.parse(raw);
  if (path===prefix+'/git/trees') {tree=body;return send({sha:treeSha},201);}
  if (path===prefix+'/git/commits') {
    commit={message:body.message,parents:body.parents.map(sha=>({sha}))};
    return send({sha:headSha},201);
  }
  if (path===prefix+'/git/refs') {
    ref={ref:body.ref,object:{sha:body.sha}};
    return send(ref,201);
  }
  if (path===prefix+'/pulls') {
    prWrites++;
    pull={body:body.body,head:{sha:headSha},html_url:target+'/fixture/billing/pull/42'};
    return res.destroy();
  }
  if (path==='/rest/api/3/search/jql') return send({issues:issue ? [issue] : [],isLast:true});
  if (path==='/rest/api/3/issue') {
    issueWrites++;
    assert.equal(body.fields.description.type,'doc');
    issue={key:'SDDP-42',fields:{project:{key:'SDDP'},labels:body.fields.labels}};
    return res.destroy();
  }
  return send({},404);
});
await new Promise((ok,fail)=>fixture.once('error',fail).listen(18781,'127.0.0.1',ok));
const issuer=new URL(process.env.SDDP_TEST_IDP_ISSUER ?? 'http://127.0.0.1:18745');
async function token(subject,role) {
  const query=new URLSearchParams({subject});
  if (role) {query.set('project',project);query.set('approval',role);}
  return (await (await fetch(new URL('/fixture-token?'+query,issuer))).json()).token;
}
try {
  const admin=await token('github-jira-owner');
  const path='/api/v1/projects/'+project;
  async function request(route,body,access=admin,expected=200) {
    const response=await fetch(new URL(route.startsWith('/api/v1/') ? route : path+route,origin),{method:body===undefined?'GET':'POST',
      headers:{...(access ? {Authorization:'Bearer '+access} : {}),'Content-Type':'application/json'},
      body:body===undefined?undefined:JSON.stringify(body)});
    assert.equal(response.status,expected,route+' '+await response.clone().text());
    return response;
  }
  const api=async(...args)=>(await request(...args)).json();
  const source=await api('/services',{name:'Orders '+randomUUID(),serviceType:'CORE'},admin,201);
  const targetService=await api('/services',{name:'Billing '+randomUUID(),serviceType:'CORE'},admin,201);
  const contract=await api('/services/'+targetService.id+'/apis',{name:'pay',version:'1',pattern:'REQUEST_RESPONSE',
    requestSchema:{type:'object',properties:{}}},admin,201);
  const rfc=await api('/specifications',{title:'GitHub and Jira '+randomUUID()});
  const set=await api('/specifications/'+rfc.id+'/change-sets?version=1',{});
  await api('/change-sets/'+set.id+'/operations',{connectionId:randomUUID(),connection:{environment:'DEV',
    sourceServiceId:source.id,targetServiceId:targetService.id,targetApiId:contract.id,transportType:'REST',
    connectionSettings:{host:'billing',port:8080,target_endpoint:'/pay'}}});
  const review=await api('/rfc-reviews',{specification:rfc.id,revision:1,changeSet:set.id,environment:'DEV'},admin,201);
  const reviewRoute='/rfc-reviews/'+review.id;
  for (const [role,permission] of [['ANALYST','approve-analyst'],['TECH_LEAD','approve-tech-lead']])
    await api(reviewRoute+'/decisions',{role,accepted:true,reason:'Reviewed'},await token(role,permission));
  await api(reviewRoute+'/apply',{});
  const delivery=reviewRoute+'/delivery';
  const before=await api(delivery);
  assert.equal(before.gitProvider,'GITHUB');
  assert.equal(before.canBuild,true);
  const draft=await api(delivery+'/plans',{publishGitLab:true,tasks:[{summary:'Implement payment'}]});
  const plan=delivery+'/plans/'+draft.plan.id;
  assert.equal(draft.plan.payload.destination.gitProvider,'GITHUB');
  assert.equal(draft.plan.payload.destination.issueProvider,'JIRA');
  assert.equal(draft.plan.payload.destination.baseSha,baseSha);
  assert.match(draft.plan.payload.build.generator,/^[0-9a-f]{64}$/);
  await request(plan+'/build',undefined,admin,409);
  await api(plan+'/confirm',{digest:draft.plan.digest});
  const analyst=await token('ANALYST','approve-analyst');
  const builder=await token('BUILDER','build');
  const designer=await token('DESIGNER','design');
  assert.equal((await api(delivery,undefined,analyst)).canBuild,false);
  assert.equal((await api(delivery,undefined,builder)).canBuild,true);
  await request(plan+'/build',undefined,analyst,403);
  await request(plan+'/build',undefined,designer,403);
  const build=Buffer.from(await (await request(plan+'/build')).arrayBuffer());
  assert.equal(build.subarray(0,2).toString(),'PK');
  assert.deepEqual(Buffer.from(await (await request(plan+'/build',undefined,builder)).arrayBuffer()),build);

  const generate='/api/v1/codegen/generate';
  const artifact='/api/v1/codegen/artifact';
  const input={projectId:project,environment:'DEV',packageName:'sddp.fixture',clientName:'BillingClient'};
  const builderFeatures=await api('/features',undefined,builder);
  assert.equal(builderFeatures.build,true);
  assert.equal(builderFeatures.buildPlugins,false);
  assert.equal((await api('/features',undefined,designer)).build,false);
  assert.equal((await api('/features')).buildPlugins,true);
  for (const [endpoint,body] of [[generate,input],[artifact,{...input,version:'1.0.0'}]]) {
    await request(endpoint,body,null,401);
    await request(endpoint,body,designer,403);
    await request(endpoint,{...body,projectId:randomUUID()},builder,403);
    const allowed=await request(endpoint,body,builder);
    const administrator=await request(endpoint,body);
    assert.deepEqual(Buffer.from(await allowed.arrayBuffer()),Buffer.from(await administrator.arrayBuffer()));
  }
  await request(generate,{...input,plugin:{language:'JAVA',deliveryType:'DOCKER',executableTarget:'fixture'}},builder,403);
  for (const number of [0,1]) {
    const action=plan+'/actions/'+number+'/run';
    assert.equal((await api(action,{})).actions[number].status,'UNKNOWN');
    assert.equal((await api(action,{})).actions[number].status,'SUCCEEDED');
    await api(action,{});
  }
  assert.equal(prWrites,1);
  assert.equal(issueWrites,1);
  assert.ok(tree.tree.some(file=>file.path.endsWith('.md')));
  const results=await api(delivery);
  assert.equal(results.actions[0].external_url,target+'/fixture/billing/pull/42');
  assert.equal(results.actions[1].external_url,target+'/browse/SDDP-42');
  await api('/services',{name:'Moved '+randomUUID(),serviceType:'CORE'},admin,201);
  await request(plan+'/build',undefined,admin,409);
  await request(plan+'/build',undefined,builder,409);
  console.log('GitHub/Jira contract, exactly-once reconciliation and pinned build passed');
} finally {
  fixture.closeAllConnections();
  fixture.close();
}
