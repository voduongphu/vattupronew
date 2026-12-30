import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeSupabaseConfig,
  mapSupabaseUser,
  buildOAuthRedirectUrl,
  isSameOriginOAuthMessage,
  classifySupabaseAuthError,
  isSupabaseSchemaMissingError,
  isSupabaseRateLimitOrQuotaError,
  isSupabasePermissionError,
  formatSupabaseDbError,
  hasOAuthCallbackParams,
  parseOAuthCallbackParams,
  extractPublicSupabaseRuntimeConfig,
  injectRuntimeConfigIntoHtml,
  getSupabaseRequestTimeoutMs,
  createFetchWithTimeout,
  isRetryableSupabaseError,
  buildReceiptDocIdBatches,
  estimateCompactPayloadBytes,
  computeProtectedLocalCodes,
  pruneReceiptsNotInAuthoritativeSet,
  mergeReceiptIndexEntriesPreservingCloud,
  shouldCommitWorkspaceManifest,
  buildCommittedMetaDigestParts,
  areTombstoneMapsEqual,
  clearTombstoneKeys,
  mergeUsersAuthoritativePreservingEmails,
  isRealChunkDigest,
  diffDomainChunksForUpload,
  diffReceiptChunkIndicesForUpload,
  diffRemoteChunksToDownload
} from './supabaseSyncHelpers';

test('normalizeSupabaseConfig validates real URLs and rejects empty or placeholder values', () => {
  assert.equal(normalizeSupabaseConfig('', '').configured, false);
  assert.equal(
    normalizeSupabaseConfig('https://YOUR_PROJECT_REF.supabase.co', 'YOUR_SUPABASE_ANON_KEY').configured,
    false
  );
  assert.equal(normalizeSupabaseConfig('javascript:alert(1)', 'anon-key-123').configured, false);
  assert.equal(normalizeSupabaseConfig('http://evil.example.com', 'anon-key-123').configured, false);

  const valid = normalizeSupabaseConfig('https://abcdefg.supabase.co/', 'eyJhbGciOiJIUzI1NiJ9.test');
  assert.equal(valid.configured, true);
  assert.equal(valid.url, 'https://abcdefg.supabase.co');
  assert.equal(valid.anonKey, 'eyJhbGciOiJIUzI1NiJ9.test');

  const localValid = normalizeSupabaseConfig('http://localhost:54321', 'local-anon-key');
  assert.equal(localValid.configured, true);

  const refValid = normalizeSupabaseConfig('rdtdllpyqtfyfrunvevj', 'sb_publishable_example_key');
  assert.equal(refValid.configured, true);
  assert.equal(refValid.url, 'https://rdtdllpyqtfyfrunvevj.supabase.co');

  const hostValid = normalizeSupabaseConfig('rdtdllpyqtfyfrunvevj.supabase.co/', 'sb_publishable_example_key');
  assert.equal(hostValid.configured, true);
  assert.equal(hostValid.url, 'https://rdtdllpyqtfyfrunvevj.supabase.co');
});

test('mapSupabaseUser maps Google OAuth user metadata into normalized CloudAuthUser', () => {
  assert.equal(mapSupabaseUser(null), null);
  assert.equal(mapSupabaseUser({}), null);

  const mapped = mapSupabaseUser({
    id: '550e8400-e29b-41d4-a716-446655440000',
    email: 'voduongphu@gmail.com',
    email_confirmed_at: '2026-01-01T00:00:00Z',
    app_metadata: { provider: 'google' },
    user_metadata: {
      full_name: 'Võ Dương Phú',
      avatar_url: 'https://lh3.googleusercontent.com/avatar.png',
      email_verified: true
    }
  });

  assert.deepEqual(mapped, {
    uid: '550e8400-e29b-41d4-a716-446655440000',
    email: 'voduongphu@gmail.com',
    displayName: 'Võ Dương Phú',
    emailVerified: true,
    avatarUrl: 'https://lh3.googleusercontent.com/avatar.png',
    provider: 'google'
  });

  const unverifiedEmailUser = mapSupabaseUser({
    id: 'u-2',
    email: 'staff@company.com',
    app_metadata: { provider: 'email' },
    user_metadata: { name: 'Staff' }
  });
  assert.equal(unverifiedEmailUser?.emailVerified, false);
  assert.equal(unverifiedEmailUser?.displayName, 'Staff');
});

