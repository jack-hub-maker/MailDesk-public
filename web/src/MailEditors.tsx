import { lazy, Suspense, type ComponentProps } from 'react';
export type { LeaveEditor } from './MailReply';

const Compose=lazy(()=>import('./MailCompose').then(module=>({default:module.MailCompose})));
const Reply=lazy(()=>import('./MailReply').then(module=>({default:module.MailReply})));

export function MailCompose(props:ComponentProps<typeof Compose>) {
  return <Suspense fallback={<small role="status">正在打开编辑器…</small>}><Compose {...props}/></Suspense>;
}
export function MailReply(props:ComponentProps<typeof Reply>) {
  return <Suspense fallback={<small role="status">正在打开编辑器…</small>}><Reply {...props}/></Suspense>;
}
