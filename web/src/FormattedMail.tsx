// HTML in outgoing mail records has passed the server's email-format allowlist.
export function FormattedMail({html,text}:{html?:string|null;text:string}) {
  return html?<div className="formatted-mail" dangerouslySetInnerHTML={{__html:html}}/>:<p className="mail-text">{text}</p>;
}
