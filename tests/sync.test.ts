import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DATA_PATH, FakeDropbox } from './fakeDropbox';
import type { LedgerDocument, LedgerItem, Lot } from '../src/sync/ledgerOps';

let fake: FakeDropbox;
let engines: Array<{ destroy(): void }> = [];

function lot(id: string, qty = 1, priceAtAdd = 100, dateAdded = '2026-01-01T12:00:00.000Z'): Lot {
  return { id, qty, priceAtAdd, dateAdded };
}
function item(name: string, ...lots: Lot[]): LedgerItem {
  return { name, lots: lots.length ? lots : [lot(`${name}-1`)] };
}
function doc(...items: LedgerItem[]): LedgerDocument {
  return { app: 'rs3pt', version: 1, items };
}
const names = (d: { items: LedgerItem[] } | null | undefined) => (d?.items ?? []).map((i) => i.name);

async function load() {
  vi.resetModules();
  const sync = await import('../src/sync/syncEngine');
  const auth = await import('../src/sync/dropboxAuth');
  const engine = sync.createSyncEngine();
  engines.push(engine);
  return { engine, auth, sync };
}

function signedInDevice(accessToken = 'access-0', expiresAt = Date.now() + 3_600_000) {
  localStorage.setItem('rs3pt-dropbox-auth', JSON.stringify({ refreshToken: 'refresh-1', accessToken, expiresAt, accountId: 'dbid:danny' }));
  fake.validTokens.add(accessToken);
}
function syncedAt(rev: string) {
  localStorage.setItem('rs3pt-dropbox-sync', JSON.stringify({ rev, lastSyncedAt: null, accountId: 'dbid:danny' }));
}
function cached(d: LedgerDocument) {
  localStorage.setItem('rs3pt-ledger-cache', JSON.stringify(d));
}

beforeEach(() => {
  fake = new FakeDropbox();
  vi.stubGlobal('fetch', vi.fn(fake.fetch));
});
afterEach(() => {
  engines.forEach((e) => e.destroy());
  engines = [];
  // Every test: the app only ever touches its own file and backup folder, never the vault's.
  for (const path of fake.touchedPaths) expect(path === DATA_PATH || path.startsWith('/rs3pt-backups/')).toBe(true);
});

describe('page load', () => {
  it('never starts a sign-in or calls Dropbox when signed out', async () => {
    cached(doc(item('Blue partyhat')));
    const { engine, auth } = await load();
    const navigate = vi.spyOn(auth.browserNavigation, 'assign').mockImplementation(() => undefined);
    await engine.start();
    expect(navigate).not.toHaveBeenCalled();
    expect(fake.calls).toHaveLength(0);
    expect(engine.getState().phase).toBe('signed-out');
    expect(names(engine.getDocument())).toEqual(['Blue partyhat']); // read-only cached copy
  });

  it('uses its own storage keys, separate from personal-vault on the same origin', async () => {
    localStorage.setItem('myvault-dropbox-auth', JSON.stringify({ refreshToken: 'vault-token', accessToken: 'x', expiresAt: null, accountId: 'a' }));
    const { engine, auth } = await load();
    await engine.start();
    expect(auth.readStoredAuth()).toBeNull();
    expect(engine.getState().isSignedIn).toBe(false);
  });
});

