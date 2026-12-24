const assert = require('node:assert/strict');
const {chromium} = require('playwright');

(async () => {
  const browser = await chromium.launch({channel:process.env.SDDP_BROWSER_CHANNEL});
  const secondBrowser = await chromium.launch({channel:process.env.SDDP_SECOND_BROWSER_CHANNEL ?? process.env.SDDP_BROWSER_CHANNEL});
  const origin = new URL(process.env.SDDP_TEST_ORIGIN ?? 'http://127.0.0.1:18746');
  assert.ok(['localhost','127.0.0.1'].includes(origin.hostname));
  const baseURL = origin.origin;
  const pages = [];
  const login = async (target=browser, subject) => {
    const page = await target.newPage({baseURL});
    pages.push(page);
    if (subject) await page.context().addCookies([{url:baseURL,name:'fixture_subject',value:subject}]);
    await page.goto('/',{waitUntil:'domcontentloaded'});
    await page.getByRole('link',{name:'Sign in'}).click();
    await page.getByRole('button',{name:'Sign out'}).waitFor();
    return page;
  };
  const mutate = (page,path,body,method='POST') => page.evaluate(async ({path,body,method})=>{
    const response = await window.SDDP.sessionFetch(path,{method,headers:{'Content-Type':'application/json'},
      body:body===undefined ? undefined : JSON.stringify(body)});
    return {status:response.status,body:await response.text()};
  },{path,body,method});
  let projectPath;
  const testSubject = 'fixture-collab-'+crypto.randomUUID();
  try {
    const one = await login(browser,testSubject);
    const two = await login(secondBrowser,testSubject);
    const projects = '/api/v1/projects';
    const project = await mutate(one,projects,{name:'OIDC browser '+crypto.randomUUID()});
    assert.equal(project.status,201,project.body);
    const projectId = JSON.parse(project.body).id;
    projectPath = projects+'/'+projectId;
    const created = await mutate(one,projectPath+'/specifications',{title:'Shared RFC'});
    assert.ok([200,201].includes(created.status),created.body);
    const spec = JSON.parse(created.body);
    const view = '/specifications.html?projectId='+projectId+'&specification='+spec.id;
    const reader = await login(browser,'fixture-read-'+projectId);
    const documentPath = projectPath+'/specifications/'+spec.id;
    assert.equal((await reader.request.get(documentPath)).status(),200);
    const rejectedSubscription = await reader.evaluate(path=>new Promise((resolve,reject)=>{
      const url = new URL(path,location.href);
      url.protocol = location.protocol==='https:' ? 'wss:' : 'ws:';
      const socket = new WebSocket(url);
      const timer = setTimeout(()=>{socket.close();reject(new Error('Read-only WebSocket remained open'));},5000);
      socket.onmessage=()=>{clearTimeout(timer);socket.close();reject(new Error('Read-only WebSocket received draft data'));};
      socket.onclose=event=>{clearTimeout(timer);resolve(event.code);};
    }),documentPath+'/collaboration/'+spec.version);
    assert.equal(rejectedSubscription,1008);
    await reader.close();
    pages.pop();
    await Promise.all(pages.map(page=>page.goto(view)));
    const field = page=>page.locator('#fields textarea').first();
    await field(one).fill('Saved from the first browser');
    await two.waitForFunction(()=>document.querySelector('#fields textarea')?.value==='Saved from the first browser');
    await field(two).fill('Saved from the second browser');
    await one.waitForFunction(()=>document.querySelector('#fields textarea')?.value==='Saved from the second browser');
    await two.reload();
    assert.equal(await field(two).inputValue(),'Saved from the second browser');
    const rfc = projectPath+'/specifications/'+spec.id;
    const current = await one.request.get(rfc);
    const competing = (await current.json()).document;
    competing.blocks[0].markdown = 'Competing edit';
    const csrf = await (await one.request.get('/session')).json();
    const conflict = one.waitForResponse(response=>response.request().method()==='PATCH' && response.status()===412);
    await field(one).fill('Unsaved competing edit');
    const changed = await one.request.patch(rfc,{headers:{
      'If-Match':current.headers().etag,
      [csrf.header]:csrf.csrf
    },data:competing});
    assert.ok(changed.ok());
    await conflict;
    await one.getByRole('button',{name:'Merge independent block edits'}).click();
    await one.getByText('Both sessions changed the same block.',{exact:false}).waitFor();
    assert.equal(await field(one).inputValue(),'Unsaved competing edit');
    if (process.env.SDDP_COLLABORATION_ENABLED==='true') {
      await Promise.all(pages.map(page=>page.reload()));
      const join = async page => {
        await page.getByRole('button',{name:'Join live draft'}).click();
        await page.getByText('Live draft connected',{exact:true}).waitFor();
      };
      await Promise.all(pages.map(join));
      const preEdit = await field(one).inputValue();
      await Promise.all([
        field(one).fill('FIRST '+preEdit),
        field(two).fill(preEdit+' SECOND')
      ]);
      for (const page of pages) await page.waitForFunction(()=>document.querySelector('#fields textarea')?.value==='FIRST Competing edit SECOND');
      await one.getByRole('list',{name:'Participants'}).getByText(testSubject,{exact:false}).waitFor();
      await field(one).focus();
      await field(one).evaluate(area=>{
        area.setSelectionRange(0,5);
        area.dispatchEvent(new Event('select',{bubbles:true}));
      });
      await two.getByRole('list',{name:'Participants'}).getByText(/Block 1 · 0–5/).waitFor();
      await two.locator('.rfc-remote-cursor').first().waitFor();
      await one.getByRole('textbox',{name:'Discussion text'}).fill('Review the opening word');
      await one.getByRole('button',{name:'Add comment'}).click();
      await two.getByText('comment · Review the opening word').waitFor();
      const contract = one.locator('#fields textarea').nth(1);
      await contract.fill('```yaml\nproperties:\n  amount:\n    type: integer\n```');
      await two.waitForFunction(()=>document.querySelectorAll('#fields textarea')[1]?.value.includes('amount'));
      await one.getByRole('textbox',{name:'JSON Pointer'}).fill('/properties/amount');
      await one.getByRole('textbox',{name:'Discussion text'}).fill('Check amount type');
      await one.getByRole('button',{name:'Add comment'}).click();
      const pointerCard=two.locator('section.card').filter({has:two.getByText('comment · Check amount type · /properties/amount',{exact:true})}).last();
      await pointerCard.getByRole('button',{name:'Reply'}).first().click();
      await two.getByRole('textbox',{name:'Discussion text'}).fill('Nested reply');
      await two.getByRole('button',{name:'Add comment'}).click();
      await one.getByText('comment · Nested reply · /properties/amount').waitFor();
      await contract.fill('```yaml\nproperties: {}\n```');
      await pointerCard.getByRole('button',{name:'Anchor changed'}).first().waitFor();
      await field(one).focus();
      await field(one).evaluate(area=>{
        area.setSelectionRange(0,5);
        area.dispatchEvent(new Event('select',{bubbles:true}));
      });
      await one.getByRole('textbox',{name:'Discussion text'}).fill('START');
      await one.getByRole('button',{name:'Suggest edit'}).click();
      const peerAcceptance=pages.map(page=>page.getByRole('button',{name:'Accept proposal'}));
      await Promise.all(peerAcceptance.map(button=>button.waitFor()));
      await Promise.all(pages.map(page=>page.evaluate(()=>{
        [...document.querySelectorAll('button')].find(button=>button.textContent==='Accept proposal')?.click();
      })));
      await one.waitForFunction(()=>document.querySelector('#fields textarea')?.value==='START Competing edit SECOND');
      await two.waitForFunction(()=>document.querySelector('#fields textarea')?.value==='START Competing edit SECOND');
      await two.reload();
      await join(two);
      assert.equal(await field(two).inputValue(),'START Competing edit SECOND');
      await two.getByText('comment · Review the opening word').waitFor();
      const saved = one.waitForResponse(response=>response.request().method()==='PATCH');
      await one.getByRole('button',{name:'Save live revision'}).click();
      assert.equal((await saved).status(),200);
      await one.getByRole('button',{name:'Join live draft'}).waitFor();
      const savedDocument=(await (await one.request.get(rfc)).json()).document;
      assert.equal(savedDocument.blocks[0].markdown,'START Competing edit SECOND');
      assert.equal(savedDocument.discussions.length,4);
      const reply=savedDocument.discussions.find(item=>item.text==='Nested reply');
      assert.equal(reply.pointer,'/properties/amount');
      assert.equal(reply.parent,savedDocument.discussions.find(item=>item.text==='Check amount type').id);
      await two.reload();
      await Promise.all(pages.map(join));
    }
    const revoked = await mutate(one,'/api/v1/browser-sessions/revoke',{subject:testSubject});
    assert.equal(revoked.status,204,revoked.body);
    for (const page of pages) {
      await page.getByText('Access ended.',{exact:false}).waitFor();
      assert.equal(await page.locator('#fields').evaluate(node=>node.inert),true);
      assert.equal((await page.request.get(projectPath+'/specifications/'+spec.id)).status(),401);
    }
    assert.equal(await field(one).inputValue(),process.env.SDDP_COLLABORATION_ENABLED==='true'
      ? 'START Competing edit SECOND' : 'Unsaved competing edit');
    console.log('OIDC authorization code, cross-browser revisions and session revocation passed');
  } finally {
    if (projectPath) {
      const cleanup = await login();
      const deleted = await mutate(cleanup,projectPath,undefined,'DELETE');
      assert.equal(deleted.status,204,deleted.body);
    }
    await Promise.all([browser.close(),secondBrowser.close()]);
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
