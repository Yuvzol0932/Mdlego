/**
 * 整篇 PDF 文本提取编排（data 层）。
 *
 * 流程：
 *   1. 先用 pdf.js 提取原生文字层；整篇可用时直接重排并缓存；
 *   2. 扫描版 PDF（文字层为空/不足）且具备离线 OCR 能力时，逐页渲染页面图片并识别文字，
 *      结果按页写入 IndexedDB `pdfOcr` 表 —— 中断/关闭后下次打开从断点继续；
 *   3. OCR 过程中通过回调流式返回每页重排结果，阅读页可以边识别边显示文字；
 *   4. 全部完成后按整篇做页眉页脚清理并写入内存缓存。
 */

import {
  reflowPdfDocument,
  splitOcrLineSegments,
  type PdfPageTextInput,
  type PdfReflowDocument,
  type PdfReflowPage,
  type PdfTextSpan,
} from '../core/pdf-text';
import type { PdfDocumentHandle, PdfOcrImage } from './pdf';
import { getPdfOcrByDoc, putPdfOcrPage } from './db';
import { isOcrAvailable, recognizeOcrImage, type OcrLine } from './ocr';

const CACHE_MAX = 3;
const cache = new Map<string, PdfReflowDocument>();
/** 记录整篇重排结果来自 OCR（用于再次打开时仍先询问用户是否进入文字阅读）。 */
const cacheOcr = new Set<string>();

export interface PdfReflowOptions {
  readonly isCancelled?: () => boolean;
  /** OCR 优先从当前阅读页开始向前识别，再回头补前面的页。 */
  readonly startPage?: number;
  /** 默认 true；为 false 时只探测扫描版与已缓存页并交给 UI 选择，不自动开始 OCR。 */
  readonly autoRun?: boolean;
  /** 扫描版且具备离线 OCR 能力时回调：complete 表示整本已识别完成，reflow 可直接用于文本阅读。 */
  readonly onOcrAvailable?: (info: {
    readonly done: number;
    readonly total: number;
    readonly complete: boolean;
    readonly reflow: PdfReflowDocument;
  }) => void;
  /** 即将开始 OCR（已从缓存恢复部分页时也会立刻回调，便于先展示已识别内容）。 */
  readonly onOcrStart?: (info: { readonly done: number; readonly total: number; readonly reflow: PdfReflowDocument }) => void;
  /** 每完成一页 OCR 回调；reflow 含该页结果，尚未识别的页为 pending。 */
  readonly onOcrPage?: (
    page: PdfReflowPage,
    reflow: PdfReflowDocument,
    done: number,
    total: number,
  ) => void;
  readonly onOcrDone?: (info: {
    readonly reflow: PdfReflowDocument;
    readonly done: number;
    readonly total: number;
    readonly cancelled: boolean;
  }) => void;
}

/** 把 OCR 引擎返回的行/词框映射到 PDF 页面坐标系；同一行跨栏时按词间大留白拆段。 */
export function ocrLinesToInput(page: number, image: PdfOcrImage, lines: readonly OcrLine[]): PdfPageTextInput {
  const sx = image.width > 0 ? image.pageWidth / image.width : 1;
  const sy = image.height > 0 ? image.pageHeight / image.height : 1;
  const spans: PdfTextSpan[] = [];
  for (const line of lines) {
    for (const segment of splitOcrLineSegments(line)) {
      spans.push({
        text: segment.text,
        x: segment.x * sx,
        y: segment.y * sy,
        width: Math.max(0.1, segment.width * sx),
        height: Math.max(1, segment.height * sy),
        hasEOL: false,
      });
    }
  }
  return { page, width: image.pageWidth, height: image.pageHeight, spans, ocr: true };
}

/** 单页结果：复用整篇的页眉页脚清理规则（单页时只剔除独立页码行）。 */
function reflowSingleInput(input: PdfPageTextInput): PdfReflowPage {
  const single = reflowPdfDocument([input]);
  return single.pages[0] ?? { page: input.page, kind: 'fallback', reason: 'empty' };
}

