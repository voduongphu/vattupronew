import { createClient, type SupabaseClient, type Session } from '@supabase/supabase-js';
import {
  normalizeSupabaseConfig,
  mapSupabaseUser,
  buildOAuthRedirectUrl,
  isSameOriginOAuthMessage,
  isSupabaseRateLimitOrQuotaError,
  formatSupabaseDbError,
  hasOAuthCallbackParams,
  type CloudAuthUser,
  type NormalizedSupabaseConfig
} from '../utils/supabaseSyncHelpers';

const PENDING_REDIRECT_LOGIN_KEY = 'vtp_pending_google_redirect_login_v1';
const SUPABASE_STORAGE_KEY = 'vtp-supabase-auth-v1';

export const supabaseConfig: NormalizedSupabaseConfig = normalizeSupabaseConfig(
  (import.meta as any).env?.VITE_SUPABASE_URL,
  (import.meta as any).env?.VITE_SUPABASE_ANON_KEY
);

export const supabase: SupabaseClient | null = supabaseConfig.configured
  ? createClient(supabaseConfig.url, supabaseConfig.anonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
        flowType: 'pkce',
        storageKey: SUPABASE_STORAGE_KEY
      }
    })
  : null;

export function isSupabaseConfigured(): boolean {
  return Boolean(supabase && supabaseConfig.configured);
}

export function isLikelyMobileDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i.test(
    navigator.userAgent || ''
  );
}

export function isInIframe(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

let cachedCloudUser: CloudAuthUser | null = null;
let cachedSession: Session | null = null;
let authInitialized = false;
let authInitPromise: Promise<CloudAuthUser | null> | null = null;
const authListeners = new Set<(user: CloudAuthUser | null) => void>();

function notifyAuthListeners(user: CloudAuthUser | null): void {
  authListeners.forEach((cb) => {
    try {
      cb(user);
    } catch {
      // ignore subscriber errors
    }
  });
}

function updateCachedSession(session: Session | null): CloudAuthUser | null {
  cachedSession = session;
  cachedCloudUser = mapSupabaseUser(session?.user || null);
  return cachedCloudUser;
}

function cleanOAuthParamsFromUrl(): void {
  if (typeof window === 'undefined') return;
  try {
    if (!hasOAuthCallbackParams(window.location.search, window.location.hash)) {
      return;
    }
    const url = new URL(window.location.href);
    url.searchParams.delete('code');
    url.searchParams.delete('state');
    url.searchParams.delete('error');
    url.searchParams.delete('error_code');
    url.searchParams.delete('error_description');
    const cleanHash =
      url.hash && /access_token=|refresh_token=|error=/.test(url.hash) ? '' : url.hash;
    const cleanUrl = `${url.pathname}${url.search}${cleanHash}`;
    window.history.replaceState({}, document.title, cleanUrl || '/');
  } catch {
    // ignore history API restriction
  }
}

async function handleOAuthPopupCallbackIfNeeded(): Promise<void> {
  if (typeof window === 'undefined' || !supabase) return;
  const isPopup = Boolean(window.opener && window.opener !== window);
  const hasParams = hasOAuthCallbackParams(window.location.search, window.location.hash);
  if (!isPopup || !hasParams) return;

  try {
    const url = new URL(window.location.href);
    const errDesc = url.searchParams.get('error_description') || url.searchParams.get('error');
    if (errDesc) {
      window.opener.postMessage(
        { type: 'vtp:supabase-oauth-error', error: errDesc },
        window.location.origin
      );
      window.close();
      return;
    }

    const code = url.searchParams.get('code');
    if (code) {
      const { data, error } = await supabase.auth.exchangeCodeForSession(code);
      if (error) {
        window.opener.postMessage(
          { type: 'vtp:supabase-oauth-error', error: error.message },
          window.location.origin
        );
      } else {
        updateCachedSession(data.session || null);
        window.opener.postMessage(
          {
            type: 'vtp:supabase-oauth-complete',
            email: data.session?.user?.email || null
          },
          window.location.origin
        );
      }
      window.close();
      return;
    }

    const { data } = await supabase.auth.getSession();
    updateCachedSession(data.session || null);
    window.opener.postMessage(
      {
        type: 'vtp:supabase-oauth-complete',
        email: data.session?.user?.email || null
      },
      window.location.origin
    );
    window.close();
  } catch (err: any) {
    try {
      window.opener.postMessage(
        { type: 'vtp:supabase-oauth-error', error: err?.message || String(err) },
        window.location.origin
      );
      window.close();
    } catch {
      // ignore
    }
  }
}

export function initSupabaseAuthTracking(): Promise<CloudAuthUser | null> {
  if (authInitPromise) return authInitPromise;

  authInitPromise = (async () => {
    if (!supabase) {
      authInitialized = true;
      updateCachedSession(null);
      notifyAuthListeners(null);
      return null;
    }

    await handleOAuthPopupCallbackIfNeeded();

    supabase.auth.onAuthStateChange((_event, session) => {
      const mapped = updateCachedSession(session);
      authInitialized = true;
      notifyAuthListeners(mapped);
    });

    try {
      const { data } = await supabase.auth.getSession();
      const mapped = updateCachedSession(data.session || null);
      if (typeof window !== 'undefined' && hasOAuthCallbackParams(window.location.search, window.location.hash)) {
        cleanOAuthParamsFromUrl();
      }
      authInitialized = true;
      notifyAuthListeners(mapped);
      return mapped;
    } catch {
      authInitialized = true;
      updateCachedSession(null);
      notifyAuthListeners(null);
      return null;
    }
  })();

  return authInitPromise;
}

if (typeof window !== 'undefined') {
  void initSupabaseAuthTracking();
}

export function getCurrentSupabaseUser(): CloudAuthUser | null {
  return cachedCloudUser;
}

export function getCurrentSupabaseSession(): Session | null {
  return cachedSession;
}

export function isSupabaseAuthInitialized(): boolean {
  return authInitialized;
}

export function onSupabaseAuthStateChange(cb: (user: CloudAuthUser | null) => void): () => void {
  authListeners.add(cb);
  if (authInitialized) {
    try {
      cb(cachedCloudUser);
    } catch {
      // ignore
    }
  } else {
    void initSupabaseAuthTracking();
  }
  return () => {
    authListeners.delete(cb);
  };
}

export async function ensureValidSupabaseSession(timeoutMs = 8000): Promise<CloudAuthUser | null> {
  if (!supabase) return null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const res = await Promise.race([
      supabase.auth.getSession(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Hết thời gian xác thực phiên Supabase.')), timeoutMs);
      })
    ]);
    if (res.error) return null;
    const session = res.data.session;
    if (!session) {
      updateCachedSession(null);
      return null;
    }
    const expiresAtMs = (Number(session.expires_at) || 0) * 1000;
    if (expiresAtMs > 0 && expiresAtMs - Date.now() < 60_000) {
      const refreshed = await supabase.auth.refreshSession();
      if (!refreshed.error && refreshed.data.session) {
        return updateCachedSession(refreshed.data.session);
      }
    }
    return updateCachedSession(session);
  } catch {
    return cachedCloudUser;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function markPendingGoogleRedirectLogin(
  forceLogoutOtherDevice = false,
  mode: 'login' | 'cloud_connect' = 'login'
): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(
      PENDING_REDIRECT_LOGIN_KEY,
      JSON.stringify({ at: Date.now(), forceLogoutOtherDevice, mode })
    );
  } catch {
    // ignore
  }
}

