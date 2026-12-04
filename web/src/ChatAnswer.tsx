import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

export function ChatAnswer({text}:{text:string}) {
  return <div className="chat-answer">
    <Markdown remarkPlugins={[remarkGfm]} skipHtml components={{
      a: ({href,children}) => href && /^(https?:\/\/|mailto:)/i.test(href)
        ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
        : <>{children}</>,
      img: ({alt}) => <>{alt}</>,
      table: ({children}) => <div className="chat-table"><table>{children}</table></div>
    }}>{text}</Markdown>
  </div>;
}
