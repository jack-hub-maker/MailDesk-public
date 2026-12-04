import { Github, Mail } from 'lucide-react';

export function Brand() {
  return <div className="brand" aria-label="一笺 MailDesk">
    <span className="brand-mark"><Mail size={22} strokeWidth={2.1}/></span>
    <span>一笺</span><span className="brand-name">MailDesk</span>
  </div>;
}

export function RepositoryLink({ placement }: { placement: 'login' | 'desktop' | 'menu' }) {
  return <a className={`repository-link repository-${placement}`}
    href="https://github.com/jack-hub-maker/MailDesk-public" target="_blank" rel="noopener noreferrer"
    aria-label={placement === 'desktop' ? '在 GitHub 查看源码' : undefined} title="在 GitHub 查看源码（新标签页）">
    <Github size={placement === 'desktop' ? 20 : 16} aria-hidden="true"/>
    {placement === 'login' && '在 GitHub 查看源码'}
    {placement === 'menu' && 'GitHub 源码'}
  </a>;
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
