const assert = require('node:assert/strict');
const {createServer} = require('node:http');
const {chromium} = require('playwright');

(async () => {
  const origin=new URL(process.env.SDDP_TEST_ORIGIN);
  assert.ok(['127.0.0.1','localhost'].includes(origin.hostname));
  const requests=[];
  const providerPort=Number(process.env.SDDP_TEST_AI_PORT ?? 18752);
  let nextResponse;
  let releaseFirstStream;
  let firstStream=new Promise(resolve=>{ releaseFirstStream=resolve; });
  const provider=createServer(async (req,res)=>{
    let data='';
    for await (const chunk of req) data+=chunk;
    const request=JSON.parse(data);
    requests.push(request);
    if (nextResponse) {
      const fixture=nextResponse;
      nextResponse=undefined;
      await fixture(res);
      return;
    }
    if (request.stream) {
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      res.write('data: '+JSON.stringify({choices:[{delta:{content:'## Proposed '}}]})+'\n\n');
      if (firstStream) { const wait=firstStream; firstStream=null; await wait; }
      res.end('data: '+JSON.stringify({choices:[{delta:{content:'requirement'}}]})+'\n\ndata: [DONE]\n\n');
      return;
    }
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({
      choices:[{message:{content:'## Proposed requirement'}}]
    }));
  });
  await new Promise((resolve,reject)=>provider.once('error',reject).listen(providerPort,'127.0.0.1',resolve));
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
    await page.getByText('LOCAL · 127.0.0.1:'+providerPort+' · fixture').waitFor();
    await page.getByRole('combobox',{name:'AI skill version'}).selectOption({label:'Draft OpenAPI · v1'});
    await page.getByRole('button',{name:'Generate proposal'}).click();
    try {
      await page.waitForFunction(()=>document.querySelector('[data-ai-ghost]')?.textContent==='## Proposed ');
      assert.equal(await page.getByRole('button',{name:'Accept AI proposal'}).count(),0);
    } finally { releaseFirstStream(); }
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
    nextResponse=res=>res.writeHead(503).end('offline');
    const failed=page.waitForResponse(response=>response.url().endsWith('/ai-stream'));
    await page.getByRole('button',{name:'Generate proposal'}).click();
    assert.equal((await failed).status(),200);
    await page.getByText('AI provider did not return a usable proposal',{exact:false}).waitFor();
    await page.getByRole('button',{name:'AI run history'}).click();
    await page.locator('#ai-preview').getByText(/draft-openapi v1 .*FAILED/).waitFor();
    const stale=await page.request.post(route+'/ai-proposals',{data:{block:spec.document.blocks[0].id,
      revision:spec.version,skill:'draft-openapi',version:1,allowRemote:false}});
    assert.equal(stale.status(),409);
    assert.equal(requests.length,3);
    const history=await (await page.request.get(route+'/ai-runs')).json();
    assert.equal(history.length,3);
    assert.ok(history.every(row=>!JSON.stringify(row).includes('Proposed requirement')));
    let releaseProvider;
    let providerStarted;
    const waiting=new Promise(resolve=>{ providerStarted=resolve; });
    const release=new Promise(resolve=>{ releaseProvider=resolve; });
    nextResponse=async res=>{
      providerStarted();
      await release;
      res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({
        choices:[{message:{content:'Stale suggestion'}}]
      }));
    };
    const latest=await page.request.get(route);
    const savedRfc=await latest.json();
    const inFlight=page.request.post(route+'/ai-proposals',{data:{block:spec.document.blocks[0].id,
      revision:savedRfc.version,skill:'draft-openapi',version:1,allowRemote:false}});
    try {
      await waiting;
      savedRfc.document.blocks[0].markdown='Newer manual edit!';
      const changed=await page.request.patch(route,{data:savedRfc.document,headers:{'If-Match':latest.headers().etag}});
      assert.equal(changed.status(),200);
    } finally { releaseProvider(); }
    assert.equal((await inFlight).status(),409);
    assert.equal((await (await page.request.get(route+'/ai-runs')).json())[0].status,'STALE');
    await page.reload();
    const peer=await browser.newPage({baseURL:origin.origin});
    await peer.goto(page.url());
    async function join(participant) {
      await participant.getByRole('button',{name:'Open shared draft'}).or(participant.getByRole('button',{name:'Join live draft'})).click();
      await participant.getByText('Live draft connected',{exact:true}).waitFor();
    }
    await Promise.all([join(page),join(peer)]);
    await page.getByText('AI skills',{exact:true}).click();
    await page.getByRole('button',{name:'Generate proposal'}).click();
    await page.getByRole('button',{name:'Share AI proposal'}).click();
    await peer.getByText('AI · pending · ## Proposed requirement',{exact:true}).waitFor();
    await peer.getByRole('button',{name:'Reject proposal',exact:true}).click();
    await page.getByText('AI · rejected · ## Proposed requirement',{exact:true}).waitFor();
    assert.equal(await page.getByRole('textbox',{name:'Live block 1'}).inputValue(),'Newer manual edit!');
    await page.getByRole('button',{name:'Generate proposal'}).click();
    await page.getByRole('button',{name:'Share AI proposal'}).click();
    await peer.getByText('AI · pending · ## Proposed requirement',{exact:true}).waitFor();
    await peer.getByRole('textbox',{name:'Live block 2'}).fill('Independent human edit');
    await page.waitForFunction(()=>document.querySelectorAll('#fields textarea')[1]?.value==='Independent human edit');
    await peer.getByRole('textbox',{name:'Edit replacement'}).fill('Reviewed AI text');
    await peer.getByRole('button',{name:'Accept proposal',exact:true}).click();
    await page.getByText('AI · accepted · Reviewed AI text',{exact:true}).waitFor();
    await page.getByRole('button',{name:'Save live revision'}).click();
    await page.waitForFunction(async ({route,revision})=>(await (await fetch(route)).json()).version>revision,
      {route,revision:savedRfc.version+1});
    const shared=(await (await page.request.get(route)).json()).document;
    assert.equal(shared.blocks[0].markdown,'Reviewed AI text');
    assert.equal(shared.blocks[1].markdown,'Independent human edit');
    assert.equal(shared.discussions.find(item=>item.state==='accepted')?.aiRun?.length,36);
    assert.equal(shared.discussions.find(item=>item.state==='rejected')?.aiRun?.length,36);
    console.log('Versioned AI skills, stale-run protection and shared AI proposal review passed');
  } finally {
    if (page && project) await page.request.delete(api+'/'+project);
    if (browser) await browser.close();
    provider.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
