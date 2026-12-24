import assert from 'node:assert/strict';
import https from 'node:https';
import { readFileSync } from 'node:fs';

const [cert, key] = process.argv.slice(2);
const sha = 'a'.repeat(40);
const dropCommit = process.env.SDDP_TEST_DROP_COMMIT === 'true';
const originalOpenApi = 'openapi: 3.0.3\ninfo: {title: Billing, version: 1.0.0}\npaths:\n  /pay:\n    get:\n      summary: Existing operation\n      responses:\n        "200": {description: OK}\n';
const issues = [];
const branches = new Map();
const mergeRequests = new Map();
const rejected = new Set();
let issueAttempts = 0, mrAttempts = 0, commits = 0;
const server = https.createServer({ cert: readFileSync(cert), key: readFileSync(key) }, async (request, response) => {
  const url = new URL(request.url, 'https://localhost:18759');
  const path = decodeURIComponent(url.pathname);
  const send = (payload, status = 200) => response.writeHead(status, {'Content-Type':'application/json'}).end(JSON.stringify(payload));
  if (path === '/counts') return send({issues: issues.length, issueAttempts, mrAttempts, commits});
  if (request.headers.authorization !== 'Bearer delivery-fixture') return send({}, 401);
  if (request.method === 'GET') {
    if (path.endsWith('/repository/files/openapi.yaml')) {
      assert.equal(url.searchParams.get('ref'),sha);
      return send({encoding:'base64',content:Buffer.from(originalOpenApi).toString('base64'),last_commit_id:sha});
    }
    if (path.endsWith('/branches/main')) return send({commit: {id: sha}});
    if (path.includes('/branches/sddp/')) {
      const branch=branches.get(path.slice(path.indexOf('/branches/')+'/branches/'.length));
      return branch ? send(branch) : send({}, 404);
    }
    if (path.endsWith('/merge_requests')) {
      const mr=mergeRequests.get(url.searchParams.get('source_branch'));
      return send(mr ? [mr] : []);
    }
    if (path === '/api/issues') return send(issues.filter(issue => issue.description.includes(url.searchParams.get('query'))));
  }
  let raw = '';
  for await (const chunk of request) raw += chunk;
  const body = JSON.parse(raw);
  if (path.endsWith('/repository/commits')) {
    assert.equal(body.start_sha, sha);
    const openapi = body.actions.find(action => action.file_path === 'openapi.yaml');
    assert.equal(openapi.action,'update');
    assert.equal(openapi.last_commit_id,sha);
    assert.match(openapi.content,/Existing operation/);
    assert.match(openapi.content,/Create payment/);
    assert.ok(body.actions.filter(action => action !== openapi).every(action => action.action === 'create'));
    commits++;
    const branch = {commit: {message: body.commit_message}};
    branches.set(body.branch,branch);
    if (dropCommit) return request.socket.destroy();
    return send(branch, 201);
  }
  if (path.endsWith('/merge_requests')) {
    mrAttempts++;
    const mr = {description: body.description, sha:'b'.repeat(40),
      web_url: 'https://localhost:18759/team/billing/-/merge_requests/'+mrAttempts};
    mergeRequests.set(body.source_branch,mr);
    return dropCommit ? send(mr,201) : request.socket.destroy();
  }
  if (path === '/api/issues') {
    issueAttempts++;
    if (body.summary === 'Notification' && !rejected.has(body.description)) {
      rejected.add(body.description);
      return send({}, 429);
    }
    const issue = {...body, idReadable: 'PAY-'+(issues.length+1)};
    issues.push(issue);
    return send(issue, 201);
  }
  send({}, 404);
});
server.listen(18759, '127.0.0.1');
