import { useEffect, useRef, useState } from 'react';
import { Editor, Extension, getText } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { Bold, Italic, Underline, List, ListOrdered, Link2, Undo2, Redo2, Heading2, Quote, Table2, Code2 } from 'lucide-react';
import { extensions } from './mail-editor-format';

interface Props {
  label:string;text:string;html?:string|null;disabled:boolean;
  onChange:(body:{text:string;html:string|null})=>void;
}
function content({text,html}:Pick<Props,'text'|'html'>) {
  if (html) return html;
  return {type:'doc',content:text.split(/\r?\n/).map(line=>line
    ? {type:'paragraph',content:[{type:'text',text:line}]} : {type:'paragraph'})};
}
export function MailEditor(props:Props) {
  const mount=useRef<HTMLDivElement>(null),latest=useRef(props);
  latest.current=props;
  const [editor,setEditor]=useState<Editor|null>(null);
  const [,refresh]=useState(0);
  const last=useRef<Pick<Props,'text'|'html'>>(props);
  const [tool,setTool]=useState<'link'|'markdown'|null>(null),[input,setInput]=useState(''),[notice,setNotice]=useState('');
  useEffect(()=>{
    const p=latest.current;
    const limit=Extension.create({name:'mailLength',addProseMirrorPlugins:()=>[new Plugin({
      filterTransaction(tr) {
        if (!tr.docChanged || getText(tr.doc,{blockSeparator:'\n'}).length<=20000) return true;
        setNotice('正文最多可输入 20000 个字符。');return false;
      }
    })]});
    const instance=new Editor({
      element:mount.current!,content:content(p),editable:!p.disabled,extensions:[...extensions,limit],
      editorProps:{attributes:{role:'textbox','aria-multiline':'true','aria-label':p.label}},
      onTransaction:()=>refresh(n=>n+1),
      onUpdate:({editor:e})=>{
        const body={text:e.isEmpty?'':e.getText({blockSeparator:'\n'}),html:e.isEmpty?null:e.getHTML()};
        last.current=body;setNotice('');latest.current.onChange(body);
      }
    });
    setEditor(instance);
    return ()=>instance.destroy();
  },[]);
  useEffect(()=>{
    if (!editor) return;
    editor.setEditable(!props.disabled,false);
    if (props.disabled) setTool(null);
  },[editor,props.disabled]);
  useEffect(()=>{
    if (editor && (props.text!==last.current.text || props.html!==last.current.html)) {
      last.current=props;
      editor.commands.setContent(content(props),{emitUpdate:false});
    }
  },[editor,props.text,props.html]);
  function open(next:'link'|'markdown') {
    setTool(tool===next?null:next);setNotice('');
    setInput(next==='link'?editor?.getAttributes('link').href??'':'');
  }
  function insert() {
    if (!editor || props.disabled) return;
    const chain=editor.chain().focus();
    if (tool==='link') {
      const href=input.trim();
      if (href && !/^(https?:\/\/|mailto:)\S+$/i.test(href)) {setNotice('请输入 http、https 或 mailto 链接。');return;}
      if (!href) chain.extendMarkRange('link').unsetLink().run();
      else if (editor.state.selection.empty && !editor.isActive('link'))
        chain.insertContent({type:'text',text:href,marks:[{type:'link',attrs:{href}}]}).run();
      else chain.extendMarkRange('link').setLink({href}).run();
    } else chain.insertContent(input,{contentType:'markdown'}).run();
    setTool(null);
  }
  const actions=editor?[
    {name:'标题',Icon:Heading2,active:editor.isActive('heading',{level:2}),run:()=>editor.chain().focus().toggleHeading({level:2}).run()},
    {name:'加粗',Icon:Bold,active:editor.isActive('bold'),run:()=>editor.chain().focus().toggleBold().run()},
    {name:'斜体',Icon:Italic,active:editor.isActive('italic'),run:()=>editor.chain().focus().toggleItalic().run()},
    {name:'下划线',Icon:Underline,active:editor.isActive('underline'),run:()=>editor.chain().focus().toggleUnderline().run()},
    {name:'无序列表',Icon:List,active:editor.isActive('bulletList'),run:()=>editor.chain().focus().toggleBulletList().run()},
    {name:'有序列表',Icon:ListOrdered,active:editor.isActive('orderedList'),run:()=>editor.chain().focus().toggleOrderedList().run()},
    {name:'引用',Icon:Quote,active:editor.isActive('blockquote'),run:()=>editor.chain().focus().toggleBlockquote().run()},
    {name:'链接',Icon:Link2,active:editor.isActive('link'),run:()=>open('link')},
    {name:'插入表格',Icon:Table2,run:()=>editor.chain().focus().insertTable({rows:2,cols:2,withHeaderRow:true}).run()},
    {name:'插入 Markdown',Icon:Code2,run:()=>open('markdown')},
    {name:'撤销',Icon:Undo2,disabled:!editor.can().undo(),run:()=>editor.chain().focus().undo().run()},
    {name:'重做',Icon:Redo2,disabled:!editor.can().redo(),run:()=>editor.chain().focus().redo().run()}
  ]:[];
  return <div className="mail-editor"><div className="mail-editor-label">{props.label}</div>
    <div className="mail-editor-box">
      <div ref={mount} className="mail-editor-content formatted-mail"/>
      <div className="format-bar" role="group" aria-label={props.label+'格式'}>
        {actions.map(({name,Icon,active,disabled,run})=><button key={name} type="button" title={name} aria-label={name}
          aria-pressed={active} disabled={disabled||props.disabled} onMouseDown={e=>e.preventDefault()} onClick={run}>
          <Icon size={16} aria-hidden="true"/>{name==='插入 Markdown' && <span>Markdown</span>}</button>)}
      </div>
      {tool && <div className="format-input">
        {tool==='link'?<input autoFocus aria-label="链接地址" placeholder="https://" value={input} onChange={e=>setInput(e.target.value)}
          onKeyDown={e=>{if (e.key==='Enter') {e.preventDefault();insert();}}}/>:
          <textarea autoFocus aria-label="Markdown 内容" rows={4} maxLength={20000} value={input} onChange={e=>setInput(e.target.value)}/>}
        <button type="button" onClick={insert} disabled={tool==='markdown' && !input.trim()}>{tool==='link'?'应用链接':'插入正文'}</button>
        <button type="button" onClick={()=>{setTool(null);setNotice('');editor?.commands.focus();}}>取消</button>
      </div>}
    </div>
    {notice && <small role="status">{notice}</small>}
  </div>;
}
