import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const origin = new URL(process.env.SDDP_TEST_ORIGIN);
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname), 'Use a disposable local SDDP instance');
const model = process.env.SDDP_TEST_AI_MODEL ?? 'qwen2.5:0.5b';
const expectUnavailable = process.argv[2] === 'unavailable';
assert.ok(process.argv.length === 2 || (process.argv.length === 3 && expectUnavailable));

async function request(path, { method = 'GET', body, status = 200, headers } = {}) {
  const response = await fetch(new URL(path, origin), {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...headers },
    signal: AbortSignal.timeout(35_000),
  });
  assert.equal(response.status, status, path + ' returned HTTP ' + response.status);
  return response;
}

const project = await (await request('/api/v1/projects', {
  method: 'POST', status: 201, body: { name: 'Local AI acceptance ' + randomUUID() },
})).json();
const specifications = '/api/v1/projects/' + project.id + '/specifications';
const settings = await (await request(specifications + '/ai-skills')).json();
assert.equal(settings.provider.mode, 'LOCAL');
assert.equal(settings.provider.model, model);
assert.match(settings.provider.destination, /^(127\.0\.0\.1|localhost|\[::1\]):\d+$/);

const spec = await (await request(specifications, { method: 'POST', body: { title: 'Local model acceptance' } })).json();
const route = specifications + '/' + spec.id;
const original = await request(route);
const document = (await original.json()).document;
document.blocks[0].markdown = 'The orders service must return the order status for a known order ID.';
const saved = await (await request(route, {
  method: 'PATCH', body: document, headers: { 'If-Match': original.headers.get('etag') },
})).json();
const skill = 'expand-requirements';
await request(specifications + '/ai-skills/' + skill + '/1/override', {
  method: 'PUT', status: 204, body: { instruction: 'Rewrite this requirement in one short Markdown bullet.' },
});
const body = { block: document.blocks[0].id, revision: saved.version, skill, version: 1, allowRemote: false };
const stream = await request(route + '/ai-stream', { method: 'POST', body });
assert.match(stream.headers.get('content-type'), /^text\/event-stream/);
const events = (await stream.text()).split('\n\n').filter(frame => frame.startsWith('event: ')).map(frame => {
  const [event, data] = frame.split('\n');
  return { name: event.slice(7), value: JSON.parse(data.slice(6)) };
});

assert.equal(events[0]?.name, 'ready');
const final = events.at(-1);
if (expectUnavailable) {
  assert.deepEqual(events.map(event => event.name), ['ready', 'failed']);
} else {
  assert.equal(final?.name, 'proposal', JSON.stringify(final));
  const deltas = events.filter(event => event.name === 'delta');
  assert.ok(deltas.length > 0, 'Expected streamed model output');
  assert.equal(final.value.markdown, deltas.map(event => event.value).join(''));
  assert.ok(final.value.markdown.trim(), 'Expected a non-empty proposal');
  assert.equal(final.value.revision, saved.version);
  assert.equal(final.value.block, body.block);
}

const history = await (await request(route + '/ai-runs')).json();
assert.equal(history.length, 1);
assert.equal(history[0].id, events[0].value.run);
assert.equal(history[0].provider_model, model);
assert.equal(history[0].status, expectUnavailable ? 'FAILED' : 'PREVIEW');
const current = await (await request(route)).json();
assert.equal(current.version, saved.version);
assert.deepEqual(current.document, saved.document);
console.log(expectUnavailable ? 'Unavailable local provider handled without changing the RFC' : 'Local model streamed a proposal without changing the RFC');