export function peekPendingGoogleRedirectLogin(): {
  forceLogoutOtherDevice: boolean;
  mode: 'login' | 'cloud_connect';
} | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(PENDING_REDIRECT_LOGIN_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      at?: number;
      forceLogoutOtherDevice?: boolean;
      mode?: 'login' | 'cloud_connect';
    };
    if (!parsed?.at || Date.now() - parsed.at > 5 * 60 * 1000) {
      window.sessionStorage.removeItem(PENDING_REDIRECT_LOGIN_KEY);
      return null;
    }
    return {
      forceLogoutOtherDevice: Boolean(parsed.forceLogoutOtherDevice),
      mode: parsed.mode === 'cloud_connect' ? 'cloud_connect' : 'login'
    };
  } catch {
    try {
      window.sessionStorage.removeItem(PENDING_REDIRECT_LOGIN_KEY);
    } catch {
      // ignore
    }
    return null;
  }
}

export function clearPendingGoogleRedirectLogin(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(PENDING_REDIRECT_LOGIN_KEY);
  } catch {
    // ignore
  }
}

export function hasPendingGoogleRedirectFlag(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    Boolean(peekPendingGoogleRedirectLogin()) ||
    hasOAuthCallbackParams(window.location.search, window.location.hash)
  );
}

export async function consumeSupabaseRedirectResult(): Promise<CloudAuthUser | null> {
  if (typeof window === 'undefined' || !supabase) return null;

  const hasParams = hasOAuthCallbackParams(window.location.search, window.location.hash);
  if (hasParams) {
    try {
      const url = new URL(window.location.href);
      const code = url.searchParams.get('code');
      if (code) {
        const { data } = await supabase.auth.exchangeCodeForSession(code);
        cleanOAuthParamsFromUrl();
        if (data.session) {
          const mapped = updateCachedSession(data.session);
          notifyAuthListeners(mapped);
          return mapped;
        }
      }
    } catch {
      cleanOAuthParamsFromUrl();
    }
  }

  await initSupabaseAuthTracking();
  const { data } = await supabase.auth.getSession();
  const mapped = updateCachedSession(data.session || null);
  if (hasParams) {
    cleanOAuthParamsFromUrl();
  }
  return mapped;
}

