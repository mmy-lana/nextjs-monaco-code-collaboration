/**
 * Adoption-race regression tests (BATCH-05, covering the BATCH-04 fix).
 *
 * Two peers joining an empty room concurrently each run `files.set` for the
 * same fileId; Y.Map keeps only one `Y.Text` and silently empties the loser,
 * whose content survives only in the local editor model. `useMonacoBinding`
 * recovers by (1) re-pointing its observer at the registry winner and (2)
 * merging the orphaned model text back in via a longest-common-prefix tail
 * rule, as a local edit at the divergence offset.
 *
 * These tests pin that behaviour end-to-end through the real hook.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  REMOTE_PERSIST_DEBOUNCE_MS,
  useMonacoBinding,
  type UseMonacoBindingOptions,
} from '@/hooks/useMonacoBinding';
import { getFileText } from '@/services/yjsProvider';
import { MockEditor, MockModel, createMockProvider } from './helpers/monacoMock';

// No networking is exercised; only the Yjs document layer is under test.
vi.mock('y-webrtc', () => ({ WebrtcProvider: class {} }));
vi.mock('y-indexeddb', () => ({ IndexeddbPersistence: class { destroy(): void {} } }));

const FILE_ID = 'f.ts';

interface RaceHarness {
  local: Y.Doc;
  remote: Y.Doc;
  model: MockModel;
  localTextBefore: Y.Text;
  localChanges: string[];
  remoteChanges: Array<{ fileId: string; value: string }>;
  unmount: () => void;
}

/**
 * Mounts the binding on `local` and replays the concurrent first-join
 * adoption race: both peers register FILE_ID before seeing each other, then
 * updates are exchanged in both directions. `local.clientID` is the lower
 * one, so the local adoption loses and the recovery path must run.
 */
function setupLosingRace(localContent: string, remoteContent: string): RaceHarness {
  const local = new Y.Doc();
  local.clientID = 1;
  const remote = new Y.Doc();
  remote.clientID = 2;

  const model = new MockModel(localContent);
  const editor = new MockEditor(model);
  const provider = createMockProvider();
  const localChanges: string[] = [];
  const remoteChanges: Array<{ fileId: string; value: string }> = [];

  const view = renderHook(() =>
    useMonacoBinding({
      editor: editor as unknown as UseMonacoBindingOptions['editor'],
      doc: local,
      fileId: FILE_ID,
      provider: provider as unknown as UseMonacoBindingOptions['provider'],
      onLocalChange: (value) => localChanges.push(value),
      onRemoteChange: (fileId, value) => remoteChanges.push({ fileId, value }),
    }),
  );

  // The binding adopted the local model into a fresh registry Y.Text.
  const localTextBefore = getFileText(local, FILE_ID);
  expect(localTextBefore.toString()).toBe(localContent);

  // Concurrent remote adoption — no sync has happened yet.
  const remoteText = getFileText(remote, FILE_ID);
  remoteText.insert(0, remoteContent);

  act(() => {
    Y.applyUpdate(local, Y.encodeStateAsUpdate(remote));
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(local));
  });

  return { local, remote, model, localTextBefore, localChanges, remoteChanges, unmount: view.unmount };
}

