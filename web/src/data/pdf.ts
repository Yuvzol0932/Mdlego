/**
 * PDF 引擎封装（data 层）—— 完全离线的 pdfjs-dist legacy 构建。
 *
 * 职责只有三件：
 *   1. 从 IndexedDB `pdfs` 表读取原始字节并交给 pdf.js；
 *   2. 把页面按指定缩放比例渲染到 canvas（取消旧渲染、防止同一画布并发渲染）；
 *   3. 把 pdf.js 的异常翻译成人能看懂的中文原因。
 *
 * worker、CMap（中文 PDF 必须）、标准字体与 wasm 解码器都在构建期复制到
 * `pdfjs/` 目录，运行时不访问网络。
 */

import { getPdfBytes } from './db';
import type { PdfPageTextInput, PdfTextSpan } from '../core/pdf-text';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';

/** 单页尺寸（PDF 点，1/72 英寸）。 */
export interface PdfPageInfo {
  readonly width: number;
  readonly height: number;
}

/** 一次可取消的页面渲染。 */
export interface PdfRender {
  readonly promise: Promise<void>;
  cancel(): void;
}

/** OCR 用的页面图片：JPEG base64 + 图片尺寸 + PDF 页面点尺寸。 */
export interface PdfOcrImage {
  readonly base64: string;
  readonly width: number;
  readonly height: number;
  readonly pageWidth: number;
  readonly pageHeight: number;
}

/** 已打开的 PDF 文档句柄。 */
export interface PdfDocumentHandle {
  readonly pageCount: number;
  pageSize(page: number): Promise<PdfPageInfo>;
  /** 把第 page 页（1-based）渲染进 canvas；scale 为 CSS 像素 / PDF 点。 */
  renderPage(page: number, canvas: HTMLCanvasElement, scale: number, rotation?: number): PdfRender;
  /** 提取第 page 页（1-based）的定位文本片段（用于重排阅读模式）。 */
  pageText(page: number): Promise<PdfPageTextInput>;
  /** 以 OCR 友好的分辨率把第 page 页渲染成 JPEG（扫描版 PDF 转文字用）。 */
  renderPageOcrImage(page: number): Promise<PdfOcrImage>;
  destroy(): void;
}

type PdfJsModule = typeof import('pdfjs-dist/legacy/build/pdf.mjs');

let pdfjsPromise: Promise<PdfJsModule> | null = null;

/** 公开资源目录的绝对 URL（兼容 Vite dev、Capacitor https://localhost/ 与相对 base）。 */
function assetUrl(path: string): string {
  return new URL(`./pdfjs/${path}`, document.baseURI).href;
}

/** 懒加载 pdf.js 并配置 worker 地址；加载失败允许下次重试。 */
function loadPdfJs(): Promise<PdfJsModule> {
  if (pdfjsPromise !== null) return pdfjsPromise;
  pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs')
    .then((mod) => {
      mod.GlobalWorkerOptions.workerSrc = assetUrl('pdf.worker.min.mjs');
      return mod;
    })
    .catch((error: unknown) => {
      pdfjsPromise = null;
      throw error;
    });
  return pdfjsPromise;
}

/** 把 pdf.js 的底层错误翻译成用户可读的中文。 */
function humanizePdfError(error: unknown): Error {
  const name = error instanceof Error ? error.name : '';
  if (name === 'PasswordException') return new Error('这份 PDF 受密码保护，暂不支持打开');
  if (name === 'InvalidPDFException') return new Error('PDF 文件已损坏或格式不受支持');
  if (name === 'MissingPDFException') return new Error('找不到 PDF 原始文件，请重新导入');
  if (error instanceof Error) return new Error(`无法打开 PDF：${error.message}`);
  return new Error(`无法打开 PDF：${String(error)}`);
}

/**
 * 同一张 canvas 上一次只允许一个渲染任务：pdf.js 在前一个任务未结束时会抛
 * "Cannot use the same canvas during multiple render() operations"。
 * 新任务先等旧任务（通常已被 cancel）收尾，再开始。
 */
const canvasQueue = new WeakMap<HTMLCanvasElement, Promise<void>>();

interface RawTextItem {
  readonly str: string;
  readonly transform: readonly number[];
  readonly width: number;
  readonly height: number;
  readonly hasEOL: boolean;
}

