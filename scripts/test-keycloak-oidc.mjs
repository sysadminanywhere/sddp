import assert from 'node:assert/strict';

function localOrigin(value) {
  const url = new URL(value);
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname), 'Use a disposable local instance');
  return url.origin;
}

const keycloak = localOrigin(process.env.SDDP_TEST_KEYCLOAK_ORIGIN);
const realm = 'sddp-acceptance';
const project = process.env.SDDP_TEST_OIDC_PROJECT;
assert.match(project, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
const adminSecret = process.env.SDDP_TEST_KEYCLOAK_ADMIN_SECRET;
const clientSecret = process.env.SDDP_TEST_KEYCLOAK_CLIENT_SECRET;
assert.ok(adminSecret && clientSecret);
const clientId = 'sddp-fixture';
const issuer = keycloak + '/realms/' + realm;
const adminRoot = keycloak + '/admin/realms';

async function request(url, { method = 'GET', token, json, form, status = 200 } = {}) {
  const headers = token ? { Authorization: 'Bearer ' + token } : {};
  if (json !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(url, {
    method, headers, body: json !== undefined ? JSON.stringify(json) : form && new URLSearchParams(form),
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, status, method + ' ' + new URL(url).pathname);
  const body = await response.text();
  return body ? JSON.parse(body) : undefined;
}

const credentials = (name, secret) => ({ client_id: name, client_secret: secret, grant_type: 'client_credentials' });
const adminToken = (await request(keycloak + '/realms/master/protocol/openid-connect/token', {
  method: 'POST', form: credentials('sddp-bootstrap', adminSecret),
})).access_token;
const mapper = permissions => ({
  name: 'SDDP project grants', protocol: 'openid-connect', protocolMapper: 'oidc-hardcoded-claim-mapper',
  config: { 'claim.name': 'project_permissions', 'claim.value': JSON.stringify({ [project]: permissions }),
    'jsonType.label': 'JSON', 'access.token.claim': 'true' },
});

if (process.argv[2] === 'prepare') {
  await request(adminRoot, { method: 'POST', token: adminToken, status: 201, json: {
    realm, enabled: true, accessTokenLifespan: 300, clients: [{
      clientId, secret: clientSecret, enabled: true, protocol: 'openid-connect', serviceAccountsEnabled: true,
      standardFlowEnabled: false, attributes: { 'client_credentials.use_refresh_token': 'true' },
      protocolMappers: [mapper(['read'])],
    }],
  } });
  console.log('Prepared disposable realm at ' + issuer);
} else {
  assert.equal(process.argv.length, 2);
  const sddp = localOrigin(process.env.SDDP_TEST_ORIGIN);
  const endpoint = issuer + '/protocol/openid-connect/';
  const clientAuth = { client_id: clientId, client_secret: clientSecret };
  const issue = async () => (await request(endpoint + 'token', {
    method: 'POST', form: credentials(clientId, clientSecret),
  })).access_token;
  const active = async token => (await request(endpoint + 'token/introspect', {
    method: 'POST', form: { ...clientAuth, token },
  })).active;
  const projectUrl = sddp + '/api/v1/projects/' + project;
  const original = await issue();
  assert.equal(await active(original), true);
  await request(projectUrl, { token: original });

  const clients = await request(adminRoot + '/' + realm + '/clients?clientId=' + clientId, { token: adminToken });
  assert.equal(clients.length, 1);
  const mappersUrl = adminRoot + '/' + realm + '/clients/' + clients[0].id + '/protocol-mappers/models';
  const grant = (await request(mappersUrl, { token: adminToken })).find(item => item.name === mapper([]).name);
  assert.ok(grant);
  await request(mappersUrl + '/' + grant.id, { method: 'PUT', token: adminToken, status: 204,
    json: { ...mapper([]), id: grant.id } });
  await request(projectUrl, { token: await issue(), status: 403 });
  await request(projectUrl, { token: original });

  await request(endpoint + 'revoke', { method: 'POST',
    form: { ...clientAuth, token: original, token_type_hint: 'access_token' } });
  assert.equal(await active(original), false, 'Keycloak must report the original token as inactive');
  await request(projectUrl, { token: original });
  console.log('New grants took effect on new tokens. JWT mode still accepted the unexpired token revoked at Keycloak.');
}