test('buildOAuthRedirectUrl produces clean same-origin callback URLs', () => {
  assert.equal(
    buildOAuthRedirectUrl('https://inventory.example.com/', '/'),
    'https://inventory.example.com/'
  );
  assert.equal(
    buildOAuthRedirectUrl('https://inventory.example.com', 'app/dashboard'),
    'https://inventory.example.com/app/dashboard'
  );
});

test('isSameOriginOAuthMessage strictly enforces same-origin validation', () => {
  assert.equal(
    isSameOriginOAuthMessage(
      'https://app.example.com',
      'https://app.example.com',
      { type: 'vtp:supabase-oauth-complete', email: 'a@b.com' }
    ),
    true
  );
  assert.equal(
    isSameOriginOAuthMessage(
      'https://evil.example.com',
      'https://app.example.com',
      { type: 'vtp:supabase-oauth-complete' }
    ),
    false
  );
  assert.equal(
    isSameOriginOAuthMessage(
      'https://app.example.com',
      'https://app.example.com',
      { type: 'vtp:supabase-oauth-callback', code: 'pkce-code-123' }
    ),
    true
  );
  assert.equal(
    isSameOriginOAuthMessage(
      'https://app.example.com',
      'https://app.example.com',
      { type: 'other-event' }
    ),
    false
  );
});

test('classifySupabaseAuthError maps auth failure modes to clear Vietnamese guidance', () => {
  assert.match(
    classifySupabaseAuthError({ code: 'SUPABASE_NOT_CONFIGURED' }),
    /VITE_SUPABASE_URL/
  );
  assert.match(
    classifySupabaseAuthError({ message: 'Unsupported provider: provider is not enabled' }),
    /Google OAuth chưa được bật/
  );
  assert.match(
    classifySupabaseAuthError({ message: 'redirect url is not allowed' }, 'kho.example.com'),
    /kho\.example\.com.*Redirect URLs/
  );
  assert.match(
    classifySupabaseAuthError({ message: 'Error 400: redirect_uri_mismatch' }, 'kho.example.com'),
    /Google Cloud Console/
  );
  assert.match(
    classifySupabaseAuthError({
      code: 'oauth-popup-interrupted',
      message: 'Google OAuth redirect_uri_mismatch — thêm callback URL'
    }),
    /thêm callback URL/
  );
  assert.match(
    classifySupabaseAuthError({ code: 'popup-closed-by-user' }),
    /đóng cửa sổ/
  );
});

test('DB error classifiers distinguish schema-missing, rate-limit/paused, and RLS errors', () => {
  assert.equal(isSupabaseSchemaMissingError({ code: '42P01' }), true);
  assert.equal(isSupabaseSchemaMissingError({ code: 'PGRST205', message: 'Could not find the table' }), true);
  assert.match(formatSupabaseDbError({ code: 'PGRST205' }), /supabase\/schema\.sql/);

  assert.equal(isSupabaseRateLimitOrQuotaError({ status: 429 }), true);
  assert.equal(isSupabaseRateLimitOrQuotaError({ message: 'Project is paused' }), true);
  assert.match(formatSupabaseDbError({ status: 429 }), /Supabase/);

  assert.equal(isSupabasePermissionError({ code: '42501', message: 'new row violates row-level security' }), true);
  assert.match(formatSupabaseDbError({ code: '42501' }), /RLS/);
});

test('hasOAuthCallbackParams detects PKCE code, implicit tokens, and OAuth errors', () => {
  assert.equal(hasOAuthCallbackParams('?code=abc123', ''), true);
  assert.equal(hasOAuthCallbackParams('?error=access_denied', ''), true);
  assert.equal(hasOAuthCallbackParams('', '#access_token=xyz&token_type=bearer'), true);
  assert.equal(hasOAuthCallbackParams('?tab=dashboard', '#section'), false);
});

test('parseOAuthCallbackParams extracts PKCE code, hash tokens, and error descriptions cleanly', () => {
  assert.deepEqual(parseOAuthCallbackParams('?code=pkce_999&state=xyz', ''), {
    hasCallback: true,
    code: 'pkce_999',
    accessToken: null,
    refreshToken: null,
    error: null
  });
  assert.deepEqual(
    parseOAuthCallbackParams('', '#access_token=at_1&refresh_token=rt_2&token_type=bearer'),
    {
      hasCallback: true,
      code: null,
      accessToken: 'at_1',
      refreshToken: 'rt_2',
      error: null
    }
  );
  assert.deepEqual(
    parseOAuthCallbackParams('?error=server_error&error_description=Redirect+URL+mismatch', ''),
    {
      hasCallback: true,
      code: null,
      accessToken: null,
      refreshToken: null,
      error: 'Redirect URL mismatch'
    }
  );
  assert.deepEqual(parseOAuthCallbackParams('?tab=overview', '#top'), {
    hasCallback: false,
    code: null,
    accessToken: null,
    refreshToken: null,
    error: null
  });
});

