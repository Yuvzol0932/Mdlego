/**
 * 文件导入 —— 把外部字节流变成一篇 Doc。
 *
 * 两个真实的坑：
 *  1. 中文笔记常是 GBK。UTF-8 严格解码失败时必须回退 GBK，
 *     否则用户看到的就是乱码，而且回写时还会把乱码写回原文件。
 *  2. 同一份文件可能被反复导入（尤其从系统分享进来）。
 *     用内容 sha256 去重，而不是靠文件名 —— 文件名会改，内容不会。
 */

import { extractTitle } from '../core/markdown';
import type { Doc, FileFingerprint, TextEncoding } from '../core/types';

/** 导入上限。超过就明确拒绝，不让 WebView 被超大文件拖死。 */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** PDF 上限：扫描版教材/讲义常在几十到上百 MB，单独放宽；原生侧按同样上限分块读取。 */
export const MAX_PDF_BYTES = 200 * 1024 * 1024;

/** 允许的扩展名。 */
const ALLOWED_EXT = /\.(md|markdown|txt|pdf)$/i;

/** PDF 文件头（规范允许头部前有少量空白/垃圾字节，这里只认文件起始的 %PDF-）。 */
function hasPdfMagic(bytes: Uint8Array): boolean {
  return bytes.length >= 5
    && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
}

/** 一个待导入的原始文件。 */
export interface IncomingFile {
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly size: number;
  readonly mtimeMs: number | null;
  /** 系统 content:// URI；浏览器里没有。 */
  readonly uri?: string;
}

/** 导入结果。失败时带明确原因，不静默跳过。 */
export type ImportResult =
  | {
      readonly ok: true;
      readonly doc: Doc;
      readonly duplicate: boolean;
      /** PDF 原始字节；由 data/library 写入 IndexedDB `pdfs` 表，其余类型为 undefined。 */
      readonly pdfBytes?: Uint8Array;
    }
  | { readonly ok: false; readonly name: string; readonly reason: string };

/** 计算字节数组的 SHA-256（十六进制小写）。 */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 探测文本编码并解码。
 *
 * 顺序：UTF-8 BOM → UTF-16 LE/BE BOM → 严格 UTF-8 → GB18030/GBK → unknown。
 * TextDecoder 的 fatal 模式是关键：不用它会把非法字节静默替换成 U+FFFD，
 * 我们就永远发现不了这其实是 GBK。
 */
export function decodeText(bytes: Uint8Array): { text: string; encoding: TextEncoding } {
  // UTF-8 BOM
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return {
      text: new TextDecoder('utf-8').decode(bytes.subarray(3)),
      encoding: 'utf-8-bom',
    };
  }

  // UTF-16 LE BOM（常见于 Windows 记事本旧版 / 部分导出工具；内存里已是 Unicode，按 utf-8 标记以便安全编辑/回写）
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return {
      text: new TextDecoder('utf-16le').decode(bytes.subarray(2)),
      encoding: 'utf-8',
    };
  }

  // UTF-16 BE BOM
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return {
      text: new TextDecoder('utf-16be').decode(bytes.subarray(2)),
      encoding: 'utf-8',
    };
  }

  // 严格 UTF-8
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { text, encoding: 'utf-8' };
  } catch {
    // 落到 GB18030 / GBK
  }

  // GB18030（GBK 的严格超集）→ 回退 GBK
  for (const charset of ['gb18030', 'gbk'] as const) {
    try {
      const text = new TextDecoder(charset).decode(bytes);
      const replacementRatio = (text.match(/\uFFFD/g) ?? []).length / Math.max(1, text.length);
      if (replacementRatio < 0.01) return { text, encoding: 'gbk' };
      return { text, encoding: 'unknown' };
    } catch {
      // 尝试下一个编码
    }
  }

  return {
    text: new TextDecoder('utf-8').decode(bytes),
    encoding: 'unknown',
  };
}

/** 按编码把文本重新编码回字节（回写原文件时用）。 */
export function encodeText(text: string, encoding: TextEncoding): Uint8Array {
  if (encoding === 'gbk') {
    // TextEncoder 只支持 UTF-8；GBK 回写交给原生层用 Java 的 Charset 处理。
    // 这里抛出一个明确错误，避免静默用 UTF-8 写回导致原文件乱码。
    throw new Error('GBK 回写需由原生层处理');
  }
  const body = new TextEncoder().encode(text);
  if (encoding !== 'utf-8-bom') return body;

  const withBom = new Uint8Array(body.length + 3);
  withBom.set([0xef, 0xbb, 0xbf]);
  withBom.set(body, 3);
  return withBom;
}

