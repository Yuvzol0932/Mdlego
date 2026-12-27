/// <reference types="vitest/config" />
import { defineConfig, type Plugin } from 'vite';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

const pkg = JSON.parse(readFileSync(resolve(here, 'package.json'), 'utf8')) as {
  version: string;
};

// buildId is stamped once per build: git short hash + UTC timestamp.
// It is shown in-app so a human can prove which exact build is installed.
const commit = process.env.GIT_COMMIT ?? 'nogit';
const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
const buildId = `${commit}-${stamp}`;

/**
 * 把 pdfjs-dist 的运行时资源（worker、中文 CMap、标准字体、wasm 解码器、ICC）
 * 复制到 web/public/pdfjs/，让 Vite dev 与生产构建都能离线提供这些静态文件。
 * 目标目录已加入 .gitignore，只在 pdfjs-dist 版本变化时重新复制。
 */
function pdfjsAssetsPlugin(): Plugin {
  const target = resolve(here, 'web/public/pdfjs');
  const marker = resolve(target, '.version');
  const version = (
    JSON.parse(readFileSync(resolve(here, 'node_modules/pdfjs-dist/package.json'), 'utf8')) as {
      version: string;
    }
  ).version;

  return {
    name: 'mdlego-pdfjs-assets',
    buildStart() {
      if (existsSync(marker) && readFileSync(marker, 'utf8').trim() === version) return;
      rmSync(target, { recursive: true, force: true });
      mkdirSync(target, { recursive: true });
      const source = resolve(here, 'node_modules/pdfjs-dist');
      for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
        cpSync(resolve(source, dir), resolve(target, dir), { recursive: true });
      }
      cpSync(
        resolve(source, 'legacy/build/pdf.worker.min.mjs'),
        resolve(target, 'pdf.worker.min.mjs'),
      );
      writeFileSync(marker, version);
    },
  };
}

export default defineConfig({
  plugins: [pdfjsAssetsPlugin()],
  root: resolve(here, 'web'),
  publicDir: resolve(here, 'web/public'),
  base: './',
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __BUILD_ID__: JSON.stringify(buildId),
  },
  build: {
    outDir: resolve(here, 'www'),
    emptyOutDir: true,
    target: 'es2022',
    assetsDir: 'assets',
    rollupOptions: {
      output: {
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
  test: {
    // 默认会把 .css 清空；对比度测试与弹层样式断言要读 CSS 原文
    css: { include: [/tokens.*.css/, /styles\/dict\.css$/, /styles\/library\.css$/] },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
  },
});