test('extractPublicSupabaseRuntimeConfig resolves fallback env names and rejects secret/service_role keys', () => {
  assert.deepEqual(
    extractPublicSupabaseRuntimeConfig({
      SUPABASE_URL: 'rdtdllpyqtfyfrunvevj',
      SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_public_123'
    }),
    {
      supabaseUrl: 'https://rdtdllpyqtfyfrunvevj.supabase.co',
      supabaseAnonKey: 'sb_publishable_public_123'
    }
  );

  // Reject sb_secret_ keys
  assert.deepEqual(
    extractPublicSupabaseRuntimeConfig({
      VITE_SUPABASE_URL: 'https://rdtdllpyqtfyfrunvevj.supabase.co',
      VITE_SUPABASE_ANON_KEY: 'sb_secret_never_expose_me'
    }),
    { supabaseUrl: '', supabaseAnonKey: '' }
  );

  // Reject JWT with role: service_role
  const serviceRolePayload = Buffer.from(JSON.stringify({ role: 'service_role' })).toString('base64url');
  assert.deepEqual(
    extractPublicSupabaseRuntimeConfig({
      VITE_SUPABASE_URL: 'https://rdtdllpyqtfyfrunvevj.supabase.co',
      VITE_SUPABASE_ANON_KEY: `eyJhbGciOiJIUzI1NiJ9.${serviceRolePayload}.sig`
    }),
    { supabaseUrl: '', supabaseAnonKey: '' }
  );
});

test('injectRuntimeConfigIntoHtml injects escaped runtime config before </head>', () => {
  const html = '<html><head><title>App</title></head><body></body></html>';
  const out = injectRuntimeConfigIntoHtml(html, {
    supabaseUrl: 'https://rdtdllpyqtfyfrunvevj.supabase.co',
    supabaseAnonKey: 'sb_publishable_</script>test'
  });
  assert.match(out, /window\.__VTP_RUNTIME_CONFIG__=/);
  assert.ok(!out.includes('</script>test'));
  assert.ok(out.includes('\\u003c/script\\u003etest'));
});

test('getSupabaseRequestTimeoutMs gives mobile networks a longer per-request timeout', () => {
  assert.ok(getSupabaseRequestTimeoutMs(true) >= 20_000);
  assert.ok(getSupabaseRequestTimeoutMs(false) >= 15_000);
  assert.ok(getSupabaseRequestTimeoutMs(true) > getSupabaseRequestTimeoutMs(false));
});

test('createFetchWithTimeout aborts stalled requests and forwards caller abort signal', async () => {
  const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject((init.signal as any)?.reason || new Error('Aborted'));
      });
    })) as typeof fetch;

  const timedFetch = createFetchWithTimeout(hangingFetch, 1000);
  const caller = new AbortController();
  const promise = timedFetch('https://example.supabase.co/rest/v1/test', { signal: caller.signal });
  caller.abort(new Error('Caller aborted'));
  await assert.rejects(promise, /Caller aborted/);

  const okFetch = (async () => new Response('ok', { status: 200 })) as typeof fetch;
  const wrappedOk = createFetchWithTimeout(okFetch, 2000);
  const resp = await wrappedOk('https://example.supabase.co/rest/v1/test');
  assert.equal(resp.status, 200);
});

test('isRetryableSupabaseError retries transient/network/5xx errors and skips permanent client errors', () => {
  assert.equal(isRetryableSupabaseError(new Error('Failed to fetch')), true);
  assert.equal(isRetryableSupabaseError({ status: 503, message: 'Service Unavailable' }), true);
  assert.equal(isRetryableSupabaseError({ status: 408, message: 'Request Timeout' }), true);

  assert.equal(isRetryableSupabaseError({ code: 'PGRST205' }), false);
  assert.equal(isRetryableSupabaseError({ status: 401 }), false);
  assert.equal(isRetryableSupabaseError({ status: 403, code: '42501' }), false);
  assert.equal(isRetryableSupabaseError({ status: 429 }), false);
  assert.equal(isRetryableSupabaseError({ status: 400 }), false);
  assert.equal(isRetryableSupabaseError({ code: '23505' }), false);
});

