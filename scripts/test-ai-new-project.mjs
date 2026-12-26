import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';

const origin=new URL(process.env.SDDP_TEST_ORIGIN);
const issuer=new URL(process.env.SDDP_TEST_IDP_ISSUER ?? 'http://127.0.0.1:18745');
assert.ok([origin,issuer].every(url=>['127.0.0.1','localhost'].includes(url.hostname)));
const proposal={
  name:'Proposed Billing '+randomUUID(),purpose:'Let Orders request payments.',
  integration:{
    sourceService:'Orders',targetService:'Billing',apiName:'charge',apiVersion:'1',
    requestSchema:{type:'object'},responseSchema:{type:'object'},host:'billing',port:8080,path:'/charge',
    assumptions:'Use REST in DEV.',
  },
};
const prompt='Create a workspace for Orders and Billing';
let calls=0;
let clarify=false;
const question='What is the main purpose of this project?';
const fixture=createServer(async (req,res)=>{
  let raw='';
  for await (const chunk of req) raw+=chunk;
  const context=JSON.parse(raw).messages[1].content;
  assert.ok(context===prompt || context.startsWith(prompt+'\n\nRequester clarification:'));
  const answer=clarify ? (context.includes('Capture invoices')
    ? {...proposal,evidence:{project:{sourceIds:['prompt'],assumptions:['Project handles invoicing.']}}}
    : {questions:[question]}) : proposal;
  calls++;
  res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({
    choices:[{message:{content:JSON.stringify(answer)}}],
  }));
});
await new Promise((ok,fail)=>fixture.once('error',fail).listen(Number(process.env.SDDP_TEST_AI_PORT ?? 18752),'127.0.0.1',ok));

try {
  async function token(subject,project,permission) {
    const query=new URLSearchParams({subject});
    if (project) { query.set('project',project); query.set('approval',permission); }
    return (await (await fetch(new URL('/fixture-token?'+query,issuer))).json()).token;
  }
  const admin=await token('new-project-admin');
  async function api(route,body,access=admin,expected=200) {
    const response=await fetch(new URL('/api/v1'+route,origin),{
      method:body===undefined?'GET':'POST',
      headers:{Authorization:'Bearer '+access,'Content-Type':'application/json'},
      body:body===undefined?undefined:JSON.stringify(body),
    });
    const text=await response.text();
    assert.equal(response.status,expected,route+' '+text);
    return text ? JSON.parse(text) : undefined;
  }
  const other=await api('/projects',{name:'Separate project '+randomUUID()},admin,201);
  const designer=await token('project-designer',other.id,'design');
  const route='/project-designs';
  await api(route,undefined,designer,403);
  await api(route+'/preview',{prompt},designer,403);
  assert.equal(calls,0);
  assert.equal((await api(route)).mode,'LOCAL');
  const snapshot=await api('/projects');
  const preview=await api(route+'/preview',{prompt});
  assert.deepEqual(preview,proposal);
  assert.deepEqual(await api('/projects'),snapshot);
  await api(route+'/confirm',{confirmed:false,proposal},admin,400);
  await api(route+'/confirm',{confirmed:true,proposal},designer,403);
  const invalid={...proposal,integration:{...proposal.integration,targetService:'Orders'}};
  await api(route+'/confirm',{confirmed:true,proposal:invalid},admin,409);
  assert.deepEqual(await api('/projects'),snapshot);

  const edited={...preview,name:'Approved name '+randomUUID(),purpose:'Capture reviewed invoices.',
    integration:{...preview.integration,targetService:'Payments',host:'payments',path:'/capture'}};
  let created;
  if (process.env.SDDP_TEST_BROWSER==='1') {
    const {chromium}=createRequire(import.meta.url)('playwright');
    const browser=await chromium.launch({channel:process.env.SDDP_BROWSER_CHANNEL});
    try {
      const page=await browser.newPage({baseURL:origin.origin});
      page.setDefaultTimeout(12_000);
      await page.goto('/oauth2/authorization/sddp');
      await page.getByRole('button',{name:'Design a project with AI',exact:true}).click();
      await page.getByLabel('Describe the project and the integration you want to design').fill(prompt);
      const generate=page.getByRole('button',{name:'Generate project preview'});
      const create=page.getByRole('button',{name:'Create project and draft RFC'});
      const edit=page.locator('#project-design-preview');
      await generate.click();
      await edit.getByLabel('System name',{exact:true}).waitFor();
      await page.getByRole('button',{name:'Discard project preview'}).click();
      assert.deepEqual(await api('/projects'),snapshot);
      clarify=true;
      await generate.click();
      await edit.getByText(question,{exact:true}).waitFor();
      assert.equal(await create.count(),0);
      assert.deepEqual(await api('/projects'),snapshot);
      await edit.getByLabel('Your clarification',{exact:true}).fill('Capture invoices');
      await edit.getByRole('button',{name:'Continue with clarification'}).click();
      await edit.locator('[data-design-evidence="project"]').getByText(/Project handles invoicing/).waitFor();
      await edit.getByLabel('System name',{exact:true}).fill(edited.name);
      await edit.getByLabel('Project purpose',{exact:true}).fill(edited.purpose);
      await edit.getByLabel('Target environment').selectOption('STAGE');
      edited.integration.environment='STAGE';
      await edit.getByLabel('Target service',{exact:true}).fill(edited.integration.targetService);
      await edit.getByLabel('Host',{exact:true}).fill(edited.integration.host);
      const approval=edit.getByRole('checkbox',{name:'I confirm creation of this project and its draft RFC.'});
      await approval.check();
      await edit.getByLabel('Path',{exact:true}).fill(edited.integration.path);
      assert.equal(await approval.isChecked(),false);
      await create.click();
      assert.deepEqual(await api('/projects'),snapshot);
      await approval.check();
      await create.click();
      await page.waitForURL(/specifications\.html\?/, {timeout:12_000});
      const url=new URL(page.url());
      const projectId=url.searchParams.get('projectId');
      const specificationId=url.searchParams.get('specification');
      const [set]=await api('/projects/'+projectId+'/specifications/'+specificationId+'/change-sets');
      created={projectId,specificationId,changeSetId:set.id};
    } finally {
      await browser.close();
    }
  } else {
    created=await api(route+'/confirm',{confirmed:true,proposal:edited},admin,201);
  }
  await api(route+'/confirm',{confirmed:true,proposal:edited},admin,409);
  assert.equal((await api('/projects')).length,snapshot.length+1);
  const projectRoute='/projects/'+created.projectId;
  assert.equal((await api(projectRoute)).name,edited.name);
  const rfc=await api(projectRoute+'/specifications/'+created.specificationId);
  assert.equal(rfc.status,'DRAFT');
  assert.ok(rfc.document.blocks[0].markdown.includes(edited.purpose));
  const [draft]=(await api(projectRoute+'/change-sets/'+created.changeSetId+'/preview')).proposals;
  assert.deepEqual(draft.design,edited.integration);
  assert.equal(draft.environment,edited.integration.environment ?? 'DEV');
  assert.deepEqual(await api(projectRoute+'/services'),[]);
  assert.deepEqual(await api(projectRoute+'/apis'),[]);
  assert.deepEqual((await api(projectRoute+'/topology?environment=DEV')).edges,[]);
  assert.deepEqual(await api(projectRoute+'/rfc-reviews?specification='+created.specificationId),[]);
  assert.equal(calls,process.env.SDDP_TEST_BROWSER==='1' ? 4 : 1);
  console.log('New project preview, explicit confirmation, rollback, access and RFC draft checks passed');
} finally {
  fixture.closeAllConnections();
  fixture.close();
}