export async function signInWithGoogleSupabase(options?: {
  forceSelectAccount?: boolean;
  forceLogoutOtherDevice?: boolean;
  mode?: 'login' | 'cloud_connect';
}): Promise<{ user?: CloudAuthUser; redirected?: boolean }> {
  if (!supabase || !supabaseConfig.configured) {
    const err = new Error(supabaseConfig.reason || 'SUPABASE_NOT_CONFIGURED');
    (err as any).code = 'SUPABASE_NOT_CONFIGURED';
    throw err;
  }
  if (typeof window === 'undefined') {
    throw new Error('Không thể mở đăng nhập Google ngoài môi trường trình duyệt.');
  }

  const redirectTo = buildOAuthRedirectUrl(window.location.origin, window.location.pathname || '/');
  const queryParams: Record<string, string> = {
    access_type: 'offline'
  };
  if (options?.forceSelectAccount !== false) {
    queryParams.prompt = 'select_account';
  }

  const preferPopup = isInIframe() || !isLikelyMobileDevice();

  if (preferPopup) {
    // Mở cửa sổ popup ngay trong call-stack sự kiện click để không bị trình duyệt chặn
    const width = 520;
    const height = 660;
    const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - width) / 2));
    const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - height) / 2));
    const popup = window.open(
      'about:blank',
      'vtp_supabase_google_oauth',
      `width=${width},height=${height},left=${left},top=${top},resizable=yes,scrollbars=yes`
    );

    const { data, error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo,
        skipBrowserRedirect: true,
        queryParams
      }
    });

    if (error || !data?.url) {
      try {
        popup?.close();
      } catch {
        // ignore
      }
      throw error || new Error('Không lấy được đường dẫn đăng nhập Google từ Supabase Auth.');
    }

    if (!popup || popup.closed) {
      if (!isInIframe()) {
        markPendingGoogleRedirectLogin(
          Boolean(options?.forceLogoutOtherDevice),
          options?.mode || 'login'
        );
        window.location.assign(data.url);
        return { redirected: true };
      }
      const blockedErr = new Error('Popup blocked');
      (blockedErr as any).code = 'popup-blocked';
      throw blockedErr;
    }

    popup.location.href = data.url;

    const user = await new Promise<CloudAuthUser>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        window.removeEventListener('message', onMessage);
        clearInterval(pollTimer);
        clearTimeout(timeoutTimer);
        authSub.data.subscription.unsubscribe();
      };

      const finishWithSession = async () => {
        if (settled) return;
        const { data: sessionData } = await supabase.auth.getSession();
        const mapped = updateCachedSession(sessionData.session || null);
        if (mapped && mapped.email) {
          settled = true;
          cleanup();
          notifyAuthListeners(mapped);
          resolve(mapped);
        }
      };

      const onMessage = (event: MessageEvent) => {
        if (!isSameOriginOAuthMessage(event.origin, window.location.origin, event.data)) {
          return;
        }
        if (event.data.type === 'vtp:supabase-oauth-error') {
          if (!settled) {
            settled = true;
            cleanup();
            reject(new Error(event.data.error || 'Đăng nhập Google qua Supabase Auth thất bại.'));
          }
          return;
        }
        if (event.data.type === 'vtp:supabase-oauth-complete') {
          void finishWithSession();
        }
      };

      const authSub = supabase.auth.onAuthStateChange((_ev, session) => {
        const mapped = updateCachedSession(session);
        if (mapped && mapped.email && !settled) {
          settled = true;
          cleanup();
          try {
            popup.close();
          } catch {
            // ignore
          }
          notifyAuthListeners(mapped);
          resolve(mapped);
        }
      });

      window.addEventListener('message', onMessage);

      const pollTimer = setInterval(() => {
        if (settled) return;
        if (popup.closed) {
          // Chờ thêm 500ms để đồng bộ localStorage từ popup trước khi báo người dùng đã đóng cửa sổ
          setTimeout(async () => {
            if (settled) return;
            await finishWithSession();
            if (!settled) {
              settled = true;
              cleanup();
              const closedErr = new Error('Popup closed by user');
              (closedErr as any).code = 'popup-closed-by-user';
              reject(closedErr);
            }
          }, 500);
        }
      }, 400);

      const timeoutTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanup();
          try {
            popup.close();
          } catch {
            // ignore
          }
          reject(new Error('Quá thời gian chờ đăng nhập Google qua Supabase Auth.'));
        }
      }, 180_000);
    });

    return { user };
  }

  // Luồng chuyển hướng chuẩn trên thiết bị di động (ngoài iframe)
  markPendingGoogleRedirectLogin(
    Boolean(options?.forceLogoutOtherDevice),
    options?.mode || 'login'
  );
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo,
      skipBrowserRedirect: true,
      queryParams
    }
  });
  if (error || !data?.url) {
    clearPendingGoogleRedirectLogin();
    throw error || new Error('Không thể khởi tạo đăng nhập Google qua Supabase Auth.');
  }
  window.location.assign(data.url);
  return { redirected: true };
}