describe('sign-in redirect (PKCE, offline access)', () => {
  it('redirects to Dropbox with PKCE, offline access and the /rs3pt/ redirect URI', async () => {
    const { engine, auth } = await load();
    const navigate = vi.spyOn(auth.browserNavigation, 'assign').mockImplementation(() => undefined);
    await engine.signIn();
    const url = new URL(navigate.mock.calls[0][0]);
    expect(url.origin + url.pathname).toBe('https://www.dropbox.com/oauth2/authorize');
    expect(url.searchParams.get('client_id')).toBe('test-app-key');
    expect(url.searchParams.get('token_access_type')).toBe('offline');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:5173/rs3pt/');
    expect(url.searchParams.has('client_secret')).toBe(false);
    const pending = JSON.parse(localStorage.getItem('rs3pt-dropbox-pkce') ?? '{}');
    expect(url.searchParams.get('state')).toBe(pending.state);
    expect(await auth.createCodeChallenge(pending.verifier)).toBe(url.searchParams.get('code_challenge'));
  });

  it('finishes sign-in on return and uploads the local ledger to an empty Dropbox', async () => {
    cached(doc(item('Christmas cracker')));
    let { engine, auth } = await load();
    const navigate = vi.spyOn(auth.browserNavigation, 'assign').mockImplementation(() => undefined);
    await engine.signIn();
    const state = new URL(navigate.mock.calls[0][0]).searchParams.get('state');

    window.history.replaceState(null, '', `/rs3pt/?code=good-code&state=${state}`);
    ({ engine, auth } = await load());
    await engine.start();

    const tokenBody = new URLSearchParams(fake.calls.find((c) => c.url.endsWith('/oauth2/token'))?.body);
    expect(tokenBody.get('grant_type')).toBe('authorization_code');
    expect(tokenBody.has('client_secret')).toBe(false);
    expect(auth.readStoredAuth()?.refreshToken).toBe('refresh-1');
    expect(window.location.search).toBe('');
    const upload = fake.calls.find((c) => c.url.endsWith('/files/upload'));
    expect(upload?.arg).toMatchObject({ path: '/rs3pt-data.json', mode: { '.tag': 'add' } });
    expect(names(fake.document)).toEqual(['Christmas cracker']);
    expect(engine.getState().phase).toBe('synced');
  });

  it('migrates data saved by the original single-file app (rares-portfolio)', async () => {
    localStorage.setItem('rares-portfolio', JSON.stringify([{ name: 'Santa hat', qty: 2, priceAtAdd: 500, dateAdded: '2025-05-01T00:00:00.000Z', priceNow: 600 }]));
    signedInDevice();
    const { engine } = await load();
    await engine.start();
    expect(fake.document?.items[0]).toMatchObject({ name: 'Santa hat', priceNow: 600 });
    expect(fake.document?.items[0].lots[0]).toMatchObject({ qty: 2, priceAtAdd: 500 });
  });

  it('rejects a callback whose state does not match', async () => {
    window.history.replaceState(null, '', '/rs3pt/?code=good-code&state=forged');
    const { engine, auth } = await load();
    await engine.start();
    expect(auth.readStoredAuth()).toBeNull();
    expect(engine.getState().error).toMatch(/could not be verified/);
    expect(fake.count('/oauth2/token')).toBe(0);
  });

  it('shows a visible error when Sign in is tapped without an app key', async () => {
    vi.stubEnv('VITE_DROPBOX_APP_KEY', '');
    const { engine, auth } = await load();
    const navigate = vi.spyOn(auth.browserNavigation, 'assign').mockImplementation(() => undefined);
    await engine.start();
    await engine.signIn();
    expect(navigate).not.toHaveBeenCalled();
    expect(engine.getState().phase).toBe('unconfigured');
    expect(engine.getState().toasts.at(-1)?.message).toMatch(/app key is missing/);
    vi.unstubAllEnvs();
  });
});

describe('migration on first connect', () => {
  it('keeps the Dropbox version and backs up a different local copy instead of overwriting', async () => {
    fake.setFile(doc(item('Already in Dropbox')));
    cached(doc(item('Only on this phone')));
    signedInDevice();
    const { engine } = await load();
    await engine.start();

    expect(names(engine.getDocument())).toEqual(['Already in Dropbox']);
    const backups = Object.keys(fake.backups);
    expect(backups).toHaveLength(1);
    expect(backups[0]).toMatch(/^\/rs3pt-backups\/local-before-dropbox-.*\.json$/);
    expect(names(JSON.parse(fake.backups[backups[0]]))).toEqual(['Only on this phone']);
    expect(names(JSON.parse(localStorage.getItem('rs3pt-local-backup') ?? '{}').document)).toEqual(['Only on this phone']);
    expect(names(fake.document)).toEqual(['Already in Dropbox']);
    expect(engine.getState().phase).toBe('pulled');
  });
});

describe('token refresh', () => {
  it('silently refreshes an expired access token', async () => {
    fake.setFile(doc());
    syncedAt('rev1');
    signedInDevice('access-old', Date.now() - 1000);
    fake.validTokens.delete('access-old');
    const { engine, auth } = await load();
    await engine.start();
    expect(new URLSearchParams(fake.calls[0].body).get('grant_type')).toBe('refresh_token');
    expect(auth.readStoredAuth()?.accessToken).toBe('access-1');
    expect(engine.getState().phase).toBe('synced');
  });

  it('drops to read-only when the refresh token was revoked', async () => {
    fake.setFile(doc());
    syncedAt('rev1');
    signedInDevice('access-old', Date.now() - 1000);
    fake.refreshTokens.clear();
    const { engine, auth } = await load();
    await engine.start();
    expect(auth.readStoredAuth()).toBeNull();
    expect(engine.getState().phase).toBe('signed-out');
  });
});

