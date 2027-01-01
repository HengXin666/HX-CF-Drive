import { describe, expect, it } from 'vitest';
import { putPreconditionFailed } from '../src/routes/dav';

describe('WebDAV PUT 条件请求 (安全防覆盖探测)', () => {
  const file = { blob_id: 'blob1' };
  const etag = '"blob1"';

  it('If-None-Match: * 仅允许新建', () => {
    expect(putPreconditionFailed(null, { ifNoneMatch: '*' })).toBe(false);
    expect(putPreconditionFailed(file, { ifNoneMatch: '*' })).toBe(true);
  });

  it('If-None-Match 带 ETag: 命中才拒绝', () => {
    expect(putPreconditionFailed(file, { ifNoneMatch: etag })).toBe(true);
    expect(putPreconditionFailed(file, { ifNoneMatch: 'W/' + etag })).toBe(true);
    expect(putPreconditionFailed(file, { ifNoneMatch: '"other"' })).toBe(false);
    expect(putPreconditionFailed(file, { ifNoneMatch: '"other", ' + etag })).toBe(true);
    expect(putPreconditionFailed(null, { ifNoneMatch: etag })).toBe(false);
  });

  it('If-Match: * 仅允许覆盖', () => {
    expect(putPreconditionFailed(file, { ifMatch: '*' })).toBe(false);
    expect(putPreconditionFailed(null, { ifMatch: '*' })).toBe(true);
  });

  it('If-Match 带 ETag: 不存在或不匹配都拒绝', () => {
    expect(putPreconditionFailed(file, { ifMatch: etag })).toBe(false);
    expect(putPreconditionFailed(file, { ifMatch: '"other"' })).toBe(true);
    expect(putPreconditionFailed(null, { ifMatch: etag })).toBe(true);
  });

  it('Overwrite: F 拒绝覆盖已存在文件', () => {
    expect(putPreconditionFailed(file, { overwrite: 'F' })).toBe(true);
    expect(putPreconditionFailed(file, { overwrite: 'f' })).toBe(true);
    expect(putPreconditionFailed(null, { overwrite: 'F' })).toBe(false);
    expect(putPreconditionFailed(file, { overwrite: 'T' })).toBe(false);
  });

  it('无条件头时保持原行为 (允许覆盖)', () => {
    expect(putPreconditionFailed(file, {})).toBe(false);
    expect(putPreconditionFailed(null, {})).toBe(false);
  });
});
