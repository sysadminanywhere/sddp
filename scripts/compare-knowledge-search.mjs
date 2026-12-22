import {readFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const args=process.argv.slice(2);
const validateOnly=args[0]==='--validate-only';
const [datasetPath,...extraArgs]=validateOnly ? args.slice(1) : args;
if (extraArgs.length || datasetPath?.startsWith('--'))
  throw Error('Usage: node scripts/compare-knowledge-search.mjs [--validate-only] [dataset.json]');
const dataset=datasetPath ? JSON.parse(readFileSync(datasetPath,'utf8')) : null;
const base=datasetPath ? dirname(resolve(datasetPath)) : fileURLToPath(new URL('../',import.meta.url));
if (datasetPath && (!Array.isArray(dataset?.documents) || !Array.isArray(dataset?.questions)))
  throw Error('Dataset must contain documents and questions arrays');
const documents=dataset?.documents ?? ['docs/AIRGAP.md','docs/E11_OPERATIONAL_ACCEPTANCE.md','docs/ADR-001-specifications.md',
  'docs/OPENAPI_COMPATIBILITY.md','TECHNICAL.md'];
function readPassages(file) {
  let markdown;
  try {
    markdown=readFileSync(resolve(base,file),'utf8');
  } catch (error) {
    if (error.code==='ENOENT' || error.code==='ENOTDIR') throw Error('Missing document: '+file);
    throw Error('Cannot read document: '+file+' ('+error.code+')');
  }
  const sections=[];
  let title='', lines=[], fence;
  for (const line of markdown.split(/\r?\n/)) {
    const marker=line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (marker) {
      if (!fence) fence=marker[1];
      else if (marker[1][0]===fence[0] && marker[1].length>=fence.length && !marker[2].trim()) fence=undefined;
    }
    const heading=!fence && line.match(/^#{1,4} (.+)$/);
    if (heading) {
      if (title && lines.some(line=>line.trim())) sections.push({file,title,text:lines.join('\n')});
      title=heading[1];
      lines=[];
    } else {
      lines.push(line);
    }
  }
  if (title && lines.some(line=>line.trim())) sections.push({file,title,text:lines.join('\n')});
  return sections;
}
const questions=dataset?.questions ?? [
  ['build Kafka clients in an isolated environment','docs/AIRGAP.md','Build and run the Kafka clients'],
  ['restore database after an upgrade','docs/AIRGAP.md','Update and restore'],
  ['prepare archive kit for offline install','docs/AIRGAP.md','Prepare the kit'],
  ['очередь поставки','docs/E11_OPERATIONAL_ACCEPTANCE.md','Очередь поставки'],
  ['browser OIDC','TECHNICAL.md','Security model'],
  ['checksum of a portable RFC archive','docs/AIRGAP.md','Transfer RFC history and rehearse rollback'],
  ['снимок архитектуры и UUID','docs/ADR-001-specifications.md','Карта записей на 9e82489'],
  ['OpenAPI compatibility 0.4.0','docs/OPENAPI_COMPATIBILITY.md','Проверка на 0.4.0-SNAPSHOT'],
  ['При переносе согласованных RFC в другой контур как сохранить ссылки на объекты с новыми идентификаторами?','docs/AIRGAP.md','Transfer RFC history and rehearse rollback'],
  ['Какие образы заранее передать на площадку без доступа к registry, если там нужны Kafka-клиенты?','docs/AIRGAP.md','Prepare the kit'],
  ['Как запустить комплект в закрытом сегменте так, чтобы Docker не скачивал образы?','docs/AIRGAP.md','Install in the isolated environment'],
  ['Как разработчику собрать скачанный Java SDK, если Maven Central недоступен?','docs/AIRGAP.md','Build the Java library'],
  ['Где взять адрес брокера и тему для проверки обмена событием заказа?','docs/AIRGAP.md','Build and run the Kafka clients'],
  ['Как проверить резервную копию БД до вывода предыдущего комплекта из эксплуатации?','docs/AIRGAP.md','Update and restore'],
  ['How many seconds did the oldest pending delivery wait in the five-state fixture?','docs/E11_OPERATIONAL_ACCEPTANCE.md','Очередь поставки'],
  ['How long did it take to rebuild the architecture IR at p95?','docs/E11_OPERATIONAL_ACCEPTANCE.md','Замеры'],
  ['Как выяснить, какая схема запросов была проверена при повторном импорте внешнего OpenAPI в релизе 0.4.0?','docs/OPENAPI_COMPATIBILITY.md','Проверка на 0.4.0-SNAPSHOT'],
  ['Как ограничить доступ команды к проектам через корпоративный поставщик удостоверений?','TECHNICAL.md','Security Model'],
  ['Как подтвердить изменение связей в защищённом окружении?','TECHNICAL.md','Protected Environments'],
  ['Как восстановить PostgreSQL в отдельный том для проверки восстановления production?','TECHNICAL.md','Database backup and recovery']
];
if (!documents.length || !questions.length) throw Error('Provide documents and labelled questions');
const documentPaths=new Set();
const passagesByFile=new Map();
for (const [index,file] of documents.entries()) {
  if (typeof file!=='string' || !file.trim())
    throw Error('Expected a document path at documents entry '+(index+1));
  const path=resolve(base,file);
  const pathKey=process.platform==='win32' ? path.toLowerCase() : path;
  if (documentPaths.has(pathKey)) throw Error('Duplicate document: '+file);
  documentPaths.add(pathKey);
  passagesByFile.set(file,readPassages(file));
}
const seenQuestions=new Map();
for (const [index,row] of questions.entries()) {
  const number=index+1;
  if (!Array.isArray(row) || row.length!==3 || row.some(value=>typeof value!=='string' || !value.trim()))
    throw Error('Question '+number+': expected [question, document, heading] with nonempty strings');
  const [question,file,title]=row;
  const key=question.normalize('NFC').trim().replace(/\s+/gu,' ').toLowerCase();
  if (seenQuestions.has(key))
    throw Error('Duplicate question '+number+' (first occurrence: '+seenQuestions.get(key)+')');
  seenQuestions.set(key,number);
  const sections=passagesByFile.get(file);
  if (!sections) throw Error('Question '+number+': document is not listed in documents: '+file);
  const matches=sections.filter(item=>item.title.toLowerCase()===title.toLowerCase());
  if (!matches.length) throw Error('Question '+number+': heading not found: '+file+' / '+title);
  if (matches.length>1) throw Error('Question '+number+': ambiguous heading: '+file+' / '+title);
}
const passages=[...passagesByFile.values()].flat();
if (validateOnly) {
  console.log(JSON.stringify({valid:true,documents:documents.length,passages:passages.length,questions:questions.length}));
  process.exit(0);
}
const tokens=value=>(value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(term=>term.length>2);
const frequencies=new Map();
for (const passage of passages) {
  for (const token of new Set(tokens(passage.title+' '+passage.text)))
    frequencies.set(token,(frequencies.get(token) ?? 0)+1);
}
function vector(text) {
  const counts=new Map();
  for (const token of tokens(text)) counts.set(token,(counts.get(token) ?? 0)+1);
  const weights=new Map([...counts].map(([token,count])=>[
    token,(1+Math.log(count))*(1+Math.log((1+passages.length)/(1+(frequencies.get(token) ?? 0))))
  ]));
  const length=Math.hypot(...weights.values());
  return new Map([...weights].map(([token,weight])=>[token,weight/length]));
}
const embeddings=passages.map(passage=>vector(passage.title+' '+passage.title+' '+passage.text));
let exactHits=0, cosineHits=0, exactReciprocal=0, cosineReciprocal=0;
const semanticOrigin=process.env.SDDP_TEST_EMBED_ORIGIN;
const semanticModel=process.env.SDDP_TEST_EMBED_MODEL ?? 'all-minilm';
const openAiEmbeddings=process.env.SDDP_TEST_EMBED_API==='openai';
let dimensions;
async function embed(input) {
  const origin=new URL(semanticOrigin);
  if (!['localhost','127.0.0.1','[::1]'].includes(origin.hostname)) throw Error('Use a local embedding provider');
  const response=await fetch(new URL(openAiEmbeddings ? '/v1/embeddings' : '/api/embed',origin),{method:'POST',
    redirect:'error',signal:AbortSignal.timeout(120_000),
    headers:{'Content-Type':'application/json'},body:JSON.stringify(openAiEmbeddings
      ? {input,model:semanticModel} : {input,model:semanticModel,truncate:false})});
  if (!response.ok) throw Error(await response.text());
  const data=await response.json();
  const rows=openAiEmbeddings ? data.data.sort((a,b)=>a.index-b.index).map((row,index)=>{
    if (row.index!==index) throw Error('Unexpected embedding index');
    return row.embedding;
  }) : data.embeddings;
  if (rows.length!==input.length) throw Error('Unexpected embedding count');
  return rows.map(row=>{
    dimensions ??= row.length;
    if (row.length!==dimensions || !row.every(Number.isFinite)) throw Error('Invalid embedding dimensions or values');
    const length=Math.hypot(...row);
    if (!length || !Number.isFinite(length)) throw Error('Invalid embedding');
    return row.map(value=>value/length);
  });
}
async function embedBatches(texts) {
  const vectors=[];
  for (let offset=0;offset<texts.length;offset+=4) vectors.push(...await embed(texts.slice(offset,offset+4)));
  return vectors;
}
const semanticPassages=[];
let semanticQuestions=[];
let indexingMs, queryEmbeddingMs;
if (semanticOrigin) {
  const start=performance.now();
  semanticPassages.push(...await embedBatches(passages.map(item=>item.title+'\n'+item.text)));
  const indexed=performance.now();
  semanticQuestions=await embedBatches(questions.map(([question])=>question));
  indexingMs=Math.round(indexed-start);
  queryEmbeddingMs=Math.round(performance.now()-indexed);
}
let semanticHits=0, semanticReciprocal=0;
const findRank=(items,file,title)=>{
  const index=items.findIndex(item=>item.file===file && item.title.toLowerCase()===title.toLowerCase());
  return index<0 ? null : index+1;
};
for (const [index,[question,file,title]] of questions.entries()) {
  const needle=question.toLowerCase();
  const exact=passages.filter(item=>(item.title+'\n'+item.text).toLowerCase().includes(needle))
    .sort((a,b)=>a.title.localeCompare(b.title));
  const query=vector(question);
  const ranked=passages.map((passage,index)=>({passage,score:[...query].reduce(
    (sum,[word,weight])=>sum+weight*(embeddings[index].get(word) ?? 0),0)}))
    .filter(item=>item.score>0).sort((a,b)=>b.score-a.score).map(item=>item.passage);
  const a=findRank(exact,file,title), b=findRank(ranked,file,title);
  exactHits+=a!==null && a<=5 ? 1 : 0;
  cosineHits+=b!==null && b<=5 ? 1 : 0;
  exactReciprocal+=a ? 1/a : 0;
  cosineReciprocal+=b ? 1/b : 0;
  const row={question,reference:{file,title},exactRank:a,vectorRank:b};
  if (semanticOrigin) {
    const queryEmbedding=semanticQuestions[index];
    const ranking=passages.map((passage,at)=>({passage,score:semanticPassages[at].reduce(
      (sum,value,position)=>sum+value*queryEmbedding[position],0)}))
      .sort((left,right)=>right.score-left.score).map(item=>item.passage);
    const rank=findRank(ranking,file,title);
    semanticHits+=rank!==null && rank<=5 ? 1 : 0;
    semanticReciprocal+=rank ? 1/rank : 0;
    row.semanticRank=rank;
  }
  console.log(JSON.stringify(row));
}
console.log(JSON.stringify({passages:passages.length,questions:questions.length,
  exact:{recallAt5:exactHits/questions.length,mrr:exactReciprocal/questions.length},
  vector:{recallAt5:cosineHits/questions.length,mrr:cosineReciprocal/questions.length},
  semantic:semanticOrigin ? {model:semanticModel,recallAt5:semanticHits/questions.length,
    mrr:semanticReciprocal/questions.length,dimensions,indexingMs,queryEmbeddingMs} : undefined}));
