import { normalizePath } from '../../src/metrics';

describe('normalizePath', () => {
  it('replaces whole numeric and UUID segments with :id', () => {
    expect(normalizePath('/users/42')).toBe('/users/:id');
    expect(normalizePath('/users/42/orders/7')).toBe('/users/:id/orders/:id');
    expect(normalizePath('/p/123e4567-e89b-12d3-a456-426614174000/files')).toBe('/p/:id/files');
  });

  it('keeps segments that only contain digits', () => {
    expect(normalizePath('/auth/2fa')).toBe('/auth/2fa');
    expect(normalizePath('/api/v2/items')).toBe('/api/v2/items');
    expect(normalizePath('/files/abc123')).toBe('/files/abc123');
  });

  it('strips the query string, hash and trailing slash', () => {
    expect(normalizePath('/users/42?tab=1')).toBe('/users/:id');
    expect(normalizePath('/docs/#intro')).toBe('/docs');
    expect(normalizePath('/')).toBe('/');
    expect(normalizePath('')).toBe('/');
  });
});
