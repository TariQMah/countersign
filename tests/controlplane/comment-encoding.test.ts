import { describe, expect, it } from 'vitest';
import { decodeComment, encodeComment } from '../../src/controlplane/port.js';

describe('comment author prefix', () => {
  it('round-trips an author', () => {
    expect(decodeComment(encodeComment('engineer', 'a\nb'))).toEqual({
      author: 'engineer',
      body: 'a\nb',
    });
  });
  it('treats an unprefixed body as the owner', () => {
    expect(decodeComment('[not a prefix')).toEqual({ author: 'owner', body: '[not a prefix' });
    expect(decodeComment('hello')).toEqual({ author: 'owner', body: 'hello' });
  });
});
