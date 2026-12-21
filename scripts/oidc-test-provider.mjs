import { createServer } from 'node:http';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';

const port = Number(process.env.SDDP_TEST_IDP_PORT || 18745);
const app = new URL(process.env.SDDP_TEST_ORIGIN ?? 'http://127.0.0.1:18746').origin;
const issuer = process.env.SDDP_TEST_IDP_ISSUER || 'http://127.0.0.1:'+port;
const browserOrigin = new URL(process.env.SDDP_TEST_IDP_BROWSER_ORIGIN ?? issuer).origin;
const { privateKey, publicKey } = generateKeyPairSync('rsa',{modulusLength:2048});
const jwk = {...publicKey.export({format:'jwk'}),kid:'fixture',alg:'RS256',use:'sig'};
const codes = new Map();
const encode = data => Buffer.from(JSON.stringify(data)).toString('base64url');
function token(claims) {
  const data = encode({alg:'RS256',kid:'fixture'})+'.'+encode(claims);
  return data+'.'+sign('RSA-SHA256',Buffer.from(data),privateKey).toString('base64url');
}
createServer(async (req,res)=>{
  const url = new URL(req.url,issuer);
  const json = (body,status=200) => res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(body));
  if (url.pathname==='/.well-known/openid-configuration') return json({
    issuer,authorization_endpoint:browserOrigin+'/authorize',token_endpoint:issuer+'/token',jwks_uri:issuer+'/jwks',
    response_types_supported:['code'],subject_types_supported:['public'],
    id_token_signing_alg_values_supported:['RS256'],token_endpoint_auth_methods_supported:['client_secret_basic']
  });
  if (url.pathname==='/jwks') return json({keys:[jwk]});
  if (url.pathname==='/fixture-token') {
    const now=Math.floor(Date.now()/1000);
    const subject=url.searchParams.get('subject') || 'fixture-user';
    const project=url.searchParams.get('project');
    const approval=url.searchParams.get('approval');
    const permissions=url.searchParams.get('read')==='false' ? [approval] : ['read',approval];
    const claims=project ? {project_permissions:{[project]:permissions}} : {roles:['SDDP_ADMIN']};
    return json({token:token({iss:issuer,aud:'sddp-test',sub:subject,iat:now,exp:now+300,...claims})});
  }
  if (url.pathname==='/authorize') {
    const callback = url.searchParams.get('redirect_uri');
    if (callback!==app+'/login/oauth2/code/sddp' || url.searchParams.get('client_id')!=='sddp-test')
      return json({error:'invalid_request'},400);
    const code = randomUUID();
    const subject=/(?:^|;\s*)fixture_subject=([A-Za-z0-9_-]{1,60})(?:;|$)/.exec(req.headers.cookie || '')?.[1] || 'fixture-user';
    codes.set(code,{nonce:url.searchParams.get('nonce'),subject});
    const redirect = new URL(callback);
    redirect.searchParams.set('code',code);
    redirect.searchParams.set('state',url.searchParams.get('state'));
    return res.writeHead(302,{Location:redirect.href}).end();
  }
  if (url.pathname==='/token' && req.method==='POST') {
    if (req.headers.authorization!=='Basic '+Buffer.from('sddp-test:fixture').toString('base64'))
      return json({error:'invalid_client'},401);
    let body = '';
    for await (const chunk of req) body+=chunk;
    const code = new URLSearchParams(body).get('code');
    if (!codes.has(code)) return json({error:'invalid_grant'},400);
    const {nonce,subject} = codes.get(code);
    codes.delete(code);
    const now = Math.floor(Date.now()/1000);
    const readOnly = /^fixture-read-([a-f0-9-]{36})$/.exec(subject);
    const grants = readOnly ? {project_permissions:{[readOnly[1]]:['read']}} : {roles:['SDDP_ADMIN']};
    return json({access_token:'fixture-access',token_type:'Bearer',expires_in:300,id_token:token({
      iss:issuer,aud:'sddp-test',sub:subject,iat:now,exp:now+300,nonce,...grants
    })});
  }
  json({error:'not_found'},404);
}).listen(port,process.env.SDDP_TEST_IDP_BIND || '127.0.0.1');
