import {readFileSync} from 'node:fs';

const documents=['docs/AIRGAP.md','docs/E11_OPERATIONAL_ACCEPTANCE.md','docs/ADR-001-specifications.md',
  'docs/OPENAPI_COMPATIBILITY.md','TECHNICAL.md'];
const passages=documents.flatMap(file=>readFileSync(new URL('../'+file,import.meta.url),'utf8')
  .split(/(?=^#{1,4} )/m).map(section=>{
    const [title,...lines]=section.split(/\r?\n/);
    return {file,title:title.replace(/^#+ /,''),text:lines.join('\n')};
  }).filter(item=>item.title && item.text.trim()));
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
const questions=[
  ['build Kafka clients in an isolated environment','docs/AIRGAP.md','Build and run the Kafka clients'],
  ['restore database after an upgrade','docs/AIRGAP.md','Update and restore'],
  ['prepare archive kit for offline install','docs/AIRGAP.md','Prepare the kit'],
  ['очередь поставки','docs/E11_OPERATIONAL_ACCEPTANCE.md','Очередь поставки'],
  ['browser OIDC','TECHNICAL.md','Security model'],
  ['checksum of a portable RFC archive','docs/AIRGAP.md','Transfer RFC history and rehearse rollback'],
  ['снимок архитектуры и UUID','docs/ADR-001-specifications.md','Карта записей на 9e82489'],
  ['OpenAPI compatibility 0.4.0','docs/OPENAPI_COMPATIBILITY.md','Проверка на 0.4.0-SNAPSHOT']
];
let exactHits=0, cosineHits=0, exactReciprocal=0, cosineReciprocal=0;
const semanticOrigin=process.env.SDDP_TEST_EMBED_ORIGIN;
const semanticModel=process.env.SDDP_TEST_EMBED_MODEL ?? 'all-minilm';
const openAiEmbeddings=process.env.SDDP_TEST_EMBED_API==='openai';
async function embed(input) {
  const origin=new URL(semanticOrigin);
  if (!['localhost','127.0.0.1'].includes(origin.hostname)) throw Error('Use a local embedding provider');
  const response=await fetch(new URL(openAiEmbeddings ? '/v1/embeddings' : '/api/embed',origin),{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify(openAiEmbeddings
      ? {input,model:semanticModel} : {input,model:semanticModel,truncate:true})});
  if (!response.ok) throw Error(await response.text());
  const data=await response.json();
  const embeddings=openAiEmbeddings ? data.data.sort((a,b)=>a.index-b.index).map(row=>row.embedding) : data.embeddings;
  if (embeddings.length!==input.length) throw Error('Unexpected embedding count');
  return embeddings.map(row=>{
    const length=Math.hypot(...row);
    if (!length || !Number.isFinite(length)) throw Error('Invalid embedding');
    return row.map(value=>value/length);
  });
}
const semanticPassages=[];
let semanticQuestions=[];
if (semanticOrigin) {
  for (let offset=0;offset<passages.length;offset+=12) {
    semanticPassages.push(...await embed(passages.slice(offset,offset+12)
      .map(item=>item.title+'\n'+item.text.slice(0,openAiEmbeddings ? 1400 : 2000))));
  }
  semanticQuestions=await embed(questions.map(([question])=>question));
}
let semanticHits=0, semanticReciprocal=0;
const findRank=(items,file,title)=>{
  const index=items.findIndex(item=>item.file===file && item.title.toLowerCase()===title.toLowerCase());
  return index<0 ? null : index+1;
};
for (const [index,[question,file,title]] of questions.entries()) {
  if (!findRank(passages,file,title)) throw Error('Missing reference: '+file+' / '+title);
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
  const row={question,exactRank:a,vectorRank:b};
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
    mrr:semanticReciprocal/questions.length} : undefined}));
