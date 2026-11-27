/**
 * Document store tests (BATCH-05).
 *
 * Covers the Dexie-backed document store in `src/db/schema.ts`: the size
 * guard applied before every persistence write, the snapshot row factory,
 * the byte formatter used by the status bar, and a real IndexedDB
 * round-trip of stored file content (binary CRDT state + plain-text
 * fallback) through `fake-indexeddb`.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  LocalWorkspaceDB,
  MAX_FILE_CHARACTERS,
  MAX_FILE_SIZE_BYTES,
  assessFileSize,
  createStoredFileContent,
  formatBytes,
} from '@/db/schema';

describe('assessFileSize', () => {
  it('accepts ordinary editor content', () => {
    const result = assessFileSize('const x = 1;\n');
    expect(result.accepted).toBe(true);
    expect(result.reason).toBeNull();
    expect(result.characterLength).toBe('const x = 1;\n'.length);
    expect(result.byteLength).toBeGreaterThan(0);
  });

  it('accepts content exactly at the character limit', () => {
    const result = assessFileSize('a'.repeat(MAX_FILE_CHARACTERS));
    expect(result.accepted).toBe(true);
  });

  it('rejects content above the character limit', () => {
    const result = assessFileSize('a'.repeat(MAX_FILE_CHARACTERS + 1));
    expect(result.accepted).toBe(false);
    expect(result.reason).toContain('character limit');
  });

  it('accepts a full-length multi-byte document under the byte cap', () => {
    // Worst case: 500k four-byte characters stay far under the 50 MB quota.
    const result = assessFileSize('é'.repeat(MAX_FILE_CHARACTERS));
    expect(result.accepted).toBe(true);
    expect(result.byteLength).toBeLessThanOrEqual(MAX_FILE_SIZE_BYTES);
  });

  it('measures byteLength as UTF-8 bytes', () => {
    const result = assessFileSize('é'); // two UTF-8 bytes
    expect(result.byteLength).toBe(2);
    expect(result.characterLength).toBe(1);
  });
});

describe('createStoredFileContent', () => {
  it('builds a snapshot row derived from the plain text', () => {
    const binaryState = new Uint8Array([1, 2, 3]);
    const row = createStoredFileContent('file-1', binaryState, 'hello', 1234);

    expect(row.contentId).toBe('file-1');
    expect(row.binaryState).toBe(binaryState);
    expect(row.plainText).toBe('hello');
    expect(row.size).toBe('hello'.length);
    expect(row.updatedAt).toBe(1234);
  });

  it('defaults updatedAt to the current time', () => {
    const before = Date.now();
    const row = createStoredFileContent('file-2', new Uint8Array(), '');
    expect(row.updatedAt).toBeGreaterThanOrEqual(before);
    expect(row.size).toBe(0);
  });
});

describe('formatBytes', () => {
  it('formats values across unit boundaries', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(15 * 1024)).toBe('15 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatBytes(-1)).toBe('0 B');
    expect(formatBytes(Number.NaN)).toBe('0 B');
  });
});

describe('LocalWorkspaceDB document round-trip', () => {
  const openDbs: LocalWorkspaceDB[] = [];

  afterEach(async () => {
    for (const db of openDbs.splice(0)) {
      db.close();
    }
  });

  it('stores and restores file content, preserving the binary CRDT state', async () => {
    const db = new LocalWorkspaceDB();
    openDbs.push(db);

    const binaryState = new Uint8Array([10, 20, 30, 40]);
    const row = createStoredFileContent('doc.ts', binaryState, 'export const a = 1;', 42);
    await db.contents.put(row);

    const restored = await db.contents.get('doc.ts');
    expect(restored).toBeDefined();
    expect(restored?.contentId).toBe('doc.ts');
    expect(restored?.plainText).toBe('export const a = 1;');
    expect(restored?.size).toBe('export const a = 1;'.length);
    expect(restored?.updatedAt).toBe(42);
    expect(Array.from(restored?.binaryState ?? [])).toEqual([10, 20, 30, 40]);
  });

  it('overwrites the previous snapshot for the same contentId', async () => {
    const db = new LocalWorkspaceDB();
    openDbs.push(db);

    await db.contents.put(createStoredFileContent('doc.ts', new Uint8Array([1]), 'v1', 1));
    await db.contents.put(createStoredFileContent('doc.ts', new Uint8Array([2]), 'v2', 2));

    const all = await db.contents.toArray();
    expect(all).toHaveLength(1);
    expect(all[0].plainText).toBe('v2');
  });
});
