import { describe, it } from 'vitest';
import { PaperclipControlPlane } from '../../src/controlplane/paperclip.js';
import { controlPlaneConformance } from './conformance.js';

// (live): needs CONTROL_PLANE_URL (and CONTROL_PLANE_API_KEY in authenticated
// mode) pointing at a Paperclip with company `demo` and agents `engineer` and `growth`.
const live = process.env.LIVE === '1';

if (!live) {
  describe.skip('ControlPlane conformance: PaperclipControlPlane (live)', () => {
    it('skipped unless LIVE=1', () => undefined);
  });
} else {
  const baseUrl = process.env.CONTROL_PLANE_URL ?? '';
  const apiKey = process.env.CONTROL_PLANE_API_KEY || undefined;
  controlPlaneConformance('PaperclipControlPlane', async () => {
    const cp = new PaperclipControlPlane({ baseUrl, apiKey });
    return {
      cp,
      async addOwnerComment(id, body) {
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (apiKey) headers.authorization = `Bearer ${apiKey}`;
        const r = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/issues/${id}/comments`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ body }),
        });
        if (!r.ok) throw new Error(`owner comment failed: HTTP ${r.status}`);
      },
      businessSlug: 'demo',
      agents: ['engineer', 'growth'],
    };
  });
}
