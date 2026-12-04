import { compile } from 'html-to-text';

const visibleText = compile({
  wordwrap: false,
  selectors: [
    { selector: 'a', options: { ignoreHref: true } },
    { selector: 'img', format: 'skip' },
    { selector: 'hr', format: 'skip' },
    { selector: 'script', format: 'skip' },
    { selector: 'style', format: 'skip' }
  ]
});

export function mailBodyText(plain: string, sanitizedHtml: string | null): string {
  if (plain.trim() || !sanitizedHtml) return plain;
  return visibleText(sanitizedHtml).replace(/[\u200B\uFEFF]/g, '').trim();
}