export async function signOutAndPurgeSupabaseAuth(): Promise<void> {
  clearPendingGoogleRedirectLogin();
  try {
    if (supabase) {
      await supabase.auth.signOut({ scope: 'local' });
    }
  } catch {
    // ignore signOut error
  }
  updateCachedSession(null);
  notifyAuthListeners(null);

  if (typeof window === 'undefined') return;
  const storages: Storage[] = [];
  try {
    storages.push(window.localStorage);
  } catch {
    // ignore
  }
  try {
    storages.push(window.sessionStorage);
  } catch {
    // ignore
  }
  for (const store of storages) {
    try {
      const toRemove: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (k && (k.startsWith('sb-') || k.startsWith(SUPABASE_STORAGE_KEY))) {
          toRemove.push(k);
        }
      }
      for (const k of toRemove) {
        store.removeItem(k);
      }
    } catch {
      // ignore storage access errors
    }
  }
}

// ============================================================================
// Cloud Circuit Breaker & Rate-Limit / Quota Helpers
// ============================================================================
export const DEFAULT_CLOUD_QUOTA_MESSAGE =
  'Dự án Supabase đang tạm dừng (paused) hoặc vượt giới hạn tần suất yêu cầu. Hệ thống đang tạm sử dụng lưu trữ cục bộ; vui lòng kiểm tra Supabase Dashboard rồi thử đồng bộ lại.';

let quotaExceededListener: ((msg: string) => void) | null = null;
let cloudCircuitOpenUntilMs = 0;
let cloudQuotaExhausted = false;
let lastCloudQuotaMessage = DEFAULT_CLOUD_QUOTA_MESSAGE;

export function isQuotaExceededError(error: unknown): boolean {
  return isSupabaseRateLimitOrQuotaError(error);
}

export function getLastCloudQuotaMessage(): string {
  return lastCloudQuotaMessage || DEFAULT_CLOUD_QUOTA_MESSAGE;
}

export function isCloudCircuitOpen(): boolean {
  if (Date.now() >= cloudCircuitOpenUntilMs) {
    cloudQuotaExhausted = false;
    lastCloudQuotaMessage = DEFAULT_CLOUD_QUOTA_MESSAGE;
    return false;
  }
  return true;
}

export function isCloudQuotaExhausted(): boolean {
  return cloudQuotaExhausted && isCloudCircuitOpen();
}

export function markCloudTemporarilyUnavailable(durationMs = 120_000): void {
  cloudCircuitOpenUntilMs = Math.max(cloudCircuitOpenUntilMs, Date.now() + durationMs);
}

export function notifyCloudQuotaExceeded(durationMs = 300_000, error?: unknown): string {
  lastCloudQuotaMessage = error ? formatSupabaseDbError(error) : DEFAULT_CLOUD_QUOTA_MESSAGE;
  cloudQuotaExhausted = true;
  markCloudTemporarilyUnavailable(durationMs);
  quotaExceededListener?.(lastCloudQuotaMessage);
  return lastCloudQuotaMessage;
}

export function clearCloudQuotaExhaustedFlag(): void {
  cloudQuotaExhausted = false;
  cloudCircuitOpenUntilMs = 0;
  lastCloudQuotaMessage = DEFAULT_CLOUD_QUOTA_MESSAGE;
}

export function resetCloudCircuitForRetry(): void {
  cloudQuotaExhausted = false;
  cloudCircuitOpenUntilMs = 0;
  lastCloudQuotaMessage = DEFAULT_CLOUD_QUOTA_MESSAGE;
}

export function onCloudQuotaError(cb: (msg: string) => void): () => void {
  quotaExceededListener = cb;
  return () => {
    if (quotaExceededListener === cb) {
      quotaExceededListener = null;
    }
  };
}

export type { CloudAuthUser };