function buildDocFromPages(results: readonly (PdfReflowPage | undefined)[], pageCount: number): PdfReflowDocument {
  const pages: PdfReflowPage[] = [];
  let textPages = 0;
  let charCount = 0;
  for (let page = 1; page <= pageCount; page += 1) {
    const result = results[page - 1] ?? { page, kind: 'pending' as const };
    pages.push(result);
    if (result.kind === 'text') {
      textPages += 1;
      for (const block of result.blocks) charCount += block.text.length;
    }
  }
  const usable = pageCount > 0
    && textPages >= Math.max(1, Math.ceil(pageCount * 0.35))
    && charCount >= Math.max(80, textPages * 30);
  return { pages, totalPages: pageCount, textPages, charCount, usable };
}

function storeCache(docId: string, doc: PdfReflowDocument, fromOcr = false): void {
  cache.set(docId, doc);
  if (fromOcr) cacheOcr.add(docId);
  else cacheOcr.delete(docId);
  if (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) {
      cache.delete(oldest);
      cacheOcr.delete(oldest);
    }
  }
}

/** 读取已缓存的整篇重排结果（没有则返回 null）。 */
export function peekPdfReflow(docId: string): PdfReflowDocument | null {
  return cache.get(docId) ?? null;
}

/** 提取并重排整篇 PDF；扫描版且 OCR 可用时逐页 OCR 并流式回调进度。 */
export async function extractPdfReflow(
  docId: string,
  handle: PdfDocumentHandle,
  pageCount: number,
  options: PdfReflowOptions = {},
): Promise<PdfReflowDocument> {
  const cached = cache.get(docId);
  if (cached !== undefined) {
    if (cacheOcr.has(docId) && cached.usable) {
      options.onOcrAvailable?.({
        done: cached.totalPages,
        total: cached.totalPages,
        complete: true,
        reflow: cached,
      });
    }
    return cached;
  }
  const isCancelled = options.isCancelled ?? (() => false);

  const nativeInputs: PdfPageTextInput[] = [];
  for (let page = 1; page <= pageCount; page += 1) {
    if (isCancelled()) return buildDocFromPages([], pageCount);
    try {
      nativeInputs.push(await handle.pageText(page));
    } catch {
      // 文档被关闭 / 销毁导致的中断不当作「无文字层」，更不能写入缓存
      if (isCancelled()) return buildDocFromPages([], pageCount);
      nativeInputs.push({ page, width: 0, height: 0, spans: [] });
    }
  }
  if (isCancelled()) return buildDocFromPages([], pageCount);
  const nativeDoc = reflowPdfDocument(nativeInputs);
  if (nativeDoc.usable || !isOcrAvailable()) {
    if (nativeDoc.usable) storeCache(docId, nativeDoc);
    return nativeDoc;
  }

  // 扫描版 / 文字层不可用：读取上次缓存下来的 OCR 页
  let cachedRecords: Awaited<ReturnType<typeof getPdfOcrByDoc>> = [];
  try {
    cachedRecords = await getPdfOcrByDoc(docId);
  } catch {
    cachedRecords = [];
  }
  if (isCancelled()) return buildDocFromPages([], pageCount);

  const ocrByPage = new Map<number, PdfPageTextInput>();
  for (const record of cachedRecords) {
    if (record.page < 1 || record.page > pageCount) continue;
    ocrByPage.set(record.page, {
      page: record.page,
      width: record.width,
      height: record.height,
      spans: record.spans,
      ocr: true,
    });
  }

  // 只有原生文字层不可用的页需要 OCR；有文字层的页继续沿用原生结果
  const ocrPages: number[] = [];
  for (let page = 1; page <= pageCount; page += 1) {
    if (nativeDoc.pages[page - 1]?.kind !== 'text') ocrPages.push(page);
  }
  if (ocrPages.length === 0) {
    storeCache(docId, nativeDoc);
    return nativeDoc;
  }

  const pageInputs: Array<PdfPageTextInput | undefined> = new Array<PdfPageTextInput | undefined>(pageCount);
  const pageResults: Array<PdfReflowPage | undefined> = new Array<PdfReflowPage | undefined>(pageCount);
  for (let page = 1; page <= pageCount; page += 1) {
    const nativePage = nativeDoc.pages[page - 1];
    if (nativePage?.kind === 'text') {
      pageResults[page - 1] = nativePage;
      pageInputs[page - 1] = nativeInputs[page - 1];
      continue;
    }
    const ocrInput = ocrByPage.get(page);
    if (ocrInput !== undefined) {
      pageInputs[page - 1] = ocrInput;
      pageResults[page - 1] = reflowSingleInput(ocrInput);
    }
  }

  let done = ocrPages.filter((page) => ocrByPage.has(page)).length;
  const total = ocrPages.length;
  const targets = ocrPages.filter((page) => !ocrByPage.has(page));
  const partialDoc = (): PdfReflowDocument => buildDocFromPages(pageResults, pageCount);

  if (targets.length === 0) {
    // 全部页已有 OCR 缓存：直接按整篇规则合成（清理跨页页眉页脚）
    const inputs: PdfPageTextInput[] = [];
    for (let page = 1; page <= pageCount; page += 1) {
      inputs.push(pageInputs[page - 1] ?? nativeInputs[page - 1] ?? { page, width: 0, height: 0, spans: [] });
    }
    const finalDoc = reflowPdfDocument(inputs);
    storeCache(docId, finalDoc, finalDoc.usable);
    if (finalDoc.usable) {
      options.onOcrAvailable?.({ done: total, total, complete: true, reflow: finalDoc });
    }
    return finalDoc;
  }

  const partial = partialDoc();
  options.onOcrAvailable?.({ done, total, complete: false, reflow: partial });
  if (options.autoRun === false) return partial;
  options.onOcrStart?.({ done, total, reflow: partial });

  const startPage = Math.max(1, Math.min(pageCount, Math.floor(options.startPage ?? 1)));
  const orderedTargets = [...targets].sort((a, b) => {
    const rankA = a >= startPage ? 0 : 1;
    const rankB = b >= startPage ? 0 : 1;
    return rankA - rankB || (rankA === 0 ? a - b : a - b);
  });

  let cancelled = false;
  for (const page of orderedTargets) {
    if (isCancelled()) {
      cancelled = true;
      break;
    }
    let input: PdfPageTextInput;
    try {
      const image = await handle.renderPageOcrImage(page);
      if (isCancelled()) {
        cancelled = true;
        break;
      }
      const lines = await recognizeOcrImage(image, isCancelled);
      if (isCancelled()) {
        cancelled = true;
        break;
      }
      input = ocrLinesToInput(page, image, lines);
    } catch {
      if (isCancelled()) {
        cancelled = true;
        break;
      }
      // 单页识别失败：写入空缓存，按原版页面回退，且不会每次打开都重复失败
      input = { page, width: 0, height: 0, spans: [], ocr: true };
    }
    ocrByPage.set(page, input);
    pageInputs[page - 1] = input;
    const pageResult = reflowSingleInput(input);
    pageResults[page - 1] = pageResult;
    try {
      await putPdfOcrPage({ docId, page, width: input.width, height: input.height, spans: input.spans });
    } catch {
      // 写缓存失败不阻断本次阅读；下次打开最多重新识别这一页
    }
    done += 1;
    options.onOcrPage?.(pageResult, partialDoc(), done, total);
  }

  if (cancelled) {
    const partial = partialDoc();
    options.onOcrDone?.({ reflow: partial, done, total, cancelled: true });
    return partial;
  }

  const inputs: PdfPageTextInput[] = [];
  for (let page = 1; page <= pageCount; page += 1) {
    inputs.push(pageInputs[page - 1] ?? nativeInputs[page - 1] ?? { page, width: 0, height: 0, spans: [] });
  }
  const finalDoc = reflowPdfDocument(inputs);
  storeCache(docId, finalDoc, finalDoc.usable);
  options.onOcrDone?.({ reflow: finalDoc, done, total, cancelled: false });
  return finalDoc;
}
