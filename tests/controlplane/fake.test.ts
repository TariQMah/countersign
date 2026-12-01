import { FakeControlPlane } from '../../src/testing/fake-control-plane.js';
import { controlPlaneConformance } from './conformance.js';
controlPlaneConformance('FakeControlPlane', async () => {
  const cp = new FakeControlPlane();
  return {
    cp,
    addOwnerComment: (id, body) => cp.addOwnerComment(id, body),
    businessSlug: 'demo',
    agents: ['engineer', 'growth'],
  };
});
