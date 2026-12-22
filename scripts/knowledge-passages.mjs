import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';

export function readPassages(base,file) {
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
