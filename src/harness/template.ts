import { PlatformError } from '../errors.js';

/**
 * Renders a prompt template in a single pass: each {{name}} is replaced by its value and
 * values are never scanned again. A variable with no value is an error.
 */
export function render(template: string, vars: Record<string, unknown>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => {
    if (!(name in vars) || vars[name] === undefined || vars[name] === null)
      throw new PlatformError('missing_var', `template variable {{${name}}} has no value`);
    const v = vars[name];
    return typeof v === 'string' ? v : JSON.stringify(v, null, 2);
  });
}

/** The {{variable}} names a template uses. */
export function templateVars(template: string): string[] {
  return [...new Set([...template.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]))];
}
