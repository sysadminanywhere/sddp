const assert=require('node:assert/strict');
const {chromium}=require('playwright');

(async()=>{
  const origin=new URL(process.env.SDDP_TEST_ORIGIN);
  assert.ok(['127.0.0.1','localhost'].includes(origin.hostname));
  const issuer=process.env.SDDP_TEST_IDP_ISSUER;
  const authorization=issuer
    ? {Authorization:'Bearer '+(await (await fetch(issuer+'/fixture-token?subject=e1-format')).json()).token}
    : {};
  const browser=await chromium.launch({channel:process.env.SDDP_BROWSER_CHANNEL});
  const page=await browser.newPage({baseURL:origin.origin,extraHTTPHeaders:authorization});
  // The local override lets this check run before deployment of the static files.
  const staticRoot=process.env.SDDP_TEST_STATIC_ROOT;
  if (staticRoot) {
    await page.route('**/specifications.js',r=>r.fulfill({path:staticRoot+'/specifications.js',contentType:'text/javascript'}));
    await page.route('**/spec-editor/editor.js',r=>r.fulfill({path:staticRoot+'/spec-editor/editor.js',contentType:'text/javascript'}));
  }
  let base;
  try {
    const project=await page.request.post('/api/v1/projects',{data:{name:'E1 formatting '+crypto.randomUUID()}});
    assert.ok(project.ok(),await project.text());
    const id=(await project.json()).id;
    base='/api/v1/projects/'+id;
    const spec=await (await page.request.post(base+'/specifications',{data:{title:'Formatting check'}})).json();
    const api=base+'/specifications/'+spec.id;
    const first=await page.request.get(api);
    const doc=(await first.json()).document;
    doc.blocks[0].markdown='* one\n* two\n';
    const saved=await page.request.patch(api,{data:doc,headers:{'If-Match':first.headers().etag}});
    assert.ok(saved.ok(),await saved.text());
    await page.goto('/specifications.html?projectId='+id+'&specification='+spec.id);
    await page.getByRole('button',{name:'Rich view'}).press('Enter');
    const summary=page.getByText('Compare Markdown formatting before editing',{exact:true}).first();
    await summary.click();
    const previews=summary.locator('..').locator('pre');
    assert.match(await previews.first().innerText(),/\* one/);
    assert.notEqual(await previews.first().innerText(),await previews.last().innerText());
    const unchanged=await (await page.request.get(api)).json();
    assert.equal(unchanged.version,2);
    assert.equal(unchanged.document.blocks[0].markdown,doc.blocks[0].markdown);

    const editor=page.getByRole('textbox',{name:'Block 1',exact:true});
    await editor.scrollIntoViewIfNeeded();
    await editor.evaluate(element=>{
      const transfer=new DataTransfer();
      transfer.setData('text/html','<img src=x onerror="window.unsafeMarkup=true">');
      element.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:transfer}));
      const rect=element.getBoundingClientRect();
      element.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer,
        clientX:rect.left+10,clientY:rect.top+10}));
    });
    assert.equal(await editor.locator('img').count(),0);
    assert.equal(await page.evaluate(()=>window.unsafeMarkup),undefined);
    assert.equal((await (await page.request.get(api)).json()).version,2);
    await page.evaluate(()=>localStorage.setItem('sddp.language','ru'));
    await page.reload();
    await page.getByRole('button',{name:'Визуальный режим'}).press('Enter');
    await page.getByText('Сравнить форматирование Markdown до правки',{exact:true}).first().press('Enter');
    await page.getByText('Сохранённый Markdown',{exact:true}).first().waitFor();
    // A concurrent save must give localized feedback and preserve the local draft.
    await page.getByRole('button',{name:'Markdown',exact:true}).press('Enter');
    const head=await page.request.get(api);
    const concurrent=(await head.json()).document;
    concurrent.blocks[1].markdown+='\nУдалённая правка';
    const updated=await page.request.patch(api,{data:concurrent,headers:{'If-Match':head.headers().etag}});
    assert.ok(updated.ok());
    const local=page.locator('#fields textarea').first();
    await local.fill('Локальная правка');
    await page.getByText('Конфликт. Сравните и выгрузите текст до перезагрузки.',{exact:false}).waitFor();
    assert.equal(await local.inputValue(),'Локальная правка');
    await page.reload();
    await local.waitFor();
    const mergeBase=await page.request.get(api);
    const remote=(await mergeBase.json()).document;
    remote.blocks[0].markdown=remote.blocks[0].markdown.replace('two','remote');
    assert.ok((await page.request.patch(api,{data:remote,headers:{'If-Match':mergeBase.headers().etag}})).ok());
    await local.fill('* local\n* two\n');
    const merge=page.getByRole('button',{name:'Объединить независимые правки блоков'});
    await merge.click();
    await page.waitForFunction(()=>document.querySelector('#feedback').textContent==='Сохранено');
    const merged=await (await page.request.get(api)).json();
    assert.equal(merged.document.blocks[0].markdown,'* local\n* remote\n');
    const overlapBase=await page.request.get(api);
    const overlap=(await overlapBase.json()).document;
    overlap.blocks[0].markdown=overlap.blocks[0].markdown.replace('local','server');
    assert.ok((await page.request.patch(api,{data:overlap,headers:{'If-Match':overlapBase.headers().etag}})).ok());
    await local.fill('* browser\n* remote\n');
    await merge.click();
    await page.getByText('Оба сеанса изменили один блок. Сравните правки перед сохранением.').waitFor();
    assert.equal(await local.inputValue(),'* browser\n* remote\n');
    await page.getByRole('combobox',{name:'Разрешить правки блока 1'}).selectOption('local');
    await page.getByRole('button',{name:'Сохранить разрешённые правки'}).click();
    await page.waitForFunction(()=>document.querySelector('#feedback').textContent==='Сохранено');
    assert.equal((await (await page.request.get(api)).json()).document.blocks[0].markdown,'* browser\n* remote\n');
    const failSave=route=>route.request().method()==='PATCH' ? route.fulfill({status:500}) : route.continue();
    await page.route(origin.origin+api,failSave);
    for (const [language, message] of [
      ['en','Request failed. Export local edits before reloading.'],
      ['ru','Ошибка запроса. Перед перезагрузкой выгрузите локальные изменения.']
    ]) {
      await page.evaluate(value=>localStorage.setItem('sddp.language',value),language);
      await page.reload();
      await local.waitFor();
      const documentTab=page.locator('#specification-tab');
      const architectureTab=page.locator('#architecture');
      await documentTab.press('ArrowRight');
      assert.equal(await architectureTab.getAttribute('aria-selected'),'true');
      assert.ok(await architectureTab.evaluate(element=>element===document.activeElement));
      await architectureTab.press('Home');
      assert.equal(await documentTab.getAttribute('aria-selected'),'true');
      await local.fill('Local text after '+language+' save error');
      await page.getByText(message,{exact:false}).waitFor();
      assert.equal(await local.inputValue(),'Local text after '+language+' save error');
    }
    console.log('Edge EN/RU formatting, keyboard navigation, HTML-only paste/drop, conflict and server errors passed');
  } finally {
    if (base) await page.request.delete(base);
    await browser.close();
  }
})().catch(err=>{console.error(err);process.exitCode=1});
