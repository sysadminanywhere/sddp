const assert = require('node:assert/strict');
const {createServer} = require('node:http');
const {chromium} = require('playwright');

(async () => {
  const origin=new URL(process.env.SDDP_TEST_ORIGIN);
  assert.ok(['127.0.0.1','localhost'].includes(origin.hostname));
  const requests=[];
  const provider=createServer(async (req,res)=>{
    let data='';
    for await (const chunk of req) data+=chunk;
    requests.push(JSON.parse(data));
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({
      choices:[{message:{content:'## Proposed requirement'}}]
    }));
  });
  await new Promise((resolve,reject)=>provider.once('error',reject).listen(18752,'127.0.0.1',resolve));
  let browser,page,project;
  const api='/api/v1/projects';
  try {
    browser=await chromium.launch({channel:process.env.SDDP_BROWSER_CHANNEL});
    page=await browser.newPage({baseURL:origin.origin});
    const created=await page.request.post(api,{data:{name:'ai-fixture-'+crypto.randomUUID()}});
    assert.equal(created.status(),201);
    project=(await created.json()).id;
    const base=api+'/'+project+'/specifications';
    const spec=await (await page.request.post(base,{data:{title:'AI fixture'}})).json();
    const route=base+'/'+spec.id;
    await page.goto('/specifications.html?projectId='+project+'&specification='+spec.id);
    await page.getByText('AI skills',{exact:true}).click();
    await page.getByText('LOCAL · 127.0.0.1:18752 · fixture').waitFor();
    await page.getByRole('combobox',{name:'AI skill version'}).selectOption({label:'Draft OpenAPI · v1'});
    await page.getByRole('button',{name:'Generate proposal'}).click();
    const proposal=page.getByRole('textbox',{name:'AI proposed Markdown'});
    await proposal.waitFor();
    assert.equal(await proposal.inputValue(),'## Proposed requirement');
    assert.equal(requests[0].messages[1].content,spec.document.blocks[0].markdown);
    assert.match(requests[0].messages[0].content,/Draft an OpenAPI YAML excerpt/);
    await page.getByRole('button',{name:'Discard AI proposal'}).click();
    const current=await (await page.request.get(route)).json();
    assert.equal(current.version,spec.version);
    await page.getByRole('button',{name:'Generate proposal'}).click();
    await proposal.waitFor();
    const saved=page.waitForResponse(response=>response.request().method()==='PATCH' && response.ok());
    await page.getByRole('button',{name:'Accept AI proposal'}).click();
    await saved;
    const accepted=await (await page.request.get(route)).json();
    assert.equal(accepted.document.blocks[0].markdown,'## Proposed requirement');
    assert.deepEqual(accepted.document.blocks.slice(1),spec.document.blocks.slice(1));
    console.log('Versioned AI skill, local provider and explicit discard/accept passed');
  } finally {
    if (page && project) await page.request.delete(api+'/'+project);
    if (browser) await browser.close();
    provider.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
