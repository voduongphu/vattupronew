export interface NormalizedSupabaseConfig {
  url: string;
  anonKey: string;
  configured: boolean;
  reason?: string;
}

export interface CloudAuthUser {
  uid: string;
  email: string | null;
  displayName: string | null;
  emailVerified: boolean;
  avatarUrl?: string | null;
  provider?: string | null;
}

export interface RawSupabaseUserLike {
  id?: string | null;
  email?: string | null;
  email_confirmed_at?: string | null;
  confirmed_at?: string | null;
  app_metadata?: {
    provider?: string | null;
    providers?: string[] | null;
  } | null;
  user_metadata?: {
    full_name?: string | null;
    name?: string | null;
    email?: string | null;
    email_verified?: boolean | null;
    avatar_url?: string | null;
    picture?: string | null;
  } | null;
}

export interface SupabaseOAuthPopupMessage {
  type:
    | 'vtp:supabase-oauth-callback'
    | 'vtp:supabase-oauth-complete'
    | 'vtp:supabase-oauth-error';
  code?: string | null;
  accessToken?: string | null;
  refreshToken?: string | null;
  error?: string | null;
  email?: string | null;
}

export interface ParsedOAuthCallbackParams {
  hasCallback: boolean;
  code: string | null;
  accessToken: string | null;
  refreshToken: string | null;
  error: string | null;
}

const PLACEHOLDER_PATTERN = /your[_-]?project|your[_-]?supabase|my[_-]?supabase|replace[_-]?me|example\.supabase\.co/i;

export function normalizeSupabaseConfig(
  rawUrl?: string | null,
  rawAnonKey?: string | null
): NormalizedSupabaseConfig {
  let url = String(rawUrl || '').trim().replace(/\/+$/, '');
  const anonKey = String(rawAnonKey || '').trim();

  if (!url || !anonKey) {
    return {
      url: '',
      anonKey: '',
      configured: false,
      reason:
        'Chưa cấu hình biến môi trường VITE_SUPABASE_URL và VITE_SUPABASE_ANON_KEY cho Supabase Auth & Cloud Sync.'
    };
  }

  if (PLACEHOLDER_PATTERN.test(url) || PLACEHOLDER_PATTERN.test(anonKey)) {
    return {
      url: '',
      anonKey: '',
      configured: false,
      reason:
        'Biến môi trường VITE_SUPABASE_URL hoặc VITE_SUPABASE_ANON_KEY vẫn đang chứa giá trị mẫu. Vui lòng cập nhật thông tin dự án Supabase thật.'
    };
  }

  // Hỗ trợ tự động chuẩn hóa nếu người dùng chỉ nhập Project Ref (vd: "abcdefghijklmnopqrst") hoặc thiếu "https://"
  if (/^[a-z0-9]{12,32}$/i.test(url)) {
    url = `https://${url.toLowerCase()}.supabase.co`;
  } else if (/^[a-z0-9-]+\.supabase\.co$/i.test(url)) {
    url = `https://${url.toLowerCase()}`;
  }

  try {
    const parsed = new URL(url);
    const isHttps = parsed.protocol === 'https:';
    const isLocalHttp =
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
    if (!isHttps && !isLocalHttp) {
      return {
        url: '',
        anonKey: '',
        configured: false,
        reason: 'VITE_SUPABASE_URL phải bắt đầu bằng https:// (hoặc http://localhost khi chạy nội bộ).'
      };
    }
  } catch {
    return {
      url: '',
      anonKey: '',
      configured: false,
      reason: 'VITE_SUPABASE_URL không đúng định dạng URL hợp lệ.'
    };
  }

  return {
    url,
    anonKey,
    configured: true
  };
}

export function mapSupabaseUser(raw: RawSupabaseUserLike | null | undefined): CloudAuthUser | null {
  if (!raw || !raw.id) return null;
  const email = (raw.email || raw.user_metadata?.email || '').trim() || null;
  const displayName =
    (raw.user_metadata?.full_name || raw.user_metadata?.name || '').trim() || null;
  const provider =
    raw.app_metadata?.provider ||
    (Array.isArray(raw.app_metadata?.providers) ? raw.app_metadata?.providers[0] : null) ||
    null;

  // Google OAuth users authenticated by Supabase Auth have verified emails
  const emailVerified = Boolean(
    email &&
      (raw.email_confirmed_at ||
        raw.confirmed_at ||
        raw.user_metadata?.email_verified === true ||
        provider === 'google')
  );

  return {
    uid: String(raw.id),
    email,
    displayName,
    emailVerified,
    avatarUrl: raw.user_metadata?.avatar_url || raw.user_metadata?.picture || null,
    provider
  };
}

