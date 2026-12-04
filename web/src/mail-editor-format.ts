import { generateHTML, generateText } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { Markdown, MarkdownManager } from '@tiptap/markdown';
import { TableKit } from '@tiptap/extension-table';

const markedOptions={gfm:true,breaks:true};
export const extensions=[
  StarterKit.configure({link:{openOnClick:false,HTMLAttributes:{target:null,rel:null,class:null}}}),
  TableKit,Markdown.configure({markedOptions})
];
const parser=new MarkdownManager({extensions,markedOptions});
export function markdownBody(source:string) {
  const doc=parser.parse(source);
  return {text:generateText(doc,extensions,{blockSeparator:'\n'}),html:generateHTML(doc,extensions)};
}
