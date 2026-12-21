import assert from 'node:assert/strict';
import https from 'node:https';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

const githubOnly=process.argv[2]==='github';
const jiraOnly=['jira','jira-fixture'].includes(process.argv[2]);
const live=process.argv[2]==='live' || process.argv[2]==='jira' || githubOnly;
assert.ok(process.argv.length===2 || (process.argv.length===3 && (live || jiraOnly)));
const origin=new URL(process.env.SDDP_TEST_ORIGIN);
assert.ok(['127.0.0.1','localhost'].includes(origin.hostname));
const project=process.env.SDDP_TEST_DELIVERY_PROJECT;
assert.match(project,/^[a-f0-9-]{36}$/);
const target='https://127.0.0.1:18781';
const repository=live ? process.env.SDDP_DELIVERY_REPOSITORY : 'fixture/billing';
const branch=live ? process.env.SDDP_DELIVERY_BRANCH : 'main';
const jiraProject=live ? process.env.SDDP_DELIVERY_TRACKER_PROJECT : 'SDDP';
const jiraOrigin=live ? new URL(process.env.SDDP_DELIVERY_TRACKER_URL).origin : target;
if (live) {
  assert.equal(process.env.SDDP_DELIVERY_REPO_URL,'https://api.github.com');
  assert.equal(process.env.SDDP_DELIVERY_TRACKER_URL?.replace(/\/+$/,''),jiraOrigin);
  assert.ok(jiraOrigin.startsWith('https://'));
  if (jiraOnly) assert.match(new URL(jiraOrigin).hostname,/^[a-z0-9-]+\.atlassian\.net$/);
  assert.match(repository,/^[\w.-]+\/[\w.-]+$/);
  assert.ok(branch?.trim());
  assert.match(jiraProject,/^[A-Z][A-Z0-9]{1,39}$/);
  assert.ok(process.env.SDDP_DELIVERY_REPO_TOKEN && (githubOnly || process.env.SDDP_DELIVERY_TRACKER_TOKEN),
    'Configure the acceptance credentials in the environment');
}
const baseSha='a'.repeat(40),treeSha='b'.repeat(40),headSha='c'.repeat(40);
let ref,commit,pull,issue,tree,prWrites=0,issueWrites=0;
const fixture=live ? null : https.createServer({pfx:readFileSync(process.env.SDDP_TEST_TLS_PFX),passphrase:'changeit'},async(req,res)=>{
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
if (fixture) await new Promise((ok,fail)=>fixture.once('error',fail).listen(18781,'127.0.0.1',ok));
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
  const marker=randomUUID();
  const rfc=await api('/specifications',{title:'GitHub and Jira acceptance '+marker});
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
  const summary=live ? 'SDDP delivery acceptance '+marker : 'Implement payment';
  const draft=await api(delivery+'/plans',{publishGitLab:!jiraOnly,tasks:githubOnly ? [] : [{summary}]});
  const plan=delivery+'/plans/'+draft.plan.id;
  assert.equal(draft.plan.payload.destination.gitProvider,'GITHUB');
  assert.equal(draft.plan.payload.destination.issueProvider,'JIRA');
  assert.equal(draft.plan.payload.destination.gitlab,live ? 'https://api.github.com' : target);
  assert.equal(draft.plan.payload.destination.repository,repository);
  assert.equal(draft.plan.payload.destination.branch,branch);
  assert.equal(draft.plan.payload.destination.youtrack,jiraOrigin);
  assert.equal(draft.plan.payload.destination.issueProject,jiraProject);
  if (jiraOnly) assert.equal(draft.plan.payload.destination.baseSha,'');
  else if (live) assert.match(draft.plan.payload.destination.baseSha,/^[0-9a-f]{40}$/);
  else assert.equal(draft.plan.payload.destination.baseSha,baseSha);
  assert.match(draft.plan.payload.build.generator,/^[0-9a-f]{64}$/);
  await request(plan+'/build',undefined,admin,409);
  await api(plan+'/confirm',{digest:draft.plan.digest});
  if (live) console.log(JSON.stringify({acceptance:marker,project,review:review.id,plan:draft.plan.id,repository,branch,jiraProject}));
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
  for (const number of jiraOnly ? [1] : githubOnly ? [0] : [0,1]) {
    const action=plan+'/actions/'+number+'/run';
    const run=async ()=>(await api(action,{})).actions.find(entry=>entry.action_no===number);
    let result=await run();
    if (live) {
      for (let attempt=0; result.status==='UNKNOWN' && attempt<6; attempt++) {
        await delay(5000);
        result=await run();
      }
    } else {
      assert.equal(result.status,'UNKNOWN');
      result=await run();
    }
    assert.equal(result.status,'SUCCEEDED',result.diagnostic);
    if (live) console.log(JSON.stringify({action:result.kind,url:result.external_url,attempts:result.attempts}));
    const repeated=await run();
    assert.equal(repeated.external_url,result.external_url);
    assert.equal(repeated.attempts,result.attempts);
  }
  const results=await api(delivery);
  assert.equal(results.actions.length,githubOnly || jiraOnly ? 1 : 2);
  if (live && !jiraOnly) {
    const prUrl=new URL(results.actions[0].external_url);
    assert.equal(prUrl.origin,'https://github.com');
    const [owner,repo,pullPath,pullNumber]=prUrl.pathname.slice(1).split('/');
    assert.equal(owner+'/'+repo,repository);
    assert.equal(pullPath,'pull');
    assert.match(pullNumber,/^\d+$/);
    const prResponse=await fetch('https://api.github.com/repos/'+repository+'/pulls/'+pullNumber,{
      headers:{Authorization:'Bearer '+process.env.SDDP_DELIVERY_REPO_TOKEN},redirect:'error',
    });
    assert.equal(prResponse.status,200,'Read back the GitHub pull request');
    const remotePr=await prResponse.json();
    assert.equal(remotePr.base.ref,branch);
    assert.equal(remotePr.head.sha,results.actions[0].source_sha);
  }
  if (live && !githubOnly) {
    const issueUrl=new URL(results.actions[jiraOnly ? 0 : 1].external_url);
    assert.equal(issueUrl.origin,jiraOrigin);
    const [browse,issueKey]=issueUrl.pathname.slice(1).split('/');
    assert.equal(browse,'browse');
    assert.match(issueKey,new RegExp('^'+jiraProject+'-\\d+$'));
    const jiraUser=process.env.SDDP_DELIVERY_JIRA_USER;
    const jiraToken=process.env.SDDP_DELIVERY_TRACKER_TOKEN;
    const auth=jiraUser ? 'Basic '+Buffer.from(jiraUser+':'+jiraToken).toString('base64') : 'Bearer '+jiraToken;
    const issueResponse=await fetch(jiraOrigin+'/rest/api/3/issue/'+issueKey+'?fields=summary,project,labels',{
      headers:{Authorization:auth},redirect:'error',
    });
    assert.equal(issueResponse.status,200,'Read back the Jira issue');
    const remoteIssue=await issueResponse.json();
    assert.equal(remoteIssue.fields.project.key,jiraProject);
    assert.equal(remoteIssue.fields.summary,summary);
    const deliveryLabel=remoteIssue.fields.labels.find(label=>/^sddp-[a-f0-9]{32}$/.test(label));
    assert.ok(deliveryLabel,'Jira issue includes an SDDP delivery marker');
    let found;
    for (let attempt=0; attempt<12; attempt++) {
      const search=await fetch(jiraOrigin+'/rest/api/3/search/jql',{
        method:'POST',headers:{Authorization:auth,'Content-Type':'application/json'},redirect:'error',
        body:JSON.stringify({jql:'project = '+jiraProject+' AND labels = "'+deliveryLabel+'"',
          fields:['labels'],maxResults:20}),
      });
      assert.equal(search.status,200,'Search Jira by the SDDP delivery marker');
      found=await search.json();
      if (found.issues.length) break;
      await delay(5000);
    }
    assert.ok(!found.nextPageToken,'All issues with the delivery marker fit in one page');
    assert.deepEqual(found.issues.map(issue=>issue.key),[issueKey]);
  }
  if (!live) {
    assert.equal(prWrites,jiraOnly ? 0 : 1);
    assert.equal(issueWrites,1);
    if (!jiraOnly) {
      assert.ok(tree.tree.some(file=>file.path.endsWith('.md')));
      assert.equal(results.actions[0].external_url,target+'/fixture/billing/pull/42');
    }
    assert.equal(results.actions[jiraOnly ? 0 : 1].external_url,target+'/browse/SDDP-42');
  }
  await api('/services',{name:'Moved '+randomUUID(),serviceType:'CORE'},admin,201);
  await request(plan+'/build',undefined,admin,409);
  await request(plan+'/build',undefined,builder,409);
  const providerName=jiraOnly ? 'Jira' : githubOnly ? 'GitHub' : 'GitHub/Jira';
  console.log(live ? providerName+' live delivery, read-back and idempotent retry passed'
    : providerName+' contract, exactly-once reconciliation and pinned build passed');
} finally {
  fixture?.closeAllConnections();
  fixture?.close();
}