export function buildOAuthRedirectUrl(origin: string, pathname = '/'): string {
  const cleanOrigin = String(origin || '').trim().replace(/\/+$/, '');
  const cleanPath = String(pathname || '/').trim() || '/';
  const normalizedPath = cleanPath.startsWith('/') ? cleanPath : `/${cleanPath}`;
  if (!cleanOrigin) return normalizedPath;
  return `${cleanOrigin}${normalizedPath}`;
}

export function isSameOriginOAuthMessage(
  eventOrigin: string,
  currentOrigin: string,
  payload: unknown
): payload is SupabaseOAuthPopupMessage {
  if (!eventOrigin || !currentOrigin || eventOrigin !== currentOrigin) {
    return false;
  }
  if (!payload || typeof payload !== 'object') {
    return false;
  }
  const msg = payload as Record<string, unknown>;
  return (
    msg.type === 'vtp:supabase-oauth-callback' ||
    msg.type === 'vtp:supabase-oauth-complete' ||
    msg.type === 'vtp:supabase-oauth-error'
  );
}

export function classifySupabaseAuthError(err: unknown, currentHost = 'tên miền hiện tại'): string {
  const code = String((err as any)?.code || (err as any)?.error_code || '').toLowerCase();
  const rawMessage = String(
    (err as any)?.error_description ||
      (err as any)?.message ||
      (typeof err === 'string' ? err : '')
  );
  const lower = `${code} ${rawMessage}`.toLowerCase();

  if (lower.includes('vite_supabase_url') || lower.includes('supabase_not_configured')) {
    return 'Chưa cấu hình kết nối Supabase (VITE_SUPABASE_URL và VITE_SUPABASE_ANON_KEY). Vui lòng thiết lập biến môi trường để sử dụng đăng nhập Google qua Supabase Auth.';
  }
  if (code === 'oauth-popup-interrupted') {
    return (
      rawMessage ||
      'Cửa sổ đăng nhập Google bị gián đoạn ngay sau khi mở. Vui lòng kiểm tra mục Authorized redirect URIs trên Google Cloud Console.'
    );
  }
  if (lower.includes('popup-closed-by-user') || lower.includes('popup_closed')) {
    return 'Bạn đã đóng cửa sổ chọn tài khoản Google trước khi hoàn tất đăng nhập.';
  }
  if (lower.includes('popup-blocked') || lower.includes('popup_blocked')) {
    return 'Trình duyệt đã chặn cửa sổ bật lên (Popup). Vui lòng cho phép Popup cho trang web này và thử đăng nhập lại.';
  }
  if (lower.includes('provider is not enabled') || lower.includes('unsupported provider')) {
    return 'Nhà cung cấp Google OAuth chưa được bật trong Supabase Authentication -> Providers -> Google.';
  }
  if (lower.includes('redirect_uri_mismatch')) {
    return 'Google OAuth báo lỗi "redirect_uri_mismatch". Vui lòng thêm Callback URL của Supabase (https://<project-ref>.supabase.co/auth/v1/callback) vào Authorized redirect URIs trên Google Cloud Console.';
  }
  if (lower.includes('redirect url') || lower.includes('redirect_to') || lower.includes('not allowed')) {
    return `Tên miền "${currentHost}" chưa được thêm vào Redirect URLs trong Supabase Authentication -> URL Configuration.`;
  }
  if (lower.includes('rate limit') || lower.includes('429') || lower.includes('too many requests')) {
    return 'Supabase Auth đang tạm giới hạn tần suất yêu cầu. Vui lòng thử lại sau ít phút.';
  }
  if (
    lower.includes('failed to fetch') ||
    lower.includes('network') ||
    lower.includes('load failed') ||
    lower.includes('timeout')
  ) {
    return 'Kết nối mạng bị gián đoạn khi xác thực với Google qua Supabase Auth. Vui lòng kiểm tra Internet và thử lại.';
  }
  return rawMessage
    ? `Không thể đăng nhập bằng Google qua Supabase Auth: ${rawMessage}`
    : 'Không thể đăng nhập bằng tài khoản Google qua Supabase Auth. Vui lòng kiểm tra kết nối mạng và thử lại.';
}

