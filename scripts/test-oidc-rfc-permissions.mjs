import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const app = new URL(process.env.SDDP_TEST_ORIGIN);
const issuer = new URL(process.env.SDDP_TEST_IDP_ISSUER ?? 'http://127.0.0.1:18745');
for (const url of [app, issuer]) assert.ok(['localhost','127.0.0.1'].includes(url.hostname));

async function token(subject,project,permission) {
  const url = new URL('/fixture-token',issuer);
  url.searchParams.set('subject',subject);
  if (project) {
    url.searchParams.set('project',project);
    url.searchParams.set('approval',permission);
  }
  const response = await fetch(url);
  assert.ok(response.ok);
  return (await response.json()).token;
}

const admin = await token('permission-matrix-admin');
async function request(path,access,expected,method='GET',body) {
  const response = await fetch(new URL('/api/v1'+path,app),{method,redirect:'manual',headers:{
    Authorization:'Bearer '+access,'Content-Type':'application/json'
  },body:body===undefined ? undefined : JSON.stringify(body)});
  const text = await response.text();
  assert.equal(response.status,expected,method+' '+path+' '+text);
  return response.ok && text ? JSON.parse(text) : null;
}

const projects = [];
try {
  const title = 'Permission matrix '+randomUUID();
  for (const name of ['primary','secondary']) {
    projects.push(await request('/projects',admin,201,'POST',{name:title+' '+name}));
  }
  const [first,second] = projects;
  const primary = '/projects/'+first.id;
  const secondary = '/projects/'+second.id;
  const rfc = await request(primary+'/specifications',admin,200,'POST',{title});
  const reader = await token('permission-matrix-reader',first.id,'read');
  const outsider = await token('permission-matrix-outsider',second.id,'read');
  const publisher = await token('permission-matrix-publisher',first.id,'publish');
  const query = '/specifications/search?q='+encodeURIComponent(title);
  const archive = '/specifications/'+rfc.id+'/archive';
  assert.equal((await request(primary+query,reader,200))[0].id,rfc.id);
  assert.equal((await request(primary+archive,reader,200)).sourceProject,first.id);
  await request(primary+query,outsider,403);
  await request(primary+archive,outsider,403);
  await request(secondary+archive,outsider,404);
  const review = '/rfc-reviews/'+randomUUID()+'/delivery/plans/'+randomUUID();
  await request(primary+review+'/package',outsider,403);
  await request(primary+review+'/actions/1/run',reader,403,'POST');
  await request(secondary+review+'/actions/1/run',publisher,403,'POST');
  await request(primary+review+'/actions/1/run',publisher,409,'POST');
  console.log('OIDC search, archive export, delivery package and action dispatch project scope passed');
} finally {
  for (const project of projects) await request('/projects/'+project.id,admin,204,'DELETE');
}