/** 把 pdf.js 的 TextItem | TextMarkedContent 收敛成只含我们关心的字段的普通对象。 */
function asRawTextItem(item: unknown): RawTextItem | null {
  if (typeof item !== 'object' || item === null) return null;
  const record = item as Record<string, unknown>;
  const str = record['str'];
  if (typeof str !== 'string') return null;
  const rawTransform = record['transform'];
  const transform = Array.isArray(rawTransform)
    ? rawTransform.map((value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0))
    : [1, 0, 0, 1, 0, 0];
  const width = typeof record['width'] === 'number' && Number.isFinite(record['width']) ? record['width'] : 0;
  const height = typeof record['height'] === 'number' && Number.isFinite(record['height']) ? record['height'] : 0;
  return { str, transform, width, height, hasEOL: record['hasEOL'] === true };
}

/** 提取一页的文本片段：把 PDF 坐标系（左下原点）映射成视口坐标系（左上原点、scale=1）。 */
async function extractPageText(proxy: PDFPageProxy, page: number): Promise<PdfPageTextInput> {
  const viewport = proxy.getViewport({ scale: 1, rotation: 0 });
  const content = await proxy.getTextContent();
  const matrix = viewport.transform;
  const m0 = matrix[0] ?? 1;
  const m1 = matrix[1] ?? 0;
  const m2 = matrix[2] ?? 0;
  const m3 = matrix[3] ?? 0;
  const m4 = matrix[4] ?? 0;
  const m5 = matrix[5] ?? 0;
  const mapPoint = (px: number, py: number): { x: number; y: number } => ({
    x: m0 * px + m2 * py + m4,
    y: m1 * px + m3 * py + m5,
  });

  const spans: PdfTextSpan[] = [];
  for (const rawItem of content.items) {
    const item = asRawTextItem(rawItem);
    if (item === null || item.str.length === 0) continue;
    const t = item.transform;
    const a = t[0] ?? 1;
    const b = t[1] ?? 0;
    const c = t[2] ?? 0;
    const d = t[3] ?? 1;
    const e = t[4] ?? 0;
    const f = t[5] ?? 0;
    const width = Math.max(0, item.width);
    const fontHeight = Math.hypot(c, d) || Math.hypot(a, b) || item.height || 10;
    const p0 = mapPoint(e, f);
    const p1 = mapPoint(e + width, f);
    const p2 = mapPoint(e, f + fontHeight);
    const x = Math.min(p0.x, p1.x, p2.x);
    const y = Math.min(p0.y, p1.y, p2.y);
    const maxX = Math.max(p0.x, p1.x, p2.x);
    const maxY = Math.max(p0.y, p1.y, p2.y);
    spans.push({
      text: item.str,
      x,
      y,
      width: Math.max(0, maxX - x),
      height: Math.max(1, maxY - y),
      hasEOL: item.hasEOL,
    });
  }
  return { page, width: viewport.width, height: viewport.height, spans };
}

