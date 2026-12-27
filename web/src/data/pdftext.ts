/**
 * 整篇 PDF 文本提取编排（data 层）—— 逐页向 pdf.js 取定位文本片段，
 * 交给 core/pdf-text 重排，并在内存里做少量文档级缓存，避免每次打开重复提取。
 */

import {
  reflowPdfDocument,
  type PdfPageTextInput,
  type PdfReflowDocument,
} from '../core/pdf-text';
import type { PdfDocumentHandle } from './pdf';

const CACHE_MAX = 3;
const cache = new Map<string, PdfReflowDocument>();

/** 提取并重排整篇 PDF；单页提取失败按「无文字层」处理，不中断整篇。 */
export async function extractPdfReflow(
  docId: string,
  handle: PdfDocumentHandle,
  pageCount: number,
  isCancelled?: () => boolean,
): Promise<PdfReflowDocument> {
  const cached = cache.get(docId);
  if (cached !== undefined) return cached;

  const inputs: PdfPageTextInput[] = [];
  for (let page = 1; page <= pageCount; page += 1) {
    if (isCancelled?.() === true) return reflowPdfDocument(inputs);
    try {
      inputs.push(await handle.pageText(page));
    } catch {
      // 文档被关闭 / 销毁导致的中断不当作「无文字层」，更不能写入缓存
      if (isCancelled?.() === true) return reflowPdfDocument(inputs);
      inputs.push({ page, width: 0, height: 0, spans: [] });
    }
  }
  if (isCancelled?.() === true) return reflowPdfDocument(inputs);
  const result = reflowPdfDocument(inputs);
  cache.set(docId, result);
  if (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return result;
}

/** 读取已缓存的重排结果（没有则返回 null）。 */
export function peekPdfReflow(docId: string): PdfReflowDocument | null {
  return cache.get(docId) ?? null;
}