describe('version-based sync', () => {
  it('pulls a newer version on focus and when coming back online', async () => {
    fake.setFile(doc(item('Old')));
    syncedAt('rev1');
    signedInDevice();
    const { engine } = await load();
    await engine.start();
    expect(engine.getState().phase).toBe('synced');

    fake.setFile(doc(item('Edited on PC')));
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(engine.getState().phase).toBe('pulled'));
    expect(names(engine.getDocument())).toEqual(['Edited on PC']);
    expect(fake.count('/files/get_metadata')).toBe(1);

    fake.setFile(doc(item('Edited again')));
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000); // past the focus throttle
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(names(engine.getDocument())).toEqual(['Edited again']));
  });

  it('writes with mode update + last-known rev', async () => {
    fake.setFile(doc());
    syncedAt('rev1');
    signedInDevice();
    const { engine } = await load();
    await engine.start();
    expect(engine.commit({ type: 'addLot', name: 'Blue partyhat', lot: lot('l1') })).toBe(true);
    await engine.whenIdle();
    const upload = fake.calls.find((c) => c.url.endsWith('/files/upload'));
    expect(upload?.arg).toMatchObject({ path: '/rs3pt-data.json', mode: { '.tag': 'update', update: 'rev1' }, autorename: false, strict_conflict: true });
    expect(engine.getState().phase).toBe('synced');
  });

  it('on a conflict pulls, re-applies the edit on top, and retries once', async () => {
    fake.setFile(doc(item('Shared')));
    syncedAt('rev1');
    signedInDevice();
    const { engine } = await load();
    await engine.start();

    fake.injectConflicts.push(doc(item('Shared'), item('Added on PC')));
    engine.commit({ type: 'addLot', name: 'Added on phone', lot: lot('p1') });
    await engine.whenIdle();

    expect(fake.count('/files/upload')).toBe(2);
    expect(names(fake.document).sort()).toEqual(['Added on PC', 'Added on phone', 'Shared']);
    expect(names(engine.getDocument()).sort()).toEqual(['Added on PC', 'Added on phone', 'Shared']);
    expect(engine.getState().phase).toBe('pulled');
  });

  it('merges a buy into an item the other device also bought, without duplicating', async () => {
    fake.setFile(doc(item('Pumpkin', lot('a'))));
    syncedAt('rev1');
    signedInDevice();
    const { engine } = await load();
    await engine.start();
    fake.injectConflicts.push(doc(item('Pumpkin', lot('a'), lot('pc', 3, 900))));
    engine.commit({ type: 'addLot', name: 'pumpkin', lot: lot('phone', 2, 950) });
    await engine.whenIdle();
    expect(fake.document?.items).toHaveLength(1);
    expect(fake.document?.items[0].lots.map((l) => l.id)).toEqual(['a', 'pc', 'phone']);
  });

  it('rolls back and offers Retry when the conflict cannot be resolved, keeping the other device’s data', async () => {
    fake.setFile(doc());
    syncedAt('rev1');
    signedInDevice();
    const { engine } = await load();
    await engine.start();

    fake.injectConflicts.push(doc(item('PC 1')), doc(item('PC 1'), item('PC 2')));
    engine.commit({ type: 'addLot', name: 'Phone', lot: lot('p') });
    await engine.whenIdle();

    expect(names(fake.document)).toEqual(['PC 1', 'PC 2']);
    expect(names(engine.getDocument())).toEqual(['PC 1']);
    const toast = engine.getState().toasts.at(-1);
    expect(toast?.tone).toBe('error');
    expect(toast?.actionLabel).toBe('Retry');

    toast?.action?.();
    await engine.whenIdle();
    expect(names(fake.document).sort()).toEqual(['PC 1', 'PC 2', 'Phone']);
  });
});

