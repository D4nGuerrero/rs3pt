/**
 * Dropbox OAuth 2 with PKCE, entirely in the browser (no backend, no client secret).
 *
 * - Sign-in is a full-page redirect to dropbox.com, so nothing can be popup-blocked.
 * - token_access_type=offline gives a long-lived refresh token, stored on this device,
 *   which is used to mint short-lived (~4h) access tokens silently.
 * - Nothing here runs a sign-in by itself; beginDropboxSignIn() is only called from a tap.
 */

const AUTH_STORAGE_KEY = 'rs3pt-dropbox-auth';
const PKCE_STORAGE_KEY = 'rs3pt-dropbox-pkce';
const PKCE_MAX_AGE_MS = 15 * 60 * 1000;
const PLACEHOLDER_APP_KEY = 'your_dropbox_app_key';

export const DROPBOX_AUTHORIZE_URL = 'https://www.dropbox.com/oauth2/authorize';
export const DROPBOX_TOKEN_URL = 'https://api.dropboxapi.com/oauth2/token';
export const DROPBOX_REVOKE_URL = 'https://api.dropboxapi.com/2/auth/token/revoke';

export interface StoredDropboxAuth {
  refreshToken: string;
  accessToken: string | null;
  /** Epoch ms when accessToken stops working. */
  expiresAt: number | null;
  accountId: string | null;
}

interface PendingPkce {
  verifier: string;
  state: string;
  createdAt: number;
}

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  account_id?: string;
  error?: string;
  error_description?: string;
}

/** Thrown when the refresh token no longer works (revoked, app removed, etc.). */
export class DropboxAuthExpiredError extends Error {
  constructor(message = 'Your Dropbox sign-in has ended. Sign in again to edit.') {
    super(message);
    this.name = 'DropboxAuthExpiredError';
  }
}

/** Thrown when Dropbox could not be reached at all. */
export class DropboxNetworkError extends Error {
  constructor(message = 'Could not reach Dropbox. You are offline (read-only).') {
    super(message);
    this.name = 'DropboxNetworkError';
  }
}

/** Indirection so tests can observe the redirect without navigating. */
export const browserNavigation = {
  assign(url: string) {
    window.location.assign(url);
  },
};

export function getDropboxAppKey(): string {
  return (import.meta.env.VITE_DROPBOX_APP_KEY ?? '').trim();
}

export function isDropboxConfigured(): boolean {
  const key = getDropboxAppKey();
  return Boolean(key) && key !== PLACEHOLDER_APP_KEY;
}

/** https://dannyg.dev/rs3pt/ in production, http://localhost:5173/rs3pt/ in dev. */
export function getRedirectUri(): string {
  return new URL(import.meta.env.BASE_URL || '/', window.location.origin).href;
}

export function readStoredAuth(): StoredDropboxAuth | null {
  try {
    const raw = window.localStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredDropboxAuth;
    return parsed?.refreshToken ? parsed : null;
  } catch {
    return null;
  }
}

function writeStoredAuth(auth: StoredDropboxAuth | null) {
  if (!auth) {
    window.localStorage.removeItem(AUTH_STORAGE_KEY);
    return;
  }
  window.localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(auth));
}

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomString(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return base64Url(bytes);
}

export async function createCodeChallenge(verifier: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

/** Starts sign-in with a full-page redirect. Only call this from a user tap. */
export async function beginDropboxSignIn(): Promise<void> {
  if (!isDropboxConfigured()) throw new Error('Missing VITE_DROPBOX_APP_KEY.');

  const verifier = randomString(48);
  const state = randomString(16);
  const pending: PendingPkce = { verifier, state, createdAt: Date.now() };
  // localStorage (not sessionStorage) so the callback still works if Android
  // returns from the Dropbox app into a fresh tab.
  window.localStorage.setItem(PKCE_STORAGE_KEY, JSON.stringify(pending));

  const params = new URLSearchParams({
    client_id: getDropboxAppKey(),
    response_type: 'code',
    code_challenge: await createCodeChallenge(verifier),
    code_challenge_method: 'S256',
    token_access_type: 'offline',
    redirect_uri: getRedirectUri(),
    state,
  });

  browserNavigation.assign(`${DROPBOX_AUTHORIZE_URL}?${params.toString()}`);
}

async function postToken(body: Record<string, string>): Promise<TokenResponse & { status: number }> {
  let response: Response;
  try {
    response = await fetch(DROPBOX_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body).toString(),
    });
  } catch {
    throw new DropboxNetworkError();
  }

  let payload: TokenResponse = {};
  try {
    payload = (await response.json()) as TokenResponse;
  } catch {
    // Non-JSON error body; status code is enough.
  }
  return { ...payload, status: response.status };
}