describe('concurrent files.set adoption race (regression)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('merges the orphaned model text back in via the LCP-tail rule', () => {
    const { local, remote, model, localChanges } = setupLosingRace(
      'base\nA-only',
      'base\nB-only',
    );

    // 1. The model followed the shared winner first...
    // 2. ...then the loser's unique tail rode back in at the divergence
    //    offset, as a local edit: "base\n" + "A-only" + "B-only".
    expect(model.getValue()).toBe('base\nA-onlyB-only');

    // The tail landed in the CRDT as a local edit on the winner.
    expect(getFileText(local, FILE_ID).toString()).toBe('base\nA-onlyB-only');
    expect(localChanges).toContain('base\nA-onlyB-only');

    // Both peers converge once the local recovery is exchanged.
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(local));
    expect(getFileText(remote, FILE_ID).toString()).toBe('base\nA-onlyB-only');
  });

  it('re-points the binding at the registry winner so peer edits keep flowing', () => {
    const { local, model, localTextBefore } = setupLosingRace('base\nA-only', 'base\nB-only');

    // The registry replaced the local adoption...
    expect(getFileText(local, FILE_ID)).not.toBe(localTextBefore);
    expect(localTextBefore.toString()).toBe('');

    // ...and a later peer edit on the winner still reaches the model —
    // before the fix the observer stayed on the emptied loser and this
    // edit was silently dropped.
    act(() => {
      local.transact(() => getFileText(local, FILE_ID).insert(0, 'Z'), 'peer-origin');
    });
    expect(model.getValue()).toBe('Zbase\nA-onlyB-only');
  });

  it('does not duplicate content when the orphan is already contained in the winner', () => {
    const { local, model, localChanges } = setupLosingRace('base', 'base\nB-only');

    expect(model.getValue()).toBe('base\nB-only');
    expect(getFileText(local, FILE_ID).toString()).toBe('base\nB-only');
    // No tail merge happened, so no local edit was fabricated.
    expect(localChanges).toHaveLength(0);
  });

  it('mirrors the merged text into the snapshot store after the debounce', () => {
    const { remoteChanges } = setupLosingRace('base\nA-only', 'base\nB-only');

    expect(remoteChanges).toHaveLength(0);
    act(() => {
      vi.advanceTimersByTime(REMOTE_PERSIST_DEBOUNCE_MS - 1);
    });
    expect(remoteChanges).toHaveLength(0);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(remoteChanges).toEqual([{ fileId: FILE_ID, value: 'base\nA-onlyB-only' }]);
  });

  it('flushes a pending mirror on unmount instead of dropping it', () => {
    const { remoteChanges, unmount } = setupLosingRace('base\nA-only', 'base\nB-only');

    expect(remoteChanges).toHaveLength(0);
    unmount();
    expect(remoteChanges).toEqual([{ fileId: FILE_ID, value: 'base\nA-onlyB-only' }]);
  });

  it('leaves the winning side untouched', () => {
    // Inverted clientIDs: the mounted side WINS the adoption conflict.
    const local = new Y.Doc();
    local.clientID = 2;
    const remote = new Y.Doc();
    remote.clientID = 1;

    const model = new MockModel('base\nB-only');
    const editor = new MockEditor(model);
    const provider = createMockProvider();
    const localChanges: string[] = [];
    const remoteChanges: Array<{ fileId: string; value: string }> = [];

    const view = renderHook(() =>
      useMonacoBinding({
        editor: editor as unknown as UseMonacoBindingOptions['editor'],
        doc: local,
        fileId: FILE_ID,
        provider: provider as unknown as UseMonacoBindingOptions['provider'],
        onLocalChange: (value) => localChanges.push(value),
        onRemoteChange: (fileId, value) => remoteChanges.push({ fileId, value }),
      }),
    );
    const localTextBefore = getFileText(local, FILE_ID);

    const remoteText = getFileText(remote, FILE_ID);
    remoteText.insert(0, 'base\nA-only');
    act(() => {
      Y.applyUpdate(local, Y.encodeStateAsUpdate(remote));
      Y.applyUpdate(remote, Y.encodeStateAsUpdate(local));
    });

    // No re-point, no fabricated edits, no mirror: the winner is the truth.
    expect(getFileText(local, FILE_ID)).toBe(localTextBefore);
    expect(model.getValue()).toBe('base\nB-only');
    expect(localTextBefore.toString()).toBe('base\nB-only');
    expect(localChanges).toHaveLength(0);
    act(() => {
      vi.advanceTimersByTime(REMOTE_PERSIST_DEBOUNCE_MS);
    });
    expect(remoteChanges).toHaveLength(0);

    view.unmount();
  });
});
