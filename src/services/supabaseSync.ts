import type { RealtimeChannel } from '@supabase/supabase-js';
import {
  supabase,
  supabaseConfig,
  isSupabaseConfigured,
  ensureSupabaseRuntimeConfigLoaded,
  isInIframe,
  isLikelyMobileDevice,
  getCurrentSupabaseUser,
  isSupabaseAuthInitialized,
  initSupabaseAuthTracking,
  onSupabaseAuthStateChange,
  ensureValidSupabaseSession,
  signInWithGoogleSupabase,
  signOutAndPurgeSupabaseAuth,
  consumeSupabaseRedirectResult,
  consumeLastRedirectAuthError,
  peekPendingGoogleRedirectLogin,
  clearPendingGoogleRedirectLogin,
  hasPendingGoogleRedirectFlag,
  isCloudCircuitOpen,
  isCloudQuotaExhausted,
  isQuotaExceededError,
  notifyCloudQuotaExceeded,
  clearCloudQuotaExhaustedFlag,
  resetCloudCircuitForRetry,
  getLastCloudQuotaMessage,
  onCloudQuotaError,
  type CloudAuthUser
} from './supabase';
import { StorageService } from './storage';
import type {
  User,
  Warehouse,
  MaterialItem,
  InboundReceipt,
  InboundItemDetail,
  OutboundReceipt,
  OutboundItemDetail,
  TombstoneMap,
  ActiveUserSession,
  OsdReceipt,
  OsdPdfAttachment,
  LoginHistoryEntry
} from '../types/inventory';
import { type MgmerOverride, normalizePycGroupKey } from '../utils/mgmerGenerator';
import {
  normKey,
  normUserKey,
  computeEmailAuthDigest,
  resolveGoogleUserRecord,
  findMatchingUser,
  isPasswordMatch,
  isSessionHeartbeatFresh,
  createEmptyTombstones,
  isRecordDeleted,
  computeMaterialsDigest,
  computeInboundReceiptDigest,
  computeOutboundReceiptDigest,
  canonicalUserSessionKey,
  isUserAdmin
} from '../utils/additiveMerge';
import {
  deserializeLoginHistoryEntry,
  MAX_LOGIN_HISTORY_PER_USER,
  MAX_LOCAL_LOGIN_HISTORY,
  mergeLoginHistoryEntries,
  sanitizeLoginHistoryEntryForCloud
} from '../utils/loginHistory';
import {
  type DashboardLayoutConfig,
  applyRemoteDashboardLayout,
  getActiveDashboardPrefKey,
  isDashboardLayoutDirty,
  isDefaultDashboardLayout,
  loadDashboardLayout,
  markDashboardLayoutDirty,
  normalizeDashboardPrefKey,
  sanitizeDashboardLayout
} from '../utils/dashboardLayout';
import {
  computeUsersDomainDigest,
  computeWarehousesDomainDigest,
  computeTombstonesDomainDigest,
  computeOsdDomainDigest,
  computeInboundDomainDigest,
  computeOutboundDomainDigest,
  encodeMetaDigestV2,
  parseMetaDigestV2,
  extractCountFromDigestPart,
  computeDomainSyncPlan,
  computeItemsChunkDigest,
  buildStableMaterialChunks,
  createEmptyPendingOutbox,
  sanitizePendingOutbox,
  mergePendingOutboxMutation,
  clearPendingOutboxDomains,
  hasAnyPendingOutbox,
  hasRemoteManifestChanged,
  computeLoginMetaPullFlags,
  withAsyncTimeout,
  runWithConcurrencyLimit,
  getAdaptiveCloudFetchConfig,
  retryAsyncWithBackoff,
  readManualCloudPauseFlag,
  writeManualCloudPauseFlag,
  formatManualCloudPauseNotice,
  shouldSkipAutoCloudActivity,
  createSyncTransferTracker,
  type SyncTransferProgress,
  type CloudPendingOutbox
} from '../utils/cloudSyncHelpers';
import {
  evaluateRemoteSessionState,
  getClientSessionIssuedAtMs,
  resolveConsistentSessionKey
} from '../utils/sessionLockHelpers';
import {
  classifySupabaseAuthError,
  formatSupabaseDbError,
  isSupabasePermissionError,
  isSupabaseSchemaMissingError,
  isRetryableSupabaseError,
  buildReceiptDocIdBatches,
  estimateCompactPayloadBytes,
  computeProtectedLocalCodes,
  mergeReceiptIndexEntriesPreservingCloud,
  shouldCommitWorkspaceManifest,
  buildCommittedMetaDigestParts,
  diffDomainChunksForUpload,
  diffReceiptChunkIndicesForUpload,
  diffRemoteChunksToDownload,
  isRealChunkDigest,
  type ExistingDomainChunkDigestRow,
  type PushedDomainsMap
} from '../utils/supabaseSyncHelpers';

export type CloudConnectionStatus =
  | 'initializing'
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'paused'
  | 'error';

export interface CloudSyncSnapshotState {
  authReady: boolean;
  status: CloudConnectionStatus;
  cloudEmail: string | null;
  cloudDisplayName: string | null;
  cloudUid: string | null;
  lastSyncedAt: number | null;
  errorMessage: string | null;
  quotaExceeded: boolean;
  connectionPaused: boolean;
  manualPaused: boolean;
  pauseReason: string | null;
  pausedAt: number | null;
}

interface WorkspaceManifestRow {
  workspace_id: string;
  name: string;
  owner_uid: string | null;
  updated_by_uid: string | null;
  status: 'active' | 'archived';
  allow_self_join: boolean;
  server_revision: number;
  meta_revision: number;
  materials_revision: number;
  materials_count: number;
  materials_chunk_count: number;
  materials_digest: string;
  meta_digest: string;
  account_chunk_count: number;
  warehouse_chunk_count: number;
  tombstone_chunk_count: number;
  inbound_index_chunk_count: number;
  outbound_index_chunk_count: number;
  updated_at?: string;
}

interface CloudReceiptIndexEntry {
  docId: string;
  code: string;
  id: string;
  itemCount: number;
  chunkCount: number;
  appUpdatedAt: number;
  itemsReplacedAt: number;
  digest: string;
}

interface CloudSyncCheckpoint {
  serverRevision: number;
  metaDigest: string;
  materialsDigest: string;
  osdDigest: string;
  syncedAtMs: number;
}

const WORKSPACE_ID = 'vtp_main';
const WORKSPACE_NAME = 'Hệ Thống Quản Lý Nhập Xuất Tồn Vật Tư';
const BOOTSTRAPPED_ADMIN_EMAIL = 'voduongphu@gmail.com';
const DOMAIN_CHUNK_SIZE = 200;
const RECEIPT_ITEM_CHUNK_SIZE = 500;
const OSD_PDF_CHUNK_CHARS = 250_000;
const ACTIVE_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

const PENDING_OUTBOX_KEY = `vtp_supabase_pending_outbox_v1_${WORKSPACE_ID}`;
const CHECKPOINT_KEY_PREFIX = `vtp_supabase_checkpoint_v1_${WORKSPACE_ID}_`;
const MATERIALS_CHUNK_DIGESTS_KEY = `vtp_supabase_mat_chunk_digests_v1_${WORKSPACE_ID}`;

const stateListeners = new Set<(state: CloudSyncSnapshotState) => void>();
const authReadyWaiters = new Set<() => void>();
const transferTracker = createSyncTransferTracker({ throttleMs: 80 });
let materialChunkIndexByCode = new Map<string, number>();

function readMaterialsChunkDigestCache(): Map<string, string> {
  const map = new Map<string, string>();
  try {
    const raw = localStorage.getItem(MATERIALS_CHUNK_DIGESTS_KEY);
    if (!raw) return map;
    const parsed = JSON.parse(raw) as Record<string, string>;
    if (!parsed || typeof parsed !== 'object') return map;
    for (const [k, v] of Object.entries(parsed)) {
      if (k && typeof v === 'string' && isRealChunkDigest(v)) {
        map.set(k, v);
      }
    }
  } catch {
    // ignore storage errors
  }
  return map;
}

function writeMaterialsChunkDigestCache(map: ReadonlyMap<string, string>): void {
  try {
    const obj: Record<string, string> = {};
    map.forEach((v, k) => {
      if (k && isRealChunkDigest(v)) obj[k] = v;
    });
    localStorage.setItem(MATERIALS_CHUNK_DIGESTS_KEY, JSON.stringify(obj));
  } catch {
    // ignore storage errors
  }
}

function parseChunkIndexFromId(chunkId: string): number {
  const m = String(chunkId || '').match(/(\d+)$/);
  return m ? Number(m[1]) : -1;
}

const initialManualCloudPaused = readManualCloudPauseFlag();
const initialManualPauseNotice = initialManualCloudPaused ? formatManualCloudPauseNotice() : null;

let currentState: CloudSyncSnapshotState = {
  authReady: isSupabaseAuthInitialized(),
  status: initialManualCloudPaused ? 'paused' : isSupabaseConfigured() ? 'initializing' : 'disconnected',
  cloudEmail: getCurrentSupabaseUser()?.email || null,
  cloudDisplayName: getCurrentSupabaseUser()?.displayName || null,
  cloudUid: getCurrentSupabaseUser()?.uid || null,
  lastSyncedAt: null,
  errorMessage: initialManualPauseNotice,
  quotaExceeded: false,
  connectionPaused: initialManualCloudPaused,
  manualPaused: initialManualCloudPaused,
  pauseReason: initialManualPauseNotice,
  pausedAt: initialManualCloudPaused ? Date.now() : null
};

let cloudConnectionPaused = initialManualCloudPaused;
let cloudManualPaused = initialManualCloudPaused;
let cloudPauseReason: string | null = initialManualPauseNotice;
let verifiedWorkspaceUid: string | null = null;
let verifiedMemberUid: string | null = null;
let ensureWorkspaceInFlight: { uid: string; promise: Promise<WorkspaceManifestRow | null> } | null = null;
let interactiveAuthDepth = 0;
let deferredRemoteChangeDuringAuth = false;
let latestRemoteServerRev = 0;
let latestRemoteMetaDigest = '';
let latestRemoteMaterialsDigest = '';
let latestRemoteUpdatedAtMs = 0;
let lastAppliedServerRev = 0;
let lastAppliedMetaDigest = '';
let lastAppliedMaterialsDigest = '';
let lastSyncedOsdDigest = '';

let pendingOutbox: CloudPendingOutbox = readPendingOutbox();
const revokedCloudSessionTokens = new Set<string>();
const headerOnlyInboundCodes = new Set<string>();
const headerOnlyOutboundCodes = new Set<string>();

let workspaceChannel: RealtimeChannel | null = null;
let sessionChannel: RealtimeChannel | null = null;
let watchedSessionKey: string | null = null;
let prefChannel: RealtimeChannel | null = null;
let watchedPrefKey: string | null = null;
let mgmerPullInFlight: Promise<boolean> | null = null;
let reconcileInFlight: Promise<{
  ok: boolean;
  pulledChanges: boolean;
  pushedChanges?: boolean;
  quotaExceeded?: boolean;
  paused?: boolean;
  errorMessage?: string;
}> | null = null;

let externalOnRemoteWorkspaceChange: (() => void) | null = null;
let externalOnRemoteSessionSnapshot: ((remoteData: Record<string, any>) => void) | null = null;
let externalOnRemoteOsdChange: ((remoteOsd: OsdReceipt[]) => void) | null = null;
let externalIsLocalSessionStillActive: ((sessionToken: string) => boolean) | null = null;
let externalOnCloudSessionReady: (() => void) | null = null;
let externalOnForceKickSession:
  | ((kick: {
      reason: 'replaced' | 'disabled' | 'force_logout';
      deviceLabel?: string;
      loginAt?: string;
    }) => void)
  | null = null;

let authSubUnsub: (() => void) | null = null;
let quotaSubUnsub: (() => void) | null = null;
let receiptBeforeUpdateUnsub: (() => void) | null = null;

// ============================================================================
// Pure / Local Utility Helpers
// ============================================================================

function cleanStr(val: unknown, maxLen = 200, fallback = ''): string {
  const s = typeof val === 'string' ? val.trim() : String(val ?? '').trim();
  if (!s) return fallback;
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function makeSafeDocId(prefix: string, rawKey: string): string {
  const normalized = normKey(rawKey || '') || 'unknown';
  let h1 = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i++) {
    h1 ^= normalized.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193);
  }
  const safeSlug = normalized.replace(/[^A-Z0-9_-]/g, '_').slice(0, 64);
  return `${prefix}_${safeSlug}_${(h1 >>> 0).toString(36)}`;
}

function isCloudAdmin(user: CloudAuthUser | null | undefined): boolean {
  const em = String(user?.email || '').trim().toLowerCase();
  if (!em) return false;
  if (em === BOOTSTRAPPED_ADMIN_EMAIL) return true;
  const localUsers = StorageService.getUsers();
  const matched = localUsers.find((u) => (u.email || '').trim().toLowerCase() === em);
  return Boolean(matched && isUserAdmin(matched));
}

function emitCloudState(patch: Partial<CloudSyncSnapshotState>): void {
  currentState = { ...currentState, ...patch };
  stateListeners.forEach((cb) => {
    try {
      cb({ ...currentState });
    } catch {
      // ignore listener errors
    }
  });
}

function readPendingOutbox(): CloudPendingOutbox {
  if (typeof window === 'undefined') return createEmptyPendingOutbox();
  try {
    const raw = window.localStorage.getItem(PENDING_OUTBOX_KEY);
    if (!raw) return createEmptyPendingOutbox();
    return sanitizePendingOutbox(JSON.parse(raw));
  } catch {
    return createEmptyPendingOutbox();
  }
}

function writePendingOutbox(next: CloudPendingOutbox): void {
  pendingOutbox = next;
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PENDING_OUTBOX_KEY, JSON.stringify(next));
  } catch {
    // ignore storage limits
  }
}

