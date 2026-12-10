/**
 * Dropbox sync for Rares Ledger (ported from personal-vault's sync store).
 *
 * - Dropbox is the single source of truth. Signed out = read-only view of this device's cache.
 * - Sign-in is a full-page redirect (never a popup) and stays signed in via a refresh token.
 * - Pulls on open, when the tab regains focus/visibility, when coming back online, and before edits.
 * - Writes use the last-known rev (mode: update). On a conflict: pull, re-apply the edit, retry once.
 * - Edits are optimistic: shown at once, saved in the background, rolled back with a Retry toast on failure.
 */
import {
  beginDropboxSignIn,
  completeDropboxRedirect,
  DropboxAuthExpiredError,
  DropboxNetworkError,
  isDropboxConfigured,
  readStoredAuth,
  signOutOfDropbox,
} from './dropboxAuth';
import {
  DropboxConflictError,
  downloadLedger,
  getAccountName,
  getLedgerRev,
  LEDGER_FILE_PATH,
  uploadBackup,
  uploadLedger,
} from './dropboxClient';
import {
  applyOp,
  describeOp,
  documentsEqual,
  emptyDocument,
  isLedgerDocument,
  normalizeItems,
  opTargetName,
  type LedgerDocument,
  type LedgerOp,
} from './ledgerOps';

const SYNC_META_KEY = 'rs3pt-dropbox-sync';
const CACHE_KEY = 'rs3pt-ledger-cache';
const LOCAL_BACKUP_KEY = 'rs3pt-local-backup';
/** Where the original single-file app kept its data (only present if it ran on this origin). */
export const LEGACY_STORAGE_KEY = 'rares-portfolio';
const FOCUS_CHECK_MIN_INTERVAL_MS = 3_000;

export type SyncPhase = 'unconfigured' | 'signed-out' | 'syncing' | 'synced' | 'pulled' | 'offline' | 'error';

interface SyncMeta {
  rev: string | null;
  lastSyncedAt: string | null;
  accountId: string | null;
}

export interface Toast {
  id: number;
  tone: 'error' | 'success' | 'info';
  message: string;
  actionLabel?: string;
  action?: () => void;
}

export interface SyncState {
  isConfigured: boolean;
  isSignedIn: boolean;
  phase: SyncPhase;
  message: string;
  error: string | null;
  accountName: string | null;
  accountEmail: string | null;
  lastSyncedAt: string | null;
  /** Lower-cased item names with an edit still being written to Dropbox ('*import*' for imports). */
  pendingIds: Record<string, number>;
  toasts: Toast[];
}

function readSyncMeta(): SyncMeta {
  try {
    const raw = window.localStorage.getItem(SYNC_META_KEY);
    if (raw) return JSON.parse(raw) as SyncMeta;
  } catch {
    // fall through
  }
  return { rev: null, lastSyncedAt: null, accountId: null };
}

function writeSyncMeta(meta: SyncMeta) {
  window.localStorage.setItem(SYNC_META_KEY, JSON.stringify(meta));
}

function readCache(): LedgerDocument | null {
  try {
    const raw = window.localStorage.getItem(CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (isLedgerDocument(parsed)) return { ...emptyDocument(), items: normalizeItems(parsed.items) };
    }
    const legacy = window.localStorage.getItem(LEGACY_STORAGE_KEY);
    if (legacy) return { ...emptyDocument(), items: normalizeItems(JSON.parse(legacy)) };
  } catch {
    // fall through
  }
  return null;
}

function writeCache(document: LedgerDocument) {
  try {
    window.localStorage.setItem(CACHE_KEY, JSON.stringify(document));
  } catch {
    // Storage full or blocked: the in-memory copy still works.
  }
}

class UnresolvedConflictError extends Error {
  constructor() {
    super('Dropbox changed again while saving.');
    this.name = 'UnresolvedConflictError';
  }
}

