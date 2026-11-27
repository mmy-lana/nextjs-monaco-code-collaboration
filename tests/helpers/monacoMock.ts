/**
 * Tiny hand-rolled Monaco stand-ins for hook tests.
 *
 * `useMonacoBinding` consumes only a narrow slice of the Monaco surface
 * (model text reads, `executeEdits`, content-change events, decorations).
 * These mocks implement exactly that slice with real edit semantics —
 * offsets, positions and change records behave like Monaco's — so the
 * binding logic under test is exercised faithfully without a browser.
 */

export interface MockPosition {
  lineNumber: number;
  column: number;
}

export interface MockRange {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

export interface MockContentChange {
  /** Offset of the replaced range in the ORIGINAL model coordinates. */
  rangeOffset: number;
  /** Length of the replaced range in the ORIGINAL model coordinates. */
  rangeLength: number;
  text: string;
}

export interface MockEditOperation {
  range: MockRange;
  text: string;
}

export class MockModel {
  private text: string;

  constructor(text = '') {
    this.text = text;
  }

  getValue(): string {
    return this.text;
  }

  getFullModelRange(): MockRange {
    return {
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: this.getLineCount(),
      endColumn: this.getLineMaxColumn(this.getLineCount()),
    };
  }

  getLineCount(): number {
    return this.text.split('\n').length;
  }

  getLineMaxColumn(lineNumber: number): number {
    return (this.text.split('\n')[lineNumber - 1] ?? '').length + 1;
  }

  getPositionAt(offset: number): MockPosition {
    const clamped = Math.max(0, Math.min(offset, this.text.length));
    const lines = this.text.slice(0, clamped).split('\n');
    return { lineNumber: lines.length, column: lines[lines.length - 1].length + 1 };
  }

  getOffsetAt(position: MockPosition): number {
    const lines = this.text.split('\n');
    let offset = 0;
    for (let i = 0; i < position.lineNumber - 1 && i < lines.length; i += 1) {
      offset += lines[i].length + 1;
    }
    return offset + (position.column - 1);
  }

  /** Applies change records (original coordinates) back-to-front. */
  applyChanges(changes: MockContentChange[]): void {
    let next = this.text;
    const ordered = [...changes].sort((a, b) => b.rangeOffset - a.rangeOffset);
    for (const change of ordered) {
      next = next.slice(0, change.rangeOffset) + change.text + next.slice(change.rangeOffset + change.rangeLength);
    }
    this.text = next;
  }
}

interface ContentListener {
  (event: { changes: MockContentChange[] }): void;
}

export class MockEditor {
  readonly model: MockModel;
  private readonly contentListeners = new Set<ContentListener>();

  constructor(model: MockModel) {
    this.model = model;
  }

  getModel(): MockModel {
    return this.model;
  }

  /**
   * Applies edits atomically against the pre-edit model (Monaco semantics)
   * and notifies content listeners with original-coordinate change records.
   */
  executeEdits(_origin: string | null, edits: MockEditOperation[]): void {
    const changes: MockContentChange[] = edits.map((edit) => {
      const start = this.model.getOffsetAt({
        lineNumber: edit.range.startLineNumber,
        column: edit.range.startColumn,
      });
      const end = this.model.getOffsetAt({
        lineNumber: edit.range.endLineNumber,
        column: edit.range.endColumn,
      });
      return { rangeOffset: start, rangeLength: end - start, text: edit.text };
    });

    this.model.applyChanges(changes);

    if (this.contentListeners.size > 0) {
      const event = { changes };
      for (const listener of [...this.contentListeners]) listener(event);
    }
  }

  onDidChangeModelContent(listener: ContentListener): { dispose: () => void } {
    this.contentListeners.add(listener);
    return { dispose: () => this.contentListeners.delete(listener) };
  }

  onDidChangeCursorSelection(): { dispose: () => void } {
    return { dispose: () => undefined };
  }

  deltaDecorations(): string[] {
    return [];
  }
}

/** Awareness-only WebrtcProvider stand-in; no networking is exercised. */
export function createMockProvider(): {
  awareness: {
    getStates: () => Map<number, unknown>;
    getLocalState: () => null;
    setLocalStateField: () => void;
    on: (event: string, callback: () => void) => void;
    off: (event: string, callback: () => void) => void;
  };
} {
  const listeners = new Set<() => void>();
  const states = new Map<number, unknown>();
  return {
    awareness: {
      getStates: () => states,
      getLocalState: () => null,
      setLocalStateField: () => undefined,
      on: (_event: string, callback: () => void) => {
        listeners.add(callback);
      },
      off: (_event: string, callback: () => void) => {
        listeners.delete(callback);
      },
    },
  };
}
