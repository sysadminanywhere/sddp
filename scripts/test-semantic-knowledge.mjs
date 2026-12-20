import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

const origin = new URL(process.env.SDDP_TEST_ORIGIN);
assert.ok(['127.0.0.1', 'localhost'].includes(origin.hostname));
const issuer = process.env.SDDP_TEST_IDP_ISSUER;
const port = Number(process.env.SDDP_TEST_EMBED_PORT ?? 18788);
const seen = [];
let failProvider = false;
const fixture = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const { model, input } = JSON.parse(raw);
  assert.equal(req.url, '/v1/embeddings');
  assert.equal(model, 'semantic-fixture');
  assert.ok(Array.isArray(input) && input.length >= 1 && input.length <= 4);
  seen.push(...input);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  const data = input.map((text, index) => ({
    index: failProvider ? -1 : index,
    embedding: /reimburse the customer|reverse a payment/i.test(text) ? [2, 0] : [0, 3],
  })).reverse();
  res.end(JSON.stringify({ data }));
});
await new Promise((ok, fail) => fixture.once('error', fail).listen(port, '127.0.0.1', ok));

try {
  async function token(subject, project, approval) {
    if (!issuer) return undefined;
    const params = new URLSearchParams({ subject });
    if (project) {
      params.set('project', project);
      params.set('approval', approval);
    }
    return (await (await fetch(new URL('/fixture-token?' + params, issuer))).json()).token;
  }
  const admin = await token('semantic-owner');
  async function api(path, { method = 'GET', body, status = 200, access = admin, headers } = {}) {
    const response = await fetch(new URL('/api/v1/projects' + path, origin), {
      method,
      headers: { 'Content-Type': 'application/json', ...(access ? { Authorization: 'Bearer ' + access } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await response.text();
    assert.equal(response.status, status, path + ' ' + raw);
    return { body: raw && JSON.parse(raw), headers: response.headers };
  }
  const createProject = async () => (await api('', { method: 'POST', status: 201,
    body: { name: 'Semantic fixture ' + randomUUID() } })).body.id;
  const project = await createProject();
  const other = await createProject();
  const knowledge = '/' + project + '/knowledge';
  const index = knowledge + '/semantic';
  const query = knowledge + '/search?q=reverse+a+payment';
  const semantic = query + '&mode=SEMANTIC';
  const put = (base, slug, title, content) => api(base + '/' + slug, {
    method: 'PUT', status: 204, body: { kind: 'STANDARD', title, content },
  });
  await put(knowledge, 'refund', 'Billing runbook', 'Operations may reimburse the customer after review.');
  await put(knowledge, 'stock', 'Inventory', 'The warehouse counts stock every Monday.');
  await put(knowledge, 'long', 'Long standard', 'x'.repeat(1200) + 'reimburse the customer');
  await put('/' + other + '/knowledge', 'private', 'Private scope', 'SENTINEL reimburse the customer');
  const specs = '/' + project + '/specifications';
  const created = (await api(specs, { method: 'POST', body: { title: 'Billing proposal' } })).body;
  const route = specs + '/' + created.id;
  const document = await api(route);
  document.body.document.blocks[0].markdown = 'A reviewer can reimburse the customer.';
  await api(route, { method: 'PATCH', body: document.body.document, headers: { 'If-Match': document.headers.get('etag') } });

  assert.equal((await api(index)).body.enabled, true);
  assert.equal((await api(query)).body.length, 0);
  await api(semantic, { status: 409 });
  assert.deepEqual(seen, []);
  const reader = await token('semantic-reader', project, 'unused-permission');
  if (issuer) {
    assert.equal((await api(index, { access: reader })).body.canRefresh, false);
    await api(index, { access: reader, method: 'POST', status: 403 });
    await api('/' + other + '/knowledge/search?mode=SEMANTIC&q=payment', { access: reader, status: 403 });
  }
  failProvider = true;
  const originalCount = (await api(index)).body.pending;
  await api(index, { method: 'POST', status: 502 });
  assert.equal((await api(index)).body.pending, originalCount);
  failProvider = false;
  let state;
  do {
    state = (await api(index, { method: 'POST' })).body;
  } while (state.pending > 0);
  assert.ok(state.total > 4);

  const ranked = (await api(semantic, { access: reader })).body;
  assert.equal(ranked[0].id, created.id);
  assert.ok(ranked.some(row => row.id === 'refund' && row.score > 0.99));
  assert.equal(ranked.filter(row => row.id === 'long').length, 1);
  assert.ok(ranked.find(row => row.id === 'long').excerpt.includes('reimburse'));
  assert.ok(!seen.some(text => text.includes('SENTINEL')));
  const before = seen.length;
  await api(index, { method: 'POST' });
  assert.equal(seen.length, before);
  await put(knowledge, 'refund', 'Billing runbook', 'Store invoices in the archive.');
  await api(semantic, { status: 409 });
  assert.equal(seen.length, before);
  assert.equal((await api(index, { method: 'POST' })).body.pending, 0);
  assert.equal(seen.length, before + 1);
  assert.equal((await api(semantic)).body.find(row => row.id === 'refund').score, 0);
  console.log('Semantic ranking, cached refresh, changed content, failure recovery and project isolation passed');
} finally {
  fixture.closeAllConnections();
  fixture.close();
}