export type RedirectResult =
  | { kind: 'none' }
  | { kind: 'signed-in' }
  | { kind: 'error'; message: string };

function stripOAuthParamsFromUrl(url: URL) {
  ['code', 'state', 'error', 'error_description'].forEach((key) => url.searchParams.delete(key));
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
}

/**
 * Finishes sign-in when Dropbox redirects back with ?code=...&state=...
 * Safe to call on every page load: it does nothing when there is no code.
 */
export async function completeDropboxRedirect(): Promise<RedirectResult> {
  const url = new URL(window.location.href);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const error = url.searchParams.get('error');

  if (!code && !error) return { kind: 'none' };

  stripOAuthParamsFromUrl(url);
  const rawPending = window.localStorage.getItem(PKCE_STORAGE_KEY);
  window.localStorage.removeItem(PKCE_STORAGE_KEY);

  if (error) {
    const description = url.searchParams.get('error_description');
    return {
      kind: 'error',
      message: error === 'access_denied' ? 'Dropbox sign-in was cancelled.' : description || `Dropbox sign-in failed (${error}).`,
    };
  }

  let pending: PendingPkce | null;
  try {
    pending = rawPending ? (JSON.parse(rawPending) as PendingPkce) : null;
  } catch {
    pending = null;
  }

  if (!pending || !state || pending.state !== state || Date.now() - pending.createdAt > PKCE_MAX_AGE_MS) {
    return { kind: 'error', message: 'Dropbox sign-in could not be verified. Please try again.' };
  }

  const result = await postToken({
    code: code ?? '',
    grant_type: 'authorization_code',
    code_verifier: pending.verifier,
    client_id: getDropboxAppKey(),
    redirect_uri: getRedirectUri(),
  });

  if (result.status !== 200 || !result.access_token || !result.refresh_token) {
    return {
      kind: 'error',
      message: result.error_description || result.error || `Dropbox sign-in failed (${result.status}).`,
    };
  }

  writeStoredAuth({
    refreshToken: result.refresh_token,
    accessToken: result.access_token,
    expiresAt: result.expires_in ? Date.now() + result.expires_in * 1000 : null,
    accountId: result.account_id ?? null,
  });
  return { kind: 'signed-in' };
}

let refreshInFlight: Promise<string> | null = null;

async function refreshAccessToken(auth: StoredDropboxAuth): Promise<string> {
  const result = await postToken({
    grant_type: 'refresh_token',
    refresh_token: auth.refreshToken,
    client_id: getDropboxAppKey(),
  });

  if (result.status === 400 || result.status === 401) {
    // invalid_grant: refresh token revoked or app access removed.
    writeStoredAuth(null);
    throw new DropboxAuthExpiredError();
  }
  if (result.status !== 200 || !result.access_token) {
    throw new Error(result.error_description || `Dropbox token refresh failed (${result.status}).`);
  }

  writeStoredAuth({
    ...auth,
    accessToken: result.access_token,
    expiresAt: result.expires_in ? Date.now() + result.expires_in * 1000 : null,
  });
  return result.access_token;
}

/** Returns a working access token, refreshing it silently when needed. */
export async function getDropboxAccessToken(forceRefresh = false): Promise<string> {
  const auth = readStoredAuth();
  if (!auth) throw new DropboxAuthExpiredError('Sign in to Dropbox to edit.');

  const stillValid = auth.accessToken && (auth.expiresAt === null || auth.expiresAt > Date.now() + 60_000);
  if (!forceRefresh && stillValid && auth.accessToken) return auth.accessToken;

  if (!refreshInFlight) {
    refreshInFlight = refreshAccessToken(auth).finally(() => {
      refreshInFlight = null;
    });
  }
  return await refreshInFlight;
}

/** Revokes the token at Dropbox (best effort) and forgets it on this device. */
export async function signOutOfDropbox(): Promise<void> {
  const auth = readStoredAuth();
  writeStoredAuth(null);
  window.localStorage.removeItem(PKCE_STORAGE_KEY);
  if (!auth) return;

  try {
    let token = auth.accessToken;
    if (!token || (auth.expiresAt !== null && auth.expiresAt <= Date.now() + 10_000)) {
      // Revoking needs a live access token; mint one from the refresh token.
      const refreshed = await postToken({
        grant_type: 'refresh_token',
        refresh_token: auth.refreshToken,
        client_id: getDropboxAppKey(),
      });
      token = refreshed.access_token ?? null;
    }
    if (token) {
      // Revoking an access token also revokes the refresh token it belongs to.
      await fetch(DROPBOX_REVOKE_URL, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    }
  } catch {
    // Offline: the token is already gone from this device.
  }
}
