import {Editor} from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import {TableKit} from '@tiptap/extension-table';
import {Markdown} from '@tiptap/markdown';
import * as Y from 'yjs';
import {parseDocument,isMap,isSeq} from 'yaml';

function pointerRange(markdown,pointer) {
  if (!/^(?:\/(?:[^~/]|~[01])*)+$/.test(pointer) || pointer.length>512) return null;
  const keys=pointer.slice(1).split('/').map(key=>key.replace(/~1/g,'/').replace(/~0/g,'~'));
  const fence=/^```(?:yaml|yml|json)\s*\r?\n([\s\S]*?)^```\s*$/m.exec(markdown);
  const source=fence ? fence[1] : markdown;
  const offset=fence ? fence.index+fence[0].indexOf('\n')+1 : 0;
  if (source.length>50000) return null;
  const parsed=parseDocument(source,{uniqueKeys:true});
  if (parsed.errors.length) return null;
  let node=parsed.contents;
  for (const key of keys) {
    if (isMap(node)) node=node.get(key,true);
    else if (isSeq(node) && /^(0|[1-9]\d*)$/.test(key)) node=node.get(Number(key),true);
    else return null;
  }
  return node?.range ? [offset+node.range[0],offset+node.range[1]] : null;
}

export function collaborate(blocks,discussions,url,callbacks) {
  const seed = new Y.Doc();
  seed.clientID = 1;
  for (const block of blocks) seed.getText(block.id).insert(0,block.markdown);
  const anchor = (doc,block,start,end) => {
    const text=doc.getText(block);
    if (start<0 || end<start || end>text.length) return null;
    return [Y.createRelativePositionFromTypeIndex(text,start,0),Y.createRelativePositionFromTypeIndex(text,end,-1)];
  };
  for (const item of discussions) {
    const {start,end,...entry}=item;
    seed.getMap('discussions').set(item.id,{...entry,range:anchor(seed,item.block,start,end)});
  }
  const document = new Y.Doc();
  Y.applyUpdate(document,Y.encodeStateAsUpdate(seed));
  seed.destroy();
  const socket = new WebSocket(url);
  const pending = new Set();
  const notes=document.getMap('discussions');
  let cursor=null;
  let sequence = 0;
  let ready = false;
  let closed = false;
  socket.onmessage = event => {
    try {
      const message = JSON.parse(event.data);
      if (message.ready) { ready = true; callbacks.ready(); }
      if (message.name) callbacks.presence(message);
      if (message.rejected) {
        pending.delete(message.rejected);
        callbacks.changed();
        callbacks.conflict();
      }
      if (message.update) {
        Y.applyUpdate(document,Uint8Array.from(atob(message.update),character=>character.charCodeAt(0)),socket);
        sequence = message.sequence;
        pending.delete(message.update);
        callbacks.changed();
      }
    } catch { socket.close(4002,'Invalid collaborative update'); }
  };
  socket.onclose = event => {
    ready = false;
    clearInterval(heartbeat);
    if (!closed) callbacks.closed(event.code);
  };
  const heartbeat = setInterval(()=>{
    if (socket.readyState===WebSocket.OPEN) {
      socket.send('ping');
      socket.send('presence:'+JSON.stringify(cursor));
    }
  },1500);
  const encode = update => {
    let bytes = '';
    for (const byte of update) bytes += String.fromCharCode(byte);
    return btoa(bytes);
  };
  document.on('update',(update,origin)=>{
    if (origin===socket || !ready || socket.readyState!==WebSocket.OPEN) return;
    const encoded = encode(update);
    if (encoded.length>32768) {
      socket.close(4002,'Update exceeds size limit');
      return;
    }
    pending.add(encoded);
    socket.send(encoded);
  });
  const resolve = range => {
    if (!Array.isArray(range) || range.length!==2) return null;
    const start=Y.createAbsolutePositionFromRelativePosition(range[0],document);
    const end=Y.createAbsolutePositionFromRelativePosition(range[1],document);
    return start && end && start.type===end.type && start.index<=end.index ? [start.index,end.index] : null;
  };
  const connected = ()=>ready && socket.readyState===WebSocket.OPEN;
  return {
    value:id=>document.getText(id).toString(),
    replace(id,value) {
      if (!ready || socket.readyState!==WebSocket.OPEN) return;
      const text = document.getText(id);
      const {start,end,insertion} = markdownChange(text.toString(),value);
      document.transact(()=>{
        const remove=end-start;
        if (remove) text.delete(start,remove);
        if (insertion) text.insert(start,insertion);
      });
    },
    cursor(block,start,end) {
      cursor={block,range:anchor(document,block,start,end)};
      if (connected()) socket.send('presence:'+JSON.stringify(cursor));
    },
    cursorRange: resolve,
    addDiscussion(block,start,end,text,state,pointer=null,parent=null,aiRun=null) {
      if (!connected() || notes.size>=500 || text.length>8000 || end-start>8000) return false;
      if (parent) {
        const root=notes.get(parent);
        if (!root || root.block!==block || state!=='comment') return false;
        let depth=1, cursor=root;
        while (cursor.parent && depth<=32) { cursor=notes.get(cursor.parent); if (!cursor) return false; depth++; }
        if (depth>32) return false;
        const inherited=resolve(root.range);
        if (inherited) [start,end]=inherited; else start=end=0;
        pointer=root.pointer ?? null;
      } else if (pointer) {
        const offsets=pointerRange(document.getText(block).toString(),pointer);
        if (!offsets || state!=='comment') return false;
        [start,end]=offsets;
      }
      const range=anchor(document,block,start,end);
      if (!range) return false;
      const id=crypto.randomUUID();
      notes.set(id,{id,block,range,quote:document.getText(block).toString().slice(start,end),text,state,
        ...(pointer ? {pointer} : {}),...(parent ? {parent} : {}),...(aiRun ? {aiRun} : {})});
      return true;
    },
    discussions() {
      return [...notes.values()].map(({range,...item})=>{
        const offsets=item.pointer ? pointerRange(document.getText(item.block).toString(),item.pointer) : resolve(range);
        const quote=offsets && document.getText(item.block).toString().slice(...offsets);
        const attached=Boolean(offsets && (item.pointer || item.quote===quote || !item.quote));
        return {...item,start:offsets?.[0] ?? 0,end:offsets?.[1] ?? 0,attached};
      });
    },
    resolveDiscussion(id,action,replacement) {
      if (!connected() || pending.size) return false;
      const item=notes.get(id);
      if (!item || item.state!=='pending') return false;
      const offsets=resolve(item.range);
      if (action==='accepted' && (!offsets || document.getText(item.block).toString().slice(...offsets)!==item.quote
          || replacement.length>8000)) return false;
      const candidate=new Y.Doc();
      Y.applyUpdate(candidate,Y.encodeStateAsUpdate(document));
      const clock=Y.encodeStateVector(candidate);
      candidate.transact(()=>{
        if (action==='accepted') {
          const text=candidate.getText(item.block);
          text.delete(offsets[0],offsets[1]-offsets[0]);
          text.insert(offsets[0],replacement);
        }
        candidate.getMap('discussions').set(id,{...item,state:action,text:action==='accepted' ? replacement : item.text});
      });
      const encoded=encode(Y.encodeStateAsUpdate(candidate,clock));
      candidate.destroy();
      const frame='decision:'+id+':'+sequence+':'+encoded;
      if (frame.length>32768) return false;
      pending.add(encoded);
      socket.send(frame);
      return true;
    },
    checkpoint:()=>ready && !pending.size ? sequence : null,
    close() { closed=true; clearInterval(heartbeat); socket.close(); document.destroy(); }
  };
}