test('buildReceiptDocIdBatches bounds both doc count and total chunk count under PostgREST row limit', () => {
  const entries = [
    { docId: 'a', chunkCount: 80 },
    { docId: 'b', chunkCount: 80 },
    { docId: 'c', chunkCount: 80 },
    { docId: 'd', chunkCount: 1 },
    { docId: 'e', chunkCount: 1 },
    { docId: 'f', chunkCount: 1 }
  ];
  const batches = buildReceiptDocIdBatches(entries, { maxDocs: 2, maxTotalChunks: 150 });
  assert.deepEqual(
    batches.map((b) => b.map((x) => x.docId)),
    [['a'], ['b'], ['c', 'd'], ['e', 'f']]
  );

  // Oversized single entry stays in its own batch without infinite loop
  const huge = buildReceiptDocIdBatches([{ docId: 'huge', chunkCount: 500 }], {
    maxDocs: 20,
    maxTotalChunks: 200
  });
  assert.deepEqual(huge, [[{ docId: 'huge', chunkCount: 500 }]]);
  assert.deepEqual(buildReceiptDocIdBatches([]), []);
});

test('estimateCompactPayloadBytes returns 0 for empty lists and scales linearly without failing', () => {
  assert.equal(estimateCompactPayloadBytes([]), 0);
  assert.equal(estimateCompactPayloadBytes(null), 0);
  const items = Array.from({ length: 100 }, (_, i) => ({ code: `VT-${i}`, qty: i }));
  const est = estimateCompactPayloadBytes(items);
  assert.ok(est >= 100 * 32);
  assert.equal(est % 100, 0);
});

test('computeProtectedLocalCodes safely differentiates clean pull, partial dirty edits, and full-push dirty flag', () => {
  const clean = computeProtectedLocalCodes(false, ['PNK-1']);
  assert.equal(clean.allowPrune, true);
  assert.equal(clean.protectedCodes.size, 0);

  const partial = computeProtectedLocalCodes(true, [' pnk-001 ', 'PNK-002']);
  assert.equal(partial.allowPrune, true);
  assert.deepEqual(Array.from(partial.protectedCodes), ['PNK-001', 'PNK-002']);

  const fullDirty = computeProtectedLocalCodes(true, []);
  assert.equal(fullDirty.allowPrune, false);
  assert.equal(fullDirty.protectedCodes.size, 0);
});

test('pruneReceiptsNotInAuthoritativeSet removes stale receipts while preserving unsynced protected codes', () => {
  const local = [
    { code: 'PNK-1' },
    { code: 'PNK-2' },
    { code: 'PNK-STALE' },
    { code: 'PNK-LOCAL-NEW' }
  ];
  const auth = new Set(['PNK-1', 'PNK-2']);
  const protectedCodes = new Set(['PNK-LOCAL-NEW']);
  const res = pruneReceiptsNotInAuthoritativeSet(local, (r) => r.code, auth, protectedCodes);
  assert.equal(res.prunedCount, 1);
  assert.deepEqual(
    res.list.map((x) => x.code),
    ['PNK-1', 'PNK-2', 'PNK-LOCAL-NEW']
  );
});

test('mergeReceiptIndexEntriesPreservingCloud keeps cloud entries absent locally unless explicitly tombstoned', () => {
  const existing = [
    { code: 'PX-1', id: 'id-1', appUpdatedAt: 100, digest: 'd1' },
    { code: 'PX-2', id: 'id-2', appUpdatedAt: 100, digest: 'd2' },
    { code: 'PX-DEL', id: 'id-del', appUpdatedAt: 100, digest: 'd3' }
  ];
  const local = [
    { code: 'PX-1', id: 'id-1', appUpdatedAt: 200, digest: 'd1-new' },
    { code: 'PX-3', id: 'id-3', appUpdatedAt: 200, digest: 'd4' }
  ];
  const tombstones = { 'PX-DEL': 150 };
  const merged = mergeReceiptIndexEntriesPreservingCloud(existing, local, tombstones);
  const byCode = new Map(merged.map((e) => [e.code, e.digest]));
  assert.equal(byCode.size, 3);
  assert.equal(byCode.get('PX-1'), 'd1-new');
  assert.equal(byCode.get('PX-2'), 'd2');
  assert.equal(byCode.get('PX-3'), 'd4');
  assert.equal(byCode.has('PX-DEL'), false);
});

