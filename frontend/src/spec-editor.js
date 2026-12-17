import {Editor} from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import {TableKit} from '@tiptap/extension-table';
import {Markdown} from '@tiptap/markdown';
import * as Y from 'yjs';

export function collaborate(blocks,url,callbacks) {
  const seed = new Y.Doc();
  seed.clientID = 1;
  for (const block of blocks) seed.getText(block.id).insert(0,block.markdown);
  const document = new Y.Doc();
  Y.applyUpdate(document,Y.encodeStateAsUpdate(seed));
  seed.destroy();
  const socket = new WebSocket(url);
  const pending = new Set();
  let sequence = 0;
  let ready = false;
  let closed = false;
  socket.onmessage = event => {
    try {
      const message = JSON.parse(event.data);
      if (message.ready) { ready = true; callbacks.ready(); }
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
    if (socket.readyState===WebSocket.OPEN) socket.send('ping');
  },1500);
  document.on('update',(update,origin)=>{
    if (origin===socket || !ready || socket.readyState!==WebSocket.OPEN) return;
    let bytes = '';
    for (const byte of update) bytes += String.fromCharCode(byte);
    const encoded = btoa(bytes);
    if (encoded.length>32768) {
      socket.close(4002,'Update exceeds size limit');
      return;
    }
    pending.add(encoded);
    socket.send(encoded);
  });
  return {
    value:id=>document.getText(id).toString(),
    replace(id,value) {
      if (!ready || socket.readyState!==WebSocket.OPEN) return;
      const text = document.getText(id);
      const previous = text.toString();
      let start = 0, end = 0;
      while (start<previous.length && start<value.length && previous[start]===value[start]) start++;
      while (end<previous.length-start && end<value.length-start &&
             previous[previous.length-1-end]===value[value.length-1-end]) end++;
      document.transact(()=>{
        const remove=previous.length-start-end;
        if (remove) text.delete(start,remove);
        const insertion=value.slice(start,value.length-end);
        if (insertion) text.insert(start,insertion);
      });
    },
    checkpoint:()=>ready && !pending.size ? sequence : null,
    close() { closed=true; clearInterval(heartbeat); socket.close(); document.destroy(); }
  };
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
