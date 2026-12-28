/**
 * PDF 涂鸦批注持久化（data 层）—— IndexedDB `pdfInk` 表读写与基础清洗。
 */

import { sanitizeInkStrokes, type PdfInkStroke } from '../core/pdf-ink';
import { getPdfInkByDoc, putPdfInkPage } from './db';

/** 读取一篇 PDF 的全部涂鸦墨迹，按页码归档。 */
export async function loadPdfInk(docId: string): Promise<Map<number, PdfInkStroke[]>> {
  const map = new Map<number, PdfInkStroke[]>();
  const records = await getPdfInkByDoc(docId);
  for (const record of records) {
    if (record.page < 1) continue;
    const strokes = sanitizeInkStrokes(record.strokes);
    if (strokes.length > 0) map.set(record.page, strokes);
  }
  return map;
}

/** 保存某一页的全部涂鸦墨迹（空数组代表清空本页）。 */
export async function savePdfInkPage(docId: string, page: number, strokes: readonly PdfInkStroke[]): Promise<void> {
  await putPdfInkPage({ docId, page, strokes });
}
