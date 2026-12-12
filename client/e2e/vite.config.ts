import { fileURLToPath, URL } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  // e2e root 是 client/e2e，静态夹具放在 client/public 下，需显式指回主 public 目录。
  publicDir: fileURLToPath(new URL('../public', import.meta.url)),
  plugins: [react()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('../src', import.meta.url)),
      '@monaco-editor/react': fileURLToPath(new URL('./monaco-stub.tsx', import.meta.url)),
      'monaco-editor': fileURLToPath(new URL('./monaco-stub.tsx', import.meta.url)),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5189,
    strictPort: true,
  },
});
