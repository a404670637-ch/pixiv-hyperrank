import { defineConfig } from 'vite';
import { resolve } from 'node:path';

// MV3 扩展的构建配置：
// - gallery.html / offscreen.html 是两个独立扩展页面
// - background.ts 作为 module service worker 单独输出为 background.js
// - content.js 由 scripts/build-content.mjs 用 esbuild 单独打成 IIFE（不能是 ESM）
export default defineConfig({
  base: './',
  publicDir: 'public',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'chrome114',
    assetsInlineLimit: 0,
    sourcemap: false,
    rollupOptions: {
      input: {
        gallery: resolve(import.meta.dirname, 'gallery.html'),
        offscreen: resolve(import.meta.dirname, 'offscreen.html'),
        background: resolve(import.meta.dirname, 'src/background/background.ts'),
      },
      output: {
        entryFileNames: (chunk) =>
          chunk.name === 'background' ? 'background.js' : 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
  esbuild: {
    jsx: 'automatic',
    jsxImportSource: 'preact',
  },
});
