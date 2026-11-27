'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Y from 'yjs';
import type { editor as MonacoEditorNamespace } from 'monaco-editor';
import { VSCodeShell } from '@/components/layout/VSCodeShell';
import { MonacoWrapper } from '@/components/domain/MonacoWrapper';
import { FileExplorerView } from '@/components/domain/FileExplorerView';
import { GlobalSearchView } from '@/components/domain/GlobalSearchView';
import { CollaborationView } from '@/components/domain/CollaborationView';
import { SettingsView } from '@/components/domain/SettingsView';
import { CommandPaletteModal, type CommandPaletteCommand } from '@/components/molecules/CommandPaletteModal';
import { ModalOverlay } from '@/components/primitives/ModalOverlay';
import { TextInput } from '@/components/primitives/TextInput';
import { ActionButton } from '@/components/primitives/ActionButton';
import { useVFS } from '@/hooks/useVFS';
import { useYjsCollaboration, resetLocalIdentity } from '@/hooks/useYjsCollaboration';
import { useResponsiveLayout } from '@/hooks/useResponsiveLayout';
import { useKeyboardShortcuts } from '@/hooks/useKeyboardShortcuts';
import type { KeyboardBarCommand } from '@/components/layout/MobileKeyboardBar';
import { getDB, isIndexedDBAvailable } from '@/db/schema';
import {
  encodeWorkspaceSnapshot,
  parseWorkspaceSnapshot,
} from '@/services/workspaceSnapshot';
import { DEFAULT_SIGNALING, resolveDefaultSignalingServers } from '@/services/signalingConfig';
import { getFileText } from '@/services/yjsProvider';
import { isVirtualFile, type VFSNode, type VirtualDirectory } from '@/types/workspace';
import {
  DEFAULT_MONACO_CONFIG,
  type ActivityBarTab,
  type BottomPanelTab,
  type DiagnosticItem,
  type EditorTab,
  type MonacoEditorConfig,
  type SearchMatch,
} from '@/types/editor';
import { getParentPath, validateNodeName } from '@/utils/pathUtils';


const WORKSPACE_ID = 'default-workspace';
const DEFAULT_ROOM_ID = 'collab-workspace-lan';

const SETTINGS_STORAGE_KEY = 'LANCodeCollab:editor-config';
const LAYOUT_STORAGE_KEY = 'LANCodeCollab:layout';
const SIDEBAR_DEFAULT_WIDTH = 260;
const PANEL_DEFAULT_HEIGHT = 220;

/**
 * How long file hydration waits for `y-indexeddb` to restore the room before
 * falling back to the Dexie snapshot. Long enough for a cold IndexedDB open on a
 * busy machine, short enough that a browser denying storage shows the snapshot
 * rather than an empty editor.
 */
const CRDT_RESTORE_WAIT_MS = 1500;

interface LayoutState {
  sidebarWidth: number;
  panelHeight: number;
}

function readStoredJson<T>(key: string, fallback: T): T {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? ({ ...fallback, ...(JSON.parse(raw) as object) } as T) : fallback;
  } catch {
    return fallback;
  }
}

