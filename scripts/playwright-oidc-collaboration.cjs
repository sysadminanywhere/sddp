const assert = require('node:assert/strict');
const {chromium} = require('playwright');

(async () => {
  const browser = await chromium.launch({channel:process.env.SDDP_BROWSER_CHANNEL});
  const baseURL = 'http://127.0.0.1:18746';
  const pages = [];
  const login = async () => {
    const page = await browser.newPage({baseURL});
    pages.push(page);
    await page.goto('/');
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
  try {
    const one = await login();
    const two = await login();
    const projects = '/api/v1/projects';
    const project = await mutate(one,projects,{name:'OIDC browser '+crypto.randomUUID()});
    assert.equal(project.status,201,project.body);
    const projectId = JSON.parse(project.body).id;
    projectPath = projects+'/'+projectId;
    const created = await mutate(one,projectPath+'/specifications',{title:'Shared RFC'});
    assert.ok([200,201].includes(created.status),created.body);
    const spec = JSON.parse(created.body);
    const view = '/specifications.html?projectId='+projectId+'&specification='+spec.id;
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
    const revoked = await mutate(one,'/api/v1/browser-sessions/revoke',{subject:'fixture-user'});
    assert.equal(revoked.status,204,revoked.body);
    for (const page of pages) {
      await page.getByText('Access ended.',{exact:false}).waitFor();
      assert.equal(await page.locator('#fields').evaluate(node=>node.inert),true);
      assert.equal((await page.request.get(projectPath+'/specifications/'+spec.id)).status(),401);
    }
    assert.equal(await field(one).inputValue(),'Unsaved competing edit');
    console.log('OIDC authorization code, cross-browser revisions and session revocation passed');
  } finally {
    if (projectPath) {
      // The fixture uses second-resolution ID token issue times.
      await new Promise(resolve=>setTimeout(resolve,1100));
      const cleanup = await login();
      const deleted = await mutate(cleanup,projectPath,undefined,'DELETE');
      assert.equal(deleted.status,204,deleted.body);
    }
    await browser.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
