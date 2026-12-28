/**
 * 离线 OCR 引擎适配（data 层）。
 *
 * - Android 原生：ML Kit 中文内置模型（快、离线、行框 + 词框）。
 * - 浏览器：Tesseract.js（本地 worker/wasm/中英语言包，不访问网络），
 *   速度较慢但能保证非原生环境也能把扫描版 PDF 转成文字阅读。
 *
 * 视图层只通过 data/pdftext.ts 间接触发 OCR，不直接依赖本模块。
 */

import {
  isNativeOcrAvailable,
  recognizeTextNative,
  type NativeOcrLine,
  type NativeOcrResult,
  type NativeOcrWord,
} from './native';
import type { PdfOcrImage } from './pdf';

/** 单页 OCR 结果里的一行（图片像素坐标）。 */
export interface OcrLine extends NativeOcrLine {
  readonly words?: readonly NativeOcrWord[];
}

/** 当前环境是否具备离线 OCR 能力。 */
export function isOcrAvailable(): boolean {
  if (isNativeOcrAvailable()) return true;
  return typeof WebAssembly !== 'undefined' && typeof Worker !== 'undefined' && typeof document !== 'undefined';
}

/** 浏览器端 Tesseract worker 惰性创建并复用（语言包由 Vite 插件复制到 ./ocr/）。 */
type TesseractWorker = Awaited<ReturnType<typeof import('tesseract.js')['createWorker']>>;
let workerPromise: Promise<TesseractWorker> | null = null;

async function getTesseractWorker(): Promise<TesseractWorker> {
  if (workerPromise !== null) return workerPromise;
  workerPromise = (async () => {
    const { createWorker } = await import('tesseract.js');
    const base = document.baseURI;
    const asset = (path: string): string => new URL(`./ocr/${path}`, base).href;
    return createWorker(['chi_sim', 'eng'], 1, {
      workerPath: asset('worker.min.js'),
      corePath: asset('tesseract-core-simd-lstm.wasm.js'),
      langPath: new URL('./ocr', base).href,
      gzip: true,
      logger: () => undefined,
    });
  })().catch((error: unknown) => {
    workerPromise = null;
    throw error;
  });
  return workerPromise;
}

/** 释放浏览器端 OCR worker（测试/关闭文档后可调用；原生识别器常驻）。 */
export async function releaseOcrEngine(): Promise<void> {
  const pending = workerPromise;
  workerPromise = null;
  if (pending === null) return;
  try {
    const worker = await pending;
    await worker.terminate();
  } catch {
    /* 初始化失败或已终止 */
  }
}

function mapNativeLines(result: NativeOcrResult): OcrLine[] {
  const lines: OcrLine[] = [];
  for (const line of result.lines ?? []) {
    if (typeof line.text !== 'string' || line.text.trim().length === 0) continue;
    const words = (line.words ?? [])
      .filter((word) => typeof word.text === 'string' && word.text.trim().length > 0)
      .map((word) => ({ text: word.text, x: word.x, y: word.y, width: word.width, height: word.height }));
    lines.push({
      text: line.text,
      x: line.x,
      y: line.y,
      width: line.width,
      height: line.height,
      ...(words.length > 0 ? { words } : {}),
    });
  }
  return lines;
}

interface TesseractBbox {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

interface TesseractWord {
  readonly text: string;
  readonly confidence: number;
  readonly bbox: TesseractBbox;
}

interface TesseractLine {
  readonly text: string;
  readonly confidence: number;
  readonly bbox: TesseractBbox;
  readonly words?: readonly TesseractWord[];
}

function mapTesseractBlocks(blocks: unknown): OcrLine[] {
  if (!Array.isArray(blocks)) return [];
  const lines: OcrLine[] = [];
  for (const block of blocks) {
    if (typeof block !== 'object' || block === null) continue;
    const paragraphs = (block as { paragraphs?: unknown }).paragraphs;
    if (!Array.isArray(paragraphs)) continue;
    for (const paragraph of paragraphs) {
      if (typeof paragraph !== 'object' || paragraph === null) continue;
      const rawLines = (paragraph as { lines?: unknown }).lines;
      if (!Array.isArray(rawLines)) continue;
      for (const rawLine of rawLines) {
        const line = rawLine as TesseractLine;
        const bbox = line.bbox;
        if (bbox === undefined) continue;
        const width = bbox.x1 - bbox.x0;
        const height = bbox.y1 - bbox.y0;
        if (!(width > 0) || !(height > 0)) continue;
        // 低置信度的碎片（扫描噪点、栏目装饰）直接丢弃，避免脏字混进正文
        const words = (line.words ?? [])
          .filter((word) => word.text.trim().length > 0 && word.confidence >= 20 && word.bbox.x1 > word.bbox.x0)
          .map((word) => ({
            text: word.text.trim(),
            x: word.bbox.x0,
            y: word.bbox.y0,
            width: word.bbox.x1 - word.bbox.x0,
            height: Math.max(1, word.bbox.y1 - word.bbox.y0),
          }));
        const text = line.text.trim();
        if (words.length === 0 && (text.length === 0 || line.confidence < 20)) continue;
        lines.push({
          text,
          x: bbox.x0,
          y: bbox.y0,
          width,
          height,
          ...(words.length > 0 ? { words } : {}),
        });
      }
    }
  }
  return lines;
}

/** 识别一页页面图片，返回行框与词框（图片像素坐标）。 */
export async function recognizeOcrImage(image: PdfOcrImage, isCancelled?: () => boolean): Promise<OcrLine[]> {
  if (isCancelled?.() === true) return [];
  if (isNativeOcrAvailable()) {
    const result = await recognizeTextNative(image.base64);
    if (isCancelled?.() === true) return [];
    return mapNativeLines(result);
  }
  const worker = await getTesseractWorker();
  if (isCancelled?.() === true) return [];
  const result = await worker.recognize(
    `data:image/jpeg;base64,${image.base64}`,
    {},
    { blocks: true, text: true },
  );
  if (isCancelled?.() === true) return [];
  return mapTesseractBlocks(result.data.blocks);
}
