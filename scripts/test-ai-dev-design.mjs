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
const fixture=createServer(async (req,res)=>{
  let raw='';
  for await (const chunk of req) raw+=chunk;
  assert.equal(JSON.parse(raw).messages[1].content,prompt);
  const content=++calls===1 ? 'unusable' : JSON.stringify(proposal);
  res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({choices:[{message:{content}}]}));
});
await new Promise((ok,fail)=>fixture.once('error',fail).listen(Number(process.env.SDDP_TEST_AI_PORT ?? 18752),'127.0.0.1',ok));

try {
  async function token(subject,project,permission) {
    const query=new URLSearchParams({subject});
    if (project) { query.set('project',project); query.set('approval',permission); }
    return (await (await fetch(new URL('/fixture-token?'+query,issuer))).json()).token;
  }
  const admin=await token('design-admin');
  async function api(route,body,access=admin,expected=200) {
    const response=await fetch(new URL('/api/v1/projects'+route,origin),{
      method:body===undefined?'GET':'POST',
      headers:{Authorization:'Bearer '+access,'Content-Type':'application/json'},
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
  console.log('AI DEV design preview, edited draft, permissions, approval and atomic application passed');
} finally {
  fixture.closeAllConnections();
  fixture.close();
}
