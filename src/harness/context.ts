import type { Config } from '../config/loader.js';
import type { Comment } from '../controlplane/port.js';

export interface ContextInput {
  business: string;
  agent: string;
  ticketType: string;
  title: string;
  body: string;
  dod: string;
  comments: Comment[];
  /** Lines for the Measured section; empty until then. */
  measured?: string[];
}

/** Run step 6: the fixed context recipe, in this exact order. */
export function buildContext(config: Config, c: ContextInput): string {
  const parts: string[] = [];
  const add = (heading: string, text: string | null) => {
    if (text && text.trim()) parts.push(`## ${heading}\n\n${text.trim()}`);
  };
  add('Charter', config.agentFile(c.business, c.agent, 'charter.md'));
  add('Facts', config.businessFile(c.business, 'facts.md'));
  if (c.measured && c.measured.length) add('Measured', c.measured.join('\n'));
  add('Notes', config.businessFile(c.business, `agents/${c.agent}/notes.md`));
  add('Playbook', config.agentFile(c.business, c.agent, `playbooks/${c.ticketType}.md`));
  parts.push(`## Ticket\n\nTitle: ${c.title}\n\n${c.body.trim()}\n\nDefinition of done: ${c.dod}`);
  const recent = c.comments.slice(-20);
  if (recent.length)
    parts.push(
      '## Comments\n\n' +
        recent.map((m) => `[${m.author} at ${m.createdAt}]\n${m.body}`).join('\n\n'),
    );
  return parts.join('\n\n');
}