function backupName() {
  return `local-before-dropbox-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
}

export interface SyncEngine {
  getState(): SyncState;
  /** The document to display: confirmed Dropbox state plus edits still being saved. */
  getDocument(): LedgerDocument;
  subscribe(listener: (state: SyncState) => void): () => void;
  onDocument(listener: (document: LedgerDocument) => void): () => void;
  start(): Promise<void>;
  signIn(): Promise<void>;
  signOut(): Promise<void>;
  checkForUpdates(reason?: 'open' | 'focus' | 'manual' | 'edit'): Promise<void>;
  /** Optimistic edit. Returns false (and changes nothing) when editing is blocked. */
  commit(op: LedgerOp): boolean;
  /** True when edits are allowed now; otherwise shows why (with a Sign in action when signed out). */
  ensureCanEdit(): boolean;
  canEdit(): boolean;
  pushToast(toast: Omit<Toast, 'id'>): number;
  dismissToast(id: number): void;
  whenIdle(): Promise<void>;
  destroy(): void;
}

export function createSyncEngine(): SyncEngine {
  const configured = isDropboxConfigured();
  let state: SyncState = {
    isConfigured: configured,
    isSignedIn: false,
    phase: configured ? 'signed-out' : 'unconfigured',
    message: 'Read-only. Sign in to Dropbox to edit.',
    error: null,
    accountName: null,
    accountEmail: null,
    lastSyncedAt: readSyncMeta().lastSyncedAt,
    pendingIds: {},
    toasts: [],
  };
  const stateListeners = new Set<(s: SyncState) => void>();
  const docListeners = new Set<(d: LedgerDocument) => void>();

  let confirmedDocument: LedgerDocument = readCache() ?? emptyDocument();
  let pendingOps: Array<{ op: LedgerOp }> = [];
  let rendered: LedgerDocument = confirmedDocument;
  let startPromise: Promise<void> | null = null;
  let detachListeners: (() => void) | null = null;
  let lastFocusCheck = 0;
  let toastCounter = 0;
  let queue: Promise<unknown> = Promise.resolve();

  function set(patch: Partial<SyncState>) {
    state = { ...state, ...patch };
    stateListeners.forEach((listener) => listener(state));
  }

  /** Runs sync work one at a time so a pull can never interleave with a save. */
  function exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  }

  function renderLocal() {
    rendered = pendingOps.reduce((doc, pending) => applyOp(doc, pending.op), confirmedDocument);
    writeCache(rendered);
    docListeners.forEach((listener) => listener(rendered));
  }

  function setConfirmed(document: LedgerDocument) {
    confirmedDocument = { ...emptyDocument(), items: normalizeItems(document.items) };
    renderLocal();
  }

  function markSynced(rev: string, phase: SyncPhase, message: string) {
    const auth = readStoredAuth();
    const lastSyncedAt = new Date().toISOString();
    writeSyncMeta({ rev, lastSyncedAt, accountId: auth?.accountId ?? null });
    set({ phase, message, error: null, lastSyncedAt });
  }

  function handleFailure(error: unknown, context: string) {
    if (error instanceof DropboxAuthExpiredError) {
      set({ isSignedIn: false, phase: 'signed-out', message: 'Read-only. Sign in to Dropbox to edit.', error: error.message });
      return;
    }
    if (error instanceof DropboxNetworkError) {
      set({ phase: 'offline', message: 'Offline: read-only until Dropbox is reachable.', error: null });
      return;
    }
    set({ phase: 'error', message: context, error: error instanceof Error ? error.message : String(error) });
  }

  /** First connection of this device (or a different account): migrate local data. */
  async function connectAndMigrate() {
    set({ phase: 'syncing', message: 'Connecting to Dropbox…', error: null });
    const local = confirmedDocument;
    const remote = await downloadLedger();

    if (!remote) {
      const { rev } = await uploadLedger(local, null);
      markSynced(rev, 'synced', `Created ${LEDGER_FILE_PATH.slice(1)} in Dropbox from this device's ledger.`);
      return;
    }

    if (documentsEqual(remote.document, local) || local.items.length === 0) {
      const same = documentsEqual(remote.document, local);
      setConfirmed(remote.document);
      markSynced(remote.rev, same ? 'synced' : 'pulled', 'Loaded your ledger from Dropbox.');
      return;
    }

    // Both exist and differ: never overwrite silently. Dropbox wins; the local copy is backed up.
    window.localStorage.setItem(LOCAL_BACKUP_KEY, JSON.stringify({ savedAt: new Date().toISOString(), document: local }));
    let backupPath = `this browser (${LOCAL_BACKUP_KEY})`;
    try {
      backupPath = await uploadBackup(local, backupName());
    } catch (error) {
      if (error instanceof DropboxAuthExpiredError) throw error;
      // The browser copy above is still kept.
    }
    setConfirmed(remote.document);
    markSynced(remote.rev, 'pulled', `Kept the Dropbox version. This device's old copy was saved to ${backupPath}.`);
    pushToast({ tone: 'info', message: `Loaded the Dropbox ledger. This device's previous copy was backed up to ${backupPath}.` });
  }

  async function pullIfChanged(reason: string) {
    const meta = readSyncMeta();
    const auth = readStoredAuth();
    if (!meta.rev || (auth?.accountId && meta.accountId && auth.accountId !== meta.accountId)) {
      await connectAndMigrate();
      return;
    }

    set({ phase: 'syncing', message: 'Checking Dropbox for changes…', error: null });

    if (reason === 'open') {
      // On open, always load the Dropbox copy: it also discards any optimistic edit
      // that was still unsaved when the app was last closed.
      const remote = await downloadLedger();
      if (remote) {
        setConfirmed(remote.document);
        if (remote.rev === meta.rev) markSynced(remote.rev, 'synced', 'Up to date with Dropbox.');
        else markSynced(remote.rev, 'pulled', 'Newer version pulled from Dropbox.');
        return;
      }
    }

    const remoteRev = await getLedgerRev();
    if (remoteRev === null) {
      // The file was deleted from Dropbox; restore it from the last synced copy.
      const { rev } = await uploadLedger(confirmedDocument, null);
      markSynced(rev, 'synced', 'The Dropbox file was missing, so it was recreated from this device.');
      return;
    }
    if (remoteRev === meta.rev) {
      markSynced(remoteRev, 'synced', 'Up to date with Dropbox.');
      return;
    }
    const remote = await downloadLedger();
    if (!remote) return;
    setConfirmed(remote.document);
    markSynced(remote.rev, 'pulled', 'Newer version pulled from Dropbox.');
  }

  function attachListeners() {
    if (detachListeners) return;
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastFocusCheck < FOCUS_CHECK_MIN_INTERVAL_MS) return;
      lastFocusCheck = now;
      void engine.checkForUpdates('focus');
    };
    const onOffline = () => {
      if (state.isSignedIn) set({ phase: 'offline', message: 'Offline: read-only until Dropbox is reachable.' });
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    window.addEventListener('online', onVisible);
    window.addEventListener('offline', onOffline);
    detachListeners = () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('online', onVisible);
      window.removeEventListener('offline', onOffline);
      detachListeners = null;
    };
  }

  function setPending(id: string, delta: number) {
    const pendingIds = { ...state.pendingIds };
    const next = (pendingIds[id] ?? 0) + delta;
    if (next > 0) pendingIds[id] = next;
    else delete pendingIds[id];
    set({ pendingIds });
  }

  async function writePendingOp(pending: { op: LedgerOp }) {
    const id = opTargetName(pending.op);
    const finish = () => {
      pendingOps = pendingOps.filter((item) => item !== pending);
      setPending(id, -1);
    };

    try {
      if (!state.isSignedIn) throw new DropboxAuthExpiredError();
      set({ phase: 'syncing', message: 'Saving to Dropbox…', error: null });
      const meta = readSyncMeta();
      let next = applyOp(confirmedDocument, pending.op);
      let rev: string;
      let pulledNewer = false;

      try {
        ({ rev } = await uploadLedger(next, meta.rev));
      } catch (error) {
        if (!(error instanceof DropboxConflictError)) throw error;
        // Someone else saved first: pull their version, re-apply this edit on top, retry once.
        const remote = await downloadLedger();
        if (remote) confirmedDocument = { ...emptyDocument(), items: normalizeItems(remote.document.items) };
        next = applyOp(confirmedDocument, pending.op);
        try {
          ({ rev } = await uploadLedger(next, remote?.rev ?? null));
        } catch (retryError) {
          if (retryError instanceof DropboxConflictError && remote) {
            markSynced(remote.rev, 'pulled', 'Newer version pulled from Dropbox.');
            throw new UnresolvedConflictError();
          }
          throw retryError;
        }
        pulledNewer = true;
      }

      finish();
      confirmedDocument = next;
      renderLocal();
      markSynced(
        rev,
        pulledNewer ? 'pulled' : 'synced',
        pulledNewer ? 'Newer version pulled from Dropbox and your edit was added on top.' : 'Saved to Dropbox.',
      );
    } catch (error) {
      // Roll back: drop this edit and re-render from the confirmed Dropbox state.
      finish();
      renderLocal();
      handleFailure(error, 'Could not save to Dropbox.');
      const what = describeOp(pending.op);
      const retry = () => void engine.commit(pending.op);
      if (error instanceof DropboxAuthExpiredError) {
        pushToast({ tone: 'error', message: `Couldn’t save ${what}: signed out of Dropbox. Changes were undone.`, actionLabel: 'Sign in', action: () => void engine.signIn() });
      } else if (error instanceof DropboxNetworkError) {
        set({ error: null });
        pushToast({ tone: 'error', message: `Couldn’t save ${what}: you’re offline. Changes were undone.`, actionLabel: 'Retry', action: retry });
      } else if (error instanceof UnresolvedConflictError) {
        set({ error: null });
        pushToast({ tone: 'error', message: `Dropbox changed while saving ${what}. Loaded the latest version.`, actionLabel: 'Retry', action: retry });
      } else {
        pushToast({ tone: 'error', message: `Couldn’t save ${what}. Changes were undone.`, actionLabel: 'Retry', action: retry });
      }
    }
  }

  function pushToast(toast: Omit<Toast, 'id'>) {
    toastCounter += 1;
    const id = toastCounter;
    set({ toasts: [...state.toasts.slice(-2), { ...toast, id }] });
    return id;
  }

  function canEdit() {
    if (!state.isConfigured || !state.isSignedIn) return false;
    return !(state.phase === 'offline' || (typeof navigator !== 'undefined' && navigator.onLine === false));
  }

  function explainBlocked() {
    if (!state.isConfigured) {
      pushToast({ tone: 'error', message: 'Dropbox sign-in isn’t set up in this build (the app key is missing).' });
    } else if (!state.isSignedIn) {
      pushToast({ tone: 'error', message: 'Sign in to Dropbox to add or edit.', actionLabel: 'Sign in', action: () => void engine.signIn() });
    } else {
      pushToast({ tone: 'info', message: 'You’re offline, so the ledger is read-only right now.' });
      void engine.checkForUpdates('edit');
    }
  }

  const engine: SyncEngine = {
    getState: () => state,
    getDocument: () => rendered,
    subscribe(listener) {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    onDocument(listener) {
      docListeners.add(listener);
      return () => docListeners.delete(listener);
    },
    pushToast,
    dismissToast: (id) => set({ toasts: state.toasts.filter((toast) => toast.id !== id) }),
    whenIdle: () => exclusive(async () => undefined),
    canEdit,

    start() {
      if (startPromise) return startPromise;
      startPromise = (async () => {
        if (!isDropboxConfigured()) {
          set({ isConfigured: false, phase: 'unconfigured', message: 'Dropbox sync is not set up in this build (missing VITE_DROPBOX_APP_KEY).' });
          return;
        }
        // Never starts a sign-in by itself: this only finishes one the user tapped.
        const redirect = await completeDropboxRedirect().catch((error: unknown) => ({
          kind: 'error' as const,
          message: error instanceof Error ? error.message : 'Dropbox sign-in failed.',
        }));
        if (redirect.kind === 'error') {
          set({ error: redirect.message });
          pushToast({ tone: 'error', message: redirect.message });
        }
        if (!readStoredAuth()) {
          set({ isSignedIn: false, phase: 'signed-out', message: 'Read-only. Sign in to Dropbox to edit.' });
          return;
        }
        set({ isSignedIn: true });
        attachListeners();
        await engine.checkForUpdates('open');
        void getAccountName()
          .then((account) => {
            if (account) set({ accountName: account.name, accountEmail: account.email });
          })
          .catch(() => undefined);
      })();
      return startPromise;
    },

    async signIn() {
      if (!isDropboxConfigured()) {
        const message = 'Dropbox sign-in isn’t set up in this build (the app key is missing).';
        set({ error: message, phase: 'unconfigured' });
        pushToast({ tone: 'error', message });
        return;
      }
      set({ phase: 'syncing', message: 'Opening Dropbox sign-in…', error: null });
      try {
        await beginDropboxSignIn();
      } catch (error) {
        handleFailure(error, 'Could not start Dropbox sign-in.');
        pushToast({ tone: 'error', message: 'Could not start Dropbox sign-in.' });
      }
    },

    async signOut() {
      await exclusive(async () => {
        await signOutOfDropbox();
        detachListeners?.();
        set({
          isSignedIn: false,
          phase: 'signed-out',
          message: 'Signed out. Viewing this device’s saved copy (read-only).',
          error: null,
          accountName: null,
          accountEmail: null,
        });
      });
    },

    async checkForUpdates(reason = 'manual') {
      if (!state.isSignedIn) return;
      await exclusive(async () => {
        if (!state.isSignedIn) return;
        try {
          await pullIfChanged(reason);
        } catch (error) {
          handleFailure(error, reason === 'open' ? 'Could not load the ledger from Dropbox.' : 'Could not check Dropbox for changes.');
        }
      });
    },

    ensureCanEdit() {
      if (!canEdit()) {
        explainBlocked();
        return false;
      }
      // Refresh in the background so the edit is based on the latest copy.
      void engine.checkForUpdates('edit');
      return true;
    },

    commit(op) {
      if (!canEdit()) {
        explainBlocked();
        return false;
      }
      const pending = { op };
      pendingOps = [...pendingOps, pending];
      setPending(opTargetName(op), 1);
      renderLocal();
      void exclusive(() => writePendingOp(pending));
      return true;
    },

    destroy() {
      detachListeners?.();
      stateListeners.clear();
      docListeners.clear();
    },
  };
  return engine;
}