describe('optimistic updates', () => {
  it('shows the edit immediately with a pending marker, then confirms it', async () => {
    fake.setFile(doc(item('Keep')));
    syncedAt('rev1');
    signedInDevice();
    const { engine } = await load();
    await engine.start();

    engine.commit({ type: 'addLot', name: 'Instant', lot: lot('i') });
    expect(names(engine.getDocument())).toEqual(['Keep', 'Instant']);
    expect(engine.getState().pendingIds).toEqual({ instant: 1 });

    await engine.whenIdle();
    expect(engine.getState().pendingIds).toEqual({});
    expect(names(fake.document)).toEqual(['Keep', 'Instant']);
  });

  it('removes an item immediately and restores it if the save fails', async () => {
    fake.setFile(doc(item('Survivor'), item('Doomed')));
    syncedAt('rev1');
    signedInDevice();
    const { engine } = await load();
    await engine.start();

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/files/upload')) throw new TypeError('Failed to fetch');
      return fake.fetch(input, init);
    }));
    engine.commit({ type: 'removeItem', name: 'Doomed' });
    expect(names(engine.getDocument())).toEqual(['Survivor']);

    await engine.whenIdle();
    expect(names(engine.getDocument())).toEqual(['Survivor', 'Doomed']);
    expect(engine.getState().phase).toBe('offline');
    expect(engine.getState().toasts.at(-1)?.actionLabel).toBe('Retry');
    expect(JSON.parse(localStorage.getItem('rs3pt-ledger-cache') ?? '{}').items).toHaveLength(2);
  });

  it('rolls back an edit when Dropbox answers 500', async () => {
    fake.setFile(doc(item('Hat', lot('a', 1, 100))));
    syncedAt('rev1');
    signedInDevice();
    const { engine } = await load();
    await engine.start();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/files/upload')) return new Response('{"error_summary":"internal"}', { status: 500 });
      return fake.fetch(input, init);
    }));
    engine.commit({ type: 'setLots', name: 'Hat', lots: [lot('a', 5, 100)] });
    expect(engine.getDocument().items[0].lots[0].qty).toBe(5);
    await engine.whenIdle();
    expect(engine.getDocument().items[0].lots[0].qty).toBe(1);
    expect(engine.getState().toasts.at(-1)?.message).toMatch(/Changes were undone/);
  });

  it('blocks edits while signed out: nothing changes and a Sign in toast appears', async () => {
    cached(doc(item('Cached')));
    const { engine, auth } = await load();
    const navigate = vi.spyOn(auth.browserNavigation, 'assign').mockImplementation(() => undefined);
    await engine.start();
    expect(engine.commit({ type: 'removeItem', name: 'Cached' })).toBe(false);
    expect(names(engine.getDocument())).toEqual(['Cached']);
    expect(fake.count('/files/upload')).toBe(0);
    const toast = engine.getState().toasts.at(-1);
    expect(toast?.actionLabel).toBe('Sign in');
    expect(navigate).not.toHaveBeenCalled(); // no surprise redirect; only the toast button signs in
  });

  it('blocks edits while offline', async () => {
    fake.setFile(doc());
    syncedAt('rev1');
    signedInDevice();
    const { engine } = await load();
    await engine.start();
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }));
    await engine.checkForUpdates('manual');
    expect(engine.getState().phase).toBe('offline');
    expect(engine.commit({ type: 'addLot', name: 'X', lot: lot('x') })).toBe(false);
    expect(engine.getDocument().items).toHaveLength(0);
    expect(engine.getState().toasts.at(-1)?.message).toMatch(/offline/i);
  });

  it('drops an unsaved optimistic edit left over from a closed tab on the next open', async () => {
    fake.setFile(doc(item('In Dropbox')));
    syncedAt('rev1');
    signedInDevice();
    cached(doc(item('In Dropbox'), item('Never saved')));
    const { engine } = await load();
    await engine.start();
    expect(names(engine.getDocument())).toEqual(['In Dropbox']);
  });
});

describe('import', () => {
  it('imports the app’s Export JSON and is idempotent', async () => {
    fake.setFile(doc(item('Blue partyhat', lot('b', 1, 100, '2025-01-01T00:00:00.000Z'))));
    syncedAt('rev1');
    signedInDevice();
    const { engine } = await load();
    const { normalizeItems } = await import('../src/sync/ledgerOps');
    await engine.start();
    const exported = [
      { name: 'Blue partyhat', quantity: 1, lots: [{ quantity: 1, dateAdded: '2025-01-01T00:00:00.000Z', priceAtAdd: 100 }] },
      { name: 'Red partyhat', quantity: 2, priceNow: 700, lots: [{ quantity: 2, dateAdded: '2025-02-01T00:00:00.000Z', priceAtAdd: 650 }] },
    ];
    engine.commit({ type: 'importItems', items: normalizeItems(exported) });
    engine.commit({ type: 'importItems', items: normalizeItems(exported) });
    await engine.whenIdle();
    expect(names(fake.document)).toEqual(['Blue partyhat', 'Red partyhat']);
    expect(fake.document?.items[0].lots).toHaveLength(1);
    expect(fake.document?.items[1].lots[0]).toMatchObject({ qty: 2, priceAtAdd: 650 });
  });
});

describe('sign-out', () => {
  it('revokes the token and keeps the read-only cache', async () => {
    fake.setFile(doc(item('Kept')));
    syncedAt('rev1');
    signedInDevice();
    const { engine, auth } = await load();
    await engine.start();
    await engine.signOut();
    expect(fake.count('/2/auth/token/revoke')).toBe(1);
    expect(auth.readStoredAuth()).toBeNull();
    expect(engine.getState().phase).toBe('signed-out');
    expect(names(engine.getDocument())).toEqual(['Kept']);
  });
});