export function isSupabaseSchemaMissingError(err: unknown): boolean {
  const code = String((err as any)?.code || '').toUpperCase();
  const msg = String((err as any)?.message || err || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    code === 'PGRST202' ||
    msg.includes('could not find the table') ||
    msg.includes('relation "public.vtp_') ||
    msg.includes('schema cache')
  );
}

export function isSupabaseRateLimitOrQuotaError(err: unknown): boolean {
  const status = Number((err as any)?.status || (err as any)?.statusCode || 0);
  const code = String((err as any)?.code || '').toLowerCase();
  const msg = String((err as any)?.message || err || '').toLowerCase();
  return (
    status === 429 ||
    status === 402 ||
    code === 'over_request_rate_limit' ||
    msg.includes('quota exceeded') ||
    msg.includes('rate limit') ||
    msg.includes('too many requests') ||
    msg.includes('project is paused') ||
    msg.includes('database is paused')
  );
}

export function isSupabasePermissionError(err: unknown): boolean {
  const status = Number((err as any)?.status || (err as any)?.statusCode || 0);
  const code = String((err as any)?.code || '').toUpperCase();
  const msg = String((err as any)?.message || err || '').toLowerCase();
  return (
    status === 401 ||
    status === 403 ||
    code === '42501' ||
    code === 'PGRST301' ||
    msg.includes('row-level security') ||
    msg.includes('permission denied') ||
    msg.includes('jwt expired')
  );
}

export function formatSupabaseDbError(err: unknown): string {
  if (isSupabaseSchemaMissingError(err)) {
    return 'Chưa khởi tạo bảng dữ liệu trên Supabase. Vui lòng chạy file supabase/schema.sql trong Supabase SQL Editor rồi thử đồng bộ lại.';
  }
  if (isSupabaseRateLimitOrQuotaError(err)) {
    return 'Dự án Supabase đang tạm dừng (paused) hoặc vượt giới hạn tần suất yêu cầu. Vui lòng kiểm tra Supabase Dashboard rồi thử đồng bộ lại.';
  }
  if (isSupabasePermissionError(err)) {
    return 'Phiên Supabase Auth hết hạn hoặc bị chặn bởi chính sách bảo mật (RLS). Vui lòng đăng nhập lại bằng Google.';
  }
  const msg = String((err as any)?.message || (typeof err === 'string' ? err : '')).trim();
  return msg || 'Kết nối Supabase Cloud đang tạm gián đoạn. Vui lòng thử lại sau giây lát.';
}

