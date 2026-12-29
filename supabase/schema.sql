-- ============================================================================
-- Supabase Schema & RLS Policies for Logistics & Inventory Management System
-- Run this SQL once in Supabase Dashboard -> SQL Editor
-- Safe to re-run (idempotent)
-- ============================================================================

-- 1. Workspaces Manifest Table
CREATE TABLE IF NOT EXISTS public.vtp_workspaces (
  workspace_id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT 'Hệ Thống Quản Lý Nhập Xuất Tồn Vật Tư',
  owner_uid UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_by_uid UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  allow_self_join BOOLEAN NOT NULL DEFAULT TRUE,
  server_revision BIGINT NOT NULL DEFAULT 0,
  meta_revision BIGINT NOT NULL DEFAULT 0,
  materials_revision BIGINT NOT NULL DEFAULT 0,
  materials_count INTEGER NOT NULL DEFAULT 0,
  materials_chunk_count INTEGER NOT NULL DEFAULT 0,
  materials_digest TEXT NOT NULL DEFAULT '0:0:0:0',
  meta_digest TEXT NOT NULL DEFAULT 'v2:0.0.0|0.0.0|0.0.0|0.0.0|0.0.0|0.0.0',
  account_chunk_count INTEGER NOT NULL DEFAULT 0,
  warehouse_chunk_count INTEGER NOT NULL DEFAULT 0,
  tombstone_chunk_count INTEGER NOT NULL DEFAULT 0,
  inbound_index_chunk_count INTEGER NOT NULL DEFAULT 0,
  outbound_index_chunk_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Workspace Members Table
CREATE TABLE IF NOT EXISTS public.vtp_workspace_members (
  workspace_id TEXT NOT NULL REFERENCES public.vtp_workspaces(workspace_id) ON DELETE CASCADE,
  auth_uid UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  email TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'manager', 'member')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, auth_uid)
);

-- 3. Domain Chunks Table (users, users_pii, warehouses, tombstones, osd, materials, inbound_index, outbound_index)
CREATE TABLE IF NOT EXISTS public.vtp_domain_chunks (
  workspace_id TEXT NOT NULL REFERENCES public.vtp_workspaces(workspace_id) ON DELETE CASCADE,
  domain TEXT NOT NULL CHECK (
    domain IN (
      'users',
      'users_pii',
      'warehouses',
      'tombstones',
      'osd',
      'materials',
      'inbound_index',
      'outbound_index'
    )
  ),
  chunk_id TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  digest TEXT NOT NULL DEFAULT '',
  updated_by_uid UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, domain, chunk_id)
);

CREATE INDEX IF NOT EXISTS idx_vtp_domain_chunks_lookup
  ON public.vtp_domain_chunks (workspace_id, domain);

-- 4. Receipts Header Table (inbound & outbound)
CREATE TABLE IF NOT EXISTS public.vtp_receipts (
  workspace_id TEXT NOT NULL REFERENCES public.vtp_workspaces(workspace_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('inbound', 'outbound')),
  doc_id TEXT NOT NULL,
  code TEXT NOT NULL DEFAULT '',
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  item_count INTEGER NOT NULL DEFAULT 0,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  app_updated_at BIGINT NOT NULL DEFAULT 0,
  items_replaced_at BIGINT NOT NULL DEFAULT 0,
  digest TEXT NOT NULL DEFAULT '',
  updated_by_uid UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, kind, doc_id)
);

CREATE INDEX IF NOT EXISTS idx_vtp_receipts_code
  ON public.vtp_receipts (workspace_id, kind, code);

-- 5. Receipt Item Chunks Table (supports 50,000+ line items per receipt)
CREATE TABLE IF NOT EXISTS public.vtp_receipt_item_chunks (
  workspace_id TEXT NOT NULL REFERENCES public.vtp_workspaces(workspace_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('inbound', 'outbound')),
  doc_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  digest TEXT NOT NULL DEFAULT '',
  updated_by_uid UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, kind, doc_id, chunk_index)
);

-- 6. Single-Device Active Sessions Table
CREATE TABLE IF NOT EXISTS public.vtp_sessions (
  workspace_id TEXT NOT NULL REFERENCES public.vtp_workspaces(workspace_id) ON DELETE CASCADE,
  session_doc_id TEXT NOT NULL,
  user_key TEXT NOT NULL DEFAULT '',
  user_id TEXT NOT NULL DEFAULT '',
  username TEXT NOT NULL DEFAULT '',
  session_token TEXT NOT NULL DEFAULT '',
  issued_at_ms BIGINT NOT NULL DEFAULT 0,
  device_id TEXT NOT NULL DEFAULT '',
  device_label TEXT NOT NULL DEFAULT '',
  login_at TEXT NOT NULL DEFAULT '',
  last_seen_at BIGINT NOT NULL DEFAULT 0,
  revoked_before_ms BIGINT NOT NULL DEFAULT 0,
  force_logout_device_label TEXT NOT NULL DEFAULT '',
  force_logout_at TEXT NOT NULL DEFAULT '',
  updated_by_uid UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, session_doc_id)
);

