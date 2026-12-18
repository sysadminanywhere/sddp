import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const origin = new URL(process.env.SDDP_TEST_ORIGIN);
if (!['localhost', '127.0.0.1'].includes(origin.hostname)) throw Error('Use an isolated local server');
const projects = new URL('/api/v1/projects', origin);
const created = [];
async function createProject() {
  const response = await fetch(projects, {
    method: 'POST', headers: {'Content-Type':'application/json'},
    body: JSON.stringify({name:'rfc204-' + randomUUID()})
  });
  assert.equal(response.status, 201);
  const url = projects + '/' + (await response.json()).id;
  created.push(url);
  return url + '/specifications';
}

try {
  const trial = process.env.SDDP_TRIAL_TEST_PROJECT;
  const base = trial ? projects+'/'+trial+'/specifications' : await createProject();
  const other = await createProject();
  const response = await fetch(base, {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({title:'RFC-204',russian:true})
  });
  assert.ok(response.ok, String(response.status));
  const spec = await response.json();
  assert.equal(spec.document.blocks.length,5);
  const url = base + '/' + spec.id;
  for (const [template,heading] of [['adr','Context'],['integration','Participants'],['change-request','Reason']]) {
    const result = await fetch(base,{method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({title:template,template})});
    assert.equal((await result.json()).document.blocks[0].markdown.trim(),'## '+heading);
  }
  const save = (body,tag=response.headers.get('etag')) => fetch(url,{
    method:'PATCH', headers:{'Content-Type':'application/json','If-Match':tag},body:JSON.stringify(body)
  });
  const doc = structuredClone(spec.document);
  doc.blocks[0].markdown += 'REQ-001';
  const results = await Promise.all([save(doc),save(spec.document)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,412]);
  const current = await fetch(url);
  assert.deepEqual((await current.json()).document,results[0].ok ? doc : spec.document);
  assert.deepEqual(await (await fetch(url+'?version=1')).json(),spec);
  assert.equal((await fetch(other+'/'+spec.id)).status,404);
  const search = await (await fetch(base+'/search?q=RFC-204')).json();
  assert.equal(search[0].id,spec.id);
  assert.deepEqual(await (await fetch(other+'/search?q=RFC-204')).json(),[]);
  assert.equal((await save({...doc,blocks:[doc.blocks[0],doc.blocks[0]]},current.headers.get('etag'))).status,400);
  assert.equal((await (await fetch(url+'/revisions')).json()).length,2);
  let rfcRevision = 2;
  const capture = async () => {
    const r = await fetch(url+'/change-sets?version='+rfcRevision,{method:'POST'});
    assert.ok(r.ok,await r.clone().text());
    return r.json();
  };
  const [first,second] = await Promise.all([capture(),capture()]);
  assert.equal(first.id,second.id);
  const path = '/change-sets/'+first.id+'/preview';
  const project = base.slice(0,-'/specifications'.length);
  const preview = async () => (await fetch(project+path)).json();
  assert.deepEqual(await preview(),{changes:[],stale:false,proposals:[]});
  assert.equal((await fetch(other.slice(0,-'/specifications'.length)+path)).status,404);
  const service = await fetch(project+'/services',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({name:'Billing',serviceType:'CORE'})});
  assert.ok(service.ok);
  const drift = await preview();
  assert.equal(drift.stale,true);
  assert.equal(drift.changes[0].current.name,'Billing');
  assert.notEqual((await capture()).base_id,first.base_id);
  const post = async (path,body,headers={}) => {
    const r = await fetch(project+path,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
    assert.ok(r.ok,path+' '+await r.clone().text());
    return r.json();
  };
  const target = await service.json();
  const source = await post('/services',{name:'Orders',serviceType:'CORE'});
  const createApi = (version,serviceId=target.id) => post('/services/'+serviceId+'/apis',{
    name:'pay',version,pattern:'REQUEST_RESPONSE',requestSchema:{type:'object',properties:{amount:{type:'integer'}}}
  });
  const v1 = await createApi('1');
  const v2 = await createApi('2');
  const sourceApi = await createApi('1',source.id);
  const edge = await post('/connections',{environment:'DEV',sourceServiceId:source.id,
    targetServiceId:target.id,sourceApiId:sourceApi.id,targetApiId:v1.id,transportType:'REST',
    connectionSettings:{host:'billing',port:8080,target_endpoint:'/payments'}});
  const gateway = await post('/services',{name:'Gateway',serviceType:'CORE'});
  const upstreamEdge = await post('/connections',{environment:'DEV',sourceServiceId:gateway.id,
    targetServiceId:source.id,targetApiId:sourceApi.id,transportType:'REST',
    connectionSettings:{host:'orders',port:8080,target_endpoint:'/orders'}});
  const gatewayApi = await createApi('1',gateway.id);
  await post('/connections',{environment:'DEV',sourceServiceId:source.id,targetServiceId:gateway.id,
    targetApiId:gatewayApi.id,transportType:'REST',connectionSettings:{host:'gateway',port:8080,target_endpoint:'/events'}});
  const anchorSet = await capture();
  const currentRfc = await fetch(url);
  const linkedRfc = (await currentRfc.json()).document;
  const linkedBlock = randomUUID();
  linkedRfc.blocks.push({id:linkedBlock,markdown:'/openapi '+anchorSet.id+' '+v2.id+' REQ-001'});
  assert.equal((await save(linkedRfc,currentRfc.headers.get('etag'))).status,200);
  rfcRevision++;
  const set = await capture();
  const positions = await Promise.all([source,target].map((node,index)=>fetch(project+'/services/'+node.id+'/position',{
    method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({positionX:40+index*100,positionY:70})
  })));
  assert.deepEqual(positions.map(result=>result.status),[200,200]);
  assert.deepEqual(await positions[1].json(),{positionX:140,positionY:70});
  const unchanged = await (await fetch(project+'/change-sets/'+set.id+'/preview')).json();
  assert.equal(unchanged.stale,false);
  const savedTarget = await (await fetch(project+'/services/'+target.id)).json();
  assert.equal(savedTarget.name,'Billing');
  assert.equal(savedTarget.positionX,140);
  const before = await post('/snapshot',{});
  const operation = {connectionId:edge.id,rebind:{expectedTargetApiId:v1.id,targetApiId:v2.id}};
  const resource = '/change-sets/'+set.id;
  assert.equal((await post(resource+'/operations',operation)).targetApiId,v2.id);
  const diff = async env => (await fetch(project+resource+'/preview?environment='+env)).json();
  assert.equal((await diff('DEV')).proposals[0].targetApiId,v2.id);
  assert.equal((await diff('PROD')).proposals.length,0);
  const discard = resource+'/operations/'+edge.id;
  assert.equal((await fetch(other.slice(0,-'/specifications'.length)+discard,{method:'DELETE'})).status,404);
  assert.equal((await fetch(project+discard,{method:'DELETE'})).status,204);
  assert.equal((await diff('DEV')).proposals.length,0);
  const add = body => post(resource+'/operations',body);
  const local = randomUUID();
  const draft = {connectionId:local,version:{serviceId:target.id,apiId:v2.id,request:{
    version:'3',pattern:'REQUEST_RESPONSE',requestSchema:{type:'object',properties:{amount:{type:'string'}}}
  }}};
  assert.equal((await add(draft)).id,local);
  const conflict = async body => assert.equal((await fetch(project+resource+'/operations',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})).status,409);
  await conflict({...draft,connectionId:randomUUID()});
  await conflict({...draft,connectionId:source.id});
  const localEdge = randomUUID();
  const newConnection = {connectionId:localEdge,connection:{environment:'DEV',sourceServiceId:source.id,
    targetServiceId:target.id,targetApiId:local,transportType:'REST',
    connectionSettings:{host:'billing',port:8080,target_endpoint:'/v3/payments'}}};
  assert.equal((await add(newConnection)).targetApi,'pay v3');
  await add({connectionId:edge.id,mapping:{mappingRules:{target_api:'pay v1',transformations:[]}}});
  assert.deepEqual((await diff('DEV')).proposals.map(p=>p.operation).sort(),
    ['ADD_API_VERSION','ADD_CONNECTION','UPDATE_MAPPING']);
  assert.deepEqual((await diff('PROD')).proposals.map(p=>p.id),[local]);
  const projectIr = async environment => {
    const response = await fetch(project+resource+'/ir?environment='+environment);
    assert.ok(response.ok,await response.clone().text());
    return response.json();
  };
  assert.match(JSON.stringify(await projectIr('DEV')),/\/v3\/payments/);
  assert.doesNotMatch(JSON.stringify(await projectIr('PROD')),/\/v3\/payments/);
  const checks = async () => (await fetch(project+resource+'/checks?environment=DEV')).json();
  const freshChecks = await checks();
  assert.equal(freshChecks[0].status,'PASSED');
  assert.ok(freshChecks.some(item=>item.code==='TYPE_DOMAIN' && item.source==='/request/properties/amount/type'));
  const healthResponse = await fetch(project+resource+'/health?environment=DEV&revision='+rfcRevision);
  assert.ok(healthResponse.ok,await healthResponse.clone().text());
  const health = await healthResponse.json();
  assert.match(health.candidate,/^[a-f0-9]{64}$/);
  const checkRoute=resource+'/health/runs?environment=DEV&revision='+rfcRevision;
  const recorded=await post(checkRoute,{});
  assert.equal(recorded.candidate,health.candidate);
  assert.equal(recorded.policyVersion,'rfc-review-v1');
  const history=await (await fetch(project+resource+'/health/runs')).json();
  assert.deepEqual(history[0],recorded);
  assert.equal((await fetch(other.slice(0,-'/specifications'.length)+resource+'/health/runs')).status,404);
  assert.ok(health.findings.some(item=>item.finding.code==='TYPE_DOMAIN' &&
    item.graphObject===target.id && item.blocks.includes(linkedBlock)));
  const ai = await (await fetch(base+'/ai-skills')).json();
  assert.ok(ai.skills.some(item=>item.key==='draft-openapi' && item.version===1));
  if (ai.provider.mode==='DISABLED') {
    assert.equal((await fetch(url+'/ai-proposals',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({block:linkedBlock,revision:rfcRevision,skill:'draft-openapi',version:1,allowRemote:false})})).status,409);
  }
  const owner=await fetch(project+'/services/'+gateway.id+'/owner',{method:'PUT',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'Gateway team',url:'https://example.test/gateway'})});
  assert.equal(owner.status,204);
  const trace=await fetch(url+'/connection-requirements',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({connectionId:edge.id,requirementKey:'REQ-IMPACT'})});
  assert.equal(trace.status,204);
  const impact = await (await fetch(project+resource+'/impact')).json();
  assert.ok(impact.some(item=>item.connection===edge.id && item.consumer==='Orders' && item.environment==='DEV'));
  assert.ok(impact.some(item=>item.connection===upstreamEdge.id && item.consumer==='Gateway' && item.dependency==='INDIRECT'));
  assert.equal(impact.filter(item=>item.connection===upstreamEdge.id).length,1);
  const upstream=impact.find(item=>item.connection===upstreamEdge.id);
  assert.equal(upstream.assessment,'POTENTIAL_UPSTREAM');
  assert.deepEqual(upstream.path.map(step=>step.connection),[upstreamEdge.id,edge.id]);
  assert.equal(upstream.owners[0].name,'Gateway team');
  assert.equal(upstream.rfcs[0].requirement_key,'REQ-IMPACT');
  const mappings = await (await fetch(project+'/connections/'+edge.id+'/mapping-suggestions')).json();
  assert.deepEqual(mappings.transformations,[{type:'DIRECT_COPY',from:'$.amount',to:'$.amount'}]);
  const sample = await post('/connections/'+edge.id+'/mapping-preview',{input:{rubles:12.345},
    mapping:{target_api:'pay v1',transformations:[{type:'RUBLES_TO_KOPECKS',from:'$.rubles',to:'$.amount'}]}});
  assert.equal(sample.amount,1235);
  const remove = async id => (await fetch(project+resource+'/operations/'+id,{method:'DELETE'})).status;
  assert.equal(await remove(local),409);
  assert.equal(await remove(localEdge),204);
  assert.equal(await remove(local),204);
  assert.deepEqual(await post('/snapshot',{}),before);
  const secondLocal = randomUUID();
  await add({...draft,connectionId:secondLocal});
  await add({...newConnection,connection:{...newConnection.connection,targetApiId:secondLocal}});
  await post('/services',{name:'Unrelated',serviceType:'CORE'});
  assert.equal((await fetch(project+resource+'/ir?environment=DEV')).status,409);
  assert.deepEqual((await checks()).map(finding=>finding.status),['VIOLATION','NOT_CHECKED']);
  const rebased = await post(resource+'/rebase',{});
  assert.notEqual(rebased.id,set.id);
  const rebasedPreview = await (await fetch(project+'/change-sets/'+rebased.id+'/preview')).json();
  assert.equal(rebasedPreview.stale,false);
  assert.equal(rebasedPreview.proposals.length,3);
  assert.equal(rebasedPreview.proposals.find(p=>p.id===localEdge).targetApiId,secondLocal);
  const update = await fetch(project+'/services/'+target.id,{method:'PUT',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({name:'Billing renamed',serviceType:'CORE'})});
  assert.ok(update.ok);
  assert.equal((await fetch(project+'/change-sets/'+rebased.id+'/rebase',{method:'POST'})).status,409);
  const omit = new URLSearchParams();
  for (const proposal of rebasedPreview.proposals) omit.append('discard',proposal.id);
  const resolved = await post('/change-sets/'+rebased.id+'/rebase?'+omit,{});
  const resolvedPreview = await (await fetch(project+'/change-sets/'+resolved.id+'/preview')).json();
  assert.equal(resolvedPreview.stale,false);
  assert.deepEqual(resolvedPreview.proposals,[]);
  assert.equal((await (await fetch(project+'/change-sets/'+rebased.id+'/preview')).json()).proposals.length,3);
  const stale = await fetch(project+'/change-sets/'+first.id+'/operations',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(operation)});
  assert.equal(stale.status,409);
  if (trial) {
    const trialSet = await capture();
    const trialPath = '/change-sets/'+trialSet.id;
    const extra = await post('/services',{name:'Trial source',serviceType:'CORE'});
    const currentSet = await capture();
    const currentPath = '/change-sets/'+currentSet.id;
    assert.equal((await fetch(project+trialPath+'/trial-apply',{method:'POST'})).status,409);
    await post(currentPath+'/operations',{...draft,connectionId:local});
    await post(currentPath+'/operations',{...newConnection,connection:{...newConnection.connection,
      sourceServiceId:extra.id}});
    await post(currentPath+'/operations',{connectionId:edge.id,mapping:{
      mappingRules:{target_api:'pay v1',transformations:[]}}});
    if (process.env.SDDP_TRIAL_REJECT_HOST) {
      const injected = randomUUID();
      await post(currentPath+'/operations',{connectionId:injected,connection:{
        ...newConnection.connection,sourceServiceId:extra.id,
        connectionSettings:{...newConnection.connection.connectionSettings,host:process.env.SDDP_TRIAL_REJECT_HOST}}});
      const beforeFailure = await post('/snapshot',{});
      const failure = await fetch(project+currentPath+'/trial-apply',{method:'POST'});
      assert.equal(failure.status,500);
      assert.deepEqual(await post('/snapshot',{}),beforeFailure);
      assert.equal((await fetch(project+currentPath+'/operations/'+injected,{method:'DELETE'})).status,204);
    }
    const conflictingEdge = randomUUID();
    await post(currentPath+'/operations',{...newConnection,connectionId:conflictingEdge,
      connection:{...newConnection.connection,environment:'PROD'}});
    const beforeApply = await post('/snapshot',{});
    const failedApply = await fetch(project+currentPath+'/trial-apply',{method:'POST'});
    assert.ok(!failedApply.ok);
    assert.deepEqual(await post('/snapshot',{}),beforeApply);
    assert.equal((await fetch(project+currentPath+'/operations/'+conflictingEdge,{method:'DELETE'})).status,204);
    const applied = await post(currentPath+'/trial-apply',{});
    assert.equal(applied.irVerified,true);
    assert.deepEqual(await post(currentPath+'/trial-apply',{}),applied);
    const connection = applied.resolvedIds[localEdge];
    const linked = await fetch(url+'/connection-requirements',{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({connectionId:connection,requirementKey:'REQ-TRIAL'})});
    assert.equal(linked.status,204);
    const reverse = await (await fetch(project+'/connections/'+connection+'/requirements')).json();
    assert.equal(reverse[0].requirement_key,'REQ-TRIAL');
    const after = await post('/snapshot',{});
    assert.equal(after.connections.filter(c=>c.environment==='PROD').length,0);
    assert.equal(after.connections.filter(c=>c.environment==='DEV').length,beforeApply.connections.length+1);
  }
  const payments = await post('/services',{name:'Idempotent Payments',serviceType:'CORE'});
  const imported = await post('/services/'+payments.id+'/apis/openapi/import',{
    operations:['POST /pay'],document:{openapi:'3.0.3',info:{title:'Payments',version:'1.0'},
      paths:{'/pay':{post:{operationId:'payWithKey',
        parameters:[{in:'header',name:'idempotency-key',required:true,schema:{type:'string'}}],
        responses:{'204':{description:'Paid'}}}}}}
  });
  await post('/connections',{environment:'DEV',sourceServiceId:source.id,targetServiceId:payments.id,
    targetApiId:imported.created[0],transportType:'REST',
    connectionSettings:{host:'payments',port:8080,target_endpoint:'/pay'}});
  const transportIr = await post('/ir?environment=DEV',{});
  const paymentMethod=transportIr.services.flatMap(service=>service.outbound_connections)
    .find(connection=>connection.target_service_name==='Idempotent Payments').methods[0];
  assert.equal(paymentMethod.http_operation.parameters[0].name,'Idempotency-Key');
  const snapshotWithHeader=await post('/snapshot',{});
  assert.equal(snapshotWithHeader.apis.find(api=>api.id===imported.created[0]).httpOperation.parameters[0].in,'header');
  await post('/connections',{environment:'PROD',sourceServiceId:source.id,targetServiceId:target.id,
    targetApiId:v1.id,transportType:'REST',connectionSettings:{host:'billing',port:8080,target_endpoint:'/payments'}},
    {'X-SDDP-Confirm-Protected':'true'});
  const contractBase = await capture();
  const contract = await fetch(project+'/services/'+target.id+'/apis/'+v1.id,{
    method:'PUT',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({name:'pay',version:'1',pattern:'REQUEST_RESPONSE',description:'Updated contract',
      requestSchema:{type:'object',properties:{amount:{type:'integer'}}}})
  });
  assert.ok(contract.ok,await contract.text());
  const contractDiff = await (await fetch(project+'/change-sets/'+contractBase.id+'/preview?environment=DEV')).json();
  const contractChange = contractDiff.changes.find(change=>change.collection==='apis' && change.id===v1.id);
  assert.deepEqual(contractChange?.affectedEnvironments,['DEV','PROD']);
  const deletionBase = await capture();
  const deletionRoute = '/change-sets/'+deletionBase.id;
  await post(deletionRoute+'/operations',{connectionId:edge.id,deletion:'DELETE_CONNECTION'});
  const blockedDeletion = await fetch(project+deletionRoute+'/operations',{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({connectionId:v1.id,deletion:'DELETE_API_VERSION'})});
  assert.equal(blockedDeletion.status,409);
  assert.match((await blockedDeletion.json()).detail,/in PROD/);
  console.log('RFC-204: revisions, isolation, mapping, impact, concurrent saves, HTTP metadata and contract environments passed');
} finally {
  for (const project of created) assert.ok((await fetch(project,{method:'DELETE'})).ok);
}
