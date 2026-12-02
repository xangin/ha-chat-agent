import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';

// Raw HTML is disabled at parse time and the output is sanitized again.
// Model output and tool results are untrusted.
const md = new MarkdownIt({ html: false, linkify: true, breaks: true, typographer: false });

/** ```diff / ```patch, or any block that is clearly a unified diff (has an @@ hunk header). */
export function looksLikeDiff(lang: string, src: string): boolean {
  if (/^(diff|patch|udiff)$/i.test(lang)) return true;
  return /^@@ .* @@/m.test(src) && /^[+-]/m.test(src);
}

/** Line-coloured diff: every line escaped, then wrapped in a block span with a fixed class. */
export function diffHtml(src: string): string {
  const lines = src.replace(/\n$/, '').split('\n');
  const spans = lines.map((l) => {
    const c = l.startsWith('+++') || l.startsWith('---') ? 'f' : l.startsWith('+') ? 'a' : l.startsWith('-') ? 'd' : l.startsWith('@@') ? 'h' : '';
    return `<span class="dl${c ? ' ' + c : ''}">${md.utils.escapeHtml(l) || ' '}</span>`;
  });
  return `<span class="dlines">${spans.join('')}</span>`;
}

md.renderer.rules.fence = (tokens, idx) => {
  const tok = tokens[idx]!;
  const lang = tok.info.trim().split(/\s+/)[0] ?? '';
  const code = looksLikeDiff(lang, tok.content) ? diffHtml(tok.content) : md.utils.escapeHtml(tok.content);
  const label = lang ? `<span class="code-lang">${md.utils.escapeHtml(lang)}</span>` : '';
  return `<div class="code">${label}<button type="button" class="copy" data-copy="1">⧉</button><pre><code>${code}</code></pre></div>`;
};

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    const href = node.getAttribute('href') ?? '';
    if (!/^https?:\/\//i.test(href)) node.removeAttribute('href');
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
});

export function renderMarkdown(src: string): string {
  return DOMPurify.sanitize(md.render(src), {
    ALLOWED_TAGS: ['p', 'br', 'strong', 'em', 'del', 's', 'code', 'pre', 'blockquote', 'ul', 'ol', 'li', 'a', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'div', 'span', 'button'],
    ALLOWED_ATTR: ['href', 'target', 'rel', 'class', 'type', 'data-copy', 'align'],
  });
}
