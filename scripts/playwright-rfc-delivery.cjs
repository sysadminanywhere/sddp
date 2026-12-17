const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {chromium} = require('playwright');

(async () => {
  const origin = 'http://127.0.0.1:18746';
  const project = process.env.SDDP_TEST_DELIVERY_PROJECT;
  assert.match(project,/^[0-9a-f-]{36}$/);
  const seed = JSON.parse(readFileSync(process.env.SDDP_TEST_DELIVERY_CHECKPOINT,'utf8'));
  const browser = await chromium.launch({channel:process.env.SDDP_BROWSER_CHANNEL});
  try {
    const page = await browser.newPage({baseURL:origin});
    const spec = '/specifications.html?projectId='+project+'&specification='+seed.specification;
    await page.goto('/');
    await page.getByRole('link',{name:'Sign in'}).click();
    await page.getByRole('button',{name:'Sign out'}).waitFor();
    await page.goto(spec);
    await page.getByRole('tab',{name:'Reviews'}).click();
    await page.getByRole('combobox',{name:'Review'}).selectOption(seed.review);
    const tasks = page.getByRole('textbox',{name:'Task titles, one per line'});
    await tasks.fill('REQ-001 | Contract\nREQ-002 | Payment\nREQ-003 | Notification\nREQ-004 | Integration tests');
    await page.getByRole('button',{name:'Prepare delivery plan'}).click();
    const contract = page.locator('details').filter({has:page.getByText('openapi.yaml',{exact:true})});
    await contract.locator('summary').click();
    await contract.locator('pre').getByText('Create payment',{exact:false}).waitFor();
    const confirm = page.getByRole('button',{name:'Confirm this delivery plan'});
    page.once('dialog',dialog=>dialog.dismiss());
    await confirm.click();
    assert.equal(await page.getByRole('button',{name:'Run delivery action'}).count(),0);
    page.once('dialog',dialog=>dialog.accept());
    await confirm.click();
    const rowFor = text => page.locator('#reviews-panel .button-row').filter({hasText:text});
    const gitlab = rowFor('GITLAB');
    await gitlab.getByRole('button',{name:'Run delivery action'}).click();
    await gitlab.getByRole('button',{name:'Reconcile'}).click();
    await gitlab.getByRole('link',{name:'Open result'}).waitFor();
    for (const title of ['Contract','Payment','Notification','Integration tests']) {
      const row = rowFor('YOUTRACK · '+title);
      await row.getByRole('button',{name:'Run delivery action'}).click();
      if (title==='Notification') {
        await row.getByText('HTTP 429',{exact:false}).waitFor();
        await row.getByRole('button',{name:'Run delivery action'}).click();
      }
      await row.getByRole('link',{name:'Open result'}).waitFor();
    }
    await page.getByText('Requirement traceability',{exact:true}).click();
    const requirement = page.getByText('REQ-001 → Contract',{exact:false});
    await requirement.getByRole('link',{name:'Open task'}).waitFor();
    await requirement.getByRole('link',{name:'MR for this plan'}).waitFor();
    const delivery='/api/v1/projects/'+project+seed.delivery;
    const state=await (await page.request.get(delivery)).json();
    const git=state.actions.find(action=>action.kind==='GITLAB');
    const reports=delivery+'/plans/'+state.plan.id;
    const session=await (await page.request.get('/session')).json();
    const headers={[session.header]:session.csrf};
    const ci={runId:'browser-ci',sha:git.source_sha,candidate:state.plan.payload.candidate,testsPassed:true,
      openapi:state.plan.payload.files.find(file=>file.path==='openapi.yaml').content,
      checks:[{name:'Payment contract test',requirement:'REQ-001',passed:true,url:git.external_url+'#payment-test'}]};
    const reported=await page.request.post(reports+'/ci',{data:ci,headers});
    assert.ok(reported.ok(),await reported.text());
    const release=await page.request.post(reports+'/releases',{headers,data:{
      runId:ci.runId,sha:ci.sha,candidate:ci.candidate,version:'v1.0.0',releaseUrl:git.external_url+'#release',
      deploymentId:'browser-deploy',environment:'DEV',status:'SUCCEEDED',deploymentUrl:git.external_url+'#deploy'
    }});
    assert.ok(release.ok(),await release.text());
    await page.reload();
    await page.getByRole('tab',{name:'Reviews'}).click();
    await page.getByRole('combobox',{name:'Review'}).selectOption(seed.review);
    await page.getByText('Requirement traceability',{exact:true}).click();
    await page.getByRole('link',{name:'v1.0.0',exact:true}).waitFor();
    await page.getByRole('link',{name:'DEV · SUCCEEDED',exact:true}).waitFor();
    const pack = page.getByRole('link',{name:'Download development package'});
    const url = await pack.getAttribute('href');
    const first = await page.request.get(url);
    const second = await page.request.get(url);
    assert.ok(first.ok());
    assert.match(first.headers()['content-type'],/application\/zip/);
    assert.deepEqual(await first.body(),await second.body());
    const download = page.waitForEvent('download');
    await pack.click();
    await (await download).saveAs(process.env.SDDP_TEST_DELIVERY_ZIP);
    const topology=await (await page.request.get('/api/v1/projects/'+project+'/topology?environment=DEV')).json();
    const connection=topology.edges.find(edge=>edge.source===seed.source);
    assert.ok(connection,'Expected the reviewed DEV connection');
    await page.goto('/graph.html?projectId='+project+'&environment=DEV');
    const edge=page.getByTestId('rf__edge-'+connection.id).locator('.react-flow__edge-interaction');
    await edge.waitFor({state:'attached'});
    const midpoint=await edge.evaluate(path=>{
      const point=path.getPointAtLength(path.getTotalLength()/2).matrixTransform(path.getScreenCTM());
      return {x:point.x,y:point.y};
    });
    await page.mouse.click(midpoint.x,midpoint.y);
    await page.locator('#selectedConnection a[href*="review='+seed.review+'"]').click();
    const selectedReview=page.getByRole('combobox',{name:'Review'});
    await selectedReview.waitFor();
    assert.equal(await selectedReview.inputValue(),seed.review);
    console.log('Browser delivery, OpenAPI preview, recovery, ZIP and graph-to-review navigation passed');
  } finally {
    await browser.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
