/** The tools the Engineer seat gets through MCP. Input schemas are JSON Schema. */
export interface ToolDef {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
}

const str = { type: 'string' };

export const TOOL_DEFS: ToolDef[] = [
  {
    name: 'find_utility',
    description:
      'Search the shared utility warehouse before writing a script or helper. Returns up to 7 cards {name, version, status, summary, input_names}.',
    inputSchema: { type: 'object', properties: { query: str }, required: ['query'] },
  },
  {
    name: 'call_utility',
    description: 'Run a warehouse utility with a JSON input; returns its JSON output or {error}.',
    inputSchema: {
      type: 'object',
      properties: { name: str, input: { type: 'object' } },
      required: ['name', 'input'],
    },
  },
  {
    name: 'note_candidate',
    description:
      'After writing a reusable script, note it as a candidate utility: name ([a-z][a-z0-9_]{2,40}), a one-sentence summary, and its path.',
    inputSchema: {
      type: 'object',
      properties: { name: str, summary: str, path: str },
      required: ['name', 'summary', 'path'],
    },
  },
  {
    name: 'ask',
    description:
      'Ask another agent (growth or chief) a short question about the business; returns {answer}.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: ['growth', 'chief', 'engineer'] },
        question: str,
      },
      required: ['agent', 'question'],
    },
  },
  {
    name: 'propose',
    description:
      'Propose a decision (title, impact, cost_usd, recurring, reversible, visibility, action_types, measure, undo, stop_rule). Returns {proposal_id, status}. Nothing is executed.',
    inputSchema: {
      type: 'object',
      properties: {
        title: str,
        impact: str,
        cost_usd: { type: 'number' },
        recurring: { type: 'boolean' },
        reversible: { type: 'boolean' },
        visibility: { type: 'string', enum: ['internal', 'customer', 'public'] },
        action_types: { type: 'array', items: str },
        measure: str,
        undo: str,
        stop_rule: str,
      },
      required: [
        'title',
        'impact',
        'cost_usd',
        'recurring',
        'reversible',
        'visibility',
        'action_types',
        'measure',
        'undo',
        'stop_rule',
      ],
    },
  },
  {
    name: 'spawn_batch',
    description:
      'Hand bulk work to a cheap worker model: a brief {task, output_schema, good_examples (3), bad_examples (2), rubric} and items [{item_key, input}] with no personal data. Returns {spawn_run_id}.',
    inputSchema: {
      type: 'object',
      properties: {
        brief: { type: 'object' },
        items: { type: 'array', items: { type: 'object' } },
      },
      required: ['brief', 'items'],
    },
  },
  {
    name: 'spawn_status',
    description:
      'The phase and item counts of a spawn run; once accepted, path names a file in .fanout/ holding the batch.',
    inputSchema: { type: 'object', properties: { spawn_run_id: str }, required: ['spawn_run_id'] },
  },
];