/** 打开一篇 PDF（读取 IndexedDB 中的原始字节）。 */
export async function openPdfDocument(docId: string): Promise<PdfDocumentHandle> {
  const bytes = await getPdfBytes(docId);
  if (bytes === null) throw new Error('PDF 原始文件不在这台设备上，请重新导入');

  let pdfjs: PdfJsModule;
  let doc: PDFDocumentProxy;
  let destroyDocument: () => Promise<void> = async () => undefined;
  try {
    pdfjs = await loadPdfJs();
    const task = pdfjs.getDocument({
      data: bytes,
      cMapUrl: assetUrl('cmaps/'),
      cMapPacked: true,
      standardFontDataUrl: assetUrl('standard_fonts/'),
      wasmUrl: assetUrl('wasm/'),
      iccUrl: assetUrl('iccs/'),
      // 系统字体优先，减少内置字体加载
      useSystemFonts: true,
    });
    doc = await task.promise;
    destroyDocument = () => task.destroy();
  } catch (error) {
    throw humanizePdfError(error);
  }

  let destroyed = false;
  const pageCache = new Map<number, Promise<PDFPageProxy>>();
  const textCache = new Map<number, Promise<PdfPageTextInput>>();
  const maxPage = Math.max(1, doc.numPages);

  const getPage = (page: number): Promise<PDFPageProxy> => {
    const index = Math.min(maxPage, Math.max(1, Math.floor(page)));
    const cached = pageCache.get(index);
    if (cached !== undefined) return cached;
    const task = doc.getPage(index);
    pageCache.set(index, task);
    // 失败不缓存，允许重试
    void task.catch(() => pageCache.delete(index));
    return task;
  };

  return {
    pageCount: doc.numPages,

    async pageSize(page: number): Promise<PdfPageInfo> {
      const proxy = await getPage(page);
      const viewport = proxy.getViewport({ scale: 1, rotation: 0 });
      return { width: viewport.width, height: viewport.height };
    },

    pageText(page: number): Promise<PdfPageTextInput> {
      const index = Math.min(maxPage, Math.max(1, Math.floor(page)));
      const cached = textCache.get(index);
      if (cached !== undefined) return cached;
      const task = getPage(index).then((proxy) => extractPageText(proxy, index));
      textCache.set(index, task);
      void task.catch(() => textCache.delete(index));
      return task;
    },

    async renderPageOcrImage(page: number): Promise<PdfOcrImage> {
      if (destroyed) throw new Error('PDF 已关闭');
      const proxy = await getPage(page);
      if (destroyed) throw new Error('PDF 已关闭');
      const baseViewport = proxy.getViewport({ scale: 1, rotation: 0 });
      // 目标长边约 1600px：对 500×740pt 的词书扫描页约 2.15 倍，正文与音标足够清晰，
      // 同时把单页 base64 控制在几百 KB，避免 300 多页 OCR 时桥接内存峰值过高。
      const longSide = Math.max(baseViewport.width, baseViewport.height, 1);
      const scale = Math.min(2.4, Math.max(1.3, 1600 / longSide));
      const viewport = proxy.getViewport({ scale, rotation: 0 });
      const width = Math.max(1, Math.floor(viewport.width));
      const height = Math.max(1, Math.floor(viewport.height));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { alpha: false });
      if (ctx === null) throw new Error('无法创建 OCR 画布');
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, width, height);
      await proxy.render({ canvasContext: ctx, canvas, viewport }).promise;
      if (destroyed) {
        canvas.width = 0;
        canvas.height = 0;
        throw new Error('PDF 已关闭');
      }
      const dataUrl = canvas.toDataURL('image/jpeg', 0.86);
      canvas.width = 0;
      canvas.height = 0;
      const comma = dataUrl.indexOf(',');
      return {
        base64: comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl,
        width,
        height,
        pageWidth: baseViewport.width,
        pageHeight: baseViewport.height,
      };
    },

    renderPage(page: number, canvas: HTMLCanvasElement, scale: number, rotation = 0): PdfRender {
      let cancelled = false;
      let task: RenderTask | null = null;

      const previous = canvasQueue.get(canvas) ?? Promise.resolve();
      const run = (async (): Promise<void> => {
        await previous.catch(() => undefined);
        if (cancelled) return;
        if (destroyed) throw new Error('PDF 已关闭');
        const proxy = await getPage(page);
        if (cancelled) return;
        const viewport = proxy.getViewport({ scale, rotation });
        const outputScale = Math.min(Math.max(window.devicePixelRatio || 1, 1), 3);
        const pixelWidth = Math.max(1, Math.floor(viewport.width * outputScale));
        const pixelHeight = Math.max(1, Math.floor(viewport.height * outputScale));
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
        // 画布尺寸由外层槽位 / 占位样式决定，CSS 铺满容器；缩放期间旧画布会先平滑拉伸，
        // 等新分辨率的离屏画布渲染完成后再整体替换，避免清空画布造成黑屏闪烁。
        const ctx = canvas.getContext('2d', { alpha: false });
        if (ctx === null) throw new Error('无法创建 PDF 画布');
        ctx.fillStyle = 'white';
        ctx.fillRect(0, 0, pixelWidth, pixelHeight);
        task = proxy.render({
          canvasContext: ctx,
          canvas,
          viewport,
          transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined,
        });
        try {
          await task.promise;
        } catch (error) {
          if (cancelled) return;
          throw error;
        }
      })();

      const settled = run.catch(() => undefined);
      canvasQueue.set(canvas, settled);

      return {
        promise: run,
        cancel() {
          cancelled = true;
          if (task !== null) {
            try {
              task.cancel();
            } catch {
              /* 已结束或已取消 */
            }
          }
        },
      };
    },

    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      pageCache.clear();
      textCache.clear();
      void destroyDocument().catch(() => undefined);
    },
  };
}