function readCheckpoint(uid: string): CloudSyncCheckpoint | null {
  if (typeof window === 'undefined' || !uid) return null;
  try {
    const raw = window.localStorage.getItem(`${CHECKPOINT_KEY_PREFIX}${uid}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CloudSyncCheckpoint;
    if (typeof parsed?.serverRevision === 'number') {
      return parsed;
    }
  } catch {
    // ignore
  }
  return null;
}

function writeCheckpoint(uid: string, cp: CloudSyncCheckpoint): void {
  lastAppliedServerRev = cp.serverRevision;
  lastAppliedMetaDigest = cp.metaDigest;
  lastAppliedMaterialsDigest = cp.materialsDigest;
  lastSyncedOsdDigest = cp.osdDigest;
  if (typeof window === 'undefined' || !uid) return;
  try {
    window.localStorage.setItem(`${CHECKPOINT_KEY_PREFIX}${uid}`, JSON.stringify(cp));
  } catch {
    // ignore
  }
}

function rememberRevokedCloudToken(token?: string | null): void {
  const clean = String(token || '').trim();
  if (!clean) return;
  if (revokedCloudSessionTokens.size > 400) {
    const first = revokedCloudSessionTokens.values().next().value;
    if (first) revokedCloudSessionTokens.delete(first);
  }
  revokedCloudSessionTokens.add(clean);
}

function isSessionStillValidLocally(sessionToken: string): boolean {
  if (!externalIsLocalSessionStillActive) return true;
  try {
    return externalIsLocalSessionStillActive(sessionToken);
  } catch {
    return true;
  }
}

function detachAllChannels(): void {
  if (!supabase) {
    workspaceChannel = null;
    sessionChannel = null;
    prefChannel = null;
    watchedSessionKey = null;
    watchedPrefKey = null;
    return;
  }
  if (workspaceChannel) {
    void supabase.removeChannel(workspaceChannel);
    workspaceChannel = null;
  }
  if (sessionChannel) {
    void supabase.removeChannel(sessionChannel);
    sessionChannel = null;
    watchedSessionKey = null;
  }
  if (prefChannel) {
    void supabase.removeChannel(prefChannel);
    prefChannel = null;
    watchedPrefKey = null;
  }
}

function pauseCloudConnection(
  reason: string,
  options?: { quotaExceeded?: boolean; manual?: boolean }
): string {
  const manual = Boolean(options?.manual);
  const quota = Boolean(options?.quotaExceeded);
  const notice = manual ? formatManualCloudPauseNotice() : reason;
  cloudConnectionPaused = true;
  cloudManualPaused = manual;
  cloudPauseReason = notice;
  writeManualCloudPauseFlag(manual);
  detachAllChannels();
  emitCloudState({
    status: quota ? 'error' : 'paused',
    quotaExceeded: quota,
    connectionPaused: true,
    manualPaused: manual,
    pauseReason: notice,
    pausedAt: Date.now(),
    errorMessage: notice
  });
  return notice;
}

function unpauseForManualRetry(): void {
  cloudConnectionPaused = false;
  cloudManualPaused = false;
  cloudPauseReason = null;
  writeManualCloudPauseFlag(false);
  resetCloudCircuitForRetry();
  const user = getCurrentSupabaseUser();
  emitCloudState({
    status: user && verifiedWorkspaceUid === user.uid ? 'connected' : user ? 'connecting' : 'disconnected',
    quotaExceeded: false,
    connectionPaused: false,
    manualPaused: false,
    pauseReason: null,
    pausedAt: null,
    errorMessage: null
  });
}

function resolveAuthReadyWaiters(): void {
  authReadyWaiters.forEach((fn) => {
    try {
      fn();
    } catch {
      // ignore
    }
  });
  authReadyWaiters.clear();
}

function mapSessionRowToRemoteSnapshot(row: Record<string, any> | null | undefined): Record<string, any> | null {
  if (!row) return null;
  return {
    userKey: String(row.user_key || ''),
    userId: String(row.user_id || ''),
    username: String(row.username || ''),
    sessionToken: String(row.session_token || ''),
    issuedAtMs: Number(row.issued_at_ms) || 0,
    deviceId: String(row.device_id || ''),
    deviceLabel: String(row.device_label || ''),
    loginAt: String(row.login_at || ''),
    lastSeenAt: Number(row.last_seen_at) || 0,
    revokedBeforeMs: Number(row.revoked_before_ms) || 0,
    forceLogoutDeviceLabel: String(row.force_logout_device_label || ''),
    forceLogoutAt: String(row.force_logout_at || '')
  };
}

function stripUserPiiForSharedChunk(u: User): User {
  const emailDigest = u.emailDigest || computeEmailAuthDigest(u.email) || undefined;
  return {
    ...u,
    email: undefined,
    emailDigest
  };
}

function stripOsdPdfData(osd: OsdReceipt): OsdReceipt {
  if (!osd.pdfAttachment) return osd;
  return {
    ...osd,
    pdfAttachment: {
      ...osd.pdfAttachment,
      dataUrl: ''
    }
  };
}

function chunkArray<T>(items: T[], size: number): T[][] {
  if (items.length === 0) return [];
  const res: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    res.push(items.slice(i, i + size));
  }
  return res;
}

// ============================================================================
// Core Supabase Database Helpers
// ============================================================================

async function runSupabaseOp<T>(timeoutMessage: string, fn: () => Promise<T>): Promise<T> {
  const cfg = getAdaptiveCloudFetchConfig(isLikelyMobileDevice());
  return retryAsyncWithBackoff(
    () => withAsyncTimeout(fn(), cfg.readTimeoutMs, timeoutMessage),
    {
      maxRetries: cfg.maxReadRetries,
      baseDelayMs: cfg.retryBaseDelayMs,
      shouldRetry: isRetryableSupabaseError
    }
  );
}

async function fetchWorkspaceManifest(): Promise<WorkspaceManifestRow | null> {
  if (!supabase) return null;
  const client = supabase;
  return runSupabaseOp('Hết thời gian đọc trạng thái không gian làm việc Supabase.', async () => {
    const { data, error } = await client
      .from('vtp_workspaces')
      .select('*')
      .eq('workspace_id', WORKSPACE_ID)
      .maybeSingle();

    if (error) {
      if (isQuotaExceededError(error)) {
        notifyCloudQuotaExceeded(300_000, error);
      }
      throw error;
    }
    return (data as WorkspaceManifestRow | null) || null;
  });
}

async function ensureWorkspaceReady(
  user: CloudAuthUser,
  options?: { bypassPaused?: boolean }
): Promise<WorkspaceManifestRow | null> {
  if (!supabase || !user?.uid) return null;
  if (!options?.bypassPaused && (cloudConnectionPaused || isCloudCircuitOpen())) {
    return null;
  }

  if (ensureWorkspaceInFlight && ensureWorkspaceInFlight.uid === user.uid) {
    return ensureWorkspaceInFlight.promise;
  }

  const client = supabase;
  const promise = (async (): Promise<WorkspaceManifestRow | null> => {
    let manifest = await fetchWorkspaceManifest();
    if (!manifest) {
      const emptyDigest = encodeMetaDigestV2({
        u: '0.0',
        w: '0.0',
        t: '0.0',
        o: '0.0.0',
        in: '0.0',
        out: '0.0'
      });
      const insertRow = {
        workspace_id: WORKSPACE_ID,
        name: WORKSPACE_NAME,
        owner_uid: user.uid,
        updated_by_uid: user.uid,
        status: 'active',
        allow_self_join: true,
        server_revision: 0,
        meta_revision: 0,
        materials_revision: 0,
        materials_count: 0,
        materials_chunk_count: 0,
        materials_digest: '0:0:0:0',
        meta_digest: emptyDigest,
        account_chunk_count: 0,
        warehouse_chunk_count: 0,
        tombstone_chunk_count: 0,
        inbound_index_chunk_count: 0,
        outbound_index_chunk_count: 0
      };
      manifest = await runSupabaseOp('Hết thời gian khởi tạo không gian làm việc Supabase.', async () => {
        const { data, error } = await client
          .from('vtp_workspaces')
          .upsert(insertRow, { onConflict: 'workspace_id' })
          .select('*')
          .single();
        if (error) {
          if (isQuotaExceededError(error)) notifyCloudQuotaExceeded(300_000, error);
          throw error;
        }
        return data as WorkspaceManifestRow;
      });
    }

    if (verifiedMemberUid !== user.uid) {
      const memberRole = isCloudAdmin(user) ? 'admin' : 'member';
      const { error: memberErr } = await runSupabaseOp(
        'Hết thời gian xác nhận thành viên workspace Supabase.',
        async () =>
          client.from('vtp_workspace_members').upsert(
            {
              workspace_id: WORKSPACE_ID,
              auth_uid: user.uid,
              email: cleanStr(user.email, 200, ''),
              display_name: cleanStr(user.displayName, 200, ''),
              role: memberRole,
              updated_at: new Date().toISOString()
            },
            { onConflict: 'workspace_id,auth_uid' }
          )
      );
      if (memberErr && !isSupabasePermissionError(memberErr)) {
        console.warn('Workspace member upsert warning:', memberErr.message);
      } else {
        verifiedMemberUid = user.uid;
      }
    }

    verifiedWorkspaceUid = user.uid;
    latestRemoteServerRev = Number(manifest.server_revision) || 0;
    latestRemoteMetaDigest = String(manifest.meta_digest || '');
    latestRemoteMaterialsDigest = String(manifest.materials_digest || '');
    latestRemoteUpdatedAtMs = manifest.updated_at ? Date.parse(manifest.updated_at) || Date.now() : Date.now();

    emitCloudState({
      authReady: true,
      status: 'connected',
      cloudEmail: user.email,
      cloudDisplayName: user.displayName,
      cloudUid: user.uid,
      errorMessage: null,
      quotaExceeded: false,
      connectionPaused: false,
      manualPaused: false,
      pauseReason: null
    });

    attachWorkspaceRealtimeChannel();

    return manifest;
  })();

  ensureWorkspaceInFlight = { uid: user.uid, promise };
  try {
    return await promise;
  } finally {
    if (ensureWorkspaceInFlight?.promise === promise) {
      ensureWorkspaceInFlight = null;
    }
  }
}

function attachWorkspaceRealtimeChannel(): void {
  if (!supabase || workspaceChannel || cloudConnectionPaused || isCloudCircuitOpen()) return;
  workspaceChannel = supabase
    .channel(`vtp-workspace-${WORKSPACE_ID}`)
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'vtp_workspaces',
        filter: `workspace_id=eq.${WORKSPACE_ID}`
      },
      (payload) => {
        const row = payload.new as WorkspaceManifestRow | undefined;
        if (!row) return;
        latestRemoteServerRev = Number(row.server_revision) || 0;
        latestRemoteMetaDigest = String(row.meta_digest || '');
        latestRemoteMaterialsDigest = String(row.materials_digest || '');
        latestRemoteUpdatedAtMs = Date.now();

        if (interactiveAuthDepth > 0) {
          deferredRemoteChangeDuringAuth = true;
          return;
        }
        if (
          hasRemoteManifestChanged({
            remoteServerRev: latestRemoteServerRev,
            remoteMetaDigest: latestRemoteMetaDigest,
            remoteMaterialsDigest: latestRemoteMaterialsDigest,
            lastAppliedServerRev,
            lastAppliedMetaDigest,
            lastAppliedMaterialsDigest
          })
        ) {
          externalOnRemoteWorkspaceChange?.();
        }
      }
    )
    .subscribe();
}

// Đã bỏ kênh Realtime riêng trên vtp_domain_chunks (gây đẩy toàn bộ chunk vật tư/phiếu qua WebSocket xuống điện thoại).
// Các thay đổi OSD đã cập nhật meta_digest trên vtp_workspaces nên attachWorkspaceRealtimeChannel tự động kích hoạt đồng bộ.

async function fetchDomainChunkDigests(domain: string): Promise<ExistingDomainChunkDigestRow[]> {
  if (!supabase) return [];
  const client = supabase;
  const pageSize = 500;
  const rowsOut: ExistingDomainChunkDigestRow[] = [];
  let offset = 0;

  while (true) {
    const rows = await runSupabaseOp(`Hết thời gian kiểm tra phân mảnh (${domain}) từ Supabase.`, async () => {
      const { data, error } = await client
        .from('vtp_domain_chunks')
        .select('chunk_id, digest')
        .eq('workspace_id', WORKSPACE_ID)
        .eq('domain', domain)
        .order('chunk_id', { ascending: true })
        .range(offset, offset + pageSize - 1);

      if (error) {
        if (isQuotaExceededError(error)) notifyCloudQuotaExceeded(300_000, error);
        throw error;
      }
      return (data || []) as ExistingDomainChunkDigestRow[];
    });

    rowsOut.push(...rows);
    if (rows.length < pageSize) break;
    offset += pageSize;
  }

  return rowsOut;
}

async function fetchDomainChunks<T>(
  domain: string,
  options?: {
    onlyChunkIds?: readonly string[];
    onChunkLoaded?: (chunkId: string, digest: string, items: T[]) => void;
  }
): Promise<T[]> {
  if (!supabase) return [];
  const client = supabase;
  const pageSize = isLikelyMobileDevice() ? 5 : 15;
  const results: T[] = [];

  if (options?.onlyChunkIds) {
    const targetIds = options.onlyChunkIds.filter(Boolean);
    if (targetIds.length === 0) return [];
    const idBatches = chunkArray(targetIds, pageSize);
    for (const batch of idBatches) {
      const rows = await runSupabaseOp(`Hết thời gian tải dữ liệu (${domain}) từ Supabase.`, async () => {
        const { data, error } = await client
          .from('vtp_domain_chunks')
          .select('chunk_id, digest, payload')
          .eq('workspace_id', WORKSPACE_ID)
          .eq('domain', domain)
          .in('chunk_id', batch)
          .order('chunk_id', { ascending: true });

        if (error) {
          if (isQuotaExceededError(error)) notifyCloudQuotaExceeded(300_000, error);
          throw error;
        }
        return (data || []) as Array<{ chunk_id: string; digest?: string; payload: any }>;
      });

      for (const r of rows) {
        const items = r.payload?.items;
        if (Array.isArray(items)) {
          results.push(...(items as T[]));
          options.onChunkLoaded?.(String(r.chunk_id), String(r.digest || ''), items as T[]);
          if (transferTracker.isActive()) {
            transferTracker.recordDownload(estimateCompactPayloadBytes(items));
          }
        }
      }
    }
    return results;
  }

  let offset = 0;

  while (true) {
    const rows = await runSupabaseOp(`Hết thời gian tải dữ liệu (${domain}) từ Supabase.`, async () => {
      const { data, error } = await client
        .from('vtp_domain_chunks')
        .select('chunk_id, digest, payload')
        .eq('workspace_id', WORKSPACE_ID)
        .eq('domain', domain)
        .order('chunk_id', { ascending: true })
        .range(offset, offset + pageSize - 1);

      if (error) {
        if (isQuotaExceededError(error)) notifyCloudQuotaExceeded(300_000, error);
        throw error;
      }
      return (data || []) as Array<{ chunk_id: string; digest?: string; payload: any }>;
    });

    for (const r of rows) {
      const items = r.payload?.items;
      if (Array.isArray(items)) {
        results.push(...(items as T[]));
        options?.onChunkLoaded?.(String(r.chunk_id), String(r.digest || ''), items as T[]);
        if (transferTracker.isActive()) {
          transferTracker.recordDownload(estimateCompactPayloadBytes(items));
        }
      }
    }

    if (rows.length < pageSize) break;
    offset += pageSize;
  }

  return results;
}

async function fetchMaterialsChunksIncremental(
  localMatsCount: number,
  remoteMatsCount: number
): Promise<{
  mode: 'skip' | 'delta' | 'full';
  items: MaterialItem[];
}> {
  const remoteRows = await fetchDomainChunkDigests('materials');
  if (remoteRows.length === 0) {
    return { mode: 'skip', items: [] };
  }

  const cachedDigests = readMaterialsChunkDigestCache();
  const canUseDeltaOrSkip =
    localMatsCount > 0 &&
    cachedDigests.size > 0 &&
    (remoteMatsCount <= 0 || localMatsCount === remoteMatsCount || cachedDigests.size === remoteRows.length);

  const plan = canUseDeltaOrSkip
    ? diffRemoteChunksToDownload({ remoteRows, cachedDigestByChunkId: cachedDigests })
    : { mode: 'full' as const, dirtyChunkIds: remoteRows.map((r) => String(r.chunk_id)) };

  if (plan.mode === 'skip' && (remoteMatsCount <= 0 || localMatsCount >= remoteMatsCount)) {
    return { mode: 'skip', items: [] };
  }

  const effectiveMode =
    plan.mode === 'skip' || (plan.mode === 'delta' && localMatsCount === 0)
      ? 'full'
      : plan.mode;

  const nextDigestCache =
    effectiveMode === 'full' ? new Map<string, string>() : new Map(cachedDigests);
  const nextIndexByCode =
    effectiveMode === 'full' ? new Map<string, number>() : new Map(materialChunkIndexByCode);

  const items = await fetchDomainChunks<MaterialItem>('materials', {
    onlyChunkIds: effectiveMode === 'delta' ? plan.dirtyChunkIds : undefined,
    onChunkLoaded: (chunkId, digest, chunkItems) => {
      const realDigest = isRealChunkDigest(digest) ? digest : computeItemsChunkDigest(chunkItems);
      nextDigestCache.set(chunkId, realDigest);
      const chunkIdx = parseChunkIndexFromId(chunkId);
      if (chunkIdx >= 0) {
        for (let i = 0; i < chunkItems.length; i++) {
          const code = normKey(chunkItems[i].code || chunkItems[i].id);
          if (code) nextIndexByCode.set(code, chunkIdx);
        }
      }
    }
  });

  if (effectiveMode === 'full' && items.length > 0) {
    materialChunkIndexByCode = nextIndexByCode;
    writeMaterialsChunkDigestCache(nextDigestCache);
  } else if (effectiveMode === 'delta' && items.length > 0) {
    materialChunkIndexByCode = nextIndexByCode;
    writeMaterialsChunkDigestCache(nextDigestCache);
  }

  return { mode: effectiveMode, items };
}

async function fetchTombstonesFromCloud(): Promise<TombstoneMap> {
  if (!supabase) return createEmptyTombstones();
  const client = supabase;
  const data = await runSupabaseOp('Hết thời gian tải dữ liệu xóa (tombstones) từ Supabase.', async () => {
    const { data: rows, error } = await client
      .from('vtp_domain_chunks')
      .select('payload')
      .eq('workspace_id', WORKSPACE_ID)
      .eq('domain', 'tombstones')
      .order('chunk_id', { ascending: true });

    if (error) {
      if (isQuotaExceededError(error)) notifyCloudQuotaExceeded(300_000, error);
      throw error;
    }
    return (rows || []) as Array<{ payload?: any }>;
  });

  const merged = createEmptyTombstones();
  const buckets: Array<keyof TombstoneMap> = [
    'inbound',
    'outbound',
    'materials',
    'warehouses',
    'users',
    'osd'
  ];
  for (const row of data) {
    const p = row.payload?.tombstones || row.payload;
    if (!p || typeof p !== 'object') continue;
    for (const b of buckets) {
      const map = p[b];
      if (!map || typeof map !== 'object') continue;
      if (!merged[b]) merged[b] = {};
      const targetBucket = merged[b]!;
      for (const [k, v] of Object.entries(map)) {
        const ts = Number(v) || 0;
        if (ts > (targetBucket[k] || 0)) {
          targetBucket[k] = ts;
        }
      }
    }
  }
  return merged;
}

async function writeDomainChunks<T>(
  domain: string,
  items: T[],
  userUid: string,
  chunkSize = DOMAIN_CHUNK_SIZE,
  prevChunkCount?: number,
  options?: {
    preChunked?: { chunks: T[][]; chunkDigests?: string[] };
    onSyncedDigests?: (digestByChunkId: Map<string, string>) => void;
  }
): Promise<number> {
  if (!supabase) return 0;
  const client = supabase;
  const chunks = options?.preChunked?.chunks ?? chunkArray(items, chunkSize);
  const chunkIds = chunks.map((_, idx) => `chunk_${String(idx).padStart(4, '0')}`);
  const chunkDigests =
    options?.preChunked?.chunkDigests && options.preChunked.chunkDigests.length === chunks.length
      ? options.preChunked.chunkDigests
      : chunks.map((ch) => computeItemsChunkDigest(ch));

  const nowIso = new Date().toISOString();

  // Tải metadata nhẹ (chỉ chunk_id & digest, KHÔNG tải payload) để bỏ qua mọi chunk không thay đổi
  const shouldDiffExisting = prevChunkCount === undefined || prevChunkCount > 0;
  const existingRows = shouldDiffExisting ? await fetchDomainChunkDigests(domain) : [];
  const diff = diffDomainChunksForUpload({ chunkIds, chunkDigests, existingRows });

  if (diff.dirtyIndices.length > 0) {
    const rows = diff.dirtyIndices.map((idx) => {
      const chunkItems = chunks[idx];
      if (transferTracker.isActive()) {
        transferTracker.recordUpload(estimateCompactPayloadBytes(chunkItems));
      }
      return {
        workspace_id: WORKSPACE_ID,
        domain,
        chunk_id: chunkIds[idx],
        payload: { items: chunkItems },
        digest: chunkDigests[idx],
        updated_by_uid: userUid,
        updated_at: nowIso
      };
    });

    const waveSize = isLikelyMobileDevice() ? 2 : 5;
    for (let i = 0; i < rows.length; i += waveSize) {
      const slice = rows.slice(i, i + waveSize);
      await runSupabaseOp(`Hết thời gian ghi dữ liệu (${domain}) lên Supabase.`, async () => {
        const { error } = await client
          .from('vtp_domain_chunks')
          .upsert(slice, { onConflict: 'workspace_id,domain,chunk_id' });
        if (error) {
          if (isQuotaExceededError(error)) notifyCloudQuotaExceeded(300_000, error);
          throw error;
        }
      });
    }
  }

  if (diff.staleChunkIds.length > 0) {
    await runSupabaseOp(`Hết thời gian xóa phân mảnh cũ (${domain}) trên Supabase.`, async () => {
      const { error } = await client
        .from('vtp_domain_chunks')
        .delete()
        .eq('workspace_id', WORKSPACE_ID)
        .eq('domain', domain)
        .in('chunk_id', diff.staleChunkIds);
      if (error) throw error;
    });
  }

  if (options?.onSyncedDigests) {
    const nextDigestMap = new Map<string, string>();
    for (let i = 0; i < chunkIds.length; i++) {
      nextDigestMap.set(chunkIds[i], chunkDigests[i]);
    }
    options.onSyncedDigests(nextDigestMap);
  }

  return chunks.length;
}

async function pullMetaFromCloud(
  user: CloudAuthUser,
  flags: {
    pullUsers: boolean;
    pullWarehouses: boolean;
    pullTombstones: boolean;
    pullOsd: boolean;
    replaceTombstones?: boolean;
    replaceUsers?: boolean;
    replaceWarehouses?: boolean;
    osdPruneOptions?: {
      pruneMissingAuthoritative?: boolean;
      expectedRemoteCount?: number;
    };
  }
): Promise<boolean> {
  let pulled = false;
  let remoteUsers: User[] | undefined;
  let remoteWarehouses: Warehouse[] | undefined;
  let remoteTombstones: TombstoneMap | undefined;

  if (flags.pullUsers) {
    const sharedUsers = await fetchDomainChunks<User>('users');
    if (isCloudAdmin(user)) {
      try {
        const piiEntries = await fetchDomainChunks<{ id: string; email?: string }>('users_pii');
        const emailById = new Map<string, string>();
        for (const p of piiEntries) {
          if (p?.id && p?.email) emailById.set(p.id, p.email);
        }
        remoteUsers = sharedUsers.map((u) => {
          const email = emailById.get(u.id) || u.email;
          return email ? { ...u, email } : u;
        });
      } catch {
        remoteUsers = sharedUsers;
      }
    } else {
      remoteUsers = sharedUsers;
    }
  }

  if (flags.pullWarehouses) {
    remoteWarehouses = await fetchDomainChunks<Warehouse>('warehouses');
  }

  if (flags.pullTombstones) {
    remoteTombstones = await fetchTombstonesFromCloud();
  }

  if (remoteUsers || remoteWarehouses || remoteTombstones) {
    const metaChanged = StorageService.applyRemoteMeta({
      users: remoteUsers,
      warehouses: remoteWarehouses,
      tombstones: remoteTombstones,
      replaceTombstones: Boolean(flags.replaceTombstones && remoteTombstones),
      replaceUsers: Boolean(flags.replaceUsers && remoteUsers && remoteUsers.length > 0),
      replaceWarehouses: Boolean(
        flags.replaceWarehouses && remoteWarehouses && remoteWarehouses.length > 0
      )
    });
    if (metaChanged) {
      pulled = true;
    }
  }

  if (flags.pullOsd) {
    const remoteOsd = await fetchDomainChunks<OsdReceipt>('osd');
    if (remoteOsd.length > 0 || StorageService.getOsdReceipts().length > 0) {
      const canPruneOsd = Boolean(
        flags.osdPruneOptions?.pruneMissingAuthoritative &&
          (remoteOsd.length > 0 || flags.osdPruneOptions?.expectedRemoteCount === 0)
      );
      const osdOptions = canPruneOsd
        ? {
            pruneMissingAuthoritative: true,
            authoritativeIds: new Set(remoteOsd.map((r) => r.id).filter(Boolean)),
            authoritativeCodes: new Set(remoteOsd.map((r) => normKey(r.osdCode)).filter(Boolean))
          }
        : undefined;
      const osdChanged = StorageService.applyRemoteOsdReceipts(remoteOsd, undefined, osdOptions);
      if (osdChanged) {
        pulled = true;
        externalOnRemoteOsdChange?.(StorageService.getOsdReceipts());
      }
    }
  }

  return pulled;
}

async function pullReceiptsDomain(
  kind: 'inbound' | 'outbound',
  options?: {
    dirtyFlag?: boolean;
    dirtyCodes?: readonly string[];
  }
): Promise<boolean> {
  if (!supabase) return false;
  const indexDomain = kind === 'inbound' ? 'inbound_index' : 'outbound_index';
  const indexEntries = await fetchDomainChunks<CloudReceiptIndexEntry>(indexDomain);
  if (indexEntries.length === 0) return false;

  const tombstones = StorageService.getTombstones();
  const localReceipts =
    kind === 'inbound' ? StorageService.getInboundReceipts() : StorageService.getOutboundReceipts();

  const authoritativeCodes = new Set<string>();
  for (const entry of indexEntries) {
    const code = normKey(entry.code);
    if (code) authoritativeCodes.add(code);
  }
  const { allowPrune, protectedCodes } = computeProtectedLocalCodes(
    Boolean(options?.dirtyFlag),
    options?.dirtyCodes
  );

  const localDigestByCode = new Map<string, string>();
  let hasExtraLocalToPrune = false;
  for (const r of localReceipts) {
    const code = normKey(kind === 'inbound' ? (r as InboundReceipt).receiptCode : (r as OutboundReceipt).issueCode);
    if (!code) continue;
    if (allowPrune && !authoritativeCodes.has(code) && !protectedCodes.has(code)) {
      hasExtraLocalToPrune = true;
    }
    const d =
      kind === 'inbound'
        ? computeInboundReceiptDigest(r as InboundReceipt)
        : computeOutboundReceiptDigest(r as OutboundReceipt);
    localDigestByCode.set(code, d);
  }

  const client = supabase;
  const missingOrChanged = indexEntries.filter((entry) => {
    const code = normKey(entry.code);
    if (!code) return false;
    if (isRecordDeleted(tombstones[kind], [code, entry.id], entry.appUpdatedAt)) return false;
    const localDigest = localDigestByCode.get(code);
    return !localDigest || localDigest !== entry.digest;
  });

  if (missingOrChanged.length === 0 && !hasExtraLocalToPrune) return false;

  const isMobile = isLikelyMobileDevice();
  const headerBatchSize = isMobile ? 20 : 40;
  const batchConcurrency = isMobile ? 2 : 3;
  const headerBatches = chunkArray(missingOrChanged, headerBatchSize);
  const headerByDocId = new Map<string, { payload: Record<string, any>; chunkCount: number }>();

  await runWithConcurrencyLimit(headerBatches, batchConcurrency, async (batch) => {
    const docIds = batch.map((e) => e.docId).filter(Boolean);
    if (docIds.length === 0) return;

    const rows = await runSupabaseOp(
      `Hết thời gian tải danh sách phiếu (${kind}) từ Supabase.`,
      async () => {
        const { data, error } = await client
          .from('vtp_receipts')
          .select('doc_id, payload, chunk_count')
          .eq('workspace_id', WORKSPACE_ID)
          .eq('kind', kind)
          .in('doc_id', docIds);

        if (error) {
          if (isQuotaExceededError(error)) notifyCloudQuotaExceeded(300_000, error);
          throw error;
        }
        return (data || []) as Array<{ doc_id: string; payload?: Record<string, any>; chunk_count?: number }>;
      }
    );

    for (const row of rows) {
      if (!row?.doc_id || !row?.payload) continue;
      headerByDocId.set(row.doc_id, {
        payload: row.payload,
        chunkCount: Number(row.chunk_count) || 0
      });
    }
  });

  const needChunkEntries = missingOrChanged
    .map((entry) => {
      const hdr = headerByDocId.get(entry.docId);
      if (!hdr || hdr.chunkCount <= 0) return null;
      return { docId: entry.docId, chunkCount: hdr.chunkCount };
    })
    .filter((x): x is { docId: string; chunkCount: number } => Boolean(x));

  const chunksByDocId = new Map<string, Array<{ chunk_index: number; items: any[] }>>();

  if (needChunkEntries.length > 0) {
    const chunkBatches = buildReceiptDocIdBatches(needChunkEntries, {
      maxDocs: headerBatchSize,
      maxTotalChunks: 200
    });
    const chunkPageSize = 500;

    await runWithConcurrencyLimit(chunkBatches, batchConcurrency, async (batch) => {
      const docIds = batch.map((b) => b.docId);
      let offset = 0;

      while (true) {
        const rows = await runSupabaseOp(
          `Hết thời gian tải chi tiết phiếu (${kind}) từ Supabase.`,
          async () => {
            const { data, error } = await client
              .from('vtp_receipt_item_chunks')
              .select('doc_id, chunk_index, items')
              .eq('workspace_id', WORKSPACE_ID)
              .eq('kind', kind)
              .in('doc_id', docIds)
              .order('doc_id', { ascending: true })
              .order('chunk_index', { ascending: true })
              .range(offset, offset + chunkPageSize - 1);

            if (error) {
              if (isQuotaExceededError(error)) notifyCloudQuotaExceeded(300_000, error);
              throw error;
            }
            return (data || []) as Array<{ doc_id: string; chunk_index: number; items?: any[] }>;
          }
        );

        for (const ch of rows) {
          if (!ch?.doc_id) continue;
          const items = Array.isArray(ch.items) ? ch.items : [];
          let list = chunksByDocId.get(ch.doc_id);
          if (!list) {
            list = [];
            chunksByDocId.set(ch.doc_id, list);
          }
          list.push({ chunk_index: Number(ch.chunk_index) || 0, items });
          if (transferTracker.isActive() && items.length > 0) {
            transferTracker.recordDownload(estimateCompactPayloadBytes(items));
          }
        }

        if (rows.length < chunkPageSize) break;
        offset += chunkPageSize;
      }
    });
  }

  const fetchedReceipts: Array<InboundReceipt | OutboundReceipt> = [];
  for (const entry of missingOrChanged) {
    const hdr = headerByDocId.get(entry.docId);
    if (!hdr) continue;
    const baseReceipt = { ...hdr.payload };
    let items: any[] = Array.isArray(baseReceipt.items) ? baseReceipt.items : [];

    if (hdr.chunkCount > 0) {
      const chList = chunksByDocId.get(entry.docId) || [];
      if (chList.length < hdr.chunkCount) {
        throw new Error(`Thiếu dữ liệu chi tiết phiếu ${entry.code} (${chList.length}/${hdr.chunkCount}).`);
      }
      chList.sort((a, b) => a.chunk_index - b.chunk_index);
      items = [];
      for (const ch of chList) {
        items.push(...ch.items);
      }
    }

    baseReceipt.items = items;
    fetchedReceipts.push(baseReceipt as InboundReceipt | OutboundReceipt);
  }

  if (fetchedReceipts.length === 0 && !hasExtraLocalToPrune) return false;

  const applyOpts = {
    authoritativeCodes,
    protectedCodes,
    pruneMissingAuthoritative: allowPrune,
    skipLocalRepair: true
  };

  if (kind === 'inbound') {
    return StorageService.applyRemoteInboundReceipts(fetchedReceipts as InboundReceipt[], applyOpts);
  }
  return StorageService.applyRemoteOutboundReceipts(fetchedReceipts as OutboundReceipt[], applyOpts);
}

async function pushReceiptsDomain(
  kind: 'inbound' | 'outbound',
  userUid: string,
  dirtyCodes?: string[],
  prevIndexChunkCount?: number
): Promise<{ pushed: boolean; indexChunkCount: number }> {
  if (!supabase) return { pushed: false, indexChunkCount: 0 };

  const localList =
    kind === 'inbound' ? StorageService.getInboundReceipts() : StorageService.getOutboundReceipts();
  const tombstones = StorageService.getTombstones();
  const indexDomain = kind === 'inbound' ? 'inbound_index' : 'outbound_index';
  const existingIndex = await fetchDomainChunks<CloudReceiptIndexEntry>(indexDomain);
  const existingDigestByCode = new Map<string, string>();
  const existingChunkCountByCode = new Map<string, number>();
  for (const e of existingIndex) {
    const k = normKey(e.code);
    existingDigestByCode.set(k, e.digest);
    existingChunkCountByCode.set(k, Number(e.chunkCount) || 0);
  }

  const dirtySet = new Set((dirtyCodes || []).map((c) => normKey(c)).filter(Boolean));
  const headerOnlySet = kind === 'inbound' ? headerOnlyInboundCodes : headerOnlyOutboundCodes;

  const toUpload: Array<InboundReceipt | OutboundReceipt> = [];
  const localIndexEntries: CloudReceiptIndexEntry[] = [];

  for (const r of localList) {
    const code = normKey(kind === 'inbound' ? (r as InboundReceipt).receiptCode : (r as OutboundReceipt).issueCode);
    if (!code) continue;
    const digest =
      kind === 'inbound'
        ? computeInboundReceiptDigest(r as InboundReceipt)
        : computeOutboundReceiptDigest(r as OutboundReceipt);
    const items = r.items || [];
    const chunkCount = items.length > 0 ? Math.ceil(items.length / RECEIPT_ITEM_CHUNK_SIZE) : 0;
    const docId = makeSafeDocId(kind === 'inbound' ? 'in' : 'out', code);

    localIndexEntries.push({
      docId,
      code,
      id: r.id,
      itemCount: items.length,
      chunkCount,
      appUpdatedAt: Number(r.updatedAt) || Date.now(),
      itemsReplacedAt: Number(r.itemsReplacedAt) || 0,
      digest
    });

    const remoteDigest = existingDigestByCode.get(code);
    if (!remoteDigest || remoteDigest !== digest || dirtySet.has(code)) {
      toUpload.push(r);
    }
  }

  // Preserve remote Cloud index entries absent locally unless explicitly tombstoned,
  // preventing a partial client from silently dropping other users' receipts.
  const nextIndexEntries = mergeReceiptIndexEntriesPreservingCloud(
    existingIndex,
    localIndexEntries,
    tombstones[kind]
  );

  const nowIso = new Date().toISOString();
  const isMobile = isLikelyMobileDevice();
  const chunkWaveSize = isMobile ? 2 : 4;

  if (toUpload.length > 0) {
    await runWithConcurrencyLimit(
      toUpload,
      isMobile ? 2 : 4,
      async (receipt) => {
        const code = normKey(
          kind === 'inbound'
            ? (receipt as InboundReceipt).receiptCode
            : (receipt as OutboundReceipt).issueCode
        );
        const docId = makeSafeDocId(kind === 'inbound' ? 'in' : 'out', code);
        const items = (receipt.items || []) as Array<InboundItemDetail | OutboundItemDetail>;
        const itemChunks = chunkArray(items, RECEIPT_ITEM_CHUNK_SIZE);
        const digest =
          kind === 'inbound'
            ? computeInboundReceiptDigest(receipt as InboundReceipt)
            : computeOutboundReceiptDigest(receipt as OutboundReceipt);

        const client = supabase!;
        const headerPayload = { ...receipt, items: [] };
        await runSupabaseOp(`Hết thời gian lưu thông tin phiếu ${code} lên Supabase.`, async () => {
          const { error: hdrErr } = await client.from('vtp_receipts').upsert(
            {
              workspace_id: WORKSPACE_ID,
              kind,
              doc_id: docId,
              code,
              payload: headerPayload,
              item_count: items.length,
              chunk_count: itemChunks.length,
              app_updated_at: Number(receipt.updatedAt) || Date.now(),
              items_replaced_at: Number(receipt.itemsReplacedAt) || 0,
              digest,
              updated_by_uid: userUid,
              updated_at: nowIso
            },
            { onConflict: 'workspace_id,kind,doc_id' }
          );
          if (hdrErr) throw hdrErr;
        });

        if (!headerOnlySet.has(code)) {
          const prevChunks = existingChunkCountByCode.get(code);
          const itemChunkDigests = itemChunks.map((ch) => computeItemsChunkDigest(ch));

          let dirtyIndices = itemChunks.map((_, idx) => idx);
          let shouldDeleteStale = prevChunks === undefined || prevChunks > itemChunks.length;

          if (prevChunks !== undefined && prevChunks > 0 && itemChunks.length > 0) {
            const existingChunkRows = await runSupabaseOp(
              `Hết thời gian kiểm tra phân mảnh phiếu ${code} trên Supabase.`,
              async () => {
                const { data, error } = await client
                  .from('vtp_receipt_item_chunks')
                  .select('chunk_index, digest')
                  .eq('workspace_id', WORKSPACE_ID)
                  .eq('kind', kind)
                  .eq('doc_id', docId)
                  .order('chunk_index', { ascending: true });
                if (error) throw error;
                return (data || []) as Array<{ chunk_index: number; digest?: string | null }>;
              }
            );
            const chunkDiff = diffReceiptChunkIndicesForUpload({
              chunkDigests: itemChunkDigests,
              existingRows: existingChunkRows
            });
            dirtyIndices = chunkDiff.dirtyIndices;
            shouldDeleteStale = chunkDiff.maxExistingChunkIndex >= itemChunks.length;
          }

          if (dirtyIndices.length > 0) {
            const chunkRows = dirtyIndices.map((idx) => {
              const chunkItems = itemChunks[idx];
              if (transferTracker.isActive()) {
                transferTracker.recordUpload(estimateCompactPayloadBytes(chunkItems));
              }
              return {
                workspace_id: WORKSPACE_ID,
                kind,
                doc_id: docId,
                chunk_index: idx,
                items: chunkItems,
                digest: itemChunkDigests[idx],
                updated_by_uid: userUid,
                updated_at: nowIso
              };
            });
            for (let i = 0; i < chunkRows.length; i += chunkWaveSize) {
              const slice = chunkRows.slice(i, i + chunkWaveSize);
              await runSupabaseOp(`Hết thời gian lưu chi tiết phiếu ${code} lên Supabase.`, async () => {
                const { error: chErr } = await client
                  .from('vtp_receipt_item_chunks')
                  .upsert(slice, {
                    onConflict: 'workspace_id,kind,doc_id,chunk_index'
                  });
                if (chErr) throw chErr;
              });
            }
          }
          if (shouldDeleteStale) {
            await runSupabaseOp(`Hết thời gian dọn phân mảnh cũ của phiếu ${code}.`, async () => {
              const { error: delErr } = await client
                .from('vtp_receipt_item_chunks')
                .delete()
                .eq('workspace_id', WORKSPACE_ID)
                .eq('kind', kind)
                .eq('doc_id', docId)
                .gte('chunk_index', itemChunks.length);
              if (delErr) throw delErr;
            });
          }
        }
        headerOnlySet.delete(code);
      }
    );
  }

  const indexChanged =
    existingIndex.length !== nextIndexEntries.length ||
    nextIndexEntries.some((e) => existingDigestByCode.get(normKey(e.code)) !== e.digest);
  const didPush = toUpload.length > 0 || indexChanged;

  const indexChunkCount =
    didPush || !prevIndexChunkCount
      ? await writeDomainChunks(
          indexDomain,
          nextIndexEntries,
          userUid,
          DOMAIN_CHUNK_SIZE,
          prevIndexChunkCount
        )
      : prevIndexChunkCount;
  return { pushed: didPush, indexChunkCount };
}

async function commitWorkspaceManifest(params: {
  expectedServerRevision: number;
  metaDigest: string;
  materialsDigest: string;
  materialsCount: number;
  materialsChunkCount: number;
  accountChunkCount: number;
  warehouseChunkCount: number;
  tombstoneChunkCount: number;
  inboundIndexChunkCount: number;
  outboundIndexChunkCount: number;
  bumpMetaRevision: boolean;
  bumpMaterialsRevision: boolean;
  userUid: string;
}): Promise<{ conflict: boolean; serverRevision: number }> {
  if (!supabase) return { conflict: false, serverRevision: params.expectedServerRevision };

  const { data, error } = await supabase.rpc('vtp_commit_manifest', {
    p_workspace_id: WORKSPACE_ID,
    p_expected_server_revision: params.expectedServerRevision,
    p_meta_digest: params.metaDigest,
    p_materials_digest: params.materialsDigest,
    p_materials_count: params.materialsCount,
    p_materials_chunk_count: params.materialsChunkCount,
    p_account_chunk_count: params.accountChunkCount,
    p_warehouse_chunk_count: params.warehouseChunkCount,
    p_tombstone_chunk_count: params.tombstoneChunkCount,
    p_inbound_index_chunk_count: params.inboundIndexChunkCount,
    p_outbound_index_chunk_count: params.outboundIndexChunkCount,
    p_bump_meta_revision: params.bumpMetaRevision,
    p_bump_materials_revision: params.bumpMaterialsRevision
  });

  if (!error && data) {
    const result = data as { conflict?: boolean; server_revision?: number; current_server_revision?: number };
    return {
      conflict: Boolean(result.conflict),
      serverRevision: Number(result.server_revision ?? result.current_server_revision ?? params.expectedServerRevision + 1)
    };
  }

  // Fallback direct update if RPC function was not installed yet
  const nextRev = Math.max(0, params.expectedServerRevision) + 1;
  const { error: updateErr } = await supabase
    .from('vtp_workspaces')
    .update({
      server_revision: nextRev,
      meta_digest: params.metaDigest,
      materials_digest: params.materialsDigest,
      materials_count: params.materialsCount,
      materials_chunk_count: params.materialsChunkCount,
      account_chunk_count: params.accountChunkCount,
      warehouse_chunk_count: params.warehouseChunkCount,
      tombstone_chunk_count: params.tombstoneChunkCount,
      inbound_index_chunk_count: params.inboundIndexChunkCount,
      outbound_index_chunk_count: params.outboundIndexChunkCount,
      updated_by_uid: params.userUid,
      updated_at: new Date().toISOString()
    })
    .eq('workspace_id', WORKSPACE_ID);

  if (updateErr) throw updateErr;
  return { conflict: false, serverRevision: nextRev };
}

// ============================================================================
// OSD PDF Attachments, Preferences, MGMER Overrides
// ============================================================================

async function getOsdPdfAttachmentInternal(osdId: string): Promise<string | null> {
  if (!supabase || !osdId || cloudConnectionPaused || isCloudCircuitOpen()) return null;
  const user = getCurrentSupabaseUser();
  if (!user) return null;

  try {
    const { data, error } = await supabase
      .from('vtp_osd_attachments')
      .select('chunk_index, data_chunk')
      .eq('workspace_id', WORKSPACE_ID)
      .eq('osd_id', osdId)
      .order('chunk_index', { ascending: true });

    if (error || !data || data.length === 0) return null;
    const joined = (data as Array<{ data_chunk?: string }>).map((r) => r.data_chunk || '').join('');
    if (joined) {
      StorageService.cacheOsdPdfAttachment(osdId, joined);
    }
    return joined || null;
  } catch {
    return null;
  }
}

async function pushSingleOsdAttachmentInternal(osdId: string, pdf: OsdPdfAttachment): Promise<void> {
  if (!supabase || !osdId || !pdf?.dataUrl || cloudConnectionPaused || isCloudCircuitOpen()) return;
  const user = getCurrentSupabaseUser();
  if (!user) return;

  const raw = pdf.dataUrl;
  const totalChunks = Math.max(1, Math.ceil(raw.length / OSD_PDF_CHUNK_CHARS));
  const nowIso = new Date().toISOString();
  const rows = [];
  for (let i = 0; i < totalChunks; i++) {
    rows.push({
      workspace_id: WORKSPACE_ID,
      osd_id: osdId,
      chunk_index: i,
      total_chunks: totalChunks,
      file_name: cleanStr(pdf.fileName, 200, 'attachment.pdf'),
      mime_type: cleanStr(pdf.fileType, 100, 'application/pdf'),
      size_bytes: Number(pdf.fileSize) || raw.length,
      data_chunk: raw.slice(i * OSD_PDF_CHUNK_CHARS, (i + 1) * OSD_PDF_CHUNK_CHARS),
      updated_by_uid: user.uid,
      updated_at: nowIso
    });
  }

  for (let i = 0; i < rows.length; i += 3) {
    const { error } = await supabase
      .from('vtp_osd_attachments')
      .upsert(rows.slice(i, i + 3), { onConflict: 'workspace_id,osd_id,chunk_index' });
    if (error) throw error;
  }

  await supabase
    .from('vtp_osd_attachments')
    .delete()
    .eq('workspace_id', WORKSPACE_ID)
    .eq('osd_id', osdId)
    .gte('chunk_index', totalChunks);
}

function attachUserPreferencesChannel(rawUserKey?: string): void {
  if (!supabase || cloudConnectionPaused || isCloudCircuitOpen()) return;
  const user = getCurrentSupabaseUser();
  if (!user) return;

  const prefKey = normalizeDashboardPrefKey(rawUserKey || getActiveDashboardPrefKey());
  if (!prefKey || prefKey === 'default') return;
  if (prefChannel && watchedPrefKey === prefKey) return;

  if (prefChannel) {
    void supabase.removeChannel(prefChannel);
    prefChannel = null;
  }

  watchedPrefKey = prefKey;
  prefChannel = supabase
    .channel(`vtp-pref-${prefKey}`)
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'vtp_user_preferences',
        filter: `workspace_id=eq.${WORKSPACE_ID}`
      },
      (payload) => {
        const row = payload.new as { pref_key?: string; payload?: unknown } | undefined;
        if (!row || row.pref_key !== prefKey || !row.payload) return;
        const sanitized = sanitizeDashboardLayout(row.payload);
        applyRemoteDashboardLayout(prefKey, sanitized);
      }
    )
    .subscribe();
}

async function syncUserPreferenceDoc(
  user: CloudAuthUser,
  rawUserKey?: string,
  options?: { pushConfig?: DashboardLayoutConfig; forcePull?: boolean }
): Promise<{ pulled: boolean; pushed: boolean }> {
  if (!supabase) return { pulled: false, pushed: false };
  const prefKey = normalizeDashboardPrefKey(rawUserKey || getActiveDashboardPrefKey());
  if (!prefKey || prefKey === 'default') return { pulled: false, pushed: false };

  let pulled = false;
  let pushed = false;

  const { data } = await supabase
    .from('vtp_user_preferences')
    .select('payload')
    .eq('workspace_id', WORKSPACE_ID)
    .eq('pref_key', prefKey)
    .maybeSingle();

  const remoteConfig = data?.payload ? sanitizeDashboardLayout(data.payload) : null;
  const localConfig = options?.pushConfig || loadDashboardLayout(prefKey);
  const localDirty = Boolean(options?.pushConfig) || isDashboardLayoutDirty(prefKey);
  const remoteUpdatedAt = Number(remoteConfig?.updatedAt) || 0;
  const localUpdatedAt = Number(localConfig?.updatedAt) || 0;

  if (remoteConfig && (!localDirty || options?.forcePull || remoteUpdatedAt > localUpdatedAt)) {
    const res = applyRemoteDashboardLayout(prefKey, remoteConfig);
    if (res.changed) pulled = true;
  }

  const finalLocal = options?.pushConfig || loadDashboardLayout(prefKey);
  const finalLocalUpdatedAt = Number(finalLocal?.updatedAt) || 0;
  const shouldPush =
    Boolean(options?.pushConfig) ||
    (localDirty && (!remoteConfig || finalLocalUpdatedAt >= remoteUpdatedAt)) ||
    (!remoteConfig && !isDefaultDashboardLayout(finalLocal));

  if (shouldPush) {
    const { error } = await supabase.from('vtp_user_preferences').upsert(
      {
        workspace_id: WORKSPACE_ID,
        pref_key: prefKey,
        payload: finalLocal,
        updated_by_uid: user.uid,
        updated_at: new Date().toISOString()
      },
      { onConflict: 'workspace_id,pref_key' }
    );
    if (!error) {
      markDashboardLayoutDirty(prefKey, false);
      pushed = true;
    }
  }

  return { pulled, pushed };
}

async function pullMgmerOverridesInternal(): Promise<boolean> {
  if (!supabase || cloudConnectionPaused || isCloudCircuitOpen()) return false;
  const user = getCurrentSupabaseUser();
  if (!user) return false;

  const pageSize = 1000;
  let offset = 0;
  const incoming: Record<string, MgmerOverride> = {};

  while (true) {
    const { data, error } = await supabase
      .from('vtp_mgmer_overrides')
      .select('pyc_key, payload')
      .eq('workspace_id', WORKSPACE_ID)
      .order('pyc_key', { ascending: true })
      .range(offset, offset + pageSize - 1);

    if (error || !data) return false;
    const rows = data as Array<{ pyc_key?: string; payload?: MgmerOverride }>;
    for (const row of rows) {
      if (row.pyc_key && row.payload) {
        incoming[normalizePycGroupKey(row.pyc_key)] = row.payload;
      }
    }
    if (rows.length < pageSize) break;
    offset += pageSize;
  }

  return StorageService.applyRemoteMgmerOverrides(incoming);
}

async function pushMgmerOverrideInternal(
  override: MgmerOverride
): Promise<{ synced: boolean; error?: string }> {
  if (!supabase || cloudConnectionPaused || isCloudCircuitOpen()) {
    return { synced: false, error: 'Supabase Cloud chưa sẵn sàng.' };
  }
  const user = getCurrentSupabaseUser();
  if (!user) {
    return { synced: false, error: 'Chưa đăng nhập Google qua Supabase Auth.' };
  }
  const pycKey = normalizePycGroupKey(override.pycGroupKey);
  if (!pycKey) return { synced: false, error: 'Thiếu mã nhóm PYC.' };

  try {
    const { error } = await supabase.from('vtp_mgmer_overrides').upsert(
      {
        workspace_id: WORKSPACE_ID,
        pyc_key: pycKey,
        payload: override,
        updated_by_uid: user.uid,
        updated_at: new Date().toISOString()
      },
      { onConflict: 'workspace_id,pyc_key' }
    );
    if (error) {
      if (isQuotaExceededError(error)) notifyCloudQuotaExceeded(300_000, error);
      return { synced: false, error: formatSupabaseDbError(error) };
    }
    return { synced: true };
  } catch (err) {
    return { synced: false, error: formatSupabaseDbError(err) };
  }
}

async function pushMgmerOverridesBatchInternal(
  overrides: MgmerOverride[]
): Promise<{ synced: boolean; count: number; error?: string }> {
  if (!Array.isArray(overrides) || overrides.length === 0) {
    return { synced: true, count: 0 };
  }
  if (!supabase || cloudConnectionPaused || isCloudCircuitOpen()) {
    return { synced: false, count: 0, error: 'Supabase Cloud chưa sẵn sàng.' };
  }
  const user = getCurrentSupabaseUser();
  if (!user) {
    return { synced: false, count: 0, error: 'Chưa đăng nhập Google qua Supabase Auth.' };
  }

  const nowIso = new Date().toISOString();
  const deduped = new Map<string, MgmerOverride>();
  for (const ov of overrides) {
    const pycKey = normalizePycGroupKey(ov.pycGroupKey);
    if (!pycKey) continue;
    deduped.set(pycKey, { ...ov, pycGroupKey: pycKey });
  }

  const rows = Array.from(deduped.entries()).map(([pycKey, payload]) => ({
    workspace_id: WORKSPACE_ID,
    pyc_key: pycKey,
    payload,
    updated_by_uid: user.uid,
    updated_at: nowIso
  }));

  if (rows.length === 0) {
    return { synced: false, count: 0, error: 'Thiếu mã nhóm PYC hợp lệ.' };
  }

  try {
    const { error } = await supabase
      .from('vtp_mgmer_overrides')
      .upsert(rows, { onConflict: 'workspace_id,pyc_key' });
    if (error) {
      if (isQuotaExceededError(error)) notifyCloudQuotaExceeded(300_000, error);
      return { synced: false, count: 0, error: formatSupabaseDbError(error) };
    }
    return { synced: true, count: rows.length };
  } catch (err) {
    return { synced: false, count: 0, error: formatSupabaseDbError(err) };
  }
}

// ============================================================================
// Exported SupabaseSyncService (drop-in replacement for FirestoreSyncService)
// ============================================================================

export const SupabaseSyncService = {
  init(callbacks: {
    onRemoteWorkspaceChange: () => void;
    onRemoteSessionSnapshot: (remoteData: Record<string, any>) => void;
    onRemoteOsdChange?: (remoteOsd: OsdReceipt[]) => void;
    isLocalSessionStillActive?: (sessionToken: string) => boolean;
    onCloudSessionReady?: () => void;
    onForceKickSession?: (kick: {
      reason: 'replaced' | 'disabled' | 'force_logout';
      deviceLabel?: string;
      loginAt?: string;
    }) => void;
  }): void {
    externalOnRemoteWorkspaceChange = callbacks.onRemoteWorkspaceChange;
    externalOnRemoteSessionSnapshot = callbacks.onRemoteSessionSnapshot;
    externalOnRemoteOsdChange = callbacks.onRemoteOsdChange || null;
    externalIsLocalSessionStillActive = callbacks.isLocalSessionStillActive || null;
    externalOnCloudSessionReady = callbacks.onCloudSessionReady || null;
    externalOnForceKickSession = callbacks.onForceKickSession || null;

    if (!receiptBeforeUpdateUnsub) {
      receiptBeforeUpdateUnsub = StorageService.onReceiptBeforeUpdate((payload) => {
        const isInbound = payload.kind === 'inbound';
        const headerOnlySet = isInbound ? headerOnlyInboundCodes : headerOnlyOutboundCodes;
        const code = normKey(payload.newCode || payload.oldCode);
        if (!code) return;
        if (!payload.itemsChanged) {
          headerOnlySet.add(code);
        } else {
          headerOnlySet.delete(code);
        }
      });
    }

    if (!quotaSubUnsub) {
      quotaSubUnsub = onCloudQuotaError((msg) => {
        pauseCloudConnection(msg, { quotaExceeded: true });
      });
    }

    if (!authSubUnsub) {
      authSubUnsub = onSupabaseAuthStateChange((user) => {
        if (!user) {
          verifiedWorkspaceUid = null;
          verifiedMemberUid = null;
          ensureWorkspaceInFlight = null;
          detachAllChannels();
          emitCloudState({
            authReady: true,
            status: cloudConnectionPaused ? 'paused' : 'disconnected',
            cloudEmail: null,
            cloudDisplayName: null,
            cloudUid: null
          });
          resolveAuthReadyWaiters();
          return;
        }

        const cp = readCheckpoint(user.uid);
        if (cp) {
          lastAppliedServerRev = cp.serverRevision;
          lastAppliedMetaDigest = cp.metaDigest;
          lastAppliedMaterialsDigest = cp.materialsDigest;
          lastSyncedOsdDigest = cp.osdDigest;
        }

        emitCloudState({
          authReady: true,
          cloudEmail: user.email,
          cloudDisplayName: user.displayName,
          cloudUid: user.uid,
          status: cloudConnectionPaused
            ? 'paused'
            : verifiedWorkspaceUid === user.uid
              ? 'connected'
              : 'connecting'
        });
        resolveAuthReadyWaiters();

        if (!cloudConnectionPaused && !isCloudCircuitOpen() && interactiveAuthDepth === 0) {
          void ensureWorkspaceReady(user)
            .then((ws) => {
              if (ws) {
                externalOnCloudSessionReady?.();
              }
            })
            .catch((err) => {
              emitCloudState({
                status: 'error',
                errorMessage: formatSupabaseDbError(err)
              });
            });
        }
      });
    }
  },

  getState(): CloudSyncSnapshotState {
    return { ...currentState };
  },

  isQuotaExhausted(): boolean {
    return isCloudQuotaExhausted() || currentState.quotaExceeded;
  },

  resetCircuitForManualRetry(): void {
    unpauseForManualRetry();
  },

  pauseManually(): string {
    return pauseCloudConnection(formatManualCloudPauseNotice(), { manual: true });
  },

  isManualPaused(): boolean {
    return cloudManualPaused;
  },

  isConnectionPaused(): boolean {
    return cloudConnectionPaused;
  },

  hasPendingGoogleRedirect(): boolean {
    return hasPendingGoogleRedirectFlag();
  },

  beginInteractiveAuth(): void {
    interactiveAuthDepth += 1;
  },

  endInteractiveAuth(): void {
    interactiveAuthDepth = Math.max(0, interactiveAuthDepth - 1);
    if (interactiveAuthDepth === 0 && deferredRemoteChangeDuringAuth) {
      deferredRemoteChangeDuringAuth = false;
      externalOnRemoteWorkspaceChange?.();
    }
  },

  isCloudConnected(): boolean {
    const user = getCurrentSupabaseUser();
    return Boolean(
      isSupabaseConfigured() &&
        user &&
        user.email &&
        verifiedWorkspaceUid === user.uid &&
        !cloudConnectionPaused &&
        !isCloudCircuitOpen()
    );
  },

  hasAuthenticatedCloudUser(): boolean {
    const user = getCurrentSupabaseUser();
    return Boolean(isSupabaseConfigured() && user && user.email);
  },

  canAttemptCloudAuth(): boolean {
    return Boolean(isSupabaseConfigured() && !isCloudCircuitOpen() && !cloudManualPaused);
  },

  async ensureReadyForAuth(timeoutMs = 5000): Promise<boolean> {
    if (!isSupabaseConfigured()) {
      emitCloudState({ authReady: true, status: 'disconnected' });
      return false;
    }

    if (!isSupabaseAuthInitialized()) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        initSupabaseAuthTracking(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        })
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    }

    const user = await ensureValidSupabaseSession(Math.min(timeoutMs, 6000));
    if (!user || !user.email) return false;
    if (cloudConnectionPaused || isCloudCircuitOpen()) return false;

    try {
      const ws = await withAsyncTimeout(
        ensureWorkspaceReady(user),
        timeoutMs,
        'Supabase Cloud phản hồi quá chậm.'
      );
      return Boolean(ws);
    } catch (err) {
      emitCloudState({
        status: 'error',
        errorMessage: formatSupabaseDbError(err)
      });
      return false;
    }
  },

  markTokenRevoked(sessionToken?: string | null): void {
    rememberRevokedCloudToken(sessionToken);
  },

  getTransferProgress(): SyncTransferProgress {
    return transferTracker.getSnapshot();
  },

  resetTransferProgressIfIdle(): void {
    transferTracker.resetIfIdle();
  },

  subscribeTransferProgress(listener: (progress: SyncTransferProgress) => void): () => void {
    return transferTracker.subscribe(listener);
  },

  subscribeState(listener: (state: CloudSyncSnapshotState) => void): () => void {
    stateListeners.add(listener);
    try {
      listener({ ...currentState });
    } catch {
      // ignore
    }
    return () => {
      stateListeners.delete(listener);
    };
  },

  markLocalMutation(
    kind: 'meta' | 'materials' | 'inbound' | 'outbound' | 'osd',
    codes?: string[],
    details?: { users?: boolean; warehouses?: boolean; tombstones?: boolean }
  ): void {
    const next = mergePendingOutboxMutation(pendingOutbox, kind, codes, details, Date.now());
    writePendingOutbox(next);
  },

  hasPendingOsdPush(): boolean {
    return Boolean(pendingOutbox.osd);
  },

  hasPendingLocalChanges(): boolean {
    return hasAnyPendingOutbox(pendingOutbox);
  },

  getLatestRemoteUpdatedAtMs(): number {
    return latestRemoteUpdatedAtMs;
  },

  isRealtimeWorkspaceAttached(): boolean {
    return Boolean(workspaceChannel);
  },

  hasUnappliedRemoteChanges(): boolean {
    return hasRemoteManifestChanged({
      remoteServerRev: latestRemoteServerRev,
      remoteMetaDigest: latestRemoteMetaDigest,
      remoteMaterialsDigest: latestRemoteMaterialsDigest,
      lastAppliedServerRev,
      lastAppliedMetaDigest,
      lastAppliedMaterialsDigest
    });
  },

  isWatchingSession(userKey?: string | null): boolean {
    if (!sessionChannel || !watchedSessionKey) return false;
    if (!userKey) return true;
    return normUserKey(watchedSessionKey) === normUserKey(userKey);
  },

  // Giữ tên hàm tương thích để không phá vỡ call-site hiện tại
  getCurrentCloudUser(): CloudAuthUser | null {
    return getCurrentSupabaseUser();
  },

  getCurrentFirebaseUser(): CloudAuthUser | null {
    return getCurrentSupabaseUser();
  },

  async consumePendingGoogleRedirect(): Promise<{
    hasResult: boolean;
    fbUser?: CloudAuthUser;
    forceLogoutOtherDevice?: boolean;
    redirectMode?: 'login' | 'cloud_connect';
    errorMessage?: string;
  }> {
    if (isInIframe()) {
      return { hasResult: false };
    }
    if (!isSupabaseConfigured()) {
      await ensureSupabaseRuntimeConfigLoaded();
    }
    if (!isSupabaseConfigured()) {
      return { hasResult: false };
    }
    const pendingMeta = peekPendingGoogleRedirectLogin();
    try {
      const user = await consumeSupabaseRedirectResult();
      const redirectErr = consumeLastRedirectAuthError();
      if (!user || !user.email) {
        if (redirectErr) {
          const msg = classifySupabaseAuthError(
            redirectErr,
            typeof window !== 'undefined' ? window.location.host : 'tên miền hiện tại'
          );
          emitCloudState({ status: 'disconnected', errorMessage: msg });
          return { hasResult: false, errorMessage: msg };
        }
        return { hasResult: false };
      }
      unpauseForManualRetry();
      emitCloudState({
        authReady: true,
        cloudEmail: user.email,
        cloudDisplayName: user.displayName,
        cloudUid: user.uid,
        errorMessage: null
      });
      return {
        hasResult: true,
        fbUser: user,
        forceLogoutOtherDevice: Boolean(pendingMeta?.forceLogoutOtherDevice),
        redirectMode: pendingMeta?.mode || 'login'
      };
    } finally {
      if (pendingMeta) {
        clearPendingGoogleRedirectLogin();
      }
    }
  },

  async authenticateGooglePopup(options?: {
    forceSelectAccount?: boolean;
    reuseExistingIfAvailable?: boolean;
    forceLogoutOtherDevice?: boolean;
    redirectMode?: 'login' | 'cloud_connect';
  }): Promise<{
    success: boolean;
    cloudReady: boolean;
    redirected?: boolean;
    fbUser?: CloudAuthUser;
    email?: string | null;
    displayName?: string | null;
    uid?: string | null;
    message: string;
  }> {
    if (!isSupabaseConfigured()) {
      await ensureSupabaseRuntimeConfigLoaded();
    }
    if (!isSupabaseConfigured()) {
      const msg =
        supabaseConfig.reason ||
        'Chưa cấu hình VITE_SUPABASE_URL và VITE_SUPABASE_ANON_KEY cho Supabase Auth.';
      emitCloudState({ status: 'disconnected', errorMessage: msg });
      return {
        success: false,
        cloudReady: false,
        message: msg
      };
    }

    this.beginInteractiveAuth();
    const shouldForcePicker = Boolean(options?.forceSelectAccount);
    try {
      let user: CloudAuthUser | null = null;
      const existing = getCurrentSupabaseUser();
      if (
        Boolean(options?.reuseExistingIfAvailable) &&
        !shouldForcePicker &&
        existing &&
        existing.email &&
        existing.emailVerified
      ) {
        user = existing;
      }

      if (!user) {
        emitCloudState({ status: 'connecting', errorMessage: null });
        const oauthRes = await signInWithGoogleSupabase({
          forceSelectAccount: shouldForcePicker || !existing,
          forceLogoutOtherDevice: Boolean(options?.forceLogoutOtherDevice),
          mode: options?.redirectMode || 'login'
        });
        if (oauthRes.redirected) {
          return {
            success: false,
            cloudReady: false,
            redirected: true,
            message: 'Đang chuyển hướng sang trang đăng nhập Google qua Supabase Auth...'
          };
        }
        user = oauthRes.user || null;
      }

      if (!user || !user.email) {
        const msg = 'Tài khoản Google không cung cấp địa chỉ email hợp lệ. Vui lòng chọn tài khoản Google khác.';
        emitCloudState({ status: 'disconnected', errorMessage: msg });
        return { success: false, cloudReady: false, message: msg };
      }

      emitCloudState({
        authReady: true,
        cloudEmail: user.email,
        cloudDisplayName: user.displayName,
        cloudUid: user.uid,
        errorMessage: null
      });

      return {
        success: true,
        cloudReady: !isCloudCircuitOpen(),
        fbUser: user,
        email: user.email,
        displayName: user.displayName,
        uid: user.uid,
        message: `Đã xác thực tài khoản Google (${user.email}) qua Supabase Auth thành công!`
      };
    } catch (err: any) {
      const host = typeof window !== 'undefined' ? window.location.hostname : 'tên miền hiện tại';
      const msg = classifySupabaseAuthError(err, host);
      const isClosedByUser =
        String(err?.code || '').includes('popup-closed-by-user') ||
        String(err?.message || '').toLowerCase().includes('popup closed');
      const isConnected = this.isCloudConnected();
      emitCloudState({
        status: isConnected ? 'connected' : 'disconnected',
        errorMessage: isClosedByUser ? null : msg
      });
      return { success: false, cloudReady: false, message: msg };
    } finally {
      this.endInteractiveAuth();
    }
  },

  async autoConnectIfPossible(): Promise<{ success: boolean; email?: string | null }> {
    if (cloudConnectionPaused || !isSupabaseConfigured()) {
      return { success: false };
    }
    if (this.isCloudConnected()) {
      if (deferredRemoteChangeDuringAuth || this.hasUnappliedRemoteChanges() || this.hasPendingLocalChanges()) {
        deferredRemoteChangeDuringAuth = false;
        externalOnRemoteWorkspaceChange?.();
      }
      return { success: true, email: getCurrentSupabaseUser()?.email };
    }

    const ok = await this.ensureReadyForAuth(isLikelyMobileDevice() ? 8000 : 6000);
    const user = getCurrentSupabaseUser();
    if (ok && user && user.email && !cloudConnectionPaused) {
      if (
        deferredRemoteChangeDuringAuth ||
        this.hasUnappliedRemoteChanges() ||
        this.hasPendingLocalChanges() ||
        !readCheckpoint(user.uid)
      ) {
        deferredRemoteChangeDuringAuth = false;
        externalOnRemoteWorkspaceChange?.();
      }
      return { success: true, email: user.email };
    }
    return { success: false };
  },

  async connectGoogleAccount(options?: {
    forceSelectAccount?: boolean;
    reuseExistingIfAvailable?: boolean;
    redirectMode?: 'login' | 'cloud_connect';
  }): Promise<{
    success: boolean;
    redirected?: boolean;
    paused?: boolean;
    email?: string | null;
    displayName?: string | null;
    message: string;
  }> {
    unpauseForManualRetry();
    const authRes = await this.authenticateGooglePopup({
      forceSelectAccount: options?.forceSelectAccount ?? false,
      reuseExistingIfAvailable: options?.reuseExistingIfAvailable ?? true,
      redirectMode: options?.redirectMode ?? 'cloud_connect'
    });
    if (authRes.redirected) {
      return { success: false, redirected: true, message: authRes.message };
    }
    if (!authRes.success || !authRes.fbUser) {
      return { success: false, message: authRes.message };
    }

    try {
      const ws = await ensureWorkspaceReady(authRes.fbUser, { bypassPaused: true });
      if (!ws) {
        return {
          success: false,
          message: 'Không thể khởi tạo không gian làm việc trên Supabase Cloud.'
        };
      }
      const syncRes = await this.reconcileWithCloudDetailed({ isManualTrigger: true });
      return {
        success: syncRes.ok,
        paused: syncRes.paused,
        email: authRes.fbUser.email,
        displayName: authRes.fbUser.displayName,
        message: syncRes.ok
          ? `Đã kết nối & đồng bộ Supabase Cloud thành công (${authRes.fbUser.email})!`
          : syncRes.errorMessage || 'Đã đăng nhập Google nhưng đồng bộ Supabase Cloud gặp sự cố.'
      };
    } catch (err) {
      const msg = formatSupabaseDbError(err);
      emitCloudState({ status: 'error', errorMessage: msg });
      return { success: false, message: msg };
    }
  },

  async disconnectGoogleAccount(): Promise<void> {
    detachAllChannels();
    verifiedWorkspaceUid = null;
    verifiedMemberUid = null;
    ensureWorkspaceInFlight = null;
    await signOutAndPurgeSupabaseAuth();
    emitCloudState({
      authReady: true,
      status: 'disconnected',
      cloudEmail: null,
      cloudDisplayName: null,
      cloudUid: null,
      errorMessage: null
    });
  },

  watchActiveSession(userKey: string | null): void {
    if (!supabase) return;
    if (!userKey) {
      if (sessionChannel) {
        void supabase.removeChannel(sessionChannel);
        sessionChannel = null;
      }
      watchedSessionKey = null;
      return;
    }

    const normTarget = normUserKey(userKey);
    if (sessionChannel && watchedSessionKey && normUserKey(watchedSessionKey) === normTarget) {
      return;
    }
    if (sessionChannel) {
      void supabase.removeChannel(sessionChannel);
      sessionChannel = null;
    }
    if (cloudConnectionPaused || isCloudCircuitOpen()) return;

    const sessionDocId = makeSafeDocId('sess', userKey);
    watchedSessionKey = userKey;
    sessionChannel = supabase
      .channel(`vtp-session-${sessionDocId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'vtp_sessions',
          filter: `workspace_id=eq.${WORKSPACE_ID}`
        },
        (payload) => {
          const row = payload.new as Record<string, any> | undefined;
          if (!row || row.session_doc_id !== sessionDocId) return;
          const mapped = mapSessionRowToRemoteSnapshot(row);
          if (mapped) {
            externalOnRemoteSessionSnapshot?.(mapped);
          }
        }
      )
      .subscribe();
  },

  async reconcileWithCloud(): Promise<boolean> {
    const res = await this.reconcileWithCloudDetailed();
    return res.ok;
  },

  async reconcileWithCloudDetailed(options?: {
    forceManifestRefresh?: boolean;
    onWorkDetected?: () => void;
    isManualTrigger?: boolean;
  }): Promise<{
    ok: boolean;
    pulledChanges: boolean;
    pushedChanges?: boolean;
    quotaExceeded?: boolean;
    paused?: boolean;
    errorMessage?: string;
  }> {
    if (!isSupabaseConfigured()) {
      return {
        ok: false,
        pulledChanges: false,
        pushedChanges: false,
        errorMessage: supabaseConfig.reason
      };
    }

    const isManual = Boolean(options?.isManualTrigger);
    if (shouldSkipAutoCloudActivity({ connectionPaused: cloudConnectionPaused, isManualTrigger: isManual })) {
      return {
        ok: false,
        pulledChanges: false,
        pushedChanges: false,
        paused: true,
        quotaExceeded: currentState.quotaExceeded,
        errorMessage: currentState.errorMessage || cloudPauseReason || undefined
      };
    }
    if (isManual && cloudConnectionPaused) {
      unpauseForManualRetry();
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      const msg = pauseCloudConnection('Thiết bị đang ngoại tuyến (Offline).');
      return { ok: false, pulledChanges: false, pushedChanges: false, paused: true, errorMessage: msg };
    }

    if (reconcileInFlight) {
      return reconcileInFlight;
    }

    const run = async () => {
      const user = await ensureValidSupabaseSession(6000);
      if (!user || !user.email) {
        return {
          ok: false,
          pulledChanges: false,
          pushedChanges: false,
          errorMessage: 'Chưa đăng nhập tài khoản Google qua Supabase Auth.'
        };
      }

      transferTracker.begin();
      let pulledChanges = false;
      let pushedChanges = false;

      try {
        const wsManifest = await ensureWorkspaceReady(user, { bypassPaused: isManual });
        if (!wsManifest) {
          return {
            ok: false,
            pulledChanges: false,
            pushedChanges: false,
            errorMessage: 'Không thể truy cập dữ liệu không gian làm việc trên Supabase.'
          };
        }

        const outboxAtStart = pendingOutbox;
        const localUsers = StorageService.getUsers();
        const localWhs = StorageService.getWarehouses();
        const localTombstones = StorageService.getTombstones();
        const localOsd = StorageService.getOsdReceipts();
        const localIn = StorageService.getInboundReceipts();
        const localOut = StorageService.getOutboundReceipts();
        const localMats = StorageService.getMaterials();

        const localDigests = {
          u: computeUsersDomainDigest(localUsers),
          w: computeWarehousesDomainDigest(localWhs),
          t: computeTombstonesDomainDigest(localTombstones),
          o: computeOsdDomainDigest(localOsd),
          in: computeInboundDomainDigest(localIn),
          out: computeOutboundDomainDigest(localOut),
          materials: computeMaterialsDigest(localMats)
        };

        const cp = readCheckpoint(user.uid);
        const checkpointMatchesServer = Boolean(
          cp &&
            cp.serverRevision === Number(wsManifest.server_revision) &&
            cp.metaDigest === wsManifest.meta_digest &&
            cp.materialsDigest === wsManifest.materials_digest
        );

        const plan = computeDomainSyncPlan({
          remoteMetaDigest: wsManifest.meta_digest,
          remoteMaterialsDigest: wsManifest.materials_digest,
          remoteCounts: {
            accountChunkCount: Number(wsManifest.account_chunk_count) || 0,
            warehouseChunkCount: Number(wsManifest.warehouse_chunk_count) || 0,
            tombstoneChunkCount: Number(wsManifest.tombstone_chunk_count) || 0,
            inboundIndexChunkCount: Number(wsManifest.inbound_index_chunk_count) || 0,
            outboundIndexChunkCount: Number(wsManifest.outbound_index_chunk_count) || 0,
            materialsChunkCount: Number(wsManifest.materials_chunk_count) || 0
          },
          localDigests,
          localCounts: {
            users: localUsers.length,
            warehouses: localWhs.length,
            inbound: localIn.length,
            outbound: localOut.length,
            materials: localMats.length
          },
          dirty: {
            users: outboxAtStart.users,
            warehouses: outboxAtStart.warehouses,
            tombstones: outboxAtStart.tombstones,
            osd: outboxAtStart.osd,
            inbound: outboxAtStart.inbound,
            outbound: outboxAtStart.outbound,
            materials: outboxAtStart.materials
          },
          adminMissingPii:
            isCloudAdmin(user) && localUsers.some((u) => Boolean(u.emailDigest) && !u.email),
          checkpointMatchesServer,
          lastSyncedOsdDigest
        });

        const forceRefresh = Boolean(options?.forceManifestRefresh);
        const remoteV2Early = parseMetaDigestV2(wsManifest.meta_digest);
        const effectivePullUsers =
          plan.pullUsers || (forceRefresh && (Number(wsManifest.account_chunk_count) || 0) > 0);
        const effectivePullWarehouses =
          plan.pullWarehouses ||
          (forceRefresh && (Number(wsManifest.warehouse_chunk_count) || 0) > 0);
        const effectivePullTombstones =
          plan.pullTombstones ||
          (forceRefresh && (Number(wsManifest.tombstone_chunk_count) || 0) > 0);
        const effectivePullOsd = plan.pullOsd || forceRefresh;
        const effectivePullInbound =
          plan.pullInbound ||
          (forceRefresh && (Number(wsManifest.inbound_index_chunk_count) || 0) > 0);
        const effectivePullOutbound =
          plan.pullOutbound ||
          (forceRefresh && (Number(wsManifest.outbound_index_chunk_count) || 0) > 0);
        const remoteMaterialsCount = Number(wsManifest.materials_count) || 0;
        const effectivePullMaterials =
          plan.pullMaterials ||
          (forceRefresh &&
            (Number(wsManifest.materials_chunk_count) || 0) > 0 &&
            (localMats.length !== remoteMaterialsCount ||
              wsManifest.materials_digest !== localDigests.materials));
        const effectivePullMgmer =
          forceRefresh || isManual || plan.pullInbound || plan.pullOutbound;

        if (!plan.anyWorkNeeded && !forceRefresh) {
          if (!checkpointMatchesServer) {
            writeCheckpoint(user.uid, {
              serverRevision: Number(wsManifest.server_revision) || 0,
              metaDigest: wsManifest.meta_digest,
              materialsDigest: wsManifest.materials_digest,
              osdDigest: localDigests.o,
              syncedAtMs: Date.now()
            });
          }
          emitCloudState({ status: 'connected', lastSyncedAt: Date.now(), errorMessage: null });
          return { ok: true, pulledChanges: false, pushedChanges: false };
        }

        options?.onWorkDetected?.();

        // 1. PULL remote changes (tombstones/users/warehouses first so deletes apply cleanly, then heavy domains in bounded parallel)
        const needBaseMeta =
          effectivePullUsers || effectivePullWarehouses || effectivePullTombstones;
        if (needBaseMeta) {
          const metaPulled = await pullMetaFromCloud(user, {
            pullUsers: effectivePullUsers,
            pullWarehouses: effectivePullWarehouses,
            pullTombstones: effectivePullTombstones,
            pullOsd: false,
            replaceTombstones: effectivePullTombstones && !outboxAtStart.tombstones,
            replaceUsers: effectivePullUsers && !outboxAtStart.users,
            replaceWarehouses: effectivePullWarehouses && !outboxAtStart.warehouses
          });
          if (metaPulled) pulledChanges = true;
        }

        const pullTasks: Array<() => Promise<boolean>> = [];
        if (effectivePullOsd) {
          pullTasks.push(() =>
            pullMetaFromCloud(user, {
              pullUsers: false,
              pullWarehouses: false,
              pullTombstones: false,
              pullOsd: true,
              osdPruneOptions: {
                pruneMissingAuthoritative: !outboxAtStart.osd,
                expectedRemoteCount: remoteV2Early
                  ? extractCountFromDigestPart(remoteV2Early.o)
                  : -1
              }
            })
          );
        }
        if (effectivePullInbound) {
          pullTasks.push(() =>
            pullReceiptsDomain('inbound', {
              dirtyFlag: outboxAtStart.inbound,
              dirtyCodes: outboxAtStart.inboundCodes
            })
          );
        }
        if (effectivePullOutbound) {
          pullTasks.push(() =>
            pullReceiptsDomain('outbound', {
              dirtyFlag: outboxAtStart.outbound,
              dirtyCodes: outboxAtStart.outboundCodes
            })
          );
        }
        if (effectivePullMaterials) {
          pullTasks.push(async () => {
            const fetched = await fetchMaterialsChunksIncremental(
              localMats.length,
              remoteMaterialsCount
            );
            if (fetched.mode === 'skip' || fetched.items.length === 0) {
              return false;
            }
            const authoritativeCodes = new Set<string>();
            for (const m of fetched.items) {
              const key = normKey(m.code || m.id);
              if (key) authoritativeCodes.add(key);
            }
            const { allowPrune, protectedCodes } = computeProtectedLocalCodes(
              Boolean(outboxAtStart.materials),
              outboxAtStart.materialCodes
            );
            return StorageService.applyRemoteMaterials(
              fetched.items,
              StorageService.getTombstones().materials,
              fetched.mode === 'full'
                ? {
                    authoritativeCodes,
                    protectedCodes,
                    pruneMissingAuthoritative: allowPrune
                  }
                : undefined
            );
          });
        }
        if (effectivePullMgmer) {
          pullTasks.push(() => pullMgmerOverridesInternal());
        }

        if (pullTasks.length > 0) {
          const pullResults = await runWithConcurrencyLimit(
            pullTasks,
            isLikelyMobileDevice() ? 2 : 3,
            (task) => task()
          );
          if (pullResults.some(Boolean)) {
            pulledChanges = true;
          }
        }

        // 2. Recompute post-merge local state & PUSH any local changes
        const mergedUsers = StorageService.getUsers();
        const mergedWhs = StorageService.getWarehouses();
        const mergedTombstones = StorageService.getTombstones();
        const mergedOsd = StorageService.getOsdReceipts();
        const mergedIn = StorageService.getInboundReceipts();
        const mergedOut = StorageService.getOutboundReceipts();
        const mergedMats = StorageService.getMaterials();

        const nextDigests = {
          u: computeUsersDomainDigest(mergedUsers),
          w: computeWarehousesDomainDigest(mergedWhs),
          t: computeTombstonesDomainDigest(mergedTombstones),
          o: computeOsdDomainDigest(mergedOsd),
          in: computeInboundDomainDigest(mergedIn),
          out: computeOutboundDomainDigest(mergedOut),
          materials: computeMaterialsDigest(mergedMats)
        };

        let accountChunkCount = Number(wsManifest.account_chunk_count) || 0;
        let warehouseChunkCount = Number(wsManifest.warehouse_chunk_count) || 0;
        let tombstoneChunkCount = Number(wsManifest.tombstone_chunk_count) || 0;
        let inboundIndexChunkCount = Number(wsManifest.inbound_index_chunk_count) || 0;
        let outboundIndexChunkCount = Number(wsManifest.outbound_index_chunk_count) || 0;
        let materialsChunkCount = Number(wsManifest.materials_chunk_count) || 0;

        let bumpMeta = false;
        let bumpMaterials = false;
        const pushedDomains: PushedDomainsMap = {
          users: false,
          warehouses: false,
          tombstones: false,
          osd: false,
          inbound: false,
          outbound: false,
          materials: false
        };

        if (plan.pushUsers || (mergedUsers.length > 0 && accountChunkCount === 0)) {
          const sharedUsers = mergedUsers.map(stripUserPiiForSharedChunk);
          accountChunkCount = await writeDomainChunks(
            'users',
            sharedUsers,
            user.uid,
            DOMAIN_CHUNK_SIZE,
            accountChunkCount
          );
          if (isCloudAdmin(user)) {
            const piiRows = mergedUsers
              .filter((u) => Boolean(u.email))
              .map((u) => ({ id: u.id, email: u.email }));
            await writeDomainChunks('users_pii', piiRows, user.uid, DOMAIN_CHUNK_SIZE);
          }
          pushedDomains.users = true;
          pushedChanges = true;
          bumpMeta = true;
        }

        if (plan.pushWarehouses || (mergedWhs.length > 0 && warehouseChunkCount === 0)) {
          warehouseChunkCount = await writeDomainChunks(
            'warehouses',
            mergedWhs,
            user.uid,
            DOMAIN_CHUNK_SIZE,
            warehouseChunkCount
          );
          pushedDomains.warehouses = true;
          pushedChanges = true;
          bumpMeta = true;
        }

        if (plan.pushTombstones) {
          await runSupabaseOp('Hết thời gian lưu dữ liệu xóa (tombstones) lên Supabase.', async () => {
            const { error: tombErr } = await supabase!.from('vtp_domain_chunks').upsert(
              {
                workspace_id: WORKSPACE_ID,
                domain: 'tombstones',
                chunk_id: 'chunk_0000',
                payload: { tombstones: mergedTombstones },
                digest: nextDigests.t,
                updated_by_uid: user.uid,
                updated_at: new Date().toISOString()
              },
              { onConflict: 'workspace_id,domain,chunk_id' }
            );
            if (tombErr) throw tombErr;
          });
          tombstoneChunkCount = 1;
          pushedDomains.tombstones = true;
          pushedChanges = true;
          bumpMeta = true;
        }

        if (plan.pushOsd) {
          const cleanOsd = mergedOsd.map(stripOsdPdfData);
          await writeDomainChunks('osd', cleanOsd, user.uid, DOMAIN_CHUNK_SIZE);
          pushedDomains.osd = true;
          pushedChanges = true;
          bumpMeta = true;
        }

        if (plan.pushInbound || (mergedIn.length > 0 && inboundIndexChunkCount === 0)) {
          const res = await pushReceiptsDomain(
            'inbound',
            user.uid,
            outboxAtStart.inboundCodes,
            inboundIndexChunkCount
          );
          inboundIndexChunkCount = res.indexChunkCount;
          if (res.pushed) {
            pushedDomains.inbound = true;
            pushedChanges = true;
          }
        }

        if (plan.pushOutbound || (mergedOut.length > 0 && outboundIndexChunkCount === 0)) {
          const res = await pushReceiptsDomain(
            'outbound',
            user.uid,
            outboxAtStart.outboundCodes,
            outboundIndexChunkCount
          );
          outboundIndexChunkCount = res.indexChunkCount;
          if (res.pushed) {
            pushedDomains.outbound = true;
            pushedChanges = true;
          }
        }

        const needPushMaterials =
          (plan.pushMaterials && nextDigests.materials !== wsManifest.materials_digest) ||
          (mergedMats.length > 0 && materialsChunkCount === 0);
        if (needPushMaterials) {
          const stableMaterials = buildStableMaterialChunks({
            items: mergedMats,
            getCode: (m) => m.code || m.id,
            prevChunkIndexByCode: materialChunkIndexByCode,
            maxItemsPerChunk: DOMAIN_CHUNK_SIZE,
            maxBytesPerChunk: 500_000,
            existingCloudChunkCount: materialsChunkCount
          });
          materialsChunkCount = await writeDomainChunks(
            'materials',
            mergedMats,
            user.uid,
            DOMAIN_CHUNK_SIZE,
            materialsChunkCount,
            {
              preChunked: {
                chunks: stableMaterials.chunks,
                chunkDigests: stableMaterials.chunkDigests
              },
              onSyncedDigests: (nextDigestMap) => {
                materialChunkIndexByCode = stableMaterials.nextChunkIndexByCode;
                writeMaterialsChunkDigestCache(nextDigestMap);
              }
            }
          );
          pushedDomains.materials = true;
          pushedChanges = true;
          bumpMaterials = true;
        }

        const remoteV2 = parseMetaDigestV2(wsManifest.meta_digest);
        const committedMetaParts = buildCommittedMetaDigestParts({
          remoteV2,
          nextDigests,
          pushedDomains
        });
        const nextMetaDigest = encodeMetaDigestV2(committedMetaParts);
        const committedMaterialsDigest = pushedDomains.materials
          ? nextDigests.materials
          : wsManifest.materials_digest || nextDigests.materials;
        const committedMaterialsCount = pushedDomains.materials
          ? mergedMats.length
          : Number(wsManifest.materials_count) || mergedMats.length;

        let finalServerRev = Number(wsManifest.server_revision) || 0;
        let finalManifestMetaDigest = wsManifest.meta_digest;
        let finalManifestMaterialsDigest = wsManifest.materials_digest;
        if (shouldCommitWorkspaceManifest({ pushedChanges, pushedDomains })) {
          const commitRes = await commitWorkspaceManifest({
            expectedServerRevision: finalServerRev,
            metaDigest: nextMetaDigest,
            materialsDigest: committedMaterialsDigest,
            materialsCount: committedMaterialsCount,
            materialsChunkCount,
            accountChunkCount,
            warehouseChunkCount,
            tombstoneChunkCount,
            inboundIndexChunkCount,
            outboundIndexChunkCount,
            bumpMetaRevision: bumpMeta,
            bumpMaterialsRevision: bumpMaterials,
            userUid: user.uid
          });
          if (commitRes.conflict) {
            return {
              ok: false,
              pulledChanges,
              pushedChanges,
              errorMessage: 'Có thay đổi mới từ thiết bị khác trên Supabase Cloud. Hệ thống sẽ thử đồng bộ lại.'
            };
          }
          finalServerRev = commitRes.serverRevision;
          finalManifestMetaDigest = nextMetaDigest;
          finalManifestMaterialsDigest = committedMaterialsDigest;
        }

        const outboxChangedDuringSync = pendingOutbox.updatedAtMs !== outboxAtStart.updatedAtMs;
        if (!outboxChangedDuringSync) {
          writePendingOutbox(
            clearPendingOutboxDomains(pendingOutbox, {
              users: !plan.pushUsers || pushedDomains.users,
              warehouses: !plan.pushWarehouses || pushedDomains.warehouses,
              tombstones: !plan.pushTombstones || pushedDomains.tombstones,
              osd: !plan.pushOsd || pushedDomains.osd,
              materials: !plan.pushMaterials || Boolean(pushedDomains.materials),
              inbound: !plan.pushInbound || pushedDomains.inbound,
              outbound: !plan.pushOutbound || pushedDomains.outbound
            })
          );
        }

        if (!outboxChangedDuringSync) {
          writeCheckpoint(user.uid, {
            serverRevision: finalServerRev,
            metaDigest: finalManifestMetaDigest,
            materialsDigest: finalManifestMaterialsDigest,
            osdDigest: nextDigests.o,
            syncedAtMs: Date.now()
          });
        }

        // Sync active dashboard preferences quietly
        void syncUserPreferenceDoc(user).catch(() => {});

        clearCloudQuotaExhaustedFlag();
        emitCloudState({
          status: 'connected',
          lastSyncedAt: Date.now(),
          errorMessage: null,
          quotaExceeded: false
        });

        return { ok: true, pulledChanges, pushedChanges };
      } catch (err) {
        if (isQuotaExceededError(err)) {
          const msg = notifyCloudQuotaExceeded(300_000, err);
          return {
            ok: false,
            pulledChanges,
            pushedChanges,
            quotaExceeded: true,
            paused: true,
            errorMessage: msg
          };
        }
        const msg = formatSupabaseDbError(err);
        emitCloudState({
          status: isSupabaseSchemaMissingError(err) ? 'error' : currentState.status,
          errorMessage: msg
        });
        return { ok: false, pulledChanges, pushedChanges, errorMessage: msg };
      } finally {
        transferTracker.end();
      }
    };

    reconcileInFlight = run().finally(() => {
      reconcileInFlight = null;
    });
    return reconcileInFlight;
  },

  async syncActiveSessionToCloudIfConnected(session: ActiveUserSession): Promise<void> {
    if (!supabase || cloudConnectionPaused || isCloudCircuitOpen()) return;
    const user = getCurrentSupabaseUser();
    if (!user || !user.email) return;

    try {
      const userKey = resolveConsistentSessionKey({
        fallbackKey: session.userKey || session.username,
        firebaseEmail: user.email
      });
      const sessionDocId = makeSafeDocId('sess', userKey);
      const nowMs = Date.now();
      await supabase.from('vtp_sessions').upsert(
        {
          workspace_id: WORKSPACE_ID,
          session_doc_id: sessionDocId,
          user_key: cleanStr(userKey, 160, 'user'),
          user_id: cleanStr(session.userId, 160, 'user-0'),
          username: cleanStr(session.username, 160, 'user'),
          session_token: cleanStr(session.sessionToken, 200, ''),
          issued_at_ms: getClientSessionIssuedAtMs(session) || nowMs,
          device_id: cleanStr(session.deviceId, 160, ''),
          device_label: cleanStr(session.deviceLabel, 200, 'Thiết bị Web'),
          login_at: cleanStr(session.loginAt, 64, new Date(nowMs).toISOString()),
          last_seen_at: nowMs,
          updated_by_uid: user.uid,
          updated_at: new Date(nowMs).toISOString()
        },
        { onConflict: 'workspace_id,session_doc_id' }
      );
      this.watchActiveSession(userKey);
    } catch {
      // ignore transient error
    }
  },

  async loginWithCloud(
    username: string,
    password: string,
    deviceId: string,
    deviceLabel: string,
    forceLogoutOtherDevice: boolean
  ): Promise<{
    handled: boolean;
    success: boolean;
    conflict?: boolean;
    activeSession?: ActiveUserSession;
    user?: User;
    session?: ActiveUserSession;
    replacedSession?: ActiveUserSession;
    message: string;
  }> {
    if (!supabase || isCloudCircuitOpen()) {
      return { handled: false, success: false, message: '' };
    }
    const user = await ensureValidSupabaseSession(5000);
    if (!user || !user.email) {
      return { handled: false, success: false, message: '' };
    }

    try {
      if (cloudConnectionPaused && !isCloudQuotaExhausted()) {
        unpauseForManualRetry();
      }
      const ws = await ensureWorkspaceReady(user, { bypassPaused: true });
      if (!ws) return { handled: false, success: false, message: '' };

      const loginFlags = computeLoginMetaPullFlags({
        remoteMetaDigest: ws.meta_digest,
        accountChunkCount: Number(ws.account_chunk_count) || 0,
        tombstoneChunkCount: Number(ws.tombstone_chunk_count) || 0,
        localUsers: StorageService.getUsers(),
        localTombstones: StorageService.getTombstones(),
        isAdmin: isCloudAdmin(user)
      });
      if (loginFlags.pullUsers || loginFlags.pullTombstones) {
        await pullMetaFromCloud(user, {
          pullUsers: loginFlags.pullUsers,
          pullWarehouses: false,
          pullTombstones: loginFlags.pullTombstones,
          pullOsd: false,
          replaceTombstones: loginFlags.pullTombstones && !pendingOutbox.tombstones,
          replaceUsers: loginFlags.pullUsers && !pendingOutbox.users
        });
      }

      const matched = findMatchingUser(StorageService.getUsers(), username);
      if (!matched) {
        return {
          handled: true,
          success: false,
          message: `Tài khoản "${username}" không tồn tại trong hệ thống.`
        };
      }
      if (!matched.isActive) {
        return {
          handled: true,
          success: false,
          message: 'Tài khoản của bạn đã bị khóa bởi Quản trị viên.'
        };
      }
      if (!isPasswordMatch(matched.password, password)) {
        return {
          handled: true,
          success: false,
          message: 'Mật khẩu đăng nhập không chính xác.'
        };
      }

      const userKey = resolveConsistentSessionKey({ user: matched, firebaseEmail: user.email });
      const sessionDocId = makeSafeDocId('sess', userKey);
      const { data: existingRow } = await supabase
        .from('vtp_sessions')
        .select('*')
        .eq('workspace_id', WORKSPACE_ID)
        .eq('session_doc_id', sessionDocId)
        .maybeSingle();

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      if (
        existingRow &&
        existingRow.session_token &&
        !revokedCloudSessionTokens.has(String(existingRow.session_token)) &&
        existingRow.device_id !== deviceId &&
        isSessionHeartbeatFresh(nowMs, Number(existingRow.last_seen_at) || 0, ACTIVE_SESSION_TTL_MS) &&
        !forceLogoutOtherDevice
      ) {
        const activeSession: ActiveUserSession = {
          userId: String(existingRow.user_id || matched.id),
          username: String(existingRow.username || matched.username),
          userKey,
          sessionToken: String(existingRow.session_token),
          deviceId: String(existingRow.device_id || ''),
          deviceLabel: String(existingRow.device_label || 'Thiết bị khác'),
          loginAt: String(existingRow.login_at || nowIso),
          lastSeenAt: Number(existingRow.last_seen_at) || nowMs,
          issuedAtMs: Number(existingRow.issued_at_ms) || nowMs
        };
        return {
          handled: true,
          success: false,
          conflict: true,
          activeSession,
          user: matched,
          message: `Tài khoản "${matched.fullName}" đang đăng nhập trên "${activeSession.deviceLabel}".`
        };
      }

      const issuedAtMs =
        Math.max(
          nowMs,
          Number(existingRow?.issued_at_ms) || 0,
          Number(existingRow?.revoked_before_ms) || 0
        ) + 1;
      const sessionToken = `cloud.${issuedAtMs}.${Math.random().toString(36).slice(2, 12)}`;
      const newSession: ActiveUserSession = {
        userId: matched.id,
        username: matched.username,
        userKey,
        sessionToken,
        deviceId,
        deviceLabel,
        loginAt: nowIso,
        lastSeenAt: nowMs,
        issuedAtMs
      };

      const { error: upsertErr } = await supabase.from('vtp_sessions').upsert(
        {
          workspace_id: WORKSPACE_ID,
          session_doc_id: sessionDocId,
          user_key: cleanStr(userKey, 160, 'user'),
          user_id: cleanStr(matched.id, 160, 'user-0'),
          username: cleanStr(matched.username, 160, 'user'),
          session_token: sessionToken,
          issued_at_ms: issuedAtMs,
          device_id: cleanStr(deviceId, 160, ''),
          device_label: cleanStr(deviceLabel, 200, 'Thiết bị Web'),
          login_at: nowIso,
          last_seen_at: nowMs,
          revoked_before_ms: forceLogoutOtherDevice ? issuedAtMs - 1 : Number(existingRow?.revoked_before_ms) || 0,
          force_logout_device_label: forceLogoutOtherDevice ? cleanStr(deviceLabel, 200, 'Thiết bị mới') : '',
          force_logout_at: forceLogoutOtherDevice ? nowIso : '',
          updated_by_uid: user.uid,
          updated_at: nowIso
        },
        { onConflict: 'workspace_id,session_doc_id' }
      );
      if (upsertErr) throw upsertErr;

      this.watchActiveSession(userKey);
      return {
        handled: true,
        success: true,
        user: matched,
        session: newSession,
        message: 'Đăng nhập qua Supabase Cloud thành công!'
      };
    } catch (err) {
      console.warn('Supabase loginWithCloud fallback:', err);
      return { handled: false, success: false, message: '' };
    }
  },

  async loginWithGoogleIdentityOnCloud(
    fbUser: CloudAuthUser,
    deviceId: string,
    deviceLabel: string,
    forceLogoutOtherDevice: boolean,
    timeoutMs = 12000
  ): Promise<{
    handled: boolean;
    success: boolean;
    conflict?: boolean;
    locked?: boolean;
    activeSession?: ActiveUserSession;
    user?: User;
    session?: ActiveUserSession;
    replacedSession?: ActiveUserSession;
    message: string;
  }> {
    if (!supabase || isCloudCircuitOpen() || !fbUser || !fbUser.email || !fbUser.emailVerified) {
      return { handled: false, success: false, message: '' };
    }

    if (cloudConnectionPaused && !isCloudQuotaExhausted()) {
      unpauseForManualRetry();
    }

    try {
      const validUser = await ensureValidSupabaseSession(Math.min(timeoutMs, 8000));
      const activeUser = validUser && validUser.email ? validUser : fbUser;

      const ws = await withAsyncTimeout(
        ensureWorkspaceReady(activeUser, { bypassPaused: true }),
        timeoutMs,
        'Supabase Cloud phản hồi quá chậm khi xác thực tài khoản Google.'
      );
      if (!ws) {
        return { handled: false, success: false, message: '' };
      }

      const preResolved = resolveGoogleUserRecord(StorageService.getUsers(), {
        email: fbUser.email,
        displayName: fbUser.displayName,
        uid: fbUser.uid
      });

      const loginFlags = computeLoginMetaPullFlags({
        remoteMetaDigest: ws.meta_digest,
        accountChunkCount: Number(ws.account_chunk_count) || 0,
        tombstoneChunkCount: Number(ws.tombstone_chunk_count) || 0,
        localUsers: StorageService.getUsers(),
        localTombstones: StorageService.getTombstones(),
        isAdmin: isCloudAdmin(fbUser),
        targetUserMatchedLocally: preResolved.allowed && !preResolved.isNew
      });

      if (loginFlags.pullUsers || loginFlags.pullTombstones) {
        await withAsyncTimeout(
          pullMetaFromCloud(fbUser, {
            pullUsers: loginFlags.pullUsers,
            pullWarehouses: false,
            pullTombstones: loginFlags.pullTombstones,
            pullOsd: false,
            replaceTombstones: loginFlags.pullTombstones && !pendingOutbox.tombstones,
            replaceUsers: loginFlags.pullUsers && !pendingOutbox.users
          }),
          timeoutMs,
          'Quá thời gian tải danh sách tài khoản từ Supabase Cloud.'
        );
      }

      let resolved = resolveGoogleUserRecord(StorageService.getUsers(), {
        email: fbUser.email,
        displayName: fbUser.displayName,
        uid: fbUser.uid
      });

      if (!resolved.allowed && (!loginFlags.pullUsers || !loginFlags.pullTombstones)) {
        await withAsyncTimeout(
          pullMetaFromCloud(fbUser, {
            pullUsers: true,
            pullWarehouses: false,
            pullTombstones: true,
            pullOsd: false,
            replaceTombstones: !pendingOutbox.tombstones,
            replaceUsers: !pendingOutbox.users
          }),
          timeoutMs,
          'Quá thời gian xác minh lại danh sách tài khoản từ Supabase Cloud.'
        );
        resolved = resolveGoogleUserRecord(StorageService.getUsers(), {
          email: fbUser.email,
          displayName: fbUser.displayName,
          uid: fbUser.uid
        });
      }

      if (!resolved.allowed) {
        const isLocked = resolved.user ? !resolved.user.isActive : false;
        await this.disconnectGoogleAccount().catch(() => {});
        return {
          handled: true,
          success: false,
          locked: isLocked,
          message:
            resolved.message ||
            'Tài khoản Google này chưa được Quản trị viên cấp quyền truy cập hệ thống.'
        };
      }

      const matched = StorageService.upsertGoogleUser(resolved.user, {
        clearTombstones: isCloudAdmin(fbUser)
      });
      if (resolved.isNew || resolved.mutated) {
        this.markLocalMutation('meta', [matched.id], { users: true });
      }

      const userKey = resolveConsistentSessionKey({
        user: matched,
        email: fbUser.email,
        firebaseEmail: fbUser.email
      });
      const sessionDocId = makeSafeDocId('sess', userKey);

      const { data: existingRow } = await supabase
        .from('vtp_sessions')
        .select('*')
        .eq('workspace_id', WORKSPACE_ID)
        .eq('session_doc_id', sessionDocId)
        .maybeSingle();

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      if (
        existingRow &&
        existingRow.session_token &&
        !revokedCloudSessionTokens.has(String(existingRow.session_token)) &&
        existingRow.device_id !== deviceId &&
        isSessionHeartbeatFresh(nowMs, Number(existingRow.last_seen_at) || 0, ACTIVE_SESSION_TTL_MS) &&
        !forceLogoutOtherDevice
      ) {
        const activeSession: ActiveUserSession = {
          userId: String(existingRow.user_id || matched.id),
          username: String(existingRow.username || matched.username),
          userKey,
          sessionToken: String(existingRow.session_token),
          deviceId: String(existingRow.device_id || ''),
          deviceLabel: String(existingRow.device_label || 'Thiết bị khác'),
          loginAt: String(existingRow.login_at || nowIso),
          lastSeenAt: Number(existingRow.last_seen_at) || nowMs,
          issuedAtMs: Number(existingRow.issued_at_ms) || nowMs
        };
        return {
          handled: true,
          success: false,
          conflict: true,
          activeSession,
          user: matched,
          message: `Tài khoản "${matched.fullName}" đang được sử dụng trên "${activeSession.deviceLabel}".`
        };
      }

      const prevSession: ActiveUserSession | undefined =
        existingRow && existingRow.session_token
          ? {
              userId: String(existingRow.user_id || matched.id),
              username: String(existingRow.username || matched.username),
              userKey,
              sessionToken: String(existingRow.session_token),
              deviceId: String(existingRow.device_id || ''),
              deviceLabel: String(existingRow.device_label || 'Thiết bị khác'),
              loginAt: String(existingRow.login_at || nowIso),
              lastSeenAt: Number(existingRow.last_seen_at) || nowMs,
              issuedAtMs: Number(existingRow.issued_at_ms) || nowMs
            }
          : undefined;

      const issuedAtMs =
        Math.max(
          nowMs,
          Number(existingRow?.issued_at_ms) || 0,
          Number(existingRow?.revoked_before_ms) || 0
        ) + 1;
      const sessionToken = `cloud.${issuedAtMs}.${Math.random().toString(36).slice(2, 12)}`;
      const newSession: ActiveUserSession = {
        userId: matched.id,
        username: matched.username,
        userKey,
        sessionToken,
        deviceId,
        deviceLabel,
        loginAt: nowIso,
        lastSeenAt: nowMs,
        issuedAtMs
      };

      const { error: sessErr } = await supabase.from('vtp_sessions').upsert(
        {
          workspace_id: WORKSPACE_ID,
          session_doc_id: sessionDocId,
          user_key: cleanStr(userKey, 160, 'user'),
          user_id: cleanStr(matched.id, 160, 'user-0'),
          username: cleanStr(matched.username, 160, 'user'),
          session_token: sessionToken,
          issued_at_ms: issuedAtMs,
          device_id: cleanStr(deviceId, 160, ''),
          device_label: cleanStr(deviceLabel, 200, 'Thiết bị Web'),
          login_at: nowIso,
          last_seen_at: nowMs,
          revoked_before_ms: forceLogoutOtherDevice ? issuedAtMs - 1 : Number(existingRow?.revoked_before_ms) || 0,
          force_logout_device_label: forceLogoutOtherDevice ? cleanStr(deviceLabel, 200, 'Thiết bị mới') : '',
          force_logout_at: forceLogoutOtherDevice ? nowIso : '',
          updated_by_uid: fbUser.uid,
          updated_at: nowIso
        },
        { onConflict: 'workspace_id,session_doc_id' }
      );
      if (sessErr) throw sessErr;

      this.watchActiveSession(userKey);
      return {
        handled: true,
        success: true,
        user: matched,
        session: newSession,
        replacedSession: forceLogoutOtherDevice ? prevSession : undefined,
        message: `Đăng nhập Google (${fbUser.email}) qua Supabase Auth thành công!`
      };
    } catch (err) {
      if (isQuotaExceededError(err)) {
        const msg = notifyCloudQuotaExceeded(300_000, err);
        return { handled: true, success: false, message: msg };
      }
      if (isSupabaseSchemaMissingError(err) || isSupabasePermissionError(err)) {
        return { handled: true, success: false, message: formatSupabaseDbError(err) };
      }
      console.warn('Supabase loginWithGoogleIdentityOnCloud error:', err);
      return { handled: false, success: false, message: formatSupabaseDbError(err) };
    }
  },

  async requestLogoutOtherDeviceByGoogleWithCloud(
    fbUser: CloudAuthUser,
    deviceLabel: string
  ): Promise<{ handled: boolean; success: boolean; message: string }> {
    if (!supabase || !fbUser?.email || !fbUser.emailVerified || isCloudCircuitOpen()) {
      return { handled: false, success: false, message: '' };
    }
    try {
      const ws = await ensureWorkspaceReady(fbUser, { bypassPaused: true });
      if (!ws) return { handled: false, success: false, message: '' };

      const resolved = resolveGoogleUserRecord(StorageService.getUsers(), {
        email: fbUser.email,
        displayName: fbUser.displayName,
        uid: fbUser.uid
      });
      if (!resolved.allowed) {
        await this.disconnectGoogleAccount().catch(() => {});
        return {
          handled: true,
          success: false,
          message:
            resolved.message ||
            'Tài khoản Google này chưa được cấp quyền truy cập bởi Quản trị viên.'
        };
      }

      const matched = resolved.user;
      const userKey = resolveConsistentSessionKey({
        user: matched,
        email: fbUser.email,
        firebaseEmail: fbUser.email
      });
      const sessionDocId = makeSafeDocId('sess', userKey);
      const { data: prev } = await supabase
        .from('vtp_sessions')
        .select('*')
        .eq('workspace_id', WORKSPACE_ID)
        .eq('session_doc_id', sessionDocId)
        .maybeSingle();

      if (prev?.session_token) rememberRevokedCloudToken(String(prev.session_token));
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const nextRevokeMark =
        Math.max(
          nowMs,
          Number(matched.sessionRevokedAt) || 0,
          Number(prev?.issued_at_ms) || 0,
          Number(prev?.revoked_before_ms) || 0
        ) + 1;

      const { error } = await supabase.from('vtp_sessions').upsert(
        {
          workspace_id: WORKSPACE_ID,
          session_doc_id: sessionDocId,
          user_key: cleanStr(userKey, 160, 'user'),
          user_id: cleanStr(matched.id, 160, 'user-0'),
          username: cleanStr(matched.username, 160, 'user'),
          session_token: '',
          issued_at_ms: nextRevokeMark,
          device_id: '',
          device_label: '',
          login_at: '',
          last_seen_at: 0,
          revoked_before_ms: nextRevokeMark,
          force_logout_device_label: cleanStr(deviceLabel, 200, 'Thiết bị khác'),
          force_logout_at: nowIso,
          updated_by_uid: fbUser.uid,
          updated_at: nowIso
        },
        { onConflict: 'workspace_id,session_doc_id' }
      );
      if (error) throw error;

      if (!resolved.isNew) {
        StorageService.updateUser(matched.id, { sessionRevokedAt: nextRevokeMark });
      }
      void this.reconcileWithCloud();
      return {
        handled: true,
        success: true,
        message: 'Đã đăng xuất phiên trên thiết bị kia qua Supabase thành công! Bạn có thể tiếp tục đăng nhập ngay.'
      };
    } catch {
      return { handled: false, success: false, message: '' };
    }
  },

  async verifySessionWithCloud(mySession: ActiveUserSession): Promise<{
    handled: boolean;
    valid: boolean;
    reason?: 'replaced' | 'disabled' | 'force_logout';
    replacedBy?: ActiveUserSession;
    forceLogoutBy?: { deviceLabel?: string; at?: string };
  }> {
    if (!supabase || !isSessionStillValidLocally(mySession.sessionToken)) {
      return { handled: false, valid: true };
    }
    const user = getCurrentSupabaseUser();
    if (!user || !user.email || isCloudCircuitOpen()) {
      return { handled: false, valid: true };
    }

    try {
      const users = StorageService.getUsers();
      const matched = users.find(
        (u) =>
          u.id === mySession.userId ||
          normUserKey(u.username) === normUserKey(mySession.username) ||
          normUserKey(u.username) === normUserKey(mySession.userKey)
      );
      if (matched && !matched.isActive) {
        return { handled: true, valid: false, reason: 'disabled' };
      }

      const userKey = resolveConsistentSessionKey({
        user: matched,
        fallbackKey: mySession.userKey || mySession.username,
        firebaseEmail: user.email
      });
      const sessionDocId = makeSafeDocId('sess', userKey);
      const { data: row, error } = await supabase
        .from('vtp_sessions')
        .select('*')
        .eq('workspace_id', WORKSPACE_ID)
        .eq('session_doc_id', sessionDocId)
        .maybeSingle();

      if (error || !isSessionStillValidLocally(mySession.sessionToken)) {
        return { handled: false, valid: true };
      }

      const remoteData = mapSessionRowToRemoteSnapshot(row);
      const evalRes = evaluateRemoteSessionState({
        localSession: mySession,
        localUser: matched,
        remoteData,
        revokedTokens: revokedCloudSessionTokens,
        mode: 'verify'
      });

      if (evalRes.action === 'kick') {
        if (evalRes.reason === 'disabled') {
          return { handled: true, valid: false, reason: 'disabled' };
        }
        if (evalRes.reason === 'force_logout') {
          return {
            handled: true,
            valid: false,
            reason: 'force_logout',
            forceLogoutBy: { deviceLabel: evalRes.deviceLabel, at: evalRes.loginAt }
          };
        }
        return {
          handled: true,
          valid: false,
          reason: 'replaced',
          replacedBy: evalRes.replacedBy
        };
      }

      if (evalRes.action === 'valid') {
        this.watchActiveSession(userKey);
        const nowMs = Date.now();
        if (row && !isSessionHeartbeatFresh(nowMs, Number(row.last_seen_at) || 0, 60 * 60 * 1000)) {
          void supabase
            .from('vtp_sessions')
            .update({ last_seen_at: nowMs, updated_by_uid: user.uid, updated_at: new Date(nowMs).toISOString() })
            .eq('workspace_id', WORKSPACE_ID)
            .eq('session_doc_id', sessionDocId);
        }
        return { handled: true, valid: true };
      }

      await this.syncActiveSessionToCloudIfConnected(mySession);
      return { handled: true, valid: true };
    } catch {
      return { handled: false, valid: true };
    }
  },

  async requestLogoutOtherDeviceWithCloud(
    username: string,
    password: string,
    deviceLabel: string
  ): Promise<{ handled: boolean; success: boolean; message: string }> {
    if (!supabase || isCloudCircuitOpen()) return { handled: false, success: false, message: '' };
    const user = getCurrentSupabaseUser();
    if (!user || !user.email) return { handled: false, success: false, message: '' };

    try {
      const ws = await ensureWorkspaceReady(user, { bypassPaused: true });
      if (!ws) return { handled: false, success: false, message: '' };

      const matched = findMatchingUser(StorageService.getUsers(), username);
      if (!matched) {
        return {
          handled: true,
          success: false,
          message: `Tài khoản "${username}" không tồn tại trong hệ thống.`
        };
      }
      if (!isPasswordMatch(matched.password, password)) {
        return { handled: true, success: false, message: 'Mật khẩu xác thực không chính xác.' };
      }

      const userKey = resolveConsistentSessionKey({ user: matched, firebaseEmail: user.email });
      const sessionDocId = makeSafeDocId('sess', userKey);
      const { data: prev } = await supabase
        .from('vtp_sessions')
        .select('*')
        .eq('workspace_id', WORKSPACE_ID)
        .eq('session_doc_id', sessionDocId)
        .maybeSingle();

      if (prev?.session_token) rememberRevokedCloudToken(String(prev.session_token));
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const nextRevokeMark =
        Math.max(
          nowMs,
          Number(matched.sessionRevokedAt) || 0,
          Number(prev?.issued_at_ms) || 0,
          Number(prev?.revoked_before_ms) || 0
        ) + 1;

      const { error } = await supabase.from('vtp_sessions').upsert(
        {
          workspace_id: WORKSPACE_ID,
          session_doc_id: sessionDocId,
          user_key: cleanStr(userKey, 160, 'user'),
          user_id: cleanStr(matched.id, 160, 'user-0'),
          username: cleanStr(matched.username, 160, 'user'),
          session_token: '',
          issued_at_ms: nextRevokeMark,
          device_id: '',
          device_label: '',
          login_at: '',
          last_seen_at: 0,
          revoked_before_ms: nextRevokeMark,
          force_logout_device_label: cleanStr(deviceLabel, 200, 'Thiết bị khác'),
          force_logout_at: nowIso,
          updated_by_uid: user.uid,
          updated_at: nowIso
        },
        { onConflict: 'workspace_id,session_doc_id' }
      );
      if (error) throw error;

      StorageService.updateUser(matched.id, { sessionRevokedAt: nextRevokeMark });
      void this.reconcileWithCloud();
      return {
        handled: true,
        success: true,
        message: 'Đã gửi yêu cầu đăng xuất trên thiết bị kia qua Supabase Cloud thành công!'
      };
    } catch {
      return { handled: false, success: false, message: '' };
    }
  },

  async forceLogoutOthersKeepCurrentWithCloud(current: {
    user: User;
    session: ActiveUserSession;
  }): Promise<{ handled: boolean; success: boolean; session?: ActiveUserSession; message: string }> {
    if (!supabase || isCloudCircuitOpen()) return { handled: false, success: false, message: '' };
    const user = getCurrentSupabaseUser();
    if (!user || !user.email) return { handled: false, success: false, message: '' };

    try {
      const ws = await ensureWorkspaceReady(user, { bypassPaused: true });
      if (!ws) return { handled: false, success: false, message: '' };

      const userKey = resolveConsistentSessionKey({
        user: current.user,
        fallbackKey: current.session.userKey,
        firebaseEmail: user.email
      });
      const sessionDocId = makeSafeDocId('sess', userKey);
      const { data: prev } = await supabase
        .from('vtp_sessions')
        .select('*')
        .eq('workspace_id', WORKSPACE_ID)
        .eq('session_doc_id', sessionDocId)
        .maybeSingle();

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const revokeMark = Math.max(
        nowMs,
        getClientSessionIssuedAtMs(current.session),
        Number(prev?.issued_at_ms) || 0,
        Number(prev?.revoked_before_ms) || 0
      );
      const nextIssued = revokeMark + 1;
      const nextToken = `cloud.${nextIssued}.${Math.random().toString(36).slice(2, 12)}`;
      rememberRevokedCloudToken(current.session.sessionToken);

      const refreshedSession: ActiveUserSession = {
        ...current.session,
        userKey,
        sessionToken: nextToken,
        issuedAtMs: nextIssued,
        lastSeenAt: nowMs
      };

      const { error } = await supabase.from('vtp_sessions').upsert(
        {
          workspace_id: WORKSPACE_ID,
          session_doc_id: sessionDocId,
          user_key: cleanStr(userKey, 160, 'user'),
          user_id: cleanStr(current.user.id, 160, 'user-0'),
          username: cleanStr(current.user.username, 160, 'user'),
          session_token: nextToken,
          issued_at_ms: nextIssued,
          device_id: cleanStr(current.session.deviceId, 160, ''),
          device_label: cleanStr(current.session.deviceLabel, 200, 'Thiết bị Web'),
          login_at: cleanStr(current.session.loginAt, 64, nowIso),
          last_seen_at: nowMs,
          revoked_before_ms: revokeMark,
          force_logout_device_label: cleanStr(current.session.deviceLabel, 200, 'Thiết bị hiện tại'),
          force_logout_at: nowIso,
          updated_by_uid: user.uid,
          updated_at: nowIso
        },
        { onConflict: 'workspace_id,session_doc_id' }
      );
      if (error) throw error;

      StorageService.updateUser(current.user.id, { sessionRevokedAt: revokeMark });
      void this.reconcileWithCloud();

      return {
        handled: true,
        success: true,
        session: refreshedSession,
        message: 'Đã đăng xuất mọi phiên trên thiết bị khác qua Supabase Cloud thành công!'
      };
    } catch {
      return { handled: false, success: false, message: '' };
    }
  },

  async logoutFromCloud(mySession: ActiveUserSession): Promise<void> {
    rememberRevokedCloudToken(mySession.sessionToken);
    this.watchActiveSession(null);
    if (!supabase || isCloudCircuitOpen()) return;
    const user = getCurrentSupabaseUser();
    if (!user || !user.email) return;

    try {
      const userKey = resolveConsistentSessionKey({
        fallbackKey: mySession.userKey || mySession.username,
        firebaseEmail: user.email
      });
      const sessionDocId = makeSafeDocId('sess', userKey);
      const { data: existing } = await supabase
        .from('vtp_sessions')
        .select('session_token')
        .eq('workspace_id', WORKSPACE_ID)
        .eq('session_doc_id', sessionDocId)
        .maybeSingle();

      if (existing && existing.session_token === mySession.sessionToken) {
        await supabase
          .from('vtp_sessions')
          .update({
            session_token: '',
            device_id: '',
            device_label: '',
            last_seen_at: 0,
            updated_by_uid: user.uid,
            updated_at: new Date().toISOString()
          })
          .eq('workspace_id', WORKSPACE_ID)
          .eq('session_doc_id', sessionDocId);
      }
    } catch {
      // ignore logout network failure
    }
  },

  async pushOsdRealtimeToCloud(): Promise<boolean> {
    if (!supabase || cloudConnectionPaused || isCloudCircuitOpen()) return false;
    const user = getCurrentSupabaseUser();
    if (!user || !user.email) return false;

    try {
      const ws = await ensureWorkspaceReady(user);
      if (!ws) return false;
      const localOsd = StorageService.getOsdReceipts().map(stripOsdPdfData);
      await writeDomainChunks('osd', localOsd, user.uid);
      const localDigest = encodeMetaDigestV2({
        u: computeUsersDomainDigest(StorageService.getUsers()),
        w: computeWarehousesDomainDigest(StorageService.getWarehouses()),
        t: computeTombstonesDomainDigest(StorageService.getTombstones()),
        o: computeOsdDomainDigest(localOsd),
        in: computeInboundDomainDigest(StorageService.getInboundReceipts()),
        out: computeOutboundDomainDigest(StorageService.getOutboundReceipts())
      });
      await commitWorkspaceManifest({
        expectedServerRevision: Number(ws.server_revision) || 0,
        metaDigest: localDigest,
        materialsDigest: ws.materials_digest,
        materialsCount: Number(ws.materials_count) || 0,
        materialsChunkCount: Number(ws.materials_chunk_count) || 0,
        accountChunkCount: Number(ws.account_chunk_count) || 0,
        warehouseChunkCount: Number(ws.warehouse_chunk_count) || 0,
        tombstoneChunkCount: Number(ws.tombstone_chunk_count) || 0,
        inboundIndexChunkCount: Number(ws.inbound_index_chunk_count) || 0,
        outboundIndexChunkCount: Number(ws.outbound_index_chunk_count) || 0,
        bumpMetaRevision: true,
        bumpMaterialsRevision: false,
        userUid: user.uid
      });
      writePendingOutbox(clearPendingOutboxDomains(pendingOutbox, { osd: true }));
      return true;
    } catch (err) {
      if (isQuotaExceededError(err)) notifyCloudQuotaExceeded(300_000, err);
      return false;
    }
  },

  getOsdPdfAttachment(osdId: string): Promise<string | null> {
    return getOsdPdfAttachmentInternal(osdId);
  },

  pushSingleOsdAttachment(osdId: string, pdf: OsdPdfAttachment): Promise<void> {
    return pushSingleOsdAttachmentInternal(osdId, pdf);
  },

  watchDashboardPreferences(rawUserKey?: string): void {
    attachUserPreferencesChannel(rawUserKey);
  },

  async syncDashboardPreferences(
    rawUserKey?: string,
    options?: { pushConfig?: DashboardLayoutConfig; forcePull?: boolean }
  ): Promise<{ pulled: boolean; pushed: boolean }> {
    const user = getCurrentSupabaseUser();
    if (!user || !user.email || cloudConnectionPaused || isCloudCircuitOpen()) {
      return { pulled: false, pushed: false };
    }
    try {
      return await syncUserPreferenceDoc(user, rawUserKey, options);
    } catch (err) {
      if (isQuotaExceededError(err)) notifyCloudQuotaExceeded(300_000, err);
      return { pulled: false, pushed: false };
    }
  },

  async pullMgmerOverridesFromCloud(): Promise<boolean> {
    if (mgmerPullInFlight) return mgmerPullInFlight;
    const p = pullMgmerOverridesInternal()
      .catch((err) => {
        if (isQuotaExceededError(err)) notifyCloudQuotaExceeded(300_000, err);
        return false;
      })
      .finally(() => {
        if (mgmerPullInFlight === p) mgmerPullInFlight = null;
      });
    mgmerPullInFlight = p;
    return p;
  },

  async pushMgmerOverrideToCloud(
    override: MgmerOverride
  ): Promise<{ synced: boolean; error?: string }> {
    return pushMgmerOverrideInternal(override);
  },

  async pushMgmerOverridesBatchToCloud(
    overrides: MgmerOverride[]
  ): Promise<{ synced: boolean; count: number; error?: string }> {
    return pushMgmerOverridesBatchInternal(overrides);
  },

  watchMgmerOverrides(): () => void {
    if (!supabase || cloudConnectionPaused || isCloudCircuitOpen()) return () => {};
    const user = getCurrentSupabaseUser();
    if (!user || verifiedWorkspaceUid !== user.uid) return () => {};

    const ch = supabase
      .channel(`vtp-mgmer-${WORKSPACE_ID}-${Date.now()}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'vtp_mgmer_overrides',
          filter: `workspace_id=eq.${WORKSPACE_ID}`
        },
        () => {
          void this.pullMgmerOverridesFromCloud();
        }
      )
      .subscribe();

    const client = supabase;
    return () => {
      void client.removeChannel(ch);
    };
  },

  async forcePushUsersOnlyToCloud(): Promise<{
    success: boolean;
    message: string;
    count?: number;
  }> {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return {
        success: false,
        message: 'Thiết bị đang ngoại tuyến. Dữ liệu tài khoản đã lưu an toàn tại máy.'
      };
    }
    const user = getCurrentSupabaseUser();
    if (!supabase || !user || !user.email) {
      return {
        success: false,
        message: 'Chưa kết nối tài khoản Google qua Supabase Auth. Vui lòng đăng nhập Google trước.'
      };
    }

    try {
      if (reconcileInFlight) {
        await reconcileInFlight.catch(() => {});
      }
      this.markLocalMutation('meta', undefined, { users: true, tombstones: true });
      const res = await this.reconcileWithCloudDetailed({ isManualTrigger: true, forceManifestRefresh: true });
      const count = StorageService.getUsers().length;
      return {
        success: res.ok,
        count,
        message: res.ok
          ? `Đã đồng bộ ${count} tài khoản lên Supabase Cloud thành công!`
          : res.errorMessage || 'Đồng bộ danh sách tài khoản lên Supabase Cloud thất bại.'
      };
    } catch (err) {
      return { success: false, message: formatSupabaseDbError(err) };
    }
  },

  async forcePushAllLocalDataToCloud(): Promise<{
    success: boolean;
    message: string;
    counts?: {
      users: number;
      warehouses: number;
      materials: number;
      inbound: number;
      outbound: number;
      osd: number;
    };
  }> {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return {
        success: false,
        message: 'Thiết bị đang ngoại tuyến. Vui lòng kết nối Internet rồi thử lại.'
      };
    }
    const user = getCurrentSupabaseUser();
    if (!supabase || !user || !user.email) {
      return {
        success: false,
        message: 'Chưa kết nối tài khoản Google qua Supabase Auth. Vui lòng đăng nhập Google trước.'
      };
    }

    try {
      if (reconcileInFlight) {
        await reconcileInFlight.catch(() => {});
      }
      unpauseForManualRetry();
      writePendingOutbox({
        users: true,
        warehouses: true,
        tombstones: true,
        osd: true,
        materials: true,
        inbound: true,
        outbound: true,
        userIds: [],
        warehouseIds: [],
        materialCodes: [],
        inboundCodes: [],
        outboundCodes: [],
        updatedAtMs: Date.now()
      });

      const res = await this.reconcileWithCloudDetailed({ isManualTrigger: true, forceManifestRefresh: true });
      const counts = {
        users: StorageService.getUsers().length,
        warehouses: StorageService.getWarehouses().length,
        materials: StorageService.getMaterials().length,
        inbound: StorageService.getInboundReceipts().length,
        outbound: StorageService.getOutboundReceipts().length,
        osd: StorageService.getOsdReceipts().length
      };
      return {
        success: res.ok,
        counts,
        message: res.ok
          ? 'Đã đẩy toàn bộ dữ liệu lên Supabase Cloud thành công!'
          : res.errorMessage || 'Đẩy dữ liệu lên Supabase Cloud thất bại.'
      };
    } catch (err) {
      return { success: false, message: formatSupabaseDbError(err) };
    }
  },

  async recordLoginHistoryToCloud(entries: LoginHistoryEntry[]): Promise<boolean> {
    if (!supabase || !Array.isArray(entries) || entries.length === 0) return false;
    if (cloudConnectionPaused || isCloudCircuitOpen()) return false;
    const user = getCurrentSupabaseUser();
    if (!user || !user.uid) return false;

    try {
      const { data: existingRow } = await supabase
        .from('vtp_login_history')
        .select('entries')
        .eq('workspace_id', WORKSPACE_ID)
        .eq('auth_uid', user.uid)
        .maybeSingle();

      const existingEntries: LoginHistoryEntry[] = Array.isArray(existingRow?.entries)
        ? (existingRow!.entries as any[])
            .map((raw) => deserializeLoginHistoryEntry(raw))
            .filter((x): x is LoginHistoryEntry => Boolean(x))
        : [];

      const merged = mergeLoginHistoryEntries(existingEntries, entries, MAX_LOGIN_HISTORY_PER_USER);
      const sanitizedMerged = merged.map((e) => sanitizeLoginHistoryEntryForCloud(e));

      const { error } = await supabase.from('vtp_login_history').upsert(
        {
          workspace_id: WORKSPACE_ID,
          auth_uid: user.uid,
          entries: sanitizedMerged,
          updated_at: new Date().toISOString()
        },
        { onConflict: 'workspace_id,auth_uid' }
      );
      if (error) {
        if (isQuotaExceededError(error)) notifyCloudQuotaExceeded(300_000, error);
        return false;
      }
      return true;
    } catch (err) {
      if (isQuotaExceededError(err)) notifyCloudQuotaExceeded(300_000, err);
      return false;
    }
  },

  async fetchAllUsersLoginHistoryFromCloud(
    actingUser?: User | null
  ): Promise<{ success: boolean; entries: LoginHistoryEntry[]; message?: string }> {
    const user = getCurrentSupabaseUser();
    const isAllowedAdmin = isCloudAdmin(user) || isUserAdmin(actingUser);
    if (!isAllowedAdmin) {
      return {
        success: false,
        entries: [],
        message: 'Chỉ tài khoản Quản trị viên (Admin) mới được phép xem lịch sử đăng nhập của tất cả người dùng.'
      };
    }

    const localCached = StorageService.getLoginHistory();
    if (!supabase || !user || !user.email || isCloudCircuitOpen()) {
      return {
        success: false,
        entries: localCached,
        message: 'Đang hiển thị lịch sử lưu tại thiết bị (chưa kết nối Supabase Cloud).'
      };
    }

    try {
      const { data, error } = await supabase
        .from('vtp_login_history')
        .select('entries')
        .eq('workspace_id', WORKSPACE_ID);

      if (error) {
        if (isQuotaExceededError(error)) notifyCloudQuotaExceeded(300_000, error);
        return {
          success: false,
          entries: localCached,
          message: formatSupabaseDbError(error)
        };
      }

      const remoteAll: LoginHistoryEntry[] = [];
      for (const row of (data || []) as Array<{ entries?: any[] }>) {
        if (!Array.isArray(row.entries)) continue;
        for (const raw of row.entries) {
          const parsed = deserializeLoginHistoryEntry(raw);
          if (parsed) remoteAll.push(parsed);
        }
      }

      const merged = mergeLoginHistoryEntries(localCached, remoteAll, MAX_LOCAL_LOGIN_HISTORY);
      StorageService.replaceLoginHistory(merged);
      return {
        success: true,
        entries: merged,
        message: `Đã tải ${merged.length} lượt đăng nhập từ Supabase Cloud.`
      };
    } catch (err) {
      return {
        success: false,
        entries: localCached,
        message: formatSupabaseDbError(err)
      };
    }
  }
};

export { getLastCloudQuotaMessage };
