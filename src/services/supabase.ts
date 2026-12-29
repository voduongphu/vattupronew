import { createClient, type SupabaseClient, type Session } from '@supabase/supabase-js';
import {
  normalizeSupabaseConfig,
  mapSupabaseUser,
  buildOAuthRedirectUrl,
  isSameOriginOAuthMessage,
  isSupabaseRateLimitOrQuotaError,
  formatSupabaseDbError,
  hasOAuthCallbackParams,
  parseOAuthCallbackParams,
  createFetchWithTimeout,
  getSupabaseRequestTimeoutMs,
  type CloudAuthUser,
  type NormalizedSupabaseConfig,
  type SupabaseOAuthPopupMessage
} from '../utils/supabaseSyncHelpers';

const PENDING_REDIRECT_LOGIN_KEY = 'vtp_pending_google_redirect_login_v1';
const SUPABASE_STORAGE_KEY = 'vtp-supabase-auth-v1';
const OAUTH_BROADCAST_CHANNEL = 'vtp-supabase-oauth-v1';

interface WindowRuntimeConfig {
  supabaseUrl?: string;
  supabaseAnonKey?: string;
}

function readInitialSupabaseConfig(): NormalizedSupabaseConfig {
  const runtimeCfg: WindowRuntimeConfig | undefined =
    typeof window !== 'undefined' ? (window as any).__VTP_RUNTIME_CONFIG__ : undefined;
  const metaEnv = ((import.meta as any).env || {}) as Record<string, string | undefined>;
  const rawUrl = runtimeCfg?.supabaseUrl || metaEnv.VITE_SUPABASE_URL || '';
  const rawAnonKey =
    runtimeCfg?.supabaseAnonKey ||
    metaEnv.VITE_SUPABASE_ANON_KEY ||
    metaEnv.VITE_SUPABASE_PUBLISHABLE_KEY ||
    '';
  return normalizeSupabaseConfig(rawUrl, rawAnonKey);
}

function buildSupabaseClient(cfg: NormalizedSupabaseConfig): SupabaseClient | null {
  if (!cfg.configured) return null;
  const globalOptions =
    typeof fetch === 'function'
      ? {
          fetch: createFetchWithTimeout(
            fetch,
            getSupabaseRequestTimeoutMs(isLikelyMobileDevice())
          )
        }
      : undefined;
  return createClient(cfg.url, cfg.anonKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      // Tự xử lý OAuth callback 1 lần duy nhất để tránh race-condition đổi PKCE code 2 lần
      // và hỗ trợ chuyển tiếp code từ popup về iframe (tránh lỗi Storage Partitioning trên Chrome).
      detectSessionInUrl: false,
      flowType: 'pkce',
      storageKey: SUPABASE_STORAGE_KEY
    },
    ...(globalOptions ? { global: globalOptions } : {})
  });
}

export let supabaseConfig: NormalizedSupabaseConfig = readInitialSupabaseConfig();

export let supabase: SupabaseClient | null = buildSupabaseClient(supabaseConfig);

let runtimeConfigFetchPromise: Promise<boolean> | null = null;
let authStateListenerBound = false;

export async function ensureSupabaseRuntimeConfigLoaded(): Promise<boolean> {
  if (supabase && supabaseConfig.configured) return true;
  if (typeof window === 'undefined' || typeof fetch === 'undefined') return false;
  if (runtimeConfigFetchPromise) return runtimeConfigFetchPromise;

  runtimeConfigFetchPromise = (async () => {
    try {
      const resp = await fetch('/api/public-config', {
        method: 'GET',
        cache: 'no-store',
        headers: { Accept: 'application/json' }
      });
      if (!resp.ok) return false;
      const data = (await resp.json()) as WindowRuntimeConfig | null;
      const nextCfg = normalizeSupabaseConfig(data?.supabaseUrl, data?.supabaseAnonKey);
      if (!nextCfg.configured) return false;
      supabaseConfig = nextCfg;
      supabase = buildSupabaseClient(nextCfg);
      if (supabase && !authStateListenerBound) {
        authStateListenerBound = true;
        supabase.auth.onAuthStateChange((_event, session) => {
          const mapped = updateCachedSession(session);
          authInitialized = true;
          notifyAuthListeners(mapped);
        });
      }
      return Boolean(supabase);
    } catch {
      return false;
    } finally {
      if (!supabase) {
        runtimeConfigFetchPromise = null;
      }
    }
  })();

  return runtimeConfigFetchPromise;
}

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