test('shouldCommitWorkspaceManifest and buildCommittedMetaDigestParts prevent pull-only clients from clobbering cloud digests', () => {
  const emptyPushed = {
    users: false,
    warehouses: false,
    tombstones: false,
    osd: false,
    inbound: false,
    outbound: false,
    materials: false
  };
  assert.equal(shouldCommitWorkspaceManifest({ pushedChanges: false, pushedDomains: emptyPushed }), false);
  assert.equal(
    shouldCommitWorkspaceManifest({
      pushedChanges: true,
      pushedDomains: { ...emptyPushed, inbound: true }
    }),
    true
  );

  const remoteV2 = { u: 'ru', w: 'rw', t: 'rt', o: 'ro', in: 'rin', out: 'rout' };
  const nextDigests = { u: 'lu', w: 'lw', t: 'lt', o: 'lo', in: 'lin', out: 'lout' };
  const committed = buildCommittedMetaDigestParts({
    remoteV2,
    nextDigests,
    pushedDomains: { ...emptyPushed, inbound: true }
  });
  assert.deepEqual(committed, {
    u: 'ru',
    w: 'rw',
    t: 'rt',
    o: 'ro',
    in: 'lin',
    out: 'rout'
  });
});

test('areTombstoneMapsEqual compares active entries strictly regardless of key order or zero values', () => {
  assert.equal(
    areTombstoneMapsEqual(
      { outbound: { 'PX-1': 100, 'PX-2': 0 } },
      { outbound: { 'PX-1': 100 } }
    ),
    true
  );
  assert.equal(
    areTombstoneMapsEqual(
      { outbound: { 'PX-1': 100, 'GHOST': 999 } },
      { outbound: { 'PX-1': 100 } }
    ),
    false
  );
});

test('clearTombstoneKeys removes matching deleted-user keys and returns false when none exist', () => {
  const bucket: Record<string, number> = {
    'user-old': 100,
    'nguyen van a': 100,
    'digest-a': 100,
    'other-user': 200
  };
  assert.equal(clearTombstoneKeys(bucket, ['user-old', 'nguyen van a', 'digest-a', null]), true);
  assert.deepEqual(bucket, { 'other-user': 200 });
  assert.equal(clearTombstoneKeys(bucket, ['missing', undefined]), false);
  assert.equal(clearTombstoneKeys(undefined, ['x']), false);
});

test('mergeUsersAuthoritativePreservingEmails replaces deleted users, restores emails by digest/id, and protects root admin', () => {
  type TestUser = {
    id: string;
    username: string;
    email?: string;
    emailDigest?: string;
    role: string;
    isActive: boolean;
    updatedAt?: number;
  };
  const isRoot = (u: TestUser) => u.id === 'admin-root';
  const localUsers: TestUser[] = [
    { id: 'admin-root', username: 'Admin', email: 'voduongphu@gmail.com', emailDigest: 'd-admin', role: 'admin', isActive: true, updatedAt: 10 },
    { id: 'u-stale', username: 'Deleted User', email: 'del@example.com', emailDigest: 'd-del', role: 'user', isActive: true, updatedAt: 20 },
    { id: 'u-readd', username: 'Staff A', email: 'staff@example.com', emailDigest: 'd-staff', role: 'user', isActive: false, updatedAt: 999 }
  ];
  const cloudUsers: TestUser[] = [
    { id: 'admin-root', username: 'Admin', emailDigest: 'd-admin', role: 'user', isActive: false, updatedAt: 15 },
    { id: 'u-readd-new', username: 'Staff A', emailDigest: 'd-staff', role: 'user', isActive: true, updatedAt: 500 }
  ];

  const merged = mergeUsersAuthoritativePreservingEmails(localUsers, cloudUsers, isRoot);
  assert.equal(merged.changed, true);
  assert.equal(merged.list.length, 2);
  assert.equal(merged.list[0].role, 'admin');
  assert.equal(merged.list[0].isActive, true);
  assert.equal(merged.list[0].email, 'voduongphu@gmail.com');
  assert.equal(merged.list[1].id, 'u-readd-new');
  assert.equal(merged.list[1].isActive, true);
  assert.equal(merged.list[1].email, 'staff@example.com');

  const unchanged = mergeUsersAuthoritativePreservingEmails(localUsers, [], isRoot);
  assert.equal(unchanged.changed, false);
  assert.equal(unchanged.list.length, 3);
});

