const assert=require('node:assert/strict');
const {chromium}=require('playwright');

(async()=>{
  const origin=new URL(process.env.SDDP_TEST_ORIGIN);
  assert.ok(['127.0.0.1','localhost'].includes(origin.hostname));
  const browser=await chromium.launch({channel:process.env.SDDP_BROWSER_CHANNEL});
  const pages=[];
  let projectPath;
  const login=async subject=>{
    const context=await browser.newContext({baseURL:origin.origin});
    await context.addCookies([{name:'fixture_subject',value:subject,url:origin.origin}]);
    const page=await context.newPage();
    pages.push(page);
    await page.goto('/');
    await page.getByRole('link',{name:'Sign in'}).click();
    await page.getByRole('button',{name:'Sign out'}).waitFor();
    const session=await (await page.request.get('/session')).json();
    assert.equal(session.subject,subject);
    return page;
  };
  const send=async (page,path,data,method='POST')=>{
    const session=await (await page.request.get('/session')).json();
    const response=await page.request.fetch(path,{method,data,headers:{[session.header]:session.csrf}});
    assert.ok(response.ok(),await response.text());
    return response.status()===204 ? undefined : response.json();
  };
  try {
    const owner=await login('review-owner');
    const analyst=await login('review-analyst');
    const lead=await login('review-lead');
    const project=await send(owner,'/api/v1/projects',{name:'UI review '+crypto.randomUUID()});
    projectPath='/api/v1/projects/'+project.id;
    const spec=await send(owner,projectPath+'/specifications',{title:'Shared review'});
    const source=await send(owner,projectPath+'/services',{name:'Orders',serviceType:'CORE'});
    const target=await send(owner,projectPath+'/services',{name:'Billing',serviceType:'CORE'});
    await send(owner,projectPath+'/services/'+target.id+'/owner',{name:'Billing team',url:'https://example.test/team'},'PUT');
    await send(owner,projectPath+'/knowledge/billing-standard',{kind:'STANDARD',title:'Billing standard',content:'Use minor currency units.'},'PUT');
    await send(owner,projectPath+'/knowledge/billing-glossary',{kind:'GLOSSARY',title:'Billing glossary',content:'Payment: a movement of funds.'},'PUT');
    const contract=await send(owner,projectPath+'/services/'+target.id+'/apis',{
      name:'pay',version:'1',pattern:'REQUEST_RESPONSE',requestSchema:{type:'object',properties:{}}
    });
    const set=await send(owner,projectPath+'/specifications/'+spec.id+'/change-sets?version=1',{});
    await send(owner,projectPath+'/change-sets/'+set.id+'/operations',{connectionId:crypto.randomUUID(),connection:{
      environment:'DEV',sourceServiceId:source.id,targetServiceId:target.id,targetApiId:contract.id,
      transportType:'REST',connectionSettings:{host:'billing',port:8080,target_endpoint:'/payment'}
    }});
    const view='/specifications.html?projectId='+project.id+'&specification='+spec.id;
    const open=async page=>{
      await page.goto(view);
      await page.getByRole('tab',{name:'Reviews'}).click();
    };
    await open(owner);
    await owner.getByRole('searchbox',{name:'Search project knowledge'}).fill('Billing');
    await owner.getByRole('button',{name:'Search',exact:true}).click();
    const knowledge=owner.locator('#knowledge-results');
    await knowledge.getByRole('link',{name:'Billing',exact:true}).waitFor();
    await knowledge.getByText('Billing standard · STANDARD',{exact:true}).click();
    await knowledge.locator('details pre').getByText('Use minor currency units.',{exact:true}).waitFor();
    await knowledge.getByText('Billing glossary · GLOSSARY',{exact:true}).waitFor();
    await owner.getByRole('button',{name:'Submit for review'}).click();
    await owner.locator('#reviews-panel').getByText('IN_REVIEW',{exact:true}).waitFor();
    await owner.getByText('Pending approvals · Analyst, Tech lead',{exact:true}).waitFor();
    await owner.getByRole('link',{name:'Billing team'}).waitFor();
    for (const [page,role] of [[analyst,'ANALYST'],[lead,'TECH_LEAD']]) {
      await open(page);
      await page.getByRole('combobox',{name:'Reviewer role'}).selectOption(role);
      await page.getByRole('textbox',{name:'Decision reason'}).fill('Verified '+role);
      await page.getByRole('button',{name:'Approve candidate'}).click();
      await page.getByText('Verified '+role,{exact:false}).waitFor();
    }
    await lead.locator('#reviews-panel').getByText('APPROVED',{exact:true}).waitFor();
    await lead.getByRole('button',{name:'Apply approved changes'}).click();
    await lead.locator('#reviews-panel').getByText('APPLIED',{exact:true}).waitFor();
    await lead.getByRole('button',{name:'Preview delivery files'}).click();
    await lead.locator('[data-delivery-preview] summary').filter({hasText:'.architecture.json'}).waitFor();
    const topology=await (await owner.request.get(projectPath+'/topology?environment=DEV')).json();
    assert.equal(topology.edges.length,1);
    assert.equal(topology.edges[0].targetApiId,contract.id);
    const prod=await (await owner.request.get(projectPath+'/topology?environment=PROD')).json();
    assert.deepEqual(prod.edges,[]);
    const review=await lead.getByRole('combobox',{name:'Review'}).inputValue();
    const repeated=await send(owner,projectPath+'/rfc-reviews/'+review+'/apply',{});
    assert.equal(repeated.application_result.irVerified,true);
    assert.equal((await (await owner.request.get(projectPath+'/topology?environment=DEV')).json()).edges.length,1);
    const delivery=await (await owner.request.get(projectPath+'/rfc-reviews/'+review+'/delivery-preview')).json();
    assert.equal(delivery.files.length,2);
    assert.equal(JSON.parse(delivery.files[1].content).application.irVerified,true);
    console.log('RFC review UI, approval, application, retry and delivery preview passed');
  } finally {
    if (projectPath && pages.length) await send(pages[0],projectPath,undefined,'DELETE');
    await browser.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
