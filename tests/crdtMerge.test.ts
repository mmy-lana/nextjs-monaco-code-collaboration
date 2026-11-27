/**
 * CRDT merge tests (BATCH-05).
 *
 * Covers the Yjs collaboration document layer in `src/services/yjsProvider`:
 * per-file `Y.Text` registry semantics, concurrent-`files.set` adoption
 * conflict resolution, cross-peer merge convergence, and the export/import
 * update path used for workspace snapshots.
 */
import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  FILES_MAP_KEY,
  applyDocumentState,
  encodeDocumentState,
  getFileText,
  getPersistenceName,
  listFileIds,
} from '@/services/yjsProvider';

// The provider factory's network transports are irrelevant to these tests.
vi.mock('y-webrtc', () => ({ WebrtcProvider: class {} }));
vi.mock('y-indexeddb', () => ({ IndexeddbPersistence: class { destroy(): void {} } }));

/** Exchanges all pending updates between two docs, in both directions. */
function sync(a: Y.Doc, b: Y.Doc): void {
  const updateForA = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a));
  const updateForB = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b));
  Y.applyUpdate(a, updateForA);
  Y.applyUpdate(b, updateForB);
}

describe('file registry (getFileText / listFileIds)', () => {
  it('creates one Y.Text per file and is idempotent', () => {
    const doc = new Y.Doc();
    const first = getFileText(doc, 'a.ts');
    const second = getFileText(doc, 'a.ts');

    expect(second).toBe(first);
    expect(first).toBeInstanceOf(Y.Text);
    expect(listFileIds(doc)).toEqual(['a.ts']);

    getFileText(doc, 'b.ts');
    expect(listFileIds(doc).sort()).toEqual(['a.ts', 'b.ts']);
  });

  it('keeps the persisted room names clear of the Dexie metadata database', () => {
    expect(getPersistenceName('room-1')).toBe('LANCodeCollab-crdt-room-1');
  });
});

describe('concurrent files.set adoption', () => {
  it('keeps exactly one Y.Text and silently empties the loser', () => {
    const local = new Y.Doc();
    local.clientID = 1;
    const remote = new Y.Doc();
    remote.clientID = 2;

    // Both peers adopt the same fileId before seeing each other: the race.
    const localText = getFileText(local, 'f.ts');
    localText.insert(0, 'base\nA-only');
    const remoteText = getFileText(remote, 'f.ts');
    remoteText.insert(0, 'base\nB-only');

    sync(local, remote);

    // Both peers converge on the same winner — the higher clientID's text.
    const localWinner = local.getMap<Y.Text>(FILES_MAP_KEY).get('f.ts');
    const remoteWinner = remote.getMap<Y.Text>(FILES_MAP_KEY).get('f.ts');
    expect(localWinner?.toString()).toBe('base\nB-only');
    expect(remoteWinner?.toString()).toBe('base\nB-only');

    // The losing instance is replaced in the registry and emptied...
    expect(localWinner).not.toBe(localText);
    expect(localText.toString()).toBe('');

    // ...with no observer signal — its content is only recoverable from the
    // editor model. This is the invariant `useMonacoBinding`'s registry
    // re-point + orphan-tail merge (BATCH-04) recovers from.
    let loserObserved = false;
    localText.observe(() => {
      loserObserved = true;
    });
    sync(local, remote);
    expect(loserObserved).toBe(false);
  });
});

describe('CRDT text merge', () => {
  it('converges concurrent edits to the same file', () => {
    const a = new Y.Doc();
    const b = new Y.Doc();

    const textA = getFileText(a, 'f.ts');
    textA.insert(0, 'abc');
    sync(a, b);

    // Concurrent edits at different positions.
    getFileText(a, 'f.ts').insert(0, 'X');
    getFileText(b, 'f.ts').insert(getFileText(b, 'f.ts').length, 'Y');

    sync(a, b);

    const mergedA = getFileText(a, 'f.ts').toString();
    const mergedB = getFileText(b, 'f.ts').toString();
    expect(mergedA).toBe(mergedB);
    expect(mergedA).toContain('X');
    expect(mergedA).toContain('Y');
    expect(mergedA).toContain('abc');
  });

  it('converges concurrent edits to different files without interference', () => {
    const a = new Y.Doc();
    const b = new Y.Doc();

    getFileText(a, 'a.ts').insert(0, 'alpha');
    getFileText(b, 'b.ts').insert(0, 'beta');
    sync(a, b);

    expect(getFileText(a, 'b.ts').toString()).toBe('beta');
    expect(getFileText(b, 'a.ts').toString()).toBe('alpha');
    expect(listFileIds(a).sort()).toEqual(['a.ts', 'b.ts']);
  });

  it('preserves deletions merged against concurrent inserts', () => {
    const a = new Y.Doc();
    const b = new Y.Doc();

    getFileText(a, 'f.ts').insert(0, 'hello world');
    sync(a, b);

    getFileText(a, 'f.ts').delete(5, 6); // remove " world"
    getFileText(b, 'f.ts').insert(11, '!'); // append "!"

    sync(a, b);

    const mergedA = getFileText(a, 'f.ts').toString();
    expect(mergedA).toBe(getFileText(b, 'f.ts').toString());
    expect(mergedA).toBe('hello!');
  });
});

describe('document export/import (encodeDocumentState / applyDocumentState)', () => {
  it('round-trips a document into a fresh peer', () => {
    const source = new Y.Doc();
    getFileText(source, 'f.ts').insert(0, 'export const shared = true;');
    const update = encodeDocumentState(source);

    const target = new Y.Doc();
    const newClocks = applyDocumentState(target, update);

    expect(newClocks).toBeGreaterThan(0);
    expect(getFileText(target, 'f.ts').toString()).toBe('export const shared = true;');
  });

  it('accounts no new clocks when re-applying a known update', () => {
    const source = new Y.Doc();
    getFileText(source, 'f.ts').insert(0, 'once');
    const update = encodeDocumentState(source);

    const target = new Y.Doc();
    expect(applyDocumentState(target, update)).toBeGreaterThan(0);
    expect(applyDocumentState(target, update)).toBe(0);
    expect(getFileText(target, 'f.ts').toString()).toBe('once');
  });
});