-- 7. OSD PDF Attachments (chunked base64/dataUrl)
CREATE TABLE IF NOT EXISTS public.vtp_osd_attachments (
  workspace_id TEXT NOT NULL REFERENCES public.vtp_workspaces(workspace_id) ON DELETE CASCADE,
  osd_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
  total_chunks INTEGER NOT NULL DEFAULT 1,
  file_name TEXT NOT NULL DEFAULT '',
  mime_type TEXT NOT NULL DEFAULT 'application/pdf',
  size_bytes BIGINT NOT NULL DEFAULT 0,
  data_chunk TEXT NOT NULL DEFAULT '',
  updated_by_uid UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, osd_id, chunk_index)
);

-- 8. MGMER Overrides Table
CREATE TABLE IF NOT EXISTS public.vtp_mgmer_overrides (
  workspace_id TEXT NOT NULL REFERENCES public.vtp_workspaces(workspace_id) ON DELETE CASCADE,
  pyc_key TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by_uid UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, pyc_key)
);

-- 9. User Dashboard Preferences Table
CREATE TABLE IF NOT EXISTS public.vtp_user_preferences (
  workspace_id TEXT NOT NULL REFERENCES public.vtp_workspaces(workspace_id) ON DELETE CASCADE,
  pref_key TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by_uid UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, pref_key)
);

-- 10. Login History Table (per Supabase auth user)
CREATE TABLE IF NOT EXISTS public.vtp_login_history (
  workspace_id TEXT NOT NULL REFERENCES public.vtp_workspaces(workspace_id) ON DELETE CASCADE,
  auth_uid TEXT NOT NULL,
  entries JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, auth_uid)
);

-- ============================================================================
-- Atomic RPC: Optimistic Manifest Revision Commit
-- ============================================================================
CREATE OR REPLACE FUNCTION public.vtp_commit_manifest(
  p_workspace_id TEXT,
  p_expected_server_revision BIGINT,
  p_meta_digest TEXT,
  p_materials_digest TEXT,
  p_materials_count INTEGER,
  p_materials_chunk_count INTEGER,
  p_account_chunk_count INTEGER,
  p_warehouse_chunk_count INTEGER,
  p_tombstone_chunk_count INTEGER,
  p_inbound_index_chunk_count INTEGER,
  p_outbound_index_chunk_count INTEGER,
  p_bump_meta_revision BOOLEAN DEFAULT FALSE,
  p_bump_materials_revision BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_row public.vtp_workspaces%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  SELECT * INTO v_row
  FROM public.vtp_workspaces
  WHERE workspace_id = p_workspace_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Workspace not found: %', p_workspace_id;
  END IF;

  IF p_expected_server_revision >= 0 AND v_row.server_revision <> p_expected_server_revision THEN
    RETURN jsonb_build_object(
      'conflict', TRUE,
      'current_server_revision', v_row.server_revision,
      'current_meta_digest', v_row.meta_digest,
      'current_materials_digest', v_row.materials_digest
    );
  END IF;

  UPDATE public.vtp_workspaces
  SET
    server_revision = v_row.server_revision + 1,
    meta_revision = CASE WHEN p_bump_meta_revision THEN v_row.meta_revision + 1 ELSE v_row.meta_revision END,
    materials_revision = CASE WHEN p_bump_materials_revision THEN v_row.materials_revision + 1 ELSE v_row.materials_revision END,
    meta_digest = COALESCE(NULLIF(p_meta_digest, ''), v_row.meta_digest),
    materials_digest = COALESCE(NULLIF(p_materials_digest, ''), v_row.materials_digest),
    materials_count = GREATEST(0, COALESCE(p_materials_count, v_row.materials_count)),
    materials_chunk_count = GREATEST(0, COALESCE(p_materials_chunk_count, v_row.materials_chunk_count)),
    account_chunk_count = GREATEST(0, COALESCE(p_account_chunk_count, v_row.account_chunk_count)),
    warehouse_chunk_count = GREATEST(0, COALESCE(p_warehouse_chunk_count, v_row.warehouse_chunk_count)),
    tombstone_chunk_count = GREATEST(0, COALESCE(p_tombstone_chunk_count, v_row.tombstone_chunk_count)),
    inbound_index_chunk_count = GREATEST(0, COALESCE(p_inbound_index_chunk_count, v_row.inbound_index_chunk_count)),
    outbound_index_chunk_count = GREATEST(0, COALESCE(p_outbound_index_chunk_count, v_row.outbound_index_chunk_count)),
    updated_by_uid = auth.uid(),
    updated_at = NOW()
  WHERE workspace_id = p_workspace_id
  RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'conflict', FALSE,
    'server_revision', v_row.server_revision,
    'meta_revision', v_row.meta_revision,
    'materials_revision', v_row.materials_revision,
    'meta_digest', v_row.meta_digest,
    'materials_digest', v_row.materials_digest
  );
