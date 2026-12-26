// Run from the repository root with a packaged JAR. All writes stay in a disposable database.
import {execFileSync, spawn} from 'node:child_process';
import {mkdtempSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {once} from 'node:events';

const jars = readdirSync('target').filter(name => name.endsWith('.jar'));
if (jars.length !== 1) throw Error('Expected one application JAR in target');
const dir = mkdtempSync(join(tmpdir(), 'sddp-it-'));
const cert = join(dir,'cert.pem'), key = join(dir,'key.pem'), store = join(dir,'tls.p12');
const origin = 'http://127.0.0.1:18760', issuer = 'http://127.0.0.1:18745';
const password = randomUUID();
const inherited = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => !/^(SDDP_|SPRING_)/i.test(name)));
const env = {...inherited, SDDP_TEST_ORIGIN:origin, SDDP_TEST_IDP_ISSUER:issuer,
  SDDP_TEST_BROWSER:process.env.SDDP_TEST_BROWSER, SDDP_BROWSER_CHANNEL:process.env.SDDP_BROWSER_CHANNEL,
  SDDP_TEST_ARCHIVE_RECEIPT:join(dir,'archive.json'), SDDP_TEST_DB_NAME:'sddp',
  SddP_DB_USERNAME:'sddp', SddP_DB_PASSWORD:password,
  SDDP_OIDC_ENABLED:'true', SDDP_OIDC_BROWSER_ENABLED:'true', SDDP_OIDC_ISSUER_URI:issuer,
  SDDP_OIDC_CLIENT_ID:'sddp-test', SDDP_OIDC_CLIENT_SECRET:'fixture',
  SDDP_MCP_SERVER_ENABLED:'true', SDDP_AI_MODE:'LOCAL', SDDP_AI_MODEL:'fixture',
  SDDP_AI_ENDPOINT:'http://127.0.0.1:18752/v1/chat/completions',
  SDDP_KNOWLEDGE_EMBEDDING_ENDPOINT:'http://127.0.0.1:18788/v1/embeddings',
  SDDP_KNOWLEDGE_EMBEDDING_MODEL:'semantic-fixture',
  SDDP_TEST_TLS_PFX:store, SDDP_TEST_DELIVERY_CHECKPOINT:join(dir,'checkpoint.json'),
  SDDP_DELIVERY_REPO_TOKEN:'delivery-fixture', SDDP_DELIVERY_TRACKER_TOKEN:'delivery-fixture',
  SDDP_DELIVERY_BRANCH:'main', SDDP_DELIVERY_TRACKER_PROJECT:'SDDP', SDDP_DELIVERY_JIRA_USER:''};
const docker = (...args) => execFileSync('docker',args,{encoding:'utf8'}).trim();
let db, app, idp, gitlab;
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const done = once(child,'exit');
  child.kill();
  await done;
}
async function ready(child,url) {
  for (let n=0;n<240;n++) {
    if (child.exitCode !== null) throw Error('Process exited before serving '+url);
    try { if ((await fetch(url,{signal:AbortSignal.timeout(2000)})).ok) return; } catch {}
    await delay(500);
  }
  throw Error('Timeout waiting for '+url);
}
function test(name,...args) {
  console.log('Running',name,...args);
  execFileSync(process.execPath,['scripts/test-'+name+'.mjs',...args],{env,stdio:'inherit',timeout:300000});
}
async function start(github) {
  const url = github ? 'https://127.0.0.1:18781' : 'https://localhost:18759';
  Object.assign(env,{SDDP_DELIVERY_REPO_URL:url, SDDP_DELIVERY_TRACKER_URL:url,
    SDDP_DELIVERY_REPOSITORY:github?'fixture/billing':'team/billing',
    SDDP_DELIVERY_GIT_PROVIDER:github?'GITHUB':'GITLAB',
    SDDP_DELIVERY_ISSUE_PROVIDER:github?'JIRA':'YOUTRACK',
    SDDP_KNOWLEDGE_RANKING:github?'PGVECTOR':'ARRAY'});
  app = spawn('java',['-Djavax.net.ssl.trustStore='+store,'-Djavax.net.ssl.trustStorePassword=changeit',
    '-jar','target/'+jars[0],'--server.address=127.0.0.1','--server.port=18760',
    '--logging.level.root=WARN'],{env,stdio:'inherit'});
  await ready(app,origin+'/actuator/health');
}
try {
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
    '-addext','subjectAltName=DNS:localhost,IP:127.0.0.1','-out',cert,'-keyout',key],{stdio:'pipe'});
  execFileSync('openssl',['pkcs12','-export','-in',cert,'-inkey',key,'-out',store,'-passout','pass:changeit']);
  db = docker('run','--rm','-d','-p','127.0.0.1::5432','-e','POSTGRES_USER=sddp',
    '-e','POSTGRES_PASSWORD='+password,'pgvector/pgvector:pg16');
  const port = docker('port',db,'5432/tcp').split(':').at(-1);
  env.SDDP_TEST_DB_CONTAINER = db;
  env.SddP_DB_URL = 'jdbc:postgresql://127.0.0.1:'+port+'/sddp';
  for (let n=0;n<120;n++) {
    if (docker('exec',db,'sh','-c','pg_isready -h 127.0.0.1 -U sddp -q && echo ok || echo wait')==='ok') break;
    await delay(500);
  }
  const sql = query => docker('exec',db,'psql','-U','sddp','-v','ON_ERROR_STOP=1','-c',query);
  sql('CREATE EXTENSION vector');
  idp = spawn(process.execPath,['scripts/oidc-test-provider.mjs'],{env,stdio:'inherit'});
  await ready(idp,issuer+'/.well-known/openid-configuration');
  gitlab = spawn(process.execPath,['scripts/fixture-rfc-delivery.mjs',cert,key],{env,stdio:'inherit'});
  const project = () => env.SDDP_TEST_DELIVERY_PROJECT = env.SDDP_DELIVERY_PROJECT = randomUUID();
  const seed = id => sql(`
    INSERT INTO projects(id,name) VALUES ('${id}','${id}');
    INSERT INTO project_environments(project_id,code,name,position,is_protected)
    VALUES ('${id}','DEV','Development',10,false), ('${id}','PROD','Production',30,true)`);
  project();
  await start(false);
  seed(env.SDDP_DELIVERY_PROJECT);
  test('mandatory-rfc');
  test('rfc-archive-isolated');
  test('rfc-mcp-review');
  test('ai-new-project');
  test('ai-dev-design');
  test('rfc-delivery','prepare');
  await stop(app);
  await start(false);
  test('rfc-delivery','resume');
  test('oidc-rfc-permissions');
  test('semantic-knowledge');
  await stop(app);
  seed(project());
  docker('exec',db,'pg_dump','-U','sddp','-Fc','-f','/tmp/acceptance.dump','sddp');
  docker('exec',db,'createdb','-U','sddp','restored');
  docker('exec',db,'pg_restore','-U','sddp','-e','-d','restored','/tmp/acceptance.dump');
  env.SddP_DB_URL = 'jdbc:postgresql://127.0.0.1:'+port+'/restored';
  env.SDDP_TEST_DB_NAME = 'restored';
  await start(true);
  test('rfc-archive-isolated','restore');
  test('github-jira-delivery');
  test('semantic-knowledge');
} finally {
  await Promise.all([stop(app),stop(idp),stop(gitlab)]);
  try { if (db) docker('stop',db); }
  finally { rmSync(dir,{recursive:true,force:true}); }
}
