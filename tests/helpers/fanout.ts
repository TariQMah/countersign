export const ex = (n: number) => ({ input: { n }, output: { answer: `a${n}` }, why: 'clear' });
export const BRIEF = {
  task: 'Answer briefly',
  output_schema: {
    type: 'object',
    additionalProperties: false,
    required: ['answer'],
    properties: { answer: { type: 'string' } },
  },
  checked_field: 'answer',
  good_examples: [ex(1), ex(2), ex(3)],
  bad_examples: [ex(4), ex(5)],
  rubric: 'Short and correct',
};