let urlCallbackExchangePromise: Promise<CloudAuthUser | null> | null = null;
let lastRedirectAuthError: string | null = null;

export function consumeLastRedirectAuthError(): string | null {
  const err = lastRedirectAuthError;
  lastRedirectAuthError = null;
  return err;
}

function isOAuthPopupWindow(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return (
      Boolean(window.opener && window.opener !== window) ||
      window.name === 'vtp_supabase_google_oauth'
    );
  } catch {
    return false;
  }
}

async function handleOAuthPopupCallbackIfNeeded(): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  const parsed = parseOAuthCallbackParams(window.location.search, window.location.hash);
  if (!parsed.hasCallback || !isOAuthPopupWindow()) return false;

  const payload: SupabaseOAuthPopupMessage = {
    type: 'vtp:supabase-oauth-callback',
    code: parsed.code,
    accessToken: parsed.accessToken,
    refreshToken: parsed.refreshToken,
    error: parsed.error
  };

  let delivered = false;
  try {
    if (window.opener && window.opener !== window) {
      window.opener.postMessage(payload, window.location.origin);
      delivered = true;
    }
  } catch {
    // ignore postMessage error
  }

  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const bc = new BroadcastChannel(OAUTH_BROADCAST_CHANNEL);
      bc.postMessage(payload);
      bc.close();
      delivered = true;
    }
  } catch {
    // ignore BroadcastChannel error
  }

  cleanOAuthParamsFromUrl();

  if (delivered) {
    try {
      window.close();
    } catch {
      // ignore
    }
    return true;
  }

  return false;
}

async function exchangeCurrentUrlOAuthCallbackOnce(): Promise<CloudAuthUser | null> {
  if (typeof window === 'undefined' || !supabase) return null;
  if (urlCallbackExchangePromise) return urlCallbackExchangePromise;

  const parsed = parseOAuthCallbackParams(window.location.search, window.location.hash);
  if (!parsed.hasCallback) return null;

  urlCallbackExchangePromise = (async () => {
    try {
      if (parsed.error) {
        lastRedirectAuthError = parsed.error;
        cleanOAuthParamsFromUrl();
        return null;
      }
      if (parsed.code) {
        const { data, error } = await supabase.auth.exchangeCodeForSession(parsed.code);
        cleanOAuthParamsFromUrl();
        if (error) {
          lastRedirectAuthError = error.message;
          return null;
        }
        const mapped = updateCachedSession(data.session || null);
        notifyAuthListeners(mapped);
        return mapped;
      }
      if (parsed.accessToken && parsed.refreshToken) {
        const { data, error } = await supabase.auth.setSession({
          access_token: parsed.accessToken,
          refresh_token: parsed.refreshToken
        });
        cleanOAuthParamsFromUrl();
        if (error) {
          lastRedirectAuthError = error.message;
          return null;
        }
        const mapped = updateCachedSession(data.session || null);
        notifyAuthListeners(mapped);
        return mapped;
      }
      cleanOAuthParamsFromUrl();
      return null;
    } catch (err: any) {
      lastRedirectAuthError = err?.message || String(err);
      cleanOAuthParamsFromUrl();
      return null;
    }
  })();

  return urlCallbackExchangePromise;
}