END;
$$;

-- ============================================================================
-- Helper: check if current authenticated user is Admin (created after tables)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.vtp_is_admin()
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT LOWER(COALESCE(auth.jwt() ->> 'email', '')) = 'voduongphu@gmail.com'
    OR EXISTS (
      SELECT 1
      FROM public.vtp_workspace_members m
      WHERE m.auth_uid = auth.uid()
        AND m.role = 'admin'
    );
$$;

-- ============================================================================
-- Explicit Privileges for authenticated Role (idempotent)
-- ============================================================================
GRANT USAGE ON SCHEMA public TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.vtp_workspaces,
  public.vtp_workspace_members,
  public.vtp_domain_chunks,
  public.vtp_receipts,
  public.vtp_receipt_item_chunks,
  public.vtp_sessions,
  public.vtp_osd_attachments,
  public.vtp_mgmer_overrides,
  public.vtp_user_preferences,
  public.vtp_login_history
TO authenticated;
GRANT EXECUTE ON FUNCTION public.vtp_commit_manifest(
  TEXT, BIGINT, TEXT, TEXT, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, BOOLEAN, BOOLEAN
) TO authenticated;
GRANT EXECUTE ON FUNCTION public.vtp_is_admin() TO authenticated;

-- ============================================================================
-- Row Level Security (RLS)
-- ============================================================================
ALTER TABLE public.vtp_workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vtp_workspace_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vtp_domain_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vtp_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vtp_receipt_item_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vtp_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vtp_osd_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vtp_mgmer_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vtp_user_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vtp_login_history ENABLE ROW LEVEL SECURITY;

-- Drop old policies if re-running
DROP POLICY IF EXISTS "vtp_workspaces_auth_all" ON public.vtp_workspaces;
DROP POLICY IF EXISTS "vtp_members_auth_select" ON public.vtp_workspace_members;
DROP POLICY IF EXISTS "vtp_members_self_insert" ON public.vtp_workspace_members;
DROP POLICY IF EXISTS "vtp_members_self_update" ON public.vtp_workspace_members;
DROP POLICY IF EXISTS "vtp_domain_chunks_select" ON public.vtp_domain_chunks;
DROP POLICY IF EXISTS "vtp_domain_chunks_write" ON public.vtp_domain_chunks;
DROP POLICY IF EXISTS "vtp_domain_chunks_update" ON public.vtp_domain_chunks;
DROP POLICY IF EXISTS "vtp_domain_chunks_delete" ON public.vtp_domain_chunks;
DROP POLICY IF EXISTS "vtp_receipts_auth_all" ON public.vtp_receipts;
DROP POLICY IF EXISTS "vtp_receipt_chunks_auth_all" ON public.vtp_receipt_item_chunks;
DROP POLICY IF EXISTS "vtp_sessions_auth_all" ON public.vtp_sessions;
DROP POLICY IF EXISTS "vtp_osd_attachments_auth_all" ON public.vtp_osd_attachments;
DROP POLICY IF EXISTS "vtp_mgmer_overrides_auth_all" ON public.vtp_mgmer_overrides;
DROP POLICY IF EXISTS "vtp_user_preferences_auth_all" ON public.vtp_user_preferences;
DROP POLICY IF EXISTS "vtp_login_history_select" ON public.vtp_login_history;
DROP POLICY IF EXISTS "vtp_login_history_write" ON public.vtp_login_history;
DROP POLICY IF EXISTS "vtp_login_history_update" ON public.vtp_login_history;

-- Workspaces: authenticated users can read/write workspace manifest
CREATE POLICY "vtp_workspaces_auth_all"
  ON public.vtp_workspaces
  FOR ALL
  TO authenticated
  USING (auth.uid() IS NOT NULL)
  WITH CHECK (auth.uid() IS NOT NULL);

