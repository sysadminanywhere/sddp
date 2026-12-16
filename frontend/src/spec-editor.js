import {Editor} from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import {TableKit} from '@tiptap/extension-table';
import {Markdown} from '@tiptap/markdown';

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
