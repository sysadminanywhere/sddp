import {readFile} from 'node:fs/promises';

const settings=process.env;
const [contractPath,checksPath]=process.argv.slice(2);
const url=new URL(settings.SDDP_CI_DELIVERY_URL);
if (url.protocol!=='https:' || url.username || url.password || url.search || url.hash ||
    !/^\/api\/v1\/projects\/[a-f0-9-]+\/rfc-reviews\/[a-f0-9-]+\/delivery\/plans\/[a-f0-9-]+\/ci$/.test(url.pathname))
  throw new Error('Use the HTTPS CI endpoint of a confirmed delivery plan');

const sha=settings.CI_COMMIT_SHA ?? settings.GITHUB_SHA;
const runId=settings.CI_JOB_ID ?? [settings.GITHUB_RUN_ID,settings.GITHUB_RUN_ATTEMPT,settings.GITHUB_JOB].filter(Boolean).join('.');
if (!sha || !runId || !settings.SDDP_CI_CANDIDATE || !settings.SDDP_CI_TOKEN)
  throw new Error('Missing CI commit SHA, job ID, candidate hash or bearer token');
if (!['true','false'].includes(settings.SDDP_CI_TESTS_PASSED))
  throw new Error('Set SDDP_CI_TESTS_PASSED from the test result');

const response=await fetch(url,{
  method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
  headers:{Authorization:'Bearer '+settings.SDDP_CI_TOKEN,'Content-Type':'application/json'},
  body:JSON.stringify({runId,sha,candidate:settings.SDDP_CI_CANDIDATE,
    testsPassed:settings.SDDP_CI_TESTS_PASSED==='true',openapi:contractPath ? await readFile(contractPath,'utf8') : null,
    checks:checksPath ? JSON.parse(await readFile(checksPath,'utf8')) : null})
});
if (!response.ok) throw new Error('SDDP rejected CI evidence: HTTP '+response.status);
const {result}=await response.json();
console.log(JSON.stringify(result));
if (result.tests!=='PASSED' || result.contract!=='MATCH') process.exitCode=1;