/** 从文件名推出可用标题（取路径最后一段、去扩展名）。 */
export function titleFromFilename(name: string): string {
  // 先取路径最后一段，否则 "Download/笔记.md" 会变成 "Download笔记"
  const segments = name.split(/[\\/]/);
  const leaf = segments[segments.length - 1] ?? name;
  const base = leaf.replace(/\.[^.]+$/, '');
  return base.trim().length > 0 ? base.trim() : '未命名文档';
}

/**
 * 把 IncomingFile 解析成 Doc。
 * 传入 existingHashes 用于内容去重；由调用方决定是否真的写入。
 */
export async function parseIncomingFile(
  file: IncomingFile,
  existingHashes: ReadonlySet<string>,
  now: number,
): Promise<ImportResult> {
  const wantsPdf = file.name.toLowerCase().endsWith('.pdf');
  // 扩展名不是 .pdf 但文件头是 %PDF-（系统分享常把类型报成 octet-stream）：同样按 PDF 接收
  if (wantsPdf || hasPdfMagic(file.bytes)) return parsePdfFile(file, existingHashes, now);

  if (!ALLOWED_EXT.test(file.name)) {
    return { ok: false, name: file.name, reason: '只支持 .md / .markdown / .txt / .pdf' };
  }
  if (file.bytes.byteLength === 0) {
    return { ok: false, name: file.name, reason: '文件是空的' };
  }
  if (file.bytes.byteLength > MAX_FILE_BYTES) {
    return { ok: false, name: file.name, reason: `超过 10 MB 上限（${(file.bytes.byteLength / 1048576).toFixed(1)} MB）` };
  }

  const { text, encoding } = decodeText(file.bytes);
  const sha256 = await sha256Hex(file.bytes);
  const duplicate = existingHashes.has(sha256);

  const fingerprint: FileFingerprint = {
    size: file.size,
    mtimeMs: file.mtimeMs,
    sha256,
  };

  const doc: Doc = {
    id: `doc-${sha256.slice(0, 16)}`,
    title: extractTitle(text) ?? titleFromFilename(file.name),
    text,
    encoding,
    source: file.uri !== undefined ? { kind: 'file', uri: file.uri } : { kind: 'inline' },
    fingerprint,
    importedAt: now,
    lastReadAt: null,
    progress: null,
  };

  return { ok: true, doc, duplicate };
}

/**
 * 解析 PDF 文件：不尝试解码文本，只校验文件头 / 大小并生成元数据。
 * 原始字节随结果返回，由调用方写入 IndexedDB `pdfs` 表。
 */
async function parsePdfFile(
  file: IncomingFile,
  existingHashes: ReadonlySet<string>,
  now: number,
): Promise<ImportResult> {
  if (file.bytes.byteLength === 0) {
    return { ok: false, name: file.name, reason: '文件是空的' };
  }
  const reportedSize = Math.max(file.bytes.byteLength, file.size);
  if (reportedSize > MAX_PDF_BYTES) {
    return { ok: false, name: file.name, reason: `超过 ${MAX_PDF_BYTES / (1024 * 1024)} MB 上限（${(reportedSize / 1048576).toFixed(1)} MB）` };
  }
  if (!hasPdfMagic(file.bytes)) {
    return { ok: false, name: file.name, reason: '不是有效的 PDF 文件' };
  }

  const sha256 = await sha256Hex(file.bytes);
  const duplicate = existingHashes.has(sha256);
  const fingerprint: FileFingerprint = {
    size: file.size > 0 ? file.size : file.bytes.byteLength,
    mtimeMs: file.mtimeMs,
    sha256,
  };
  const doc: Doc = {
    id: `doc-${sha256.slice(0, 16)}`,
    kind: 'pdf',
    title: titleFromFilename(file.name),
    text: '',
    encoding: 'utf-8',
    source: file.uri !== undefined ? { kind: 'file', uri: file.uri } : { kind: 'inline' },
    fingerprint,
    importedAt: now,
    lastReadAt: null,
    progress: null,
  };
  return { ok: true, doc, duplicate, pdfBytes: file.bytes };
}

/** 按最近阅读排序：读过的在前、越近越前；没读过的按导入时间。 */
export function sortByRecent(docs: readonly Doc[]): Doc[] {
  return [...docs].sort((a, b) => {
    const aTime = a.lastReadAt ?? a.importedAt;
    const bTime = b.lastReadAt ?? b.importedAt;
    if (aTime !== bTime) return bTime - aTime;
    return a.title.localeCompare(b.title, 'zh-CN');
  });
}
