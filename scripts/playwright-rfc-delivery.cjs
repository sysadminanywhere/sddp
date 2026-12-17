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
    console.log('Browser delivery, discard, OpenAPI preview, retry, trace and deterministic ZIP passed');
  } finally {
    await browser.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
