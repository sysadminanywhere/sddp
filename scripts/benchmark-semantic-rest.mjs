// Run against an already indexed local project. No writes or automatic refresh.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

const origin = new URL(process.env.SDDP_TEST_ORIGIN);
assert.ok(['localhost', '127.0.0.1'].includes(origin.hostname));
const [project, query, expected, samples = '100', workers = '1'] = process.argv.slice(2);
assert.match(project, /^[0-9a-f-]{36}$/i);
assert.ok(query?.trim());
for (const value of [expected, samples, workers]) assert.match(value, /^[1-9][0-9]*$/);
assert.ok(+workers <= 32 && +workers <= +samples);
const base = new URL('/api/v1/projects/' + project + '/knowledge/', origin);
async function get(path) {
  const response = await fetch(new URL(path, base), {
    redirect: 'error', signal: AbortSignal.timeout(120000),
    headers: process.env.SDDP_TEST_TOKEN ? { Authorization: 'Bearer ' + process.env.SDDP_TEST_TOKEN } : {},
  });
  assert.equal(response.status, 200);
  return response.json();
}
const state = await get('semantic');
assert.equal(state.pending, 0);
assert.equal(state.total, +expected);
assert.equal(state.jobState, 'IDLE');
const search = () => get('search?mode=SEMANTIC&q=' + encodeURIComponent(query));
const reference = await search();
assert.ok(reference.length);
const timings = [];
let next = 0;
async function worker() {
  while (next++ < +samples) {
    const start = performance.now();
    const results = await search();
    timings.push(performance.now() - start);
    assert.deepEqual(results, reference);
  }
}
await Promise.all(Array.from({ length: +workers }, worker));
timings.sort((a,b) => a-b);
const percentile = p => Number(timings[Math.ceil(timings.length*p)-1].toFixed(2));
console.log(JSON.stringify({ passages: state.total, requests: timings.length, workers: +workers,
  p50Ms: percentile(.5), p95Ms: percentile(.95), p99Ms: percentile(.99) }));
