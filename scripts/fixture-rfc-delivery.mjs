import assert from 'node:assert/strict';
import https from 'node:https';
import { readFileSync } from 'node:fs';

const [cert, key] = process.argv.slice(2);
const sha = 'a'.repeat(40);
const issues = [];
let branch, mr, issueAttempts = 0, mrAttempts = 0, commits = 0;
const server = https.createServer({ cert: readFileSync(cert), key: readFileSync(key) }, async (request, response) => {
  const url = new URL(request.url, 'https://localhost:18759');
  const path = decodeURIComponent(url.pathname);
  const send = (payload, status = 200) => response.writeHead(status, {'Content-Type':'application/json'}).end(JSON.stringify(payload));
  if (path === '/counts') return send({issues: issues.length, issueAttempts, mrAttempts, commits});
  if (request.headers.authorization !== 'Bearer delivery-fixture') return send({}, 401);
  if (request.method === 'GET') {
    if (path.endsWith('/branches/main')) return send({commit: {id: sha}});
    if (path.includes('/branches/sddp/')) return branch ? send(branch) : send({}, 404);
    if (path.endsWith('/merge_requests')) return send(mr ? [mr] : []);
    if (path === '/api/issues') return send(issues.filter(issue => issue.description.includes(url.searchParams.get('query'))));
  }
  let raw = '';
  for await (const chunk of request) raw += chunk;
  const body = JSON.parse(raw);
  if (path.endsWith('/repository/commits')) {
    assert.equal(body.start_sha, sha);
    assert.ok(body.actions.every(action => action.action === 'create'));
    commits++;
    branch = {commit: {message: body.commit_message}};
    return send(branch, 201);
  }
  if (path.endsWith('/merge_requests')) {
    mrAttempts++;
    mr = {description: body.description, web_url: 'https://localhost:18759/team/billing/-/merge_requests/1'};
    return request.socket.destroy();
  }
  if (path === '/api/issues') {
    if (++issueAttempts === 3) return send({}, 429);
    const issue = {...body, idReadable: 'PAY-'+(issues.length+1)};
    issues.push(issue);
    return send(issue, 201);
  }
  send({}, 404);
});
server.listen(18759, '127.0.0.1');