export default function WorkspacePage() {
  const viewport = useResponsiveLayout();
  const vfs = useVFS(WORKSPACE_ID);
  const [roomId, setRoomId] = useState(DEFAULT_ROOM_ID);
  const [signalingServers, setSignalingServersState] = useState<string[]>(DEFAULT_SIGNALING.servers);

  const collab = useYjsCollaboration({
    roomId,
    enabled: vfs.workspace !== null,
    signalingServers,
  });

  // ── layout + view state ────────────────────────────────────────────────────
  const [layout, setLayout] = useState<LayoutState>({
    sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
    panelHeight: PANEL_DEFAULT_HEIGHT,
  });
  const [activityTab, setActivityTab] = useState<ActivityBarTab>('explorer');
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [panelTab, setPanelTab] = useState<BottomPanelTab>('lan-debug');
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteMode, setPaletteMode] = useState<'files' | 'commands'>('files');
  const [config, setConfig] = useState<MonacoEditorConfig>(DEFAULT_MONACO_CONFIG);
  const [output, setOutput] = useState<string[]>([]);
  const [diagnostics, setDiagnostics] = useState<DiagnosticItem[]>([]);
  const [storageBytes, setStorageBytes] = useState(0);
  const [cursor, setCursor] = useState<{ line: number; column: number; selectionLength: number } | null>(null);

  const editorRef = useRef<MonacoEditorNamespace.IStandaloneCodeEditor | null>(null);
  const [editorReady, setEditorReady] = useState(false);

  // `null` until the client has probed storage: the server has no `window`, so
  // resolving the capability during SSR would render the fallback markup and
  // break hydration.
  const [storageAvailable, setStorageAvailable] = useState<boolean | null>(null);

  useEffect(() => {
    setStorageAvailable(isIndexedDBAvailable());
  }, []);

  // ── persisted preferences ──────────────────────────────────────────────────
  useEffect(() => {
    if (typeof window === 'undefined') return;
    setConfig(readStoredJson<MonacoEditorConfig>(SETTINGS_STORAGE_KEY, DEFAULT_MONACO_CONFIG));
    setLayout(readStoredJson<LayoutState>(LAYOUT_STORAGE_KEY, layout));
    setSidebarOpen(window.innerWidth >= 1024);
    // Storage is read once on mount; later writes are push-based.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(config));
    } catch {
      // Storage denials must never break the editor.
    }
  }, [config]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const root = document.documentElement;
    root.dataset.theme = config.theme === 'vs-light' ? 'light' : 'dark';
  }, [config.theme]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    document.documentElement.style.setProperty('--sidebar-width', `${layout.sidebarWidth}px`);
    document.documentElement.style.setProperty('--panel-height', `${layout.panelHeight}px`);
    try {
      window.localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(layout));
    } catch {
      // Ignore quota failures — the layout is cosmetic.
    }
  }, [layout]);

  // ── derived workspace state ────────────────────────────────────────────────
  const activeFileId = vfs.workspace?.activeFileId ?? null;
  const activeFile = useMemo(
    () => vfs.nodes.find((node) => node.id === activeFileId && isVirtualFile(node)) ?? null,
    [activeFileId, vfs.nodes],
  );

  const tabs = useMemo<EditorTab[]>(
    () =>
      (vfs.workspace?.openFileIds ?? [])
        .map((fileId) => vfs.nodes.find((node) => node.id === fileId))
        .filter((node): node is VFSNode => Boolean(node) && node!.type === 'file')
        .map((node) => ({
          fileId: node!.id,
          filePath: node!.path,
          fileName: node!.name,
          language: node!.language,
          isDirty: false,
          isPinned: false,
        })),
    [vfs.nodes, vfs.workspace?.openFileIds],
  );

  /*
   * A workspace with no open tab leaves the editor showing "No open editors".
   * On a narrow viewport the sidebar is collapsed by default, so that message
   * is all the user sees: a blank canvas with no visible way to reach the
   * explorer and pick a file. Reveal the navigation once per stranded episode —
   * the ref makes this fire on the transition rather than re-asserting itself
   * on every render, so the user stays in control once they have it open.
   */
  const strandedRef = useRef(false);
  useEffect(() => {
    const stranded =
      vfs.workspace !== null &&
      (vfs.workspace.openFileIds.length === 0 || vfs.workspace.activeFileId === null);

    if (!stranded) {
      strandedRef.current = false;
      return;
    }
    if (strandedRef.current) return;

    strandedRef.current = true;
    setSidebarOpen(true);
    setActivityTab('explorer');
  }, [vfs.workspace]);

  const siblings = useMemo(() => {
    if (!activeFile) return [];
    const parentPath = getParentPath(activeFile.path);
    return vfs.nodes
      .filter((node) => node.type === 'file' && getParentPath(node.path) === parentPath)
      .map((node) => node.name);
  }, [activeFile, vfs.nodes]);

