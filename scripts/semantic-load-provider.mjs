// For seed-semantic-benchmark.sql only. No indexing or model inference.
import {createServer} from 'node:http';

const response = JSON.stringify({data:[{index:0,embedding:[1,...Array(1023).fill(0)]}]});
createServer((req,res) => {
  req.resume();
  if (req.method!=='POST' || req.url!=='/v1/embeddings') {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200,{'Content-Type':'application/json'}).end(response);
}).listen(19474,'127.0.0.1');
