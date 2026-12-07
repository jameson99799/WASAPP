import React from 'react';

/** Renders WhatsApp-style inline formatting: *bold*, _italic_, ~strike~, ```mono```, `code`. */
function renderInline(text: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const re = /(```[\s\S]*?```|`[^`\n]+`|\*[^*\n]+\*|_[^_\n]+_|~[^~\n]+~)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let key = 0;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) out.push(text.slice(last, match.index));
    const token = match[0];
    if (token.startsWith('```')) out.push(<code key={key++}>{token.slice(3, -3)}</code>);
    else if (token.startsWith('`')) out.push(<code key={key++}>{token.slice(1, -1)}</code>);
    else if (token.startsWith('*')) out.push(<strong key={key++}>{token.slice(1, -1)}</strong>);
    else if (token.startsWith('_')) out.push(<em key={key++}>{token.slice(1, -1)}</em>);
    else out.push(<del key={key++}>{token.slice(1, -1)}</del>);
    last = match.index + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function WhatsAppText({ text }: { text: string }) {
  const lines = String(text ?? '').split('\n');
  const nodes: React.ReactNode[] = [];
  lines.forEach((line, i) => {
    nodes.push(<React.Fragment key={`l${i}`}>{renderInline(line)}</React.Fragment>);
    if (i < lines.length - 1) nodes.push(<br key={`br${i}`} />);
  });
  return <>{nodes}</>;
}
