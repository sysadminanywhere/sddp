const assert = require('node:assert/strict');
const {createServer} = require('node:https');
const {readFileSync} = require('node:fs');
const {chromium} = require('playwright');

(async()=>{
  const origin=new URL(process.env.SDDP_TEST_ORIGIN);
  assert.ok(['127.0.0.1','localhost'].includes(origin.hostname));
  const project=process.env.SDDP_TEST_MCP_PROJECT;
  assert.match(project,/^[0-9a-f-]{36}$/);
  const sha='a'.repeat(40);
  const file='docs/payments.md';
  const forwarded=[];
  const reads=[];
  const server=createServer({pfx:readFileSync(process.env.SDDP_TEST_TLS_PFX),passphrase:'changeit'},async(req,res)=>{
    let raw='';
    for await (const chunk of req) raw+=chunk;
    const body=JSON.parse(raw);
    if (req.url==='/mcp') {
      if (body.method==='notifications/initialized') return res.writeHead(202).end();
      const result=body.method==='initialize'
        ? {protocolVersion:'2025-03-26',capabilities:{tools:{}}}
        : {content:[{type:'text',text:'Approved payment reference\napi_key: hidden-key\nowner@example.test'}]};
      if (body.method==='tools/call') reads.push(body.params);
      return res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:body.id,result}));
    }
    forwarded.push(body);
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.end('data: '+JSON.stringify({choices:[{delta:{content:'## Provider proposal'}}]})+'\n\ndata: [DONE]\n\n');
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(18773,'127.0.0.1',resolve));
  const browser=await chromium.launch({channel:process.env.SDDP_BROWSER_CHANNEL});
  try {
    const issuer=process.env.SDDP_TEST_IDP_ISSUER;
    const headers=issuer ? {Authorization:'Bearer '+(await (await fetch(
      new URL('/fixture-token?subject=e7-browser-owner',issuer))).json()).token} : {};
    const page=await browser.newPage({baseURL:origin.origin,extraHTTPHeaders:headers});
    const base='/api/v1/projects/'+project+'/specifications';
    const created=await page.request.post(base,{data:{title:'MCP and AI '+crypto.randomUUID()}});
    assert.ok(created.ok(),await created.text());
    const spec=await created.json();
    const projectPath='/api/v1/projects/'+project;
    const service=await (await page.request.post(projectPath+'/services',{data:{name:'MCP Billing '+crypto.randomUUID(),
      serviceType:'CORE'}})).json();
    const apiPath=projectPath+'/services/'+service.id+'/apis';
    const api=await (await page.request.post(apiPath,{data:{name:'pay',version:'1',pattern:'REQUEST_RESPONSE',
      requestSchema:{type:'object',properties:{amount:{type:'integer'}}}}})).json();
    const set=await (await page.request.post(base+'/'+spec.id+'/change-sets?version=1')).json();
    await page.goto('/specifications.html?projectId='+project+'&specification='+spec.id);
    await page.getByText('AI skills',{exact:true}).click();
    const commit=page.getByRole('textbox',{name:'Commit SHA'});
    const path=page.getByRole('textbox',{name:'Repository file'});
    const include=page.getByRole('checkbox',{name:'Include verified source in the AI request'});
    await commit.fill(sha);
    await path.fill(file);
    await page.getByRole('button',{name:'Read MCP source'}).click();
    await page.getByText('billing · '+sha+' · '+file,{exact:true}).waitFor();
    assert.equal(await include.isChecked(),false);
    await page.getByRole('combobox',{name:'AI skill version'}).selectOption({label:'Draft OpenAPI · v1'});
    const run=page.getByRole('button',{name:'Send this block to remote AI'});
    await run.click();
    await page.getByRole('textbox',{name:'AI proposed Markdown'}).waitFor();
    assert.equal(forwarded[0].messages[1].content,spec.document.blocks[0].markdown);
    await include.check();
    await run.click();
    await page.getByRole('textbox',{name:'AI proposed Markdown'}).waitFor();
    const context=JSON.parse(forwarded[1].messages[1].content);
    assert.match(forwarded[1].messages[0].content,/Draft an OpenAPI YAML excerpt/);
    assert.deepEqual(reads,[0,1].map(()=>({name:'read_file',arguments:{repository:'billing',sha,path:file}})));
    assert.equal(context.repositoryReference.commit,sha);
    assert.equal(context.repositoryReference.text,'Approved payment reference\n[REDACTED]\n[REDACTED]');
    await page.getByText('Compare proposed Markdown',{exact:true}).click();
    assert.match(await page.locator('#ai-preview ins').innerText(),/Provider proposal/);
    await path.fill('docs/another.md');
    assert.equal(await include.isDisabled(),true);
    assert.equal(await include.isChecked(),false);
    const override=base+'/ai-skills/draft-openapi/1/override';
    const savedOverride=await page.request.put(override,{data:{instruction:'Project-specific payment instruction'}});
    assert.equal(savedOverride.status(),204);
    try {
      await page.reload();
      await page.getByText('AI skills',{exact:true}).click();
      await page.getByRole('combobox',{name:'AI skill version'}).selectOption({label:'Draft OpenAPI · v1 · project override'});
      await run.click();
      await page.getByRole('textbox',{name:'AI proposed Markdown'}).waitFor();
      assert.match(forwarded[2].messages[0].content,/Project-specific payment instruction$/);
      const history=await (await page.request.get(base+'/'+spec.id+'/ai-runs')).json();
      assert.match(history[0].skill_instruction_hash,/^[a-f0-9]{64}$/);
      assert.notEqual(history[0].skill_instruction_hash,history[1].skill_instruction_hash);
      await page.getByText('Stage architecture operations',{exact:true}).click();
      await page.getByRole('textbox',{name:'Reviewed Change Set JSON'}).fill(JSON.stringify([{connectionId:crypto.randomUUID(),
        version:{serviceId:service.id,apiId:api.id,request:{version:'2',pattern:'REQUEST_RESPONSE',
          requestSchema:{type:'object',properties:{amount:{type:'string'}}}}}}]));
      await page.getByRole('button',{name:'Stage and run Architecture Health'}).click();
      await page.locator('#ai-preview pre').getByText(/VIOLATION · TYPE_DOMAIN/).waitFor();
      const outcomes=await (await page.request.get(projectPath+'/change-sets/'+set.id+'/health/runs')).json();
      assert.equal(outcomes[0].policyVersion,'rfc-review-v1');
      const diff=await (await page.request.get(projectPath+'/change-sets/'+set.id+'/preview')).json();
      assert.equal(diff.proposals[0].aiRun,history[0].id);
      const liveApis=await (await page.request.get(apiPath)).json();
      assert.deepEqual(liveApis.map(item=>item.version),['1']);
      const versionOperation=(connectionId,version)=>({connectionId,version:{serviceId:service.id,apiId:api.id,
        request:{version,pattern:'REQUEST_RESPONSE',requestSchema:{type:'object',properties:{amount:{type:'integer'}}}}}});
      const failedBatch=await page.request.post(projectPath+'/change-sets/'+set.id+'/ai-operations',{data:{
        run:history[0].id,revision:1,environment:'DEV',
        operations:[versionOperation(crypto.randomUUID(),'3'),versionOperation(diff.proposals[0].id,'4')]
      }});
      assert.equal(failedBatch.status(),409);
      assert.deepEqual((await (await page.request.get(projectPath+'/change-sets/'+set.id+'/preview')).json()).proposals,diff.proposals);
    } finally {
      assert.equal((await page.request.delete(override)).status(),204);
    }
    console.log('Edge MCP source selection and filtered context delivery over HTTPS passed');
  } finally {
    await browser.close();
    server.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
