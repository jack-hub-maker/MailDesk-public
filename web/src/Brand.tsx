import { Mail } from 'lucide-react';

export function Brand() {
  return <div className="brand" aria-label="一笺 MailDesk">
    <span className="brand-mark"><Mail size={22} strokeWidth={2.1}/></span>
    <span>一笺</span><span className="brand-name">MailDesk</span>
  </div>;
}

export function MailArtwork() {
  return <div className="art" aria-hidden="true">
    <div className="orbit orbit-far"/><div className="orbit orbit-near"/>
    <div className="envelope">
      <div className="envelope-back"/>
      <div className="letter"><i/><i/><i/></div>
      <div className="envelope-pocket"/><div className="envelope-fold"/>
    </div>
  </div>;
}
