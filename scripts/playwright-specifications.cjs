const {chromium} = require('playwright');
const assert = require('node:assert/strict');

(async () => {
  const origin = new URL(process.env.SDDP_TEST_ORIGIN);
  assert.ok(['127.0.0.1','localhost'].includes(origin.hostname));
  const browser = await chromium.launch({channel:process.env.SDDP_BROWSER_CHANNEL});
  const page = await browser.newPage({baseURL:origin.origin});
  page.setDefaultTimeout(5000);
  const api = '/api/v1/projects';
  let project;
  try {
    const created = await page.request.post(api,{data:{name:'RFC-204-'+crypto.randomUUID()}});
    assert.equal(created.status(),201);
    project = (await created.json()).id;
    await page.goto('/project.html?projectId='+project);
    await page.click('#specifications');
    await page.fill('#title','RFC-204');
    await page.click('#submit');
    const field = page.locator('#fields textarea').first();
    const before = await field.inputValue();
    await page.click('#architecture');
    await page.click('#capture');
    await page.click('#compare');
    await page.getByText('Architecture unchanged.').waitFor();
    const service = await page.request.post(api+'/'+project+'/services',{data:{name:'Billing',serviceType:'CORE'}});
    assert.ok(service.ok());
    await page.click('#compare');
    await page.getByText('+ services · Billing').waitFor();
    const post = async (path,data) => {
      const r = await page.request.post(api+'/'+project+path,{data});
      assert.ok(r.ok(),await r.text());
      return r.json();
    };
    const billing = await service.json();
    const orders = await post('/services',{name:'Orders',serviceType:'CORE'});
    const createVersion = version => post('/services/'+billing.id+'/apis',{
      name:'pay',version,pattern:'REQUEST_RESPONSE',requestSchema:{type:'object',properties:{}}
    });
    const oldApi = await createVersion('1');
    await createVersion('2');
    const liveEdge = await post('/connections',{environment:'DEV',sourceServiceId:orders.id,
      targetServiceId:billing.id,targetApiId:oldApi.id,transportType:'REST',
      connectionSettings:{host:'billing',port:8080,target_endpoint:'/payments'}});
    const snapshot = await post('/snapshot',{});
    await page.click('#capture');
    await page.getByText('Baseline saved.').waitFor();
    await page.click('#compare');
    await page.getByRole('button',{name:'Propose version'}).click();
    await page.getByText(/Proposed version · pay v2/).waitFor();
    const originalBaseline = await page.locator('#baselines').inputValue();
    await post('/services',{name:'Unrelated',serviceType:'CORE'});
    await page.click('#compare');
    await page.getByRole('button',{name:'Rebase proposals'}).click();
    await page.getByText('Architecture unchanged.').waitFor();
    await page.getByText(/Proposed version · pay v2/).waitFor();
    assert.notEqual(await page.locator('#baselines').inputValue(),originalBaseline);
    const afterRebase = await post('/snapshot',{});
    assert.deepEqual(afterRebase.connections,snapshot.connections);
    page.once('dialog',dialog=>dialog.accept());
    await page.getByRole('button',{name:'Discard proposal'}).click();
    await page.getByRole('button',{name:'Propose version'}).waitFor();
    assert.deepEqual(await post('/snapshot',{}),afterRebase);
    await page.getByText('New API version',{exact:true}).click();
    const versionForm = page.locator('details').filter({has:page.getByText('New API version',{exact:true})}).last();
    await versionForm.locator('[name=version]').fill('3');
    await versionForm.getByRole('button',{name:'Save proposal'}).click();
    await page.getByText(/ADD_API_VERSION · pay v3/).waitFor();
    await page.getByText('New connection',{exact:true}).click();
    const connectionForm = page.locator('details').filter({has:page.getByText('New connection',{exact:true})}).last();
    await connectionForm.locator('[name=source]').selectOption(orders.id);
    await connectionForm.locator('[name=target]').selectOption({label:'Billing · pay v3'});
    await connectionForm.locator('[name=host]').fill('billing');
    await connectionForm.locator('[name=endpoint]').fill('/preview-v3');
    await connectionForm.getByRole('button',{name:'Save proposal'}).click();
    await page.getByText(/ADD_CONNECTION · pay v3/).waitFor();
    await page.getByText('Change mapping',{exact:true}).click();
    const mappingForm = page.locator('details').filter({has:page.getByText('Change mapping',{exact:true})}).last();
    await mappingForm.getByRole('button',{name:'Save proposal'}).click();
    await page.getByText(/UPDATE_MAPPING · pay v1/).waitFor();
    await page.locator('#graph .react-flow__edge.sddp-warn').first().waitFor({state:'attached'});
    await page.getByRole('button',{name:'Check IR'}).click();
    await page.locator('[data-ir]').waitFor();
    assert.match(await page.locator('[data-ir]').textContent(),/preview-v3/);
    assert.deepEqual(await post('/snapshot',{}),afterRebase);
    const saved = page.waitForResponse(r=>r.request().method()==='PATCH');
    await field.fill(before+'REQ-001');
    assert.equal((await saved).status(),200);
    await page.waitForSelector('#versions option[value="2"]',{state:'attached'});
    await page.selectOption('#versions','1');
    await page.waitForSelector('#fields pre');
    assert.equal(await field.inputValue(),before);
    assert.ok(await field.evaluate(e=>e.readOnly));
    await page.click('#reload');
    await page.waitForSelector('#fields textarea:not([readonly])');
    assert.equal(await field.inputValue(),before+'REQ-001');
    const markdown = [
      '## REQ-001', '', '| A | B |', '| --- | --- |', '| 1 | 2 |', '',
      '- parent','  - child','','```yaml','amount: integer','```','',
      '```mermaid','sequenceDiagram','A->>B: send','```','', '/service Billing'
    ].join('\n');
    const patch = () => page.waitForResponse(r=>r.request().method()==='PATCH');
    const changed = patch();
    await field.fill(markdown);
    await changed;
    await page.focus('#mode');
    await page.keyboard.press('Enter');
    const editor = page.locator('#fields .tiptap').first();
    await editor.waitFor();
    assert.equal(await editor.locator('table').count(),1);
    assert.equal(await editor.locator('ul ul').count(),1);
    assert.equal(await editor.locator('pre').count(),2);
    await page.click('#mode');
    assert.equal(await field.inputValue(),markdown);
    await page.click('#mode');
    const edited = patch();
    await editor.press('Control+End');
    await page.keyboard.type(' v2');
    await edited;
    await page.click('#mode');
    const text = await field.inputValue();
    for (const fragment of ['REQ-001','amount: integer','A->>B: send','/service Billing v2'])
      assert.ok(text.includes(fragment),text);
    const fallback = patch();
    await field.fill('<img src=x onerror="window.executed=true">');
    await fallback;
    await page.click('#mode');
    assert.equal(await page.locator('#fields img').count(),0);
    assert.equal(await page.evaluate(()=>window.executed),undefined);
    assert.equal(await field.inputValue(),'<img src=x onerror="window.executed=true">');
    await page.click('#back');
    await page.waitForURL('**/project.html*');
    await page.goto('/graph.html?projectId='+project+'&environment=DEV');
    await page.locator('#graph .react-flow__edge').first().waitFor({state:'attached'});
    await page.evaluate(id=>window.dispatchEvent(new CustomEvent('sddp:graph-edge-click',{detail:{id}})),liveEdge.id);
    await page.getByRole('link',{name:'Describe connection in RFC'}).click();
    await page.waitForFunction(()=>document.querySelector('#title')?.value==='Orders → Billing');
    await page.getByRole('button',{name:'RFC-204',exact:true}).click();
    await page.getByRole('textbox',{name:'Requirement ID'}).fill('REQ-001');
    await page.getByRole('button',{name:'Link connection to requirement'}).click();
    await page.getByText('Requirement linked').waitFor();
    await page.goto('/graph.html?projectId='+project+'&environment=DEV');
    await page.locator('#graph .react-flow__edge').first().waitFor({state:'attached'});
    await page.evaluate(id=>window.dispatchEvent(new CustomEvent('sddp:graph-edge-click',{detail:{id}})),liveEdge.id);
    await page.getByRole('link',{name:'REQ-001 · RFC-204'}).click();
    await page.locator('#workspace #name').getByText('RFC-204').waitFor();
    await page.click('#architecture');
    await page.click('#capture');
    await page.getByText('Baseline saved.').waitFor();
    await page.click('#compare');
    await page.getByRole('combobox',{name:'Architecture object'}).selectOption({label:'Billing'});
    await page.getByRole('textbox',{name:'Block requirement ID'}).fill('REQ-001');
    const blockSave = page.waitForResponse(r=>r.request().method()==='PATCH');
    await page.getByRole('button',{name:'Insert architecture block'}).click();
    assert.ok((await blockSave).ok());
    const renamed = await page.request.put(api+'/'+project+'/services/'+billing.id,{
      data:{name:'Billing renamed',serviceType:'CORE'}});
    assert.ok(renamed.ok());
    await page.getByRole('button',{name:'Rich view'}).click();
    await page.getByText('/service · REQ-001',{exact:true}).click();
    await page.locator('#fields details pre').getByText(/"name": "Billing"/).waitFor();
    console.log('Feature RFC browser flow passed');
  } finally {
    if (project) await page.request.delete(api+'/'+project);
    await browser.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
