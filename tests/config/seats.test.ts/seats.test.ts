import { describe, expect, it } from 'vitest';
import { Config } from '../../src/config/loader.js';

describe('config/seats.yaml', () => {
  it('defines the claude seat', () => {
    const seats = new Config().seats();
    const claude = seats.claude;
    expect(claude).toBeDefined();
    expect(claude?.vendor).toBe('anthropic');
    expect(claude?.prompt_via).toBe('stdin');
    expect(claude?.efforts).toEqual(['low', 'medium', 'high']);
    expect(claude?.command[0]).toBe('claude');
    expect(claude?.command).toContain('--effort');
    expect(claude?.command).toContain('{effort}');
    const command = claude?.command ?? [];
    expect(command[command.length - 1]).toBe('-');
    expect(claude?.mcp_args?.join(' ')).toContain('countersign');
    expect(claude?.mcp_args?.join(' ')).toContain('{tool_url}');
  });
});