const logOutput = useCallback((line: string) => {
    setOutput((current) => [...current.slice(-200), line]);
  }, []);

  /*
   * Body of the active file.
   *
   * Monaco builds its model synchronously when a tab is activated, but the body
   * lives in IndexedDB and arrives asynchronously, so `value` is cleared during
   * the render that switches files and repopulated once the read resolves. That
   * guarantees the editor never renders the previously active file's text, and
   * the wrapper hydrates the empty model when the read lands.
   */
  const [activeContent, setActiveContent] = useState('');
  const [contentForFileId, setContentForFileId] = useState<string | null>(null);

  if (contentForFileId !== activeFileId) {
    setContentForFileId(activeFileId);
    setActiveContent('');
  }

  /** True once `y-indexeddb` has restored this room into the CRDT. */
  const persistenceSynced = collab.stats?.persistenceSynced ?? false;

  /*
   * Hydrates the active file from the CRDT, falling back to Dexie.
   *
   * The order matters and is the second half of the split-brain fix. The CRDT is
   * the shared source of truth and Dexie is only its mirror, so a populated
   * `Y.Text` always wins — otherwise a reload would show the snapshot even when
   * the live document had moved on.
   *
   * Waiting for `persistenceSynced` is what keeps that ordering honest. The
   * restore is asynchronous, so a Dexie read issued first would return a snapshot
   * of an empty CRDT; the binding would then adopt that text into the empty
   * `Y.Text`, and the restore would merge the real document into the stale one.
   * The wait is bounded so a blocked or unavailable IndexedDB degrades to the Dexie
   * snapshot instead of leaving the editor permanently blank. This effect re-runs
   * when the flag flips, and the cleanup cancels the superseded pass, so the fast
   * path never waits at all.
   */
  useEffect(() => {
    if (!activeFileId || !collab.doc) return undefined;

    let cancelled = false;
    let waitTimer: ReturnType<typeof setTimeout> | null = null;

    const apply = (text: string) => {
      if (cancelled) return;
      setActiveContent((current) => (current === text ? current : text));
    };

    const hydrate = async () => {
      if (!persistenceSynced) {
        await new Promise<void>((resolve) => {
          waitTimer = setTimeout(resolve, CRDT_RESTORE_WAIT_MS);
        });
      }
      if (cancelled) return;

      const crdtText = getFileText(collab.doc!, activeFileId).toString();
      if (crdtText.length > 0) {
        apply(crdtText);
        // Bring the mirror in line with what was just adopted.
        void vfs.saveFileContent(activeFileId, crdtText);
        return;
      }

      try {
        apply(await vfs.loadFileContent(activeFileId));
      } catch (error: unknown) {
        if (cancelled) return;
        logOutput(
          `could not read ${activeFileId}: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
      }
    };

    void hydrate();

    return () => {
      cancelled = true;
      if (waitTimer !== null) clearTimeout(waitTimer);
    };
  }, [activeFileId, collab.doc, logOutput, persistenceSynced, vfs.loadFileContent, vfs.saveFileContent]);

    const handleCursorChange = useCallback(
    (position: { line: number; column: number }, selectionLength: number) => {
      // Cursor events arrive continuously; bail out when nothing moved so the
      // shell does not re-render on every keystroke.
      setCursor((previous) =>
        previous &&
        previous.line === position.line &&
        previous.column === position.column &&
        previous.selectionLength === selectionLength
          ? previous
          : { line: position.line, column: position.column, selectionLength },
      );
    },
    [],
  );

  const handleDiagnosticsChange = useCallback((items: DiagnosticItem[]) => {
    setDiagnostics(items);
  }, []);

  const handleContentChange = useCallback(
    (next: string) => {
      setActiveContent(next);
      if (!activeFileId) return;

      void vfs.saveFileContent(activeFileId, next).then((result) => {
        if (!result.ok && result.error) {
          logOutput(`storage rejected an edit to ${activeFileId}: ${result.error}`);
        }
      });
    },
    [activeFileId, logOutput, vfs.saveFileContent],
  );

  /*
   * A peer edit arrives in the CRDT but not through the local model listener,
   * because the binding suppresses its own echo. Left unmirrored, Dexie kept only
   * the local user's keystrokes and a reload hydrated a snapshot from before the
   * peer's work — the two stores disagreed and the editor showed the older text.
   * Mirroring here keeps Dexie a strict mirror of the CRDT.
   *
   * The id arrives with the payload because this is debounced: by the time it
   * runs the user may have switched files, and only the id identifies which
   * file the text belongs to.
   */
  const handleRemoteContentChange = useCallback(
    (fileId: string, next: string) => {
      if (fileId === activeFileId) {
        setActiveContent((current) => (current === next ? current : next));
      }

      void vfs.saveFileContent(fileId, next).then((result) => {
        if (!result.ok && result.error) {
          logOutput(`storage rejected a remote edit to ${fileId}: ${result.error}`);
        }
      });
    },
    [activeFileId, logOutput, vfs.saveFileContent],
  );

  useEffect(() => {
    if (!collab.identity) return;
    logOutput(`[${new Date().toLocaleTimeString()}] joined as ${collab.identity.name}`);
    // Only on identity change: this is a join banner, not a render log.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collab.identity?.name]);

  useEffect(() => {
    /*
     * The default signaling URL is derived from `window.location.hostname`, so a
     * peer that loaded the app over the LAN aims the rendezvous at this machine
     * instead of at itself. That derivation needs `window`, so the server render
     * necessarily used the loopback fallback; re-resolving after hydration gives
     * the client the right host without shipping two different initial values to
     * a single render.
     */
    setSignalingServersState((current) => {
      const resolved = resolveDefaultSignalingServers();
      const unchanged =
        resolved.length === current.length &&
        resolved.every((url, index) => url === current[index]);
      return unchanged ? current : resolved;
    });
  }, []);

  // ── storage usage ──────────────────────────────────────────────────────────
  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return;
    let cancelled = false;

    const measure = async () => {
      const estimate = await navigator.storage.estimate();
      if (!cancelled && typeof estimate.usage === 'number') setStorageBytes(estimate.usage);
    };

    void measure();
    const timer = window.setInterval(measure, 5000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [vfs.nodes.length]);

  // ── confirmation dialogs ───────────────────────────────────────────────────
  /*
   * Non-blocking dialogs.
   *
   * `window.prompt`/`confirm` halt the JavaScript thread until dismissed, which
   * stalls the render loop, the awareness heartbeat and the WebRTC keep-alive
   * timers — long enough for peers to drop the connection. These route through
   * ModalOverlay instead, keeping the event loop free.
   */
  type PendingDialog =
    | { kind: 'create-file'; parent: VirtualDirectory | null; title: string; initialName: string }
    | { kind: 'create-directory'; parent: VirtualDirectory | null; title: string; initialName: string }
    | { kind: 'delete'; node: VFSNode };

  const [dialog, setDialog] = useState<PendingDialog | null>(null);
  const [dialogName, setDialogName] = useState('');
  const dialogInputRef = useRef<HTMLInputElement | null>(null);

  const openDialog = useCallback((next: PendingDialog, initialName = '') => {
    setDialog(next);
    setDialogName(next.kind === 'delete' ? '' : initialName);
  }, []);

  const closeDialog = useCallback(() => {
    setDialog(null);
    setDialogName('');
  }, []);

  const submitDialog = useCallback(() => {
    if (!dialog) return;

    if (dialog.kind === 'delete') {
      const node = dialog.node;
      closeDialog();
      void vfs.deleteNode(node.id).then((result) => {
        if (!result.ok && result.error) logOutput(`delete failed: ${result.error}`);
      });
      return;
    }

    const parent = dialog.parent;
    const name = dialogName.trim();
    closeDialog();
    if (!name) return;

    const mutation =
      dialog.kind === 'create-file'
        ? vfs.createFile(parent?.id ?? null, name)
        : vfs.createDirectory(parent?.id ?? null, name);

    void mutation.then((result) => {
      if (result.ok) return;
      logOutput(
        `${dialog.kind === 'create-file' ? 'create file' : 'create folder'} failed: ${result.error}`,
      );
    });
  }, [closeDialog, dialog, dialogName, logOutput, vfs]);

  const dialogNameValidation = useMemo(
    () => validateNodeName(dialogName),
    [dialogName],
  );

  const dialogCanSubmit =
    dialog !== null &&
    (dialog.kind === 'delete' ? true : dialogName.trim().length > 0 && dialogNameValidation.valid);

  // ── workspace mutations ────────────────────────────────────────────────────
  const handleCreateFile = useCallback(
    (parent: VirtualDirectory | null, name?: string) => {
      if (name !== undefined) {
        void vfs.createFile(parent?.id ?? null, name).then((result) => {
          if (!result.ok && result.error) logOutput(`create file failed: ${result.error}`);
        });
        return;
      }
      openDialog(
        { kind: 'create-file', parent, title: parent ? `New file in ${parent.path}` : 'New file', initialName: 'untitled.ts' },
        'untitled.ts',
      );
    },
    [logOutput, openDialog, vfs],
  );

  const handleCreateDirectory = useCallback(
    (parent: VirtualDirectory | null, name?: string) => {
      if (name !== undefined) {
        void vfs.createDirectory(parent?.id ?? null, name).then((result) => {
          if (!result.ok && result.error) logOutput(`create folder failed: ${result.error}`);
        });
        return;
      }
      openDialog(
        {
          kind: 'create-directory',
          parent,
          title: parent ? `New folder in ${parent.path}` : 'New folder',
          initialName: 'new-folder',
        },
        'new-folder',
      );
    },
    [logOutput, openDialog, vfs],
  );

  const handleRename = useCallback(
    async (node: VFSNode, nextName: string) => {
      const result = await vfs.renameNode(node.id, nextName);
      if (!result.ok && result.error) logOutput(`rename failed: ${result.error}`);
    },
    [logOutput, vfs],
  );

  const handleDelete = useCallback(
    (node: VFSNode) => {
      openDialog({ kind: 'delete', node });
    },
    [openDialog],
  );

  const handleOpenMatch = useCallback(
    (match: SearchMatch) => {
      void vfs.openFile(match.fileId);
      setActivityTab('explorer');
    },
    [vfs],
  );

  const handleExport = useCallback(() => {
    void (async () => {
      const db = getDB();
      const [nodes, contents] = await Promise.all([db.nodes.toArray(), db.contents.toArray()]);

      const payload = encodeWorkspaceSnapshot({
        workspace: vfs.workspace,
        nodes: nodes.filter((node) => node.workspaceId === WORKSPACE_ID),
        contents: contents.map((content) => ({
          contentId: content.contentId,
          plainText: content.plainText,
        })),
        crdt: collab.doc ? Y.encodeStateAsUpdate(collab.doc) : null,
      });

      const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${roomId}-snapshot.json`;
      anchor.click();
      URL.revokeObjectURL(url);
      logOutput(`exported snapshot for room ${roomId}`);
    })();
  }, [collab.doc, logOutput, roomId, vfs.workspace]);

  const handleImport = useCallback(
    (file: File) => {
      void (async () => {
        let parsed: unknown;

        try {
          parsed = JSON.parse(await file.text());
        } catch {
          logOutput('import failed: file is not valid JSON');
          return;
        }

        // Nothing below this line runs on unvalidated input: the snapshot is a
        // user-supplied file that reaches Dexie and a live CRDT.
        const validation = parseWorkspaceSnapshot(parsed, WORKSPACE_ID);
        if (!validation.ok) {
          logOutput(`import rejected: ${validation.error}`);
          return;
        }

        const { snapshot, rejected } = validation;
        if (rejected.length > 0) {
          logOutput(`import skipped ${rejected.length} invalid entrie(s): ${rejected[0]}`);
        }

        try {
          const db = getDB();
          await db.transaction('rw', db.nodes, db.contents, async () => {
            await db.nodes.bulkPut(snapshot.nodes);
            await db.contents.bulkPut(
              snapshot.contents.map((content) => ({
                contentId: content.contentId,
                binaryState: new Uint8Array(0),
                plainText: content.plainText,
                size: content.plainText.length,
                updatedAt: content.updatedAt,
              })),
            );
          });

          if (snapshot.crdt && snapshot.crdt.length > 0 && collab.doc) {
            Y.applyUpdate(collab.doc, new Uint8Array(snapshot.crdt), 'snapshot-import');
          }

          await vfs.refresh();
          await vfs.reconcileTabs();
          logOutput(`imported snapshot (${snapshot.nodes.length} nodes)`);
        } catch (importError) {
          logOutput(
            `import failed: ${importError instanceof Error ? importError.message : 'unknown error'}`,
          );
        }
      })();
    },
    [collab.doc, logOutput, vfs],
  );

  // ── editor bridge ──────────────────────────────────────────────────────────
  const handleEditorReady = useCallback((editor: MonacoEditorNamespace.IStandaloneCodeEditor | null) => {
    editorRef.current = editor;
    setEditorReady(Boolean(editor));
  }, []);

  /*
   * Whether the user is typing into the editor.
   *
   * `visualViewport` alone is not enough on its own: the accessory tray is
   * useful exactly when the caret is in the code, and a focus signal works on
   * every platform (including test environments, where no software keyboard
   * ever opens). Combined with `keyboardOpen` it also keeps the tray and the
   * mobile navigation mutually exclusive.
   */
  const [editorFocused, setEditorFocused] = useState(false);

  useEffect(() => {
    const isEditorTarget = (target: EventTarget | null): boolean =>
      target instanceof HTMLElement && Boolean(target.closest('[data-testid="editor-surface"]'));

    const handleFocusIn = (event: FocusEvent): void => {
      if (isEditorTarget(event.target)) setEditorFocused(true);
    };

    const handleFocusOut = (event: FocusEvent): void => {
      if (isEditorTarget(event.relatedTarget)) return;
      setEditorFocused(false);
    };

    document.addEventListener('focusin', handleFocusIn);
    document.addEventListener('focusout', handleFocusOut);
    return () => {
      document.removeEventListener('focusin', handleFocusIn);
      document.removeEventListener('focusout', handleFocusOut);
    };
  }, []);

  const keyboardBarVisible =
    viewport.keyboardOpen || (viewport.isMobile && viewport.isTouch && editorFocused);

  const handleKeyboardInsert = useCallback((text: string) => {
    editorRef.current?.trigger('mobile-keyboard-bar', 'type', { text });
  }, []);

  const handleKeyboardCommand = useCallback((command: KeyboardBarCommand) => {
    const editor = editorRef.current;
    if (!editor) return;
    switch (command) {
      case 'indent':
        editor.getAction('editor.action.indentLines')?.run();
        break;
      case 'outdent':
        editor.getAction('editor.action.outdentLines')?.run();
        break;
      case 'undo':
        editor.trigger('mobile-keyboard-bar', 'undo', null);
        break;
      case 'redo':
        editor.trigger('mobile-keyboard-bar', 'redo', null);
        break;
      default:
        break;
    }
  }, []);

  // ── command palette ────────────────────────────────────────────────────────
  const commands = useMemo<CommandPaletteCommand[]>(
    () => [
      {
        id: 'view.explorer',
        label: 'View: Show Explorer',
        category: 'View',
        shortcut: '⌘1',
        action: () => {
          setActivityTab('explorer');
          setSidebarOpen(true);
        },
      },
      {
        id: 'view.search',
        label: 'View: Show Search',
        category: 'View',
        shortcut: '⌘2',
        action: () => {
          setActivityTab('search');
          setSidebarOpen(true);
        },
      },
      {
        id: 'view.collaboration',
        label: 'View: Show Collaboration',
        category: 'View',
        shortcut: '⌘3',
        action: () => {
          setActivityTab('collaboration');
          setSidebarOpen(true);
        },
      },
      {
        id: 'view.settings',
        label: 'View: Show Settings',
        category: 'View',
        action: () => {
          setActivityTab('settings');
          setSidebarOpen(true);
        },
      },
      {
        id: 'file.new',
        label: 'File: New Untitled File',
        category: 'File',
        action: () => void handleCreateFile(null),
      },
      {
        id: 'panel.toggle',
        label: 'View: Toggle Panel',
        category: 'View',
        action: () => setPanelOpen((open) => !open),
      },
      {
        id: 'editor.format',
        label: 'Editor: Format Document',
        category: 'Editor',
        shortcut: '⇧⌥F',
        action: () => editorRef.current?.getAction('editor.action.formatDocument')?.run(),
      },
      {
        id: 'collab.reconnect',
        label: 'Collaboration: Reconnect Provider',
        category: 'Collaboration',
        action: () => collab.reconnect(),
      },
      {
        id: 'collab.export',
        label: 'Collaboration: Export Workspace Snapshot',
        category: 'Collaboration',
        action: () => handleExport(),
      },
      {
        id: 'settings.resetIdentity',
        label: 'Collaboration: Reset Peer Identity',
        category: 'Collaboration',
        action: () => {
          resetLocalIdentity();
          logOutput('identity reset — reloading to apply');
          window.setTimeout(() => window.location.reload(), 400);
        },
      },
    ],
    [collab.reconnect, handleCreateFile, handleExport, logOutput],
  );

  const paletteFiles = useMemo(
    () =>
      vfs.nodes
        .filter(isVirtualFile)
        .map((node) => ({ id: node.id, label: node.name, path: node.path, language: node.language })),
    [vfs.nodes],
  );

  const runCommand = useCallback(
    (command: CommandPaletteCommand) => {
      void command.action();
      logOutput(`ran command: ${command.label}`);
    },
    [logOutput],
  );

  // ── keyboard shortcuts ─────────────────────────────────────────────────────
  useKeyboardShortcuts(
    useMemo(
      () => [
        {
          id: 'workbench.action.quickOpen',
          key: 'p',
          mod: true,
          description: 'Go to file',
          display: '⌘P',
          handler: () => {
            setPaletteMode('files');
            setPaletteOpen(true);
          },
        },
        {
          id: 'workbench.action.commandPalette',
          key: 'p',
          mod: true,
          shift: true,
          description: 'Command palette',
          display: '⇧⌘P',
          handler: () => {
            setPaletteMode('commands');
            setPaletteOpen(true);
          },
        },
        {
          id: 'workbench.action.toggleSidebar',
          key: 'b',
          mod: true,
          description: 'Toggle sidebar',
          display: '⌘B',
          handler: () => setSidebarOpen((open) => !open),
        },
        {
          id: 'workbench.action.togglePanel',
          key: '`',
          mod: true,
          description: 'Toggle panel',
          display: '⌘`',
          handler: () => setPanelOpen((open) => !open),
        },
        {
          id: 'workbench.action.closeEditor',
          key: 'w',
          mod: true,
          description: 'Close active editor',
          display: '⌘W',
          handler: () => {
            if (activeFileId) void vfs.closeFile(activeFileId);
          },
        },
        {
          id: 'workbench.action.dismiss',
          key: 'Escape',
          description: 'Dismiss overlays',
          display: 'Esc',
          allowInEditor: true,
          handler: () => {
            setPaletteOpen(false);
            if (viewport.isMobile) setSidebarOpen(false);
          },
        },
      ],
      [activeFileId, vfs, viewport.isMobile],
    ),
    { enabled: !paletteOpen },
  );

  // ── sidebar content ────────────────────────────────────────────────────────
  const sidebarContent = (() => {
    switch (activityTab) {
      case 'search':
        return <GlobalSearchView onOpenMatch={handleOpenMatch} />;
      case 'collaboration':
        return (
          <CollaborationView
            roomId={roomId}
            onRoomIdChange={setRoomId}
            connection={collab.connection}
            peers={collab.peers}
            pendingPeerCount={0}
            signalingServers={signalingServers}
            onSignalingServersChange={setSignalingServersState}
            onApplySignaling={() => collab.setSignalingServers(signalingServers)}
            localClientId={collab.identity?.clientId ?? 0}
            isHost={collab.peers.length === 0}
            onReconnect={collab.reconnect}
            onExport={handleExport}
            onImport={handleImport}
            error={vfs.error}
          />
        );
      case 'settings':
        return (
          <SettingsView
            config={config}
            onConfigChange={(patch) => setConfig((current) => ({ ...current, ...patch }))}
            onResetConfig={() => setConfig(DEFAULT_MONACO_CONFIG)}
            theme={config.theme}
            onThemeChange={(theme) => setConfig((current) => ({ ...current, theme }))}
            identity={collab.identity}
            onRename={collab.renameSelf}
            onResetIdentity={() => {
              resetLocalIdentity();
              collab.renameSelf(`Peer${Math.floor(Math.random() * 900 + 100)}`);
            }}
            storageBytes={storageBytes}
            nodeCount={vfs.nodes.length}
            workspaceCount={vfs.workspace ? 1 : 0}
          />
        );
      case 'explorer':
      default:
        return (
          <FileExplorerView
            nodes={vfs.nodes}
            activeFileId={activeFileId}
            loading={vfs.loading}
            error={vfs.error}
            expandedIds={vfs.expandedIds}
            busy={vfs.busy}
            onToggleDirectory={(directory) => vfs.toggleDirectory(directory.id)}
            onOpenFile={(node) => void vfs.openFile(node.id)}
            onRename={(node, name) => void handleRename(node, name)}
            onDelete={(node) => void handleDelete(node)}
            onCreateFile={(parent) => void handleCreateFile(parent)}
            onCreateDirectory={(parent) => void handleCreateDirectory(parent)}
            onRetry={() => void vfs.refresh()}
          />
        );
    }
  })();

  // ── fatal runtime guard ────────────────────────────────────────────────────
  if (storageAvailable === false) {
    return (
      <main className="flex h-full w-full items-center justify-center bg-vscode-bg p-6 text-center">
        <div className="max-w-md">
          <h1 className="text-sm font-semibold text-vscode-active-fg">Local storage is unavailable</h1>
          <p className="mt-2 text-xs text-vscode-description-fg">
            This editor stores every file in IndexedDB so it can work fully offline. Your browser is
            blocking IndexedDB — private browsing modes often do. Enable site storage and reload.
          </p>
        </div>
      </main>
    );
  }

  return (
    <>
      <h1 className="sr-only">LAN Code Collaboration Editor</h1>
      <VSCodeShell
        activityTab={activityTab}
        onActivityTabChange={(tab) => {
          setActivityTab(tab);
          if (viewport.isMobile) setSidebarOpen(true);
        }}
        sidebarOpen={sidebarOpen}
        onSidebarToggle={() => setSidebarOpen((open) => !open)}
        sidebarContent={sidebarContent}
        sidebarWidth={layout.sidebarWidth}
        onSidebarResize={(width) => setLayout((current) => ({ ...current, sidebarWidth: width }))}
        tabs={tabs}
        activeFileId={activeFileId}
        activePath={activeFile?.path ?? ''}
        siblings={siblings}
        onSelectTab={(fileId) => void vfs.openFile(fileId)}
        onCloseTab={(fileId) => void vfs.closeFile(fileId)}
        onNavigatePath={() => setActivityTab('explorer')}
        editor={
          <MonacoWrapper
            doc={collab.doc}
            fileId={activeFileId}
            filePath={activeFile?.path ?? ''}
            language={activeFile?.language ?? 'plaintext'}
            value={activeContent}
            provider={collab.provider}
            config={config}
            onEditorReady={handleEditorReady}
            onDiagnosticsChange={handleDiagnosticsChange}
            onCursorChange={handleCursorChange}
            onContentChange={handleContentChange}
        onRemoteContentChange={handleRemoteContentChange}
          />
        }
        panelOpen={panelOpen}
        panelTab={panelTab}
        panelHeight={layout.panelHeight}
        onPanelTabChange={setPanelTab}
        onPanelToggle={() => setPanelOpen((open) => !open)}
        onPanelClose={() => setPanelOpen(false)}
        onPanelResize={(height) => setLayout((current) => ({ ...current, panelHeight: height }))}
        output={output}
        diagnostics={diagnostics}
        lanLogs={collab.logs}
        lanStats={collab.stats}
        onClearLanLogs={collab.clearLogs}
        onExportLanLogs={() => {
          const blob = new Blob([collab.logs.map((entry) => JSON.stringify(entry)).join('\n')], {
            type: 'text/plain',
          });
          const url = URL.createObjectURL(blob);
          const anchor = document.createElement('a');
          anchor.href = url;
          anchor.download = `${roomId}-lan.log`;
          anchor.click();
          URL.revokeObjectURL(url);
        }}
        onOpenDiagnostic={(diagnostic) => {
          if (diagnostic.fileId !== 'active' && diagnostic.fileId !== activeFileId) {
            void vfs.openFile(diagnostic.fileId);
          }
        }}
        connectionState={collab.connection.connectionState}
        transportMode={collab.connection.transportMode}
        peerCount={collab.peers.length}
        language={activeFile?.language ?? null}
        cursor={cursor}
        workspaceName={vfs.workspace?.name ?? 'Workspace'}
        roomId={roomId}
        problemsCount={diagnostics.length}
        isMobile={viewport.isMobile}
        isTablet={viewport.isTablet}
        viewportHeight={viewport.height}
        keyboardBarVisible={keyboardBarVisible}
        onKeyboardInsert={handleKeyboardInsert}
        onKeyboardCommand={handleKeyboardCommand}
        keyboardBarDisabled={!editorReady}
      />

      <CommandPaletteModal
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        files={paletteFiles}
        commands={commands}
        initialMode={paletteMode}
        onOpenFile={(fileId) => void vfs.openFile(fileId)}
        onRunCommand={runCommand}
      />

      <ModalOverlay
        testId="workspace-dialog"
        open={dialog !== null}
        onClose={closeDialog}
        size="sm"
        title={
          dialog?.kind === 'delete'
            ? 'Delete this item?'
            : dialog?.kind === 'create-directory'
              ? 'Create a folder'
              : 'Create a file'
        }
        description={
          dialog?.kind === 'delete'
            ? `${dialog.node.path} and everything inside it will be removed from this workspace. Peers keep their own copy until they reload.`
            : dialog?.kind === 'create-directory'
              ? 'Folders group files in the explorer tree.'
              : 'The file is created empty and opens in the editor.'
        }
        initialFocusRef={dialog?.kind === 'delete' ? undefined : dialogInputRef}
        footer={
          <div className="flex justify-end gap-2">
            <ActionButton testId="workspace-dialog-cancel" variant="secondary" onClick={closeDialog}>
              Cancel
            </ActionButton>
            <ActionButton
              testId="workspace-dialog-confirm"
              variant={dialog?.kind === 'delete' ? 'danger' : 'primary'}
              disabled={!dialogCanSubmit}
              onClick={submitDialog}
            >
              {dialog?.kind === 'delete' ? 'Delete' : 'Create'}
            </ActionButton>
          </div>
        }
      >
        {dialog?.kind === 'delete' ? (
          <p className="text-xs text-vscode-fg">
            This cannot be undone from the sidebar. Export the workspace first if you want a copy.
          </p>
        ) : (
          <TextInput
            testId="workspace-dialog-name"
            inputRef={dialogInputRef}
            label="Name"
            value={dialogName}
            onChange={setDialogName}
            onEnter={submitDialog}
            onEscape={closeDialog}
            tone={dialogName.trim().length > 0 && !dialogNameValidation.valid ? 'error' : 'default'}
            errorMessage={
              dialogName.trim().length > 0 && !dialogNameValidation.valid
                ? dialogNameValidation.reason
                : null
            }
          />
        )}
      </ModalOverlay>
    </>
  );
}
