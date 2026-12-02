import { fileURLToPath, URL } from 'node:url'
import { configDefaults, defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url))

export default defineConfig({
  // The server sends the built page at /admin (server/admin-page.mjs); absolute asset addresses work with or without the slash.
  base: '/admin/',
  plugins: [vue()],
  resolve: {
    alias: [
      // The management page imports with `@/…`; those resolve inside src/admin.
      { find: '@', replacement: here('./src/admin') },
      // Tests only: Element Plus's per-file ES build cannot be loaded by Node as it is (it imports names from
      // CommonJS packages), and having Vite transform its thousands of files in every test process made the suite
      // slow enough to time out next to the server tests. Its one-file build is the same code and loads directly.
      ...(process.env.VITEST ? [{ find: /^element-plus$/, replacement: here('./node_modules/element-plus/dist/index.full.mjs') }] : []),
    ],
  },
  test: {
    // Agent worktrees (Claude Code keeps them under .claude/worktrees) hold whole copies of the repository, and the
    // desktop app (desktop/ in the published repository) runs its own tests with node --test.
    exclude: [...configDefaults.exclude, '**/.claude/**', '**/.worktrees/**', 'desktop/**'],
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts', './src/admin/test-setup.ts'],
  },
  server: {
    host: true,
    port: 5174,
    strictPort: true,
    proxy: {
      '/api': 'http://127.0.0.1:8787',
    },
  },
})
