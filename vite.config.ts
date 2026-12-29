import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig, loadEnv} from 'vite';
import {extractPublicSupabaseRuntimeConfig} from './src/utils/supabaseSyncHelpers';

export default defineConfig(({mode}) => {
  const loaded = loadEnv(mode, process.cwd(), '');
  const mergedEnv: Record<string, string | undefined> = {
    ...loaded,
    ...process.env,
  };
  const publicSupabase = extractPublicSupabaseRuntimeConfig(mergedEnv);
  const define: Record<string, string> = {};
  if (!mergedEnv.VITE_SUPABASE_URL && publicSupabase.supabaseUrl) {
    define['import.meta.env.VITE_SUPABASE_URL'] = JSON.stringify(publicSupabase.supabaseUrl);
  }
  if (!mergedEnv.VITE_SUPABASE_ANON_KEY && publicSupabase.supabaseAnonKey) {
    define['import.meta.env.VITE_SUPABASE_ANON_KEY'] = JSON.stringify(publicSupabase.supabaseAnonKey);
  }

  return {
    plugins: [react(), tailwindcss()],
    define,
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
