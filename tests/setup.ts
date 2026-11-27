/**
 * Global test setup.
 *
 * `fake-indexeddb/auto` installs a spec-compliant `indexedDB` on the global
 * object so the Dexie document store can open real transactions inside jsdom.
 */
import 'fake-indexeddb/auto';