export function initSupabaseAuthTracking(): Promise<CloudAuthUser | null> {
  if (authInitPromise) return authInitPromise;

  authInitPromise = (async () => {
    if (!supabase) {
      await ensureSupabaseRuntimeConfigLoaded();
    }
    if (!supabase) {
      authInitialized = true;
      updateCachedSession(null);
      notifyAuthListeners(null);
      return null;
    }

    const handledInPopup = await handleOAuthPopupCallbackIfNeeded();
    if (handledInPopup) {
      authInitialized = true;
      return cachedCloudUser;
    }

    if (!authStateListenerBound) {
      authStateListenerBound = true;
      supabase.auth.onAuthStateChange((_event, session) => {
        const mapped = updateCachedSession(session);
        authInitialized = true;
        notifyAuthListeners(mapped);
      });
    }

    try {
      const exchanged = await exchangeCurrentUrlOAuthCallbackOnce();
      if (exchanged) {
        authInitialized = true;
        return exchanged;
      }
      let sessionTimer: ReturnType<typeof setTimeout> | null = null;
      const { data } = await Promise.race([
        supabase.auth.getSession(),
        new Promise<never>((_, reject) => {
          sessionTimer = setTimeout(
            () => reject(new Error('Hết thời gian khởi tạo phiên Supabase.')),
            isLikelyMobileDevice() ? 10_000 : 8_000
          );
        })
      ]).finally(() => {
        if (sessionTimer) clearTimeout(sessionTimer);
      });
      const mapped = updateCachedSession(data.session || null);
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
  const client = supabase;
  try {
    const authTask = async (): Promise<CloudAuthUser | null> => {
      const res = await client.auth.getSession();
      if (res.error) return null;
      const session = res.data.session;
      if (!session) {
        updateCachedSession(null);
        return null;
      }
      const expiresAtMs = (Number(session.expires_at) || 0) * 1000;
      if (expiresAtMs > 0 && expiresAtMs - Date.now() < 60_000) {
        const refreshed = await client.auth.refreshSession();
        if (!refreshed.error && refreshed.data.session) {
          return updateCachedSession(refreshed.data.session);
        }
      }
      return updateCachedSession(session);
    };

    return await Promise.race([
      authTask(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Hết thời gian xác thực phiên Supabase.')), timeoutMs);
      })
    ]);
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

  await initSupabaseAuthTracking();
  const exchanged = await exchangeCurrentUrlOAuthCallbackOnce();
  if (exchanged) {
    return exchanged;
  }

  const { data } = await supabase.auth.getSession();
  const mapped = updateCachedSession(data.session || null);
  return mapped;
}

export async function signInWithGoogleSupabase(options?: {
  forceSelectAccount?: boolean;
  forceLogoutOtherDevice?: boolean;
  mode?: 'login' | 'cloud_connect';
}): Promise<{ user?: CloudAuthUser; redirected?: boolean }> {
  if (!supabase || !supabaseConfig.configured) {
    await ensureSupabaseRuntimeConfigLoaded();
  }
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

  // Chỉ dùng Popup khi ứng dụng chạy bên trong iframe (vì Google chặn tải trong iframe).
  // Khi mở trực tiếp trên tab trình duyệt (máy tính/điện thoại), dùng chuyển hướng chuẩn PKCE để tránh hoàn toàn lỗi chặn popup & COOP.
  const preferPopup = isInIframe();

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

    const client = supabase;
    const { data, error } = await client.auth.signInWithOAuth({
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
      const blockedErr = new Error('Popup blocked');
      (blockedErr as any).code = 'popup-blocked';
      throw blockedErr;
    }

    const popupOpenedAtMs = Date.now();
    popup.location.href = data.url;

    const user = await new Promise<CloudAuthUser>((resolve, reject) => {
      let settled = false;
      let handlingCallback = false;
      let bc: BroadcastChannel | null = null;

      const cleanup = () => {
        window.removeEventListener('message', onMessage);
        if (bc) {
          try {
            bc.close();
          } catch {
            // ignore
          }
          bc = null;
        }
        clearInterval(pollTimer);
        clearTimeout(timeoutTimer);
        authSub.data.subscription.unsubscribe();
      };

      const finishWithSession = async () => {
        if (settled) return;
        const { data: sessionData } = await client.auth.getSession();
        const mapped = updateCachedSession(sessionData.session || null);
        if (mapped && mapped.email) {
          settled = true;
          cleanup();
          notifyAuthListeners(mapped);
          resolve(mapped);
        }
      };

      const processCallbackPayload = async (msg: SupabaseOAuthPopupMessage) => {
        if (settled || handlingCallback) return;
        if (msg.type === 'vtp:supabase-oauth-error') {
          settled = true;
          cleanup();
          reject(new Error(msg.error || 'Đăng nhập Google qua Supabase Auth thất bại.'));
          return;
        }
        if (msg.type === 'vtp:supabase-oauth-complete') {
          await finishWithSession();
          return;
        }
        if (msg.type === 'vtp:supabase-oauth-callback') {
          handlingCallback = true;
          try {
            if (msg.error) {
              settled = true;
              cleanup();
              reject(new Error(msg.error));
              return;
            }
            if (msg.code) {
              const { data: exData, error: exErr } = await client.auth.exchangeCodeForSession(
                msg.code
              );
              if (exErr) {
                settled = true;
                cleanup();
                reject(exErr);
                return;
              }
              const mapped = updateCachedSession(exData.session || null);
              if (mapped && mapped.email) {
                settled = true;
                cleanup();
                notifyAuthListeners(mapped);
                resolve(mapped);
                return;
              }
            } else if (msg.accessToken && msg.refreshToken) {
              const { data: setData, error: setErr } = await client.auth.setSession({
                access_token: msg.accessToken,
                refresh_token: msg.refreshToken
              });
              if (setErr) {
                settled = true;
                cleanup();
                reject(setErr);
                return;
              }
              const mapped = updateCachedSession(setData.session || null);
              if (mapped && mapped.email) {
                settled = true;
                cleanup();
                notifyAuthListeners(mapped);
                resolve(mapped);
                return;
              }
            }
            await finishWithSession();
            if (!settled) {
              settled = true;
              cleanup();
              reject(new Error('Không nhận được phiên đăng nhập hợp lệ sau khi xác thực Google.'));
            }
          } catch (err) {
            if (!settled) {
              settled = true;
              cleanup();
              reject(err);
            }
          } finally {
            handlingCallback = false;
          }
        }
      };

      const onMessage = (event: MessageEvent) => {
        if (!isSameOriginOAuthMessage(event.origin, window.location.origin, event.data)) {
          return;
        }
        void processCallbackPayload(event.data);
      };

      try {
        if (typeof BroadcastChannel !== 'undefined') {
          bc = new BroadcastChannel(OAUTH_BROADCAST_CHANNEL);
          bc.onmessage = (ev: MessageEvent) => {
            if (
              ev.data &&
              typeof ev.data === 'object' &&
              (ev.data.type === 'vtp:supabase-oauth-callback' ||
                ev.data.type === 'vtp:supabase-oauth-complete' ||
                ev.data.type === 'vtp:supabase-oauth-error')
            ) {
              void processCallbackPayload(ev.data as SupabaseOAuthPopupMessage);
            }
          };
        }
      } catch {
        // ignore BroadcastChannel setup error
      }

      const authSub = client.auth.onAuthStateChange((_ev, session) => {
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
        if (settled || handlingCallback) return;
        if (popup.closed) {
          // Chờ thêm 800ms để nhận postMessage/BroadcastChannel từ popup trước khi kết luận đã đóng
          setTimeout(async () => {
            if (settled || handlingCallback) return;
            await finishWithSession();
            if (!settled && !handlingCallback) {
              settled = true;
              cleanup();
              const elapsedMs = Date.now() - popupOpenedAtMs;
              if (elapsedMs < 3500) {
                const callbackUri = `${supabaseConfig.url}/auth/v1/callback`;
                const oauthErr = new Error(
                  `Cửa sổ đăng nhập Google bị gián đoạn (thường do Google báo "Error 400: redirect_uri_mismatch"). Vui lòng thêm đúng URI "${callbackUri}" vào mục Authorized redirect URIs của OAuth 2.0 Client ID trên Google Cloud Console, bấm Save rồi thử lại sau 1–2 phút.`
                );
                (oauthErr as any).code = 'oauth-popup-interrupted';
                reject(oauthErr);
              } else {
                const closedErr = new Error('Popup closed by user');
                (closedErr as any).code = 'popup-closed-by-user';
                reject(closedErr);
              }
            }
          }, 800);
        }
      }, 450);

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