export function markdownChange(previous,value) {
  let start=0, suffix=0;
  while (start<previous.length && start<value.length && previous[start]===value[start]) start++;
  while (suffix<previous.length-start && suffix<value.length-start &&
         previous[previous.length-1-suffix]===value[value.length-1-suffix]) suffix++;
  return {start,end:previous.length-suffix,insertion:value.slice(start,value.length-suffix)};
}

export function mergeMarkdown(base,local,remote) {
  if (local===base || local===remote) return remote;
  if (remote===base) return local;
  const changes = [markdownChange(base,local),markdownChange(base,remote)].sort((a,b)=>a.start-b.start);
  const [first,second] = changes;
  if (first.end>second.start || first.start===second.start) return null;
  return base.slice(0,first.start)+first.insertion+base.slice(first.end,second.start)+
    second.insertion+base.slice(second.end);
}

// Keep raw Markdown authoritative. Unsupported markup must never be mounted as HTML.
export function mount(element, source, label, readOnly, change) {
  if (/<[!/?a-z]/i.test(source) || source.length > 50000) return null;
  const editor = new Editor({
    element,
    extensions: [
      StarterKit.configure({link:{openOnClick:false,autolink:false}, trailingNode:false}),
      TableKit, Markdown
    ],
    content:source,
    contentType:'markdown',
    editable: !readOnly,
    editorProps:{
      attributes:{role:'textbox','aria-label':label,'aria-multiline':'true'},
      handlePaste(view,event) {
        event.preventDefault();
        if (!readOnly) view.dispatch(view.state.tr.insertText(event.clipboardData.getData('text/plain')));
        return true;
      },
      handleDrop(view,event,_slice,moved) {
        if (moved) return false;
        event.preventDefault();
        const text=event.dataTransfer?.getData('text/plain');
        const target=view.posAtCoords({left:event.clientX,top:event.clientY});
        if (!readOnly && text && target) view.dispatch(view.state.tr.insertText(text,target.pos));
        return true;
      },
      handleDOMEvents:{click(_view,event) {
        if (!event.target.closest('a')) return false;
        event.preventDefault();
        return true;
      }}
    },
    onUpdate({editor}) { change(editor.getMarkdown()); }
  });
  return {normalized: editor.getMarkdown(), destroy:()=>editor.destroy()};
}