test('mergeReceiptIndexEntriesPreservingCloud preserves existing cloud ordering and appends new codes', () => {
  const existing = [
    { code: 'PNK-1', id: '1', appUpdatedAt: 100, digest: 'd1' },
    { code: 'PNK-2', id: '2', appUpdatedAt: 100, digest: 'd2' },
    { code: 'PNK-3', id: '3', appUpdatedAt: 100, digest: 'd3' }
  ];
  const local = [
    { code: 'PNK-NEW', id: '4', appUpdatedAt: 200, digest: 'd4' },
    { code: 'PNK-2', id: '2', appUpdatedAt: 200, digest: 'd2-edited' },
    { code: 'PNK-1', id: '1', appUpdatedAt: 100, digest: 'd1' },
    { code: 'PNK-3', id: '3', appUpdatedAt: 100, digest: 'd3' }
  ];
  const merged = mergeReceiptIndexEntriesPreservingCloud(existing, local);
  assert.deepEqual(
    merged.map((e) => e.code),
    ['PNK-1', 'PNK-2', 'PNK-3', 'PNK-NEW']
  );
  assert.equal(merged[1].digest, 'd2-edited');
});

test('chunk digest diff helpers only upload or download changed chunks and skip unchanged ones', () => {
  assert.equal(isRealChunkDigest('200'), false);
  assert.equal(isRealChunkDigest(''), false);
  assert.equal(isRealChunkDigest('200.1a2b3c.4d5e6f'), true);

  const uploadDiff = diffDomainChunksForUpload({
    chunkIds: ['chunk_0000', 'chunk_0001', 'chunk_0002'],
    chunkDigests: ['200.aaa.bbb', '200.ccc.new', '5.eee.fff'],
    existingRows: [
      { chunk_id: 'chunk_0000', digest: '200.aaa.bbb' },
      { chunk_id: 'chunk_0001', digest: '200.ccc.old' },
      { chunk_id: 'chunk_0002', digest: '5.eee.fff' },
      { chunk_id: 'chunk_0003', digest: '1.old.del' }
    ]
  });
  assert.deepEqual(uploadDiff.dirtyIndices, [1]);
  assert.deepEqual(uploadDiff.staleChunkIds, ['chunk_0003']);
  assert.equal(uploadDiff.allUnchanged, false);

  const uploadNoop = diffDomainChunksForUpload({
    chunkIds: ['chunk_0000'],
    chunkDigests: ['200.aaa.bbb'],
    existingRows: [{ chunk_id: 'chunk_0000', digest: '200.aaa.bbb' }]
  });
  assert.equal(uploadNoop.allUnchanged, true);

  const receiptDiff = diffReceiptChunkIndicesForUpload({
    chunkDigests: ['500.a1.b1', '500.a2.new', '12.a3.b3'],
    existingRows: [
      { chunk_index: 0, digest: '500.a1.b1' },
      { chunk_index: 1, digest: '500.a2.old' },
      { chunk_index: 2, digest: '12.a3.b3' }
    ]
  });
  assert.deepEqual(receiptDiff.dirtyIndices, [1]);
  assert.equal(receiptDiff.allUnchanged, false);

  const dlSkip = diffRemoteChunksToDownload({
    remoteRows: [
      { chunk_id: 'chunk_0000', digest: '200.aaa.bbb' },
      { chunk_id: 'chunk_0001', digest: '50.ccc.ddd' }
    ],
    cachedDigestByChunkId: new Map([
      ['chunk_0000', '200.aaa.bbb'],
      ['chunk_0001', '50.ccc.ddd']
    ])
  });
  assert.equal(dlSkip.mode, 'skip');
  assert.deepEqual(dlSkip.dirtyChunkIds, []);

  const dlDelta = diffRemoteChunksToDownload({
    remoteRows: [
      { chunk_id: 'chunk_0000', digest: '200.aaa.bbb' },
      { chunk_id: 'chunk_0001', digest: '50.ccc.new' }
    ],
    cachedDigestByChunkId: new Map([
      ['chunk_0000', '200.aaa.bbb'],
      ['chunk_0001', '50.ccc.old']
    ])
  });
  assert.equal(dlDelta.mode, 'delta');
  assert.deepEqual(dlDelta.dirtyChunkIds, ['chunk_0001']);

  const dlLegacyFull = diffRemoteChunksToDownload({
    remoteRows: [
      { chunk_id: 'chunk_0000', digest: '200' },
      { chunk_id: 'chunk_0001', digest: '50.ccc.ddd' }
    ],
    cachedDigestByChunkId: new Map([
      ['chunk_0000', '200.aaa.bbb'],
      ['chunk_0001', '50.ccc.ddd']
    ])
  });
  assert.equal(dlLegacyFull.mode, 'full');
});


