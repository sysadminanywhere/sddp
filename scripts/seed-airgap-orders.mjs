import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';

const origin = process.env.SDDP_TEST_ORIGIN;
const issuer = process.env.SDDP_TEST_IDP_ISSUER;
const authorization = issuer
  ? {Authorization:'Bearer '+(await (await fetch(issuer+'/fixture-token?subject=airgap-catalog')).json()).token}
  : {};

async function post(path, body) {
  const response = await fetch(origin + '/api/v1' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authorization },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(path + ' returned HTTP ' + response.status + ': ' + await response.text());
  return response;
}

for (let i = 0; i < 90; i++) {
  const health = await fetch(origin + '/actuator/health', { signal: AbortSignal.timeout(2_000) }).catch(() => null);
  if (health?.ok) break;
  if (i === 89) throw new Error('SDDP did not become ready');
  await new Promise(resolve => setTimeout(resolve, 1000));
}

async function exportOrders() {
  const project = await (await post('/projects', { name: 'offline-orders' })).json();
  const path = '/projects/' + project.id;
  const store = await (await post(path + '/services', { name: 'store', serviceType: 'CORE' })).json();
  const orders = await (await post(path + '/services', { name: 'orders', serviceType: 'EXTERNAL' })).json();
  const document = JSON.parse(await readFile('/qa/orders.json', 'utf8'));
  const selection = ['GET /orders/{id}', 'POST /orders'];
  const imported = await (await post(path + '/services/' + orders.id + '/apis/openapi/import',
    { document, operations: selection })).json();
  assert.equal(imported.created.length, 2);
  for (const [index, targetApiId] of imported.created.entries()) {
    await post(path + '/connections', {
      environment: 'DEV',
      sourceServiceId: store.id,
      targetServiceId: orders.id,
      targetApiId,
      transportType: 'REST',
      connectionSettings: { host: 'orders', port: 8080, target_endpoint: '/' },
      mappingRules: index === 0 ? null : {
        target_api: 'createOrder v1.0.0',
        transformations: [{ type: 'DIRECT_COPY', from: '$.sku', to: '$.productCode' }],
      },
    });
  }
  await writeFile('/qa/snapshot.json', await (await post(path + '/snapshot', {})).text());
}

async function importOrders() {
  const snapshot = JSON.parse(await readFile('/qa/snapshot.json', 'utf8'));
  const restored = await (await post('/projects/import', snapshot)).json();
  await writeFile('/qa/project-id', restored.id);
}

async function exportEvents() {
  const project = await (await post('/projects', { name: 'offline-order-events' })).json();
  const path = '/projects/' + project.id;
  const store = await (await post(path + '/services', { name: 'store', serviceType: 'CORE' })).json();
  const orders = await (await post(path + '/services', { name: 'orders', serviceType: 'EXTERNAL' })).json();
  const document = JSON.parse(await readFile('/qa/orders-events.json', 'utf8'));
  const operations = ['publishOrderCreated', 'receiveOrderCreated'];
  const imported = await (await post(path + '/services/' + orders.id + '/apis/asyncapi/import',
    { document, operations })).json();
  assert.equal(imported.created.length, operations.length);
  for (const targetApiId of imported.created) {
    await post(path + '/connections', {
      environment: 'DEV',
      sourceServiceId: store.id,
      targetServiceId: orders.id,
      targetApiId,
      transportType: 'KAFKA',
      connectionSettings: { host: 'kafka', port: 9092, target_endpoint: 'orders.created' },
    });
  }
  await writeFile('/qa/events-snapshot.json', await (await post(path + '/snapshot', {})).text());
}

async function importEvents() {
  const snapshot = JSON.parse(await readFile('/qa/events-snapshot.json', 'utf8'));
  const restored = await (await post('/projects/import', snapshot)).json();
  await writeFile('/qa/events-project-id', restored.id);
}

async function generateClients() {
  const projectId = await readFile('/qa/project-id', 'utf8');
  const eventsProjectId = await readFile('/qa/events-project-id', 'utf8');
  await writeFile('/qa/ir.json', await (await post('/projects/' + projectId + '/ir?environment=DEV', {})).text());
  const artifact = await post('/codegen/artifact', {
    projectId, environment: 'DEV', packageName: 'pilot', clientName: 'Orders', version: '1.0.0',
  });
  await writeFile('/qa/orders.zip', new Uint8Array(await artifact.arrayBuffer()));
  await writeFile('/qa/kafka-ir.json', await (await post('/projects/' + eventsProjectId + '/ir?environment=DEV', {})).text());
}

if (process.argv[2] === 'export') {
  await exportOrders();
  await exportEvents();
} else if (process.argv[2] === 'import') {
  await importOrders();
  await importEvents();
} else if (process.argv[2] === 'generate') {
  await generateClients();
} else {
  throw new Error('Choose export, import or generate');
}