-- Workspace members: authenticated users can view members and manage their own membership row
CREATE POLICY "vtp_members_auth_select"
  ON public.vtp_workspace_members
  FOR SELECT
  TO authenticated
  USING (auth.uid() IS NOT NULL);

CREATE POLICY "vtp_members_self_insert"
  ON public.vtp_workspace_members
  FOR INSERT
  TO authenticated
  WITH CHECK ((auth.uid() = auth_uid AND role <> 'admin') OR public.vtp_is_admin());

CREATE POLICY "vtp_members_self_update"
  ON public.vtp_workspace_members
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = auth_uid OR public.vtp_is_admin())
  WITH CHECK ((auth.uid() = auth_uid AND role <> 'admin') OR public.vtp_is_admin());

-- Domain chunks: isolate users_pii to Admin only; shared domains accessible to authenticated users
CREATE POLICY "vtp_domain_chunks_select"
  ON public.vtp_domain_chunks
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND (domain <> 'users_pii' OR public.vtp_is_admin())
  );

CREATE POLICY "vtp_domain_chunks_write"
  ON public.vtp_domain_chunks
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND (domain <> 'users_pii' OR public.vtp_is_admin())
  );

CREATE POLICY "vtp_domain_chunks_update"
  ON public.vtp_domain_chunks
  FOR UPDATE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND (domain <> 'users_pii' OR public.vtp_is_admin())
  )
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND (domain <> 'users_pii' OR public.vtp_is_admin())
  );

CREATE POLICY "vtp_domain_chunks_delete"
  ON public.vtp_domain_chunks
  FOR DELETE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND (domain <> 'users_pii' OR public.vtp_is_admin())
  );

-- Receipts, item chunks, sessions, OSD attachments, MGMER overrides, preferences
CREATE POLICY "vtp_receipts_auth_all"
  ON public.vtp_receipts
  FOR ALL
  TO authenticated
  USING (auth.uid() IS NOT NULL)
  WITH CHECK (auth.uid() IS NOT NULL);

CREATE POLICY "vtp_receipt_chunks_auth_all"
  ON public.vtp_receipt_item_chunks
  FOR ALL
  TO authenticated
  USING (auth.uid() IS NOT NULL)
  WITH CHECK (auth.uid() IS NOT NULL);

CREATE POLICY "vtp_sessions_auth_all"
  ON public.vtp_sessions
  FOR ALL
  TO authenticated
  USING (auth.uid() IS NOT NULL)
  WITH CHECK (auth.uid() IS NOT NULL);

CREATE POLICY "vtp_osd_attachments_auth_all"
  ON public.vtp_osd_attachments
  FOR ALL
  TO authenticated
  USING (auth.uid() IS NOT NULL)
  WITH CHECK (auth.uid() IS NOT NULL);

CREATE POLICY "vtp_mgmer_overrides_auth_all"
  ON public.vtp_mgmer_overrides
  FOR ALL
  TO authenticated
  USING (auth.uid() IS NOT NULL)
  WITH CHECK (auth.uid() IS NOT NULL);

CREATE POLICY "vtp_user_preferences_auth_all"
  ON public.vtp_user_preferences
  FOR ALL
  TO authenticated
  USING (auth.uid() IS NOT NULL)
  WITH CHECK (auth.uid() IS NOT NULL);

-- Login history: users can read/write their own record; admin can read all users' history
CREATE POLICY "vtp_login_history_select"
  ON public.vtp_login_history
  FOR SELECT
  TO authenticated
  USING (auth.uid()::text = auth_uid OR public.vtp_is_admin());

CREATE POLICY "vtp_login_history_write"
  ON public.vtp_login_history
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid()::text = auth_uid OR public.vtp_is_admin());

CREATE POLICY "vtp_login_history_update"
  ON public.vtp_login_history
  FOR UPDATE
  TO authenticated
  USING (auth.uid()::text = auth_uid OR public.vtp_is_admin())
  WITH CHECK (auth.uid()::text = auth_uid OR public.vtp_is_admin());

-- ============================================================================
-- Enable Supabase Realtime Publication on Key Tables
-- ============================================================================
DO $$
DECLARE
  t TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    FOREACH t IN ARRAY ARRAY[
      'vtp_workspaces',
      'vtp_sessions',
      'vtp_domain_chunks',
      'vtp_mgmer_overrides',
      'vtp_user_preferences'
    ]
    LOOP
      IF NOT EXISTS (
        SELECT 1
        FROM pg_publication_tables
        WHERE pubname = 'supabase_realtime'
          AND schemaname = 'public'
          AND tablename = t
      ) THEN
        EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', t);
      END IF;
    END LOOP;
  END IF;
END $$;
