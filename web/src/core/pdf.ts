/**
 * PDF 文档的纯逻辑辅助 —— 类型判定、页码锚点、缩放与进度换算。
 *
 * 不碰 DOM / IndexedDB / pdf.js：可在 Node 里直接测试，
 * 也让视图层与 main.ts 用同一套规则解释 PDF 的 bid 与百分比。
 */

import type { Doc, ReadProgress } from './types';

/** PDF 进度锚点 bid 前缀：`page-12` 表示第 12 页（从 1 开始）。 */
export const PDF_PAGE_BID_PREFIX = 'page-';

/** 手动缩放倍率范围（1 = 适应宽度）。 */
export const PDF_ZOOM_MIN = 0.5;
export const PDF_ZOOM_MAX = 4;
export const PDF_ZOOM_STEP = 0.25;

/** 是否为 PDF 文档；缺省 kind 视为 markdown。 */
export function isPdfDoc(doc: Pick<Doc, 'kind'> | null | undefined): boolean {
  return doc?.kind === 'pdf';
}

/** 第 page 页（1-based）的稳定锚点 id。 */
export function pdfPageBid(page: number): string {
  return `${PDF_PAGE_BID_PREFIX}${Math.max(1, Math.floor(page))}`;
}

/** 从 bid 解析页码（1-based）；不是合法页码返回 null。 */
export function parsePdfPageBid(bid: string): number | null {
  if (!bid.startsWith(PDF_PAGE_BID_PREFIX)) return null;
  const raw = bid.slice(PDF_PAGE_BID_PREFIX.length);
  if (!/^\d+$/.test(raw)) return null;
  const page = Number(raw);
  return Number.isInteger(page) && page >= 1 ? page : null;
}

/** 限制缩放倍率在允许范围内。 */
export function clampPdfZoom(zoom: number, max = PDF_ZOOM_MAX): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(max, Math.max(PDF_ZOOM_MIN, zoom));
}

/** 按步进放大/缩小，并消除浮点尾差。 */
export function stepPdfZoom(zoom: number, direction: 1 | -1): number {
  const next = clampPdfZoom(zoom) + direction * PDF_ZOOM_STEP;
  return Math.round(clampPdfZoom(next) * 100) / 100;
}

/** 适应宽度：一页铺满可用宽度时的 CSS 像素 / PDF 点比例。 */
export function fitWidthScale(pageWidthPt: number, viewportWidth: number): number {
  if (!(pageWidthPt > 0) || !(viewportWidth > 0)) return 1;
  return viewportWidth / pageWidthPt;
}

/** 适应整页：宽高同时容纳一页（不超过可用区域）。 */
export function fitPageScale(
  pageWidthPt: number,
  pageHeightPt: number,
  viewportWidth: number,
  viewportHeight: number,
): number {
  if (!(pageWidthPt > 0) || !(pageHeightPt > 0) || !(viewportWidth > 0) || !(viewportHeight > 0)) return 1;
  return Math.min(viewportWidth / pageWidthPt, viewportHeight / pageHeightPt);
}

/** 把（起始）页码换算成 0..100 的整篇百分比。 */
export function pdfPagePercent(page: number, ratio: number, pageCount: number): number {
  if (pageCount <= 0) return 0;
  const position = Math.max(0, Math.min(pageCount, page - 1 + Math.max(0, Math.min(1, ratio))));
  return Math.round((position / pageCount) * 100);
}

/** 构造写入 Doc.progress 的 PDF 进度。 */
export function pdfProgress(page: number, ratio: number, pageCount: number): ReadProgress {
  const safePage = Math.max(1, Math.floor(page));
  const safeRatio = Math.max(0, Math.min(1, ratio));
  return {
    bid: pdfPageBid(safePage),
    ratio: safeRatio,
    percent: pdfPagePercent(safePage, safeRatio, pageCount),
  };
}

/** 从已保存进度还原 PDF 起始页与页内比例；非法/缺失回落到第 1 页页首。 */
export function readPdfProgress(
  progress: ReadProgress | null | undefined,
  pageCount: number,
): { readonly page: number; readonly ratio: number } {
  const maxPage = Math.max(1, pageCount);
  if (progress === null || progress === undefined) return { page: 1, ratio: 0 };
  const parsed = parsePdfPageBid(progress.bid);
  if (parsed !== null) {
    return {
      page: Math.min(maxPage, parsed),
      ratio: Math.max(0, Math.min(1, Number.isFinite(progress.ratio) ? progress.ratio : 0)),
    };
  }
  // 只有百分比（旧数据/异常）：按百分比估一个页码，不猜页内比例
  if (typeof progress.percent === 'number' && Number.isFinite(progress.percent)) {
    const page = Math.min(maxPage, Math.max(1, Math.ceil((progress.percent / 100) * maxPage)));
    return { page, ratio: 0 };
  }
  return { page: 1, ratio: 0 };
}
