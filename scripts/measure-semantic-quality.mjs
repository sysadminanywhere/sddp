// Creates a new local project for the labelled E7 maintainer corpus.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {readPassages} from './knowledge-passages.mjs';

const origin = new URL(process.env.SDDP_TEST_ORIGIN);
assert.ok(['localhost','127.0.0.1'].includes(origin.hostname));
const base = fileURLToPath(new URL('../docs/search-fixtures/',import.meta.url));
const dataset = JSON.parse(readFileSync(base+'sddp-maintainer-questions.json','utf8'));
const sections = dataset.documents.flatMap(file => readPassages(base,file));
const labels = dataset.questions.map(([query,file,title]) => {
  const matches = sections.filter(row => row.file===file && row.title.toLowerCase()===title.toLowerCase());
  assert.equal(matches.length,1,title);
  return {query,slug:'section-'+sections.indexOf(matches[0])};
});
for (const row of sections) assert.ok(row.title.length<=240,row.title);
async function api(path,method='GET',body,server=origin) {
  const response = await fetch(new URL('/api/v1/projects'+path,server),{
    method, redirect:'error', signal:AbortSignal.timeout(90000),
    headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)
  });
  assert.ok(response.ok,path+' '+response.status);
  if (response.status!==204) return response.json();
}
const {id} = await api('','POST',{name:'E13 quality '+randomUUID()});
const path = '/'+id+'/knowledge';
for (const [i,row] of sections.entries()) {
  let part=0;
  for (const text of row.text.match(/[\s\S]{1,10800}/gu)) {
    if (!text.trim()) continue;
    const slug = 'section-'+i+(part ? '-part-'+part : '');
    await api(path+'/'+slug,'PUT',{kind:'STANDARD',title:row.title,content:text});
    part++;
  }
}
await api(path+'/semantic?action=START','POST');
const deadline = Date.now()+1800000;
while (true) {
  const state = await api(path+'/semantic');
  console.log({id,sections:sections.length,...state});
  if (state.jobState==='IDLE' && !state.pending) break;
  assert.ok(state.jobState==='RUNNING' && Date.now()<deadline);
  await delay(3000);
}
const compare = process.env.SDDP_COMPARE_ORIGIN && new URL(process.env.SDDP_COMPARE_ORIGIN);
if (compare) assert.ok(['localhost','127.0.0.1'].includes(compare.hostname));
let hits=0, reciprocal=0, maxScoreDelta=0;
for (const {query,slug} of labels) {
  const route = path+'/search?mode=SEMANTIC&q='+encodeURIComponent(query);
  const results = await api(route);
  if (compare) {
    const other = await api(route,'GET',undefined,compare);
    assert.deepEqual(other.map(({score,...rest})=>rest),results.map(({score,...rest})=>rest),query);
    results.forEach((row,i)=>{ maxScoreDelta=Math.max(maxScoreDelta,Math.abs(row.score-other[i].score)); });
    assert.ok(maxScoreDelta < 1e-5);
  }
  const rank = results.findIndex(row=>row.kind==='STANDARD' && (row.id===slug || row.id.startsWith(slug+'-part-')))+1;
  console.log(JSON.stringify({query,slug,rank:rank||null}));
  if (rank>0 && rank<=5) hits++;
  if (rank) reciprocal+=1/rank;
}
if (compare) console.log({maxScoreDelta});
console.log({hits,questions:labels.length,recallAt5:hits/labels.length,mrrAt40:reciprocal/labels.length});
