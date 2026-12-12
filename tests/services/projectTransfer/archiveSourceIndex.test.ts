/** 归档源按逻辑身份、存储根和路径匹配，不跨根猜测。 */
import { expect, it } from 'vitest';
import { archiveSourceIndex, byArchivePath } from '../../../src/services/projectTransfer/archiveSourceIndex';

it('preserves the first match for aliases and keeps roots and bindings separate', () => {
  const first = { rootRef: 'a', path: 'file', aliases: ['alias'], sha256: '1'.repeat(64), bytes: 1 };
  const second = { ...first, rootRef: 'b' };
  const rows = [first, second, { ...first, path: 'alias' }];
  const binding = { rootRef: 'left', id: 'id', relativePath: 'p', localRelativePath: 'alias' };
  const resolve = archiveSourceIndex({
    identities: [{ kind: 'storage-root', sourceId: 'left', localId: 'a' }, { kind: 'storage-root', sourceId: 'right', localId: 'b' }],
    fileBindings: [binding, { ...binding, rootRef: 'right' }, { ...binding, localRelativePath: 'changed' }],
  }, rows);
  expect(resolve(binding)).toBe(first);
  expect(resolve({ ...binding, rootRef: 'right' })).toBe(second);
  expect(resolve({ ...binding, rootRef: 'missing' })).toBeUndefined();
  expect(resolve({ ...binding, relativePath: 'missing' })).toBeUndefined();
  expect(resolve({ ...binding, id: 'missing' })).toBeUndefined();
});

it.each([100, 1000, 10000])('indexes %i assets and aliases in one pass', (count) => {
  let reads = 0;
  const rows = Array.from({ length: count }, (_, index) => ({
    path: String(index), get aliases() { reads++; return ['alias-' + index]; },
  }));
  const index = byArchivePath(rows);
  expect(index.size).toBe(count * 2);
  expect(rows.every((row) => index.get(row.path) === row && index.get('alias-' + row.path) === row)).toBe(true);
  expect(reads).toBe(count);
});