export function hasOAuthCallbackParams(search: string, hash: string): boolean {
  const s = String(search || '');
  const h = String(hash || '');
  return (
    /[?&]code=/.test(s) ||
    /[?&]error=/.test(s) ||
    /[?&]error_description=/.test(s) ||
    /[#&]access_token=/.test(h) ||
    /[#&]refresh_token=/.test(h) ||
    /[#&]error=/.test(h) ||
    /[#&]error_description=/.test(h)
  );
}

export function parseOAuthCallbackParams(
  search: string,
  hash: string
): ParsedOAuthCallbackParams {
  const cleanSearch = String(search || '').replace(/^\?/, '');
  const cleanHash = String(hash || '').replace(/^#/, '');
  const searchParams = new URLSearchParams(cleanSearch);
  const hashParams = new URLSearchParams(cleanHash);

  const code = (searchParams.get('code') || '').trim() || null;
  const accessToken = (hashParams.get('access_token') || '').trim() || null;
  const refreshToken = (hashParams.get('refresh_token') || '').trim() || null;
  const rawError =
    searchParams.get('error_description') ||
    hashParams.get('error_description') ||
    searchParams.get('error') ||
    hashParams.get('error') ||
    '';
  const error = rawError.trim() || null;

  return {
    hasCallback: Boolean(code || (accessToken && refreshToken) || error),
    code,
    accessToken,
    refreshToken,
    error
  };
}

export interface PublicSupabaseRuntimeConfig {
  supabaseUrl: string;
  supabaseAnonKey: string;
}

function isSupabaseSecretOrServiceRoleKey(key: string): boolean {
  const clean = String(key || '').trim();
  if (!clean) return false;
  if (clean.toLowerCase().startsWith('sb_secret_')) return true;
  const parts = clean.split('.');
  if (parts.length === 3) {
    try {
      const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
      const decoded =
        typeof Buffer !== 'undefined'
          ? Buffer.from(padded, 'base64').toString('utf8')
          : typeof atob !== 'undefined'
            ? atob(padded)
            : '';
      if (decoded && /"role"\s*:\s*"service_role"/i.test(decoded)) {
        return true;
      }
    } catch {
      // ignore non-JWT keys
    }
  }
  return false;
}

export function extractPublicSupabaseRuntimeConfig(
  env: Record<string, string | undefined> | null | undefined
): PublicSupabaseRuntimeConfig {
  const source = env || {};
  const rawUrl =
    source.VITE_SUPABASE_URL ||
    source.NEXT_PUBLIC_SUPABASE_URL ||
    source.SUPABASE_URL ||
    '';
  const rawAnonKey =
    source.VITE_SUPABASE_ANON_KEY ||
    source.VITE_SUPABASE_PUBLISHABLE_KEY ||
    source.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    source.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    source.SUPABASE_ANON_KEY ||
    source.SUPABASE_PUBLISHABLE_KEY ||
    '';

  const normalized = normalizeSupabaseConfig(rawUrl, rawAnonKey);
  if (!normalized.configured || isSupabaseSecretOrServiceRoleKey(normalized.anonKey)) {
    return { supabaseUrl: '', supabaseAnonKey: '' };
  }
  return {
    supabaseUrl: normalized.url,
    supabaseAnonKey: normalized.anonKey
  };
}

export function injectRuntimeConfigIntoHtml(
  html: string,
  config: PublicSupabaseRuntimeConfig
): string {
  const safeJson = JSON.stringify({
    supabaseUrl: config.supabaseUrl || '',
    supabaseAnonKey: config.supabaseAnonKey || ''
  })
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

  const tag = `<script>window.__VTP_RUNTIME_CONFIG__=${safeJson};</script>`;
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `  ${tag}\n</head>`);
  }
  return `${tag}\n${html}`;
}

export function getSupabaseRequestTimeoutMs(isMobile: boolean): number {
  return isMobile ? 25_000 : 18_000;
}

export function createFetchWithTimeout(
  baseFetch: typeof fetch,
  timeoutMs: number
): typeof fetch {
  const safeTimeoutMs = Math.max(1000, Math.floor(Number(timeoutMs) || 20_000));
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const controller = new AbortController();
    const externalSignal = init?.signal;
    let timedOut = false;

    const onExternalAbort = () => {
      controller.abort((externalSignal as any)?.reason);
    };

    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort((externalSignal as any)?.reason);
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      const timeoutErr = new Error('Kết nối Supabase Cloud phản hồi quá chậm (timeout).');
      timeoutErr.name = 'TimeoutError';
      controller.abort(timeoutErr);
    }, safeTimeoutMs);

    try {
      return await baseFetch(input, {
        ...init,
        signal: controller.signal
      });
    } catch (err) {
      if (timedOut) {
        const timeoutErr = new Error('Kết nối Supabase Cloud phản hồi quá chậm (timeout).');
        timeoutErr.name = 'TimeoutError';
        throw timeoutErr;
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  };
}

export function isRetryableSupabaseError(err: unknown): boolean {
  if (
    isSupabaseSchemaMissingError(err) ||
    isSupabasePermissionError(err) ||
    isSupabaseRateLimitOrQuotaError(err)
  ) {
    return false;
  }
  const status = Number((err as any)?.status || (err as any)?.statusCode || 0);
  if (status >= 400 && status < 500 && status !== 408) {
    return false;
  }
  const code = String((err as any)?.code || '').toUpperCase();
  if (code.startsWith('22') || code.startsWith('23') || code === 'PGRST116') {
    return false;
  }
  return true;
}

export function buildReceiptDocIdBatches<T extends { docId: string; chunkCount?: number }>(
  entries: readonly T[],
  options?: { maxDocs?: number; maxTotalChunks?: number }
): T[][] {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const maxDocs = Math.max(1, Math.floor(Number(options?.maxDocs) || 20));
  const maxTotalChunks = Math.max(1, Math.floor(Number(options?.maxTotalChunks) || 200));

  const batches: T[][] = [];
  let current: T[] = [];
  let currentChunks = 0;

  for (const entry of entries) {
    if (!entry?.docId) continue;
    const entryChunks = Math.max(1, Math.floor(Number(entry.chunkCount) || 0));
    if (
      current.length > 0 &&
      (current.length >= maxDocs || currentChunks + entryChunks > maxTotalChunks)
    ) {
      batches.push(current);
      current = [];
      currentChunks = 0;
    }
    current.push(entry);
    currentChunks += entryChunks;
  }

  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

export function estimateCompactPayloadBytes(
  items: readonly unknown[] | null | undefined,
  bytesPerItemHint = 280
): number {
  if (!Array.isArray(items) || items.length === 0) return 0;
  const sampleCount = Math.min(2, items.length);
  let sampleBytes = 0;
  try {
    for (let i = 0; i < sampleCount; i++) {
      const s = JSON.stringify(items[i]);
      if (s) sampleBytes += s.length;
    }
  } catch {
    sampleBytes = sampleCount * bytesPerItemHint;
  }
  const avgItemBytes = sampleCount > 0 ? Math.max(32, Math.round(sampleBytes / sampleCount)) : bytesPerItemHint;
  return avgItemBytes * items.length;
}

export interface MetaDigestPartMap {
  u: string;
  w: string;
  t: string;
  o: string;
  in: string;
  out: string;
}

export interface PushedDomainsMap {
  users: boolean;
  warehouses: boolean;
  tombstones: boolean;
  osd: boolean;
  inbound: boolean;
  outbound: boolean;
  materials?: boolean;
}

function normalizeCodeToken(raw?: string | null): string {
  return String(raw || '').normalize('NFC').trim().replace(/\s+/g, ' ').toUpperCase();
}

export function computeProtectedLocalCodes(
  dirtyFlag: boolean,
  dirtyCodes?: readonly string[]
): { allowPrune: boolean; protectedCodes: Set<string> } {
  if (!dirtyFlag) {
    return { allowPrune: true, protectedCodes: new Set<string>() };
  }
  const cleanCodes = Array.isArray(dirtyCodes)
    ? dirtyCodes.map((c) => normalizeCodeToken(c)).filter(Boolean)
    : [];
  if (cleanCodes.length === 0) {
    // Legacy/full-push dirty flag without tracked receipt codes: avoid dropping local receipts
    return { allowPrune: false, protectedCodes: new Set<string>() };
  }
  return { allowPrune: true, protectedCodes: new Set<string>(cleanCodes) };
}

export function pruneReceiptsNotInAuthoritativeSet<T>(
  list: readonly T[],
  getCode: (item: T) => string | undefined | null,
  authoritativeCodes: ReadonlySet<string>,
  protectedCodes?: ReadonlySet<string>
): { list: T[]; prunedCount: number } {
  if (!Array.isArray(list) || list.length === 0) {
    return { list: [], prunedCount: 0 };
  }
  const next: T[] = [];
  let prunedCount = 0;
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const code = normalizeCodeToken(getCode(item));
    if (
      !code ||
      authoritativeCodes.has(code) ||
      (protectedCodes && protectedCodes.has(code))
    ) {
      next.push(item);
    } else {
      prunedCount += 1;
    }
  }
  return { list: prunedCount > 0 ? next : [...list], prunedCount };
}

export function mergeReceiptIndexEntriesPreservingCloud<
  T extends { code: string; id?: string; appUpdatedAt: number }
>(
  existingIndex: readonly T[],
  localEntries: readonly T[],
  tombstoneBucket?: Record<string, number>
): T[] {
  const localByCode = new Map<string, T>();
  for (let i = 0; i < localEntries.length; i++) {
    const entry = localEntries[i];
    const code = normalizeCodeToken(entry?.code);
    if (!code) continue;
    localByCode.set(code, entry);
  }

  const ordered: T[] = [];
  const emittedCodes = new Set<string>();

  // Giữ nguyên thứ tự các mã đã có trên Cloud để thêm/sửa 1 phiếu không làm dịch chuyển toàn bộ các chunk chỉ mục phía sau
  for (let i = 0; i < existingIndex.length; i++) {
    const remoteEntry = existingIndex[i];
    const code = normalizeCodeToken(remoteEntry?.code);
    if (!code || emittedCodes.has(code)) continue;

    const localEntry = localByCode.get(code);
    if (localEntry) {
      ordered.push(localEntry);
      emittedCodes.add(code);
      continue;
    }

    if (tombstoneBucket) {
      const recTs = Number(remoteEntry.appUpdatedAt) || 0;
      const keys = [code, remoteEntry.code, remoteEntry.id || ''];
      let isDeleted = false;
      for (let k = 0; k < keys.length; k++) {
        const key = keys[k];
        if (!key) continue;
        const delTs = Number(tombstoneBucket[key]);
        if (Number.isFinite(delTs) && delTs > 0 && delTs >= recTs) {
          isDeleted = true;
          break;
        }
      }
      if (isDeleted) continue;
    }

    ordered.push(remoteEntry);
    emittedCodes.add(code);
  }

  // Chỉ nối thêm các mã mới ở cuối mảng
  for (let i = 0; i < localEntries.length; i++) {
    const entry = localEntries[i];
    const code = normalizeCodeToken(entry?.code);
    if (!code || emittedCodes.has(code)) continue;
    ordered.push(entry);
    emittedCodes.add(code);
  }

  return ordered;
}

export function shouldCommitWorkspaceManifest(params: {
  pushedChanges: boolean;
  pushedDomains: PushedDomainsMap;
}): boolean {
  if (params.pushedChanges) return true;
  const d = params.pushedDomains;
  return Boolean(
    d.users ||
      d.warehouses ||
      d.tombstones ||
      d.osd ||
      d.inbound ||
      d.outbound ||
      d.materials
  );
}

export function buildCommittedMetaDigestParts(params: {
  remoteV2: MetaDigestPartMap | null;
  nextDigests: MetaDigestPartMap;
  pushedDomains: PushedDomainsMap;
}): MetaDigestPartMap {
  const { remoteV2, nextDigests, pushedDomains } = params;
  if (!remoteV2) {
    return { ...nextDigests };
  }
  return {
    u: pushedDomains.users ? nextDigests.u : remoteV2.u,
    w: pushedDomains.warehouses ? nextDigests.w : remoteV2.w,
    t: pushedDomains.tombstones ? nextDigests.t : remoteV2.t,
    o: pushedDomains.osd ? nextDigests.o : remoteV2.o,
    in: pushedDomains.inbound ? nextDigests.in : remoteV2.in,
    out: pushedDomains.outbound ? nextDigests.out : remoteV2.out
  };
}

export function areTombstoneMapsEqual(
  a?: Partial<Record<'inbound' | 'outbound' | 'materials' | 'warehouses' | 'users' | 'osd', Record<string, number>>> | null,
  b?: Partial<Record<'inbound' | 'outbound' | 'materials' | 'warehouses' | 'users' | 'osd', Record<string, number>>> | null
): boolean {
  const buckets: Array<'inbound' | 'outbound' | 'materials' | 'warehouses' | 'users' | 'osd'> = [
    'inbound',
    'outbound',
    'materials',
    'warehouses',
    'users',
    'osd'
  ];
  for (let i = 0; i < buckets.length; i++) {
    const bucket = buckets[i];
    const mapA = a?.[bucket] || {};
    const mapB = b?.[bucket] || {};
    const keysA = Object.keys(mapA);
    const keysB = Object.keys(mapB);
    let countA = 0;
    for (let j = 0; j < keysA.length; j++) {
      const k = keysA[j];
      const va = Number(mapA[k]) || 0;
      if (va <= 0) continue;
      countA += 1;
      const vb = Number(mapB[k]) || 0;
      if (va !== vb) return false;
    }
    let countB = 0;
    for (let j = 0; j < keysB.length; j++) {
      const vb = Number(mapB[keysB[j]]) || 0;
      if (vb > 0) countB += 1;
    }
    if (countA !== countB) return false;
  }
  return true;
}

export function clearTombstoneKeys(
  bucket: Record<string, number> | undefined,
  keys: readonly (string | undefined | null)[]
): boolean {
  if (!bucket || !Array.isArray(keys) || keys.length === 0) return false;
  let removed = false;
  for (let i = 0; i < keys.length; i++) {
    const raw = keys[i];
    if (!raw) continue;
    const key = String(raw);
    if (key in bucket) {
      delete bucket[key];
      removed = true;
    }
  }
  return removed;
}

export function mergeUsersAuthoritativePreservingEmails<
  T extends {
    id: string;
    username: string;
    email?: string;
    emailDigest?: string;
    role: string;
    isActive: boolean;
    updatedAt?: number;
  }
>(
  localUsers: readonly T[],
  cloudUsers: readonly T[],
  isRootAdmin: (u: T) => boolean
): { list: T[]; changed: boolean } {
  if (!Array.isArray(cloudUsers) || cloudUsers.length === 0) {
    return { list: [...localUsers], changed: false };
  }

  const localEmailById = new Map<string, string>();
  const localEmailByDigest = new Map<string, string>();
  let localRootAdmin: T | undefined;
  for (let i = 0; i < localUsers.length; i++) {
    const u = localUsers[i];
    if (!u) continue;
    if (isRootAdmin(u)) localRootAdmin = u;
    if (u.email) {
      if (u.id) localEmailById.set(u.id, u.email);
      if (u.emailDigest) localEmailByDigest.set(u.emailDigest, u.email);
    }
  }

  const next: T[] = [];
  let hasRootAdmin = false;
  for (let i = 0; i < cloudUsers.length; i++) {
    const cu = cloudUsers[i];
    if (!cu || (!cu.username && !cu.email && !cu.emailDigest)) continue;
    const restoredEmail =
      cu.email ||
      (cu.emailDigest ? localEmailByDigest.get(cu.emailDigest) : undefined) ||
      (cu.id ? localEmailById.get(cu.id) : undefined);
    const root = isRootAdmin(cu);
    if (root) {
      hasRootAdmin = true;
      next.push({
        ...cu,
        email: restoredEmail || localRootAdmin?.email || cu.email,
        role: 'admin',
        isActive: true
      });
    } else {
      next.push(restoredEmail && !cu.email ? { ...cu, email: restoredEmail } : cu);
    }
  }

  if (!hasRootAdmin && localRootAdmin) {
    next.unshift(localRootAdmin);
  }

  let changed = next.length !== localUsers.length;
  if (!changed) {
    for (let i = 0; i < next.length; i++) {
      const a = next[i];
      const b = localUsers[i];
      if (!b || JSON.stringify(a) !== JSON.stringify(b)) {
        changed = true;
        break;
      }
    }
  }

  return { list: next, changed };
}

const REAL_CHUNK_DIGEST_REGEX = /^\d+\.[0-9a-z]+\.[0-9a-z]+$/;

export function isRealChunkDigest(digest?: string | null): boolean {
  if (!digest || typeof digest !== 'string') return false;
  return REAL_CHUNK_DIGEST_REGEX.test(digest.trim());
}

export interface ExistingDomainChunkDigestRow {
  chunk_id: string;
  digest?: string | null;
}

export function diffDomainChunksForUpload(params: {
  chunkIds: readonly string[];
  chunkDigests: readonly string[];
  existingRows: readonly ExistingDomainChunkDigestRow[];
}): {
  dirtyIndices: number[];
  staleChunkIds: string[];
  allUnchanged: boolean;
} {
  const { chunkIds, chunkDigests, existingRows } = params;
  const existingDigestById = new Map<string, string>();
  for (let i = 0; i < existingRows.length; i++) {
    const row = existingRows[i];
    const id = String(row?.chunk_id || '').trim();
    if (!id) continue;
    existingDigestById.set(id, String(row.digest || '').trim());
  }

  const keepIds = new Set<string>();
  const dirtyIndices: number[] = [];
  for (let i = 0; i < chunkIds.length; i++) {
    const id = String(chunkIds[i] || '').trim();
    const nextDigest = String(chunkDigests[i] || '').trim();
    if (!id) continue;
    keepIds.add(id);
    const prevDigest = existingDigestById.get(id);
    if (!prevDigest || prevDigest !== nextDigest) {
      dirtyIndices.push(i);
    }
  }

  const staleChunkIds: string[] = [];
  existingDigestById.forEach((_, id) => {
    if (!keepIds.has(id)) {
      staleChunkIds.push(id);
    }
  });

  return {
    dirtyIndices,
    staleChunkIds,
    allUnchanged: dirtyIndices.length === 0 && staleChunkIds.length === 0
  };
}

export function diffReceiptChunkIndicesForUpload(params: {
  chunkDigests: readonly string[];
  existingRows: ReadonlyArray<{ chunk_index: number; digest?: string | null }>;
}): {
  dirtyIndices: number[];
  maxExistingChunkIndex: number;
  allUnchanged: boolean;
} {
  const { chunkDigests, existingRows } = params;
  const existingDigestByIdx = new Map<number, string>();
  let maxExistingChunkIndex = -1;
  for (let i = 0; i < existingRows.length; i++) {
    const row = existingRows[i];
    const idx = Number(row?.chunk_index);
    if (!Number.isInteger(idx) || idx < 0) continue;
    if (idx > maxExistingChunkIndex) maxExistingChunkIndex = idx;
    existingDigestByIdx.set(idx, String(row.digest || '').trim());
  }

  const dirtyIndices: number[] = [];
  for (let i = 0; i < chunkDigests.length; i++) {
    const nextDigest = String(chunkDigests[i] || '').trim();
    const prevDigest = existingDigestByIdx.get(i);
    if (!prevDigest || prevDigest !== nextDigest) {
      dirtyIndices.push(i);
    }
  }

  const hasStale = maxExistingChunkIndex >= chunkDigests.length;
  return {
    dirtyIndices,
    maxExistingChunkIndex,
    allUnchanged: dirtyIndices.length === 0 && !hasStale
  };
}

export function diffRemoteChunksToDownload(params: {
  remoteRows: readonly ExistingDomainChunkDigestRow[];
  cachedDigestByChunkId: ReadonlyMap<string, string>;
}): {
  mode: 'skip' | 'delta' | 'full';
  dirtyChunkIds: string[];
} {
  const { remoteRows, cachedDigestByChunkId } = params;
  if (remoteRows.length === 0) {
    return { mode: 'skip', dirtyChunkIds: [] };
  }
  if (cachedDigestByChunkId.size === 0) {
    return { mode: 'full', dirtyChunkIds: remoteRows.map((r) => String(r.chunk_id)) };
  }

  const remoteIdSet = new Set<string>();
  const dirtyChunkIds: string[] = [];
  let hasLegacyDigest = false;

  for (let i = 0; i < remoteRows.length; i++) {
    const row = remoteRows[i];
    const id = String(row?.chunk_id || '').trim();
    if (!id) continue;
    remoteIdSet.add(id);
    const remoteDigest = String(row.digest || '').trim();
    if (!isRealChunkDigest(remoteDigest)) {
      hasLegacyDigest = true;
      dirtyChunkIds.push(id);
      continue;
    }
    const localDigest = cachedDigestByChunkId.get(id);
    if (!localDigest || localDigest !== remoteDigest) {
      dirtyChunkIds.push(id);
    }
  }

  // Nếu có chunk bị xóa trên Cloud so với cache cục bộ -> tải đầy đủ để prune chính xác
  for (const cachedId of cachedDigestByChunkId.keys()) {
    if (!remoteIdSet.has(cachedId)) {
      return { mode: 'full', dirtyChunkIds: remoteRows.map((r) => String(r.chunk_id)) };
    }
  }

  if (dirtyChunkIds.length === 0) {
    return { mode: 'skip', dirtyChunkIds: [] };
  }

  if (hasLegacyDigest || dirtyChunkIds.length >= remoteRows.length) {
    return { mode: 'full', dirtyChunkIds: remoteRows.map((r) => String(r.chunk_id)) };
  }

  return { mode: 'delta', dirtyChunkIds };
}

