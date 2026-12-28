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
/**
 * PDF.js 6 的 legacy 构建仍会直接调用 Promise.withResolvers / URL.parse，
 * 旧版 Android WebView（Chromium < 119 / < 126）没有这两个 API；
 * 在 Worker 入口前注入最小垫片，主线程由 web/src/main.ts 同步注入同一组垫片。
 */
const PDFJS_COMPAT = [
  "if(typeof Promise.withResolvers!=='function'){Promise.withResolvers=function(){let resolve,reject;const promise=new Promise((res,rej)=>{resolve=res;reject=rej});return{promise,resolve,reject}};}",
  "if(typeof URL!=='undefined'&&typeof URL.parse!=='function'){URL.parse=function(u,b){try{return new URL(u,b)}catch{return null}};}",
].join('');

function pdfjsAssetsPlugin(): Plugin {
  const target = resolve(here, 'web/public/pdfjs');
  const marker = resolve(target, '.version');
  const version = `${
    (
      JSON.parse(readFileSync(resolve(here, 'node_modules/pdfjs-dist/package.json'), 'utf8')) as {
        version: string;
      }
    ).version
  }+compat1`;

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
      const workerFile = resolve(target, 'pdf.worker.min.mjs');
      writeFileSync(workerFile, `${PDFJS_COMPAT}\n${readFileSync(workerFile, 'utf8')}`);
      writeFileSync(marker, version);
    },
  };
}

/**
 * 把浏览器端 Tesseract.js OCR 运行时（worker、wasm 核心、中英语言包）
 * 复制到 web/public/ocr/。Android 原生环境使用内置 ML Kit，不加载这些资源。
 */
function ocrAssetsPlugin(): Plugin {
  const target = resolve(here, 'web/public/ocr');
  const marker = resolve(target, '.version');
  const tessVersion = (
    JSON.parse(readFileSync(resolve(here, 'node_modules/tesseract.js/package.json'), 'utf8')) as {
      version: string;
    }
  ).version;
  const coreVersion = (
    JSON.parse(readFileSync(resolve(here, 'node_modules/tesseract.js-core/package.json'), 'utf8')) as {
      version: string;
    }
  ).version;
  const version = `${tessVersion}+${coreVersion}`;

  return {
    name: 'mdlego-ocr-assets',
    buildStart() {
      if (existsSync(marker) && readFileSync(marker, 'utf8').trim() === version) return;
      rmSync(target, { recursive: true, force: true });
      mkdirSync(target, { recursive: true });
      cpSync(
        resolve(here, 'node_modules/tesseract.js/dist/worker.min.js'),
        resolve(target, 'worker.min.js'),
      );
      cpSync(
        resolve(here, 'node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm.js'),
        resolve(target, 'tesseract-core-simd-lstm.wasm.js'),
      );
      const dataDir = resolve(here, 'web/ocr-data');
      for (const file of ['chi_sim.traineddata.gz', 'eng.traineddata.gz']) {
        cpSync(resolve(dataDir, file), resolve(target, file));
      }
      writeFileSync(marker, version);
    },
  };
}

export default defineConfig({
  plugins: [pdfjsAssetsPlugin(), ocrAssetsPlugin()],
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
