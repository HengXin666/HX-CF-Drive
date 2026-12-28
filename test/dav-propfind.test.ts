import { describe, expect, it } from 'vitest';
import { setup, sqlite } from './davHarness';

describe.skipIf(!sqlite)('WebDAV PROPFIND', () => {
  it('Depth: infinity 回 403 propfind-finite-depth', async () => {
    const { req } = setup();
    const r = await req('/dav/', { method: 'PROPFIND', headers: { depth: 'infinity' } });
    expect(r.status).toBe(403);
    expect(await r.text()).toMatch(/<D:error xmlns:D="DAV:"><D:propfind-finite-depth\/><\/D:error>/);
  });
  it('Depth: 1 照常 207', async () => {
    const { req } = setup();
    const r = await req('/dav/', { method: 'PROPFIND', headers: { depth: '1' } });
    expect(r.status).toBe(207);
  });
});
