/**
 * PDF 文本重排（纯函数）—— 把 pdf.js 的定位文本片段还原成可重排的阅读文本。
 *
 * 市面 PDF 重排最容易翻车的三件事，这里都要正面处理：
 *   1. **乱码 / 缺字**：字体缺 ToUnicode 或扫描件时，提取结果会是 U+FFFD、私用区字符、
 *      控制字符或 `(cid:123)`。逐页检测并标记为 fallback（由视图按原版页面显示），
 *      绝不把乱码硬塞进阅读模式。
 *   2. **串栏 / 表格错序**：用经典 XY-cut：先按横向留白切分栏（表格则按行合并），
 *      再按纵向留白切分块，保证双栏文章按「左栏读完再右栏」、表格按行读出。
 *   3. **断行与空格**：英文行尾连字符还原、CJK 行间不加空格、CJK 字间多余空格清除、
 *      连字（ﬁ/ﬂ）展开、零宽字符与软连字符剥离。
 *
 * 本模块零 IO、零 DOM，可在 Node 里直接测试。
 */

export interface PdfTextSpan {
  readonly text: string;
  /** 视口坐标系（左上角原点、scale=1）下的包围盒。 */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly hasEOL: boolean;
}

export interface PdfPageTextInput {
  readonly page: number;
  readonly width: number;
  readonly height: number;
  readonly spans: readonly PdfTextSpan[];
  /** 来自 OCR 的逐行文本：行框更大/间距不均，重排时启用词条与例释分行规则。 */
  readonly ocr?: boolean;
}

export type PdfFallbackReason = 'scan' | 'garbled' | 'empty' | 'diagram';

export type PdfTextBlockKind = 'heading' | 'paragraph' | 'list' | 'row';

export interface PdfTextBlock {
  readonly kind: PdfTextBlockKind;
  readonly text: string;
  /** 仅 heading 有值（1 最大）。 */
  readonly level?: 1 | 2 | 3 | 4;
}

export type PdfReflowPage =
  | { readonly page: number; readonly kind: 'text'; readonly blocks: readonly PdfTextBlock[] }
  | { readonly page: number; readonly kind: 'fallback'; readonly reason: PdfFallbackReason }
  /** 仅 OCR 增量流程使用：该页尚未识别完成，视图显示占位直到识别结果到达。 */
  | { readonly page: number; readonly kind: 'pending' };

export interface PdfReflowDocument {
  readonly pages: readonly PdfReflowPage[];
  readonly totalPages: number;
  readonly textPages: number;
  readonly charCount: number;
  /** 整篇是否适合自动进入文本重排模式。 */
  readonly usable: boolean;
}

/** 一页至少要有这么多有效字符才认为「有可读文字层」，否则当扫描页处理。 */
const MIN_PAGE_CHARS = 16;
/** 可疑字符占比超过该阈值即判定该页文字层乱码。 */
const GARBLE_RATIO = 0.08;
/**
 * 替换符 / 私用区 / 控制字符只要少量出现就足以毁掉阅读（如 MathType 的 Symbol 字体
 * 会映射成 U+F020–F0FF 的私用区码位，渲染成豆腐块），因此单独用更严格的阈值。
 * 阈值留出余量，允许长文里偶尔出现个把 Wingdings 项目符号。
 */
const STRONG_GARBLE_RATIO = 0.006;
/** 正文边距带：页眉 / 页脚候选区域各占页面高度的比例。 */
const MARGIN_BAND_RATIO = 0.08;
/** 页眉 / 页脚文字在这么多比例的页面上重复出现时判定为「版式装饰」并剔除。 */
const RUNNING_REPEAT_RATIO = 0.4;
const PAGE_NUMBER_ONLY_RE =
  /^(?:第\s*\d+\s*页(?:\s*[/／,，]?\s*共\s*\d+\s*页)?|[-–—]?\s*\d{1,4}\s*[-–—]?|page\s*\d+(?:\s*(?:of|[/／])\s*\d+)?|\d{1,4}\s*[/／]\s*\d{1,4})$/i;

const LIGATURE_MAP: Readonly<Record<string, string>> = {
  '\uFB00': 'ff',
  '\uFB01': 'fi',
  '\uFB02': 'fl',
  '\uFB03': 'ffi',
  '\uFB04': 'ffl',
  '\uFB05': 'st',
  '\uFB06': 'st',
};

/** CJK 部首补充区里常见的简体部首（NFKC 不提供映射，按字形补一张小表）。 */
const RADICAL_SUPPLEMENT_MAP: Readonly<Record<string, string>> = {
  '\u2EA0': '民',
  '\u2EC4': '西',
  '\u2EC5': '见',
  '\u2EC9': '贝',
  '\u2ECB': '车',
  '\u2ED3': '长',
  '\u2ED4': '门',
  '\u2ED7': '雨',
  '\u2ED8': '青',
  '\u2EDA': '页',
  '\u2EDB': '风',
  '\u2EDC': '飞',
  '\u2EE2': '马',
  '\u2EE5': '鱼',
  '\u2EE6': '鸟',
  '\u2EE9': '黄',
  '\u2EEE': '齿',
  '\u2EF0': '龙',
  '\u2EF3': '龟',
};

const CJK_RANGE = '\\u2E80-\\u9FFF\\uF900-\\uFAFF\\uFF00-\\uFFEF\\u{20000}-\\u{3134F}';
const CJK_PAIR_SPACE = new RegExp(`([${CJK_RANGE}]) +(?=[${CJK_RANGE}])`, 'gu');
const CJK_CHAR = new RegExp(`^[${CJK_RANGE}]$`, 'u');

/** 汉字 / 假名 / 全角标点：行间行内都不需要额外空格。韩文用空格分词，不在此列。 */
function isCjkNoSpace(ch: string): boolean {
  return CJK_CHAR.test(ch);
}

/** 清洗文本片段：展开连字、去掉零宽/软连字符、全角空格等归一为普通空格。 */
export function normalizePdfText(raw: string): string {
  let out = '';
  for (const ch of raw) {
    const mapped = LIGATURE_MAP[ch];
    if (mapped !== undefined) {
      out += mapped;
      continue;
    }
    const cp = ch.codePointAt(0) ?? 0;
    // 有些 PDF 会把常用汉字编成康熙部首 / 部首补充 / 兼容汉字码位（视觉相同但复制/搜索错字）
    if (cp >= 0x2e80 && cp <= 0x2fdf) {
      out += RADICAL_SUPPLEMENT_MAP[ch] ?? ch.normalize('NFKC');
      continue;
    }
    if ((cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0x2f800 && cp <= 0x2fa1f)) {
      out += ch.normalize('NFKC');
      continue;
    }
    if (cp === 0x00ad || cp === 0x200b || cp === 0x200c || cp === 0x200d || cp === 0x2060 || cp === 0xfeff) continue;
    if (cp === 0x00a0 || cp === 0x3000 || cp === 0x2002 || cp === 0x2003 || cp === 0x2009 || cp === 0x202f) {
      out += ' ';
      continue;
    }
    if (cp < 0x20 && cp !== 0x09) continue;
    if (cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) continue;
    out += ch;
  }
  return out.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ');
}

/** 可疑字符比例：替换符、私用区、控制/代理码位、`(cid:N)` 占位符。 */
export function garbleRatio(text: string): number {
  let total = 0;
  let bad = 0;
  let cidChars = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i) ?? 0;
    i += cp > 0xffff ? 2 : 1;
    if (cp === 0x20 || cp === 0x09 || cp === 0x0a || cp === 0x0d) continue;
    total += 1;
    if (
      cp === 0xfffd
      || (cp >= 0xe000 && cp <= 0xf8ff)
      || cp < 0x20
      || (cp >= 0x7f && cp <= 0x9f)
      || (cp >= 0xd800 && cp <= 0xdfff)
      || (cp >= 0xfff0 && cp <= 0xfffc)
      || cp === 0xfeff
    ) {
      bad += 1;
    }
  }
  for (const match of text.matchAll(/\(cid:\d+\)/g)) cidChars += match[0].length;
  // `(cid:N)` 的字符已经计入 total，这里只把它们补记为可疑字符
  if (cidChars > 0) bad += cidChars;
  return total === 0 ? 0 : bad / total;
}

/** 高危乱码字符比例：替换符、私用区（含 Symbol/Wingdings PUA）、控制字符、`(cid:N)`。 */
function strongGarbleRatio(text: string): number {
  let total = 0;
  let bad = 0;
  let cidChars = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i) ?? 0;
    i += cp > 0xffff ? 2 : 1;
    if (cp === 0x20 || cp === 0x09 || cp === 0x0a || cp === 0x0d) continue;
    total += 1;
    if (
      cp === 0xfffd
      || (cp >= 0xe000 && cp <= 0xf8ff)
      || cp < 0x20
      || (cp >= 0x7f && cp <= 0x9f)
      || (cp >= 0xd800 && cp <= 0xdfff)
      || (cp >= 0xfff0 && cp <= 0xfffc)
      || cp === 0xfeff
    ) {
      bad += 1;
    }
  }
  for (const match of text.matchAll(/\(cid:\d+\)/g)) cidChars += match[0].length;
  if (cidChars > 0) bad += cidChars;
  return total === 0 ? 0 : bad / total;
}

/** 用制表符 / 方框线拼出来的流程图、框图：强行重排只会打散版面，交给原版页面显示。 */
function isDiagramLike(rawText: string): boolean {
  const text = normalizePdfText(rawText);
  const boxChars = (text.match(/[\u2500-\u257F]/g) ?? []).length;
  if (boxChars < 8) return false;
  return boxChars / Math.max(1, informativeCount(text)) >= 0.04;
}

function informativeCount(text: string): number {
  let count = 0;
  for (const ch of text) {
    if (/\s/.test(ch) || ch === '\uFFFD') continue;
    count += 1;
  }
  return count;
}

function lastVisibleChar(text: string): string | null {
  for (let i = text.length - 1; i >= 0; i -= 1) {
    const ch = text[i];
    if (ch !== undefined && !/\s/.test(ch)) return ch;
  }
  return null;
}

function firstVisibleChar(text: string): string | null {
  for (const ch of text) {
    if (!/\s/.test(ch)) return ch;
  }
  return null;
}

/** 行内清理：折叠空白、去掉 CJK 字符之间被提取器塞入的多余空格。 */
function cleanupLineText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().replace(CJK_PAIR_SPACE, '$1');
}

/** 同一行内两个相邻片段之间是否该补空格。 */
function needsSpace(last: string, first: string, gap: number, fontHeight: number): boolean {
  const cjkLast = isCjkNoSpace(last);
  const cjkFirst = isCjkNoSpace(first);
  if (cjkLast && cjkFirst) return gap > fontHeight * 0.9;
  if (cjkLast || cjkFirst) return gap > fontHeight * 0.45;
  return gap > fontHeight * 0.18;
}

interface WorkSpan {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

interface RawLine {
  readonly text: string;
  readonly x0: number;
  readonly x1: number;
  readonly y0: number;
  readonly y1: number;
  readonly fontHeight: number;
  readonly charCount: number;
  readonly tableRow?: boolean;
}

function makeLine(spans: readonly WorkSpan[]): RawLine | null {
  let text = '';
  let prevRight: number | null = null;
  let prevFont = 0;
  let x0 = Infinity;
  let x1 = -Infinity;
  let y0 = Infinity;
  let y1 = -Infinity;
  let weightSum = 0;
  let heightSum = 0;

  for (const span of spans) {
    if (span.text.length === 0) continue;
    const font = Math.max(1, span.h);
    if (text.length > 0 && prevRight !== null) {
      const gap = span.x - prevRight;
      const last = lastVisibleChar(text);
      const first = firstVisibleChar(span.text);
      if (last !== null && first !== null && !/\s$/.test(text) && !/^\s/.test(span.text)) {
        if (needsSpace(last, first, gap, Math.max(prevFont, font))) text += ' ';
      }
    }
    text += span.text;
    prevRight = span.x + span.w;
    prevFont = font;
    x0 = Math.min(x0, span.x);
    x1 = Math.max(x1, span.x + span.w);
    y0 = Math.min(y0, span.y);
    y1 = Math.max(y1, span.y + span.h);
    const chars = Math.max(1, span.text.trim().length);
    weightSum += chars;
    heightSum += chars * font;
  }

  const cleaned = cleanupLineText(text);
  if (cleaned.length === 0 || !Number.isFinite(x0)) return null;
  return {
    text: cleaned,
    x0,
    x1,
    y0,
    y1,
    fontHeight: weightSum > 0 ? heightSum / weightSum : 1,
    charCount: cleaned.length,
  };
}

function overlapRatio(a: RawLine, b: RawLine): number {
  const overlap = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const width = Math.min(a.x1 - a.x0, b.x1 - b.x0);
  return width > 0 ? overlap / width : 0;
}

/** 去掉重叠的重复行（伪粗体双写、OCR 重复层、阴影文字）。 */
function dedupeLines(lines: readonly RawLine[]): RawLine[] {
  const sorted = [...lines].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  const out: RawLine[] = [];
  for (const line of sorted) {
    const cy = (line.y0 + line.y1) / 2;
    const duplicate = out.some(
      (prev) =>
        prev.text === line.text
        && Math.abs((prev.y0 + prev.y1) / 2 - cy) <= Math.max(2, line.fontHeight * 0.4)
        && overlapRatio(prev, line) > 0.5,
    );
    if (!duplicate) out.push(line);
  }
  return out;
}

/** 把文本片段按纵向聚类成行，同一行内再按横向大留白拆成多个区段（独立栏/单元格）。 */
function buildLines(spans: readonly PdfTextSpan[]): RawLine[] {
  const work: WorkSpan[] = [];
  for (const span of spans) {
    const text = normalizePdfText(span.text);
    if (text.trim().length === 0) continue;
    if (![span.x, span.y, span.width, span.height].every(Number.isFinite)) continue;
    if (span.width <= 0) continue;
    work.push({
      text,
      x: span.x,
      y: span.y,
      w: span.width,
      h: Math.max(1, span.height),
    });
  }
  if (work.length === 0) return [];
  work.sort((a, b) => (a.y + a.h / 2) - (b.y + b.h / 2) || a.x - b.x);

  // 先去重完全重叠的相同文字（伪粗体双写、阴影文字、OCR 重复层）
  const unique: WorkSpan[] = [];
  for (const span of work) {
    const duplicate = unique.some((prev) => {
      if (prev.text !== span.text) return false;
      if (Math.abs(prev.y - span.y) > Math.max(2, Math.max(prev.h, span.h) * 0.4)) return false;
      const overlap = Math.min(prev.x + prev.w, span.x + span.w) - Math.max(prev.x, span.x);
      return overlap / Math.max(1, Math.min(prev.w, span.w)) > 0.5;
    });
    if (!duplicate) unique.push(span);
  }
  work.length = 0;
  work.push(...unique);

  const buckets: Array<{ spans: WorkSpan[]; center: number; height: number }> = [];
  for (const span of work) {
    const center = span.y + span.h / 2;
    let target: { spans: WorkSpan[]; center: number; height: number } | null = null;
    let best = Infinity;
    for (let i = buckets.length - 1; i >= Math.max(0, buckets.length - 4); i -= 1) {
      const bucket = buckets[i];
      if (bucket === undefined) continue;
      const tolerance = Math.max(2, Math.min(bucket.height, span.h) * 0.55);
      const diff = Math.abs(bucket.center - center);
      if (diff <= tolerance && diff < best) {
        best = diff;
        target = bucket;
      }
    }
    if (target === null) {
      buckets.push({ spans: [span], center, height: span.h });
    } else {
      target.spans.push(span);
      target.center = (target.center * (target.spans.length - 1) + center) / target.spans.length;
      target.height = Math.max(target.height, span.h);
    }
  }

  const lines: RawLine[] = [];
  for (const bucket of buckets) {
    bucket.spans.sort((a, b) => a.x - b.x);
    let segment: WorkSpan[] = [];
    let segRight = -Infinity;
    const flush = (): void => {
      if (segment.length === 0) return;
      const line = makeLine(segment);
      if (line !== null) lines.push(line);
      segment = [];
      segRight = -Infinity;
    };
    for (const span of bucket.spans) {
      const font = Math.max(bucket.height, span.h);
      // OCR 行框的双栏栏间距通常只有 1.4~1.8 倍字高，阈值过大会把左右栏拼成一行，
      // 后面的分栏逻辑就再也找不到「同行左右片段」。1.25 倍字高既能让同一行内的
      // 词/音标片段合并，又能保留正常的栏间留白。
      const gapLimit = Math.max(7, Math.min(font * 1.25, 13));
      if (segment.length > 0 && span.x - segRight > gapLimit) flush();
      segment.push(span);
      segRight = Math.max(segRight, span.x + span.w);
    }
    flush();
  }
  return dedupeLines(lines);
}

/** 按某个轴把相互重叠/距离过近的区间聚成簇（保持从左到右或从上到下）。 */
function clusterAxis(
  lines: readonly RawLine[],
  start: (line: RawLine) => number,
  end: (line: RawLine) => number,
  minGap: number,
): RawLine[][] {
  const sorted = [...lines].sort((a, b) => start(a) - start(b));
  const clusters: Array<{ items: RawLine[]; end: number }> = [];
  for (const line of sorted) {
    const s = start(line);
    const e = end(line);
    const last = clusters[clusters.length - 1];
    if (last !== undefined && s <= last.end + minGap) {
      last.items.push(line);
      last.end = Math.max(last.end, e);
    } else {
      clusters.push({ items: [line], end: e });
    }
  }
  return clusters.map((cluster) => cluster.items);
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function weightedMedianFont(lines: readonly RawLine[]): number {
  const entries = lines
    .map((line) => ({ font: line.fontHeight, weight: Math.max(1, line.charCount) }))
    .sort((a, b) => a.font - b.font);
  const total = entries.reduce((sum, entry) => sum + entry.weight, 0);
  let acc = 0;
  for (const entry of entries) {
    acc += entry.weight;
    if (acc >= total / 2) return entry.font;
  }
  return entries[entries.length - 1]?.font ?? 1;
}

/**
 * 表格判定：多个横向分栏且各行纵向对齐。
 * - 严格条件：单元格文本普遍偏短（普通小表格）。
 * - 宽容条件：首列是简短条目、行距明显大于正文行距（单元格内文字折行的数据表）。
 *   正文双栏的行距与字高接近，不会命中。
 */
function isTableGroups(groups: readonly (readonly RawLine[])[]): boolean {
  if (groups.length < 2 || groups.length > 8) return false;
  if (groups.some((group) => group.length < 2)) return false;
  const reference = groups[0];
  if (reference === undefined) return false;
  let aligned = 0;
  for (const line of reference) {
    const cy = (line.y0 + line.y1) / 2;
    const tolerance = Math.max(2, line.fontHeight * 0.45);
    const matched = groups.every((group) =>
      group.some((candidate) => Math.abs((candidate.y0 + candidate.y1) / 2 - cy) <= tolerance),
    );
    if (matched) aligned += 1;
  }
  // 真正的表格几乎每一行都在所有列上有对应单元格；双栏正文/词条书
  // 因行短且共享基线网格，偶尔会有六成左右的行纵向对齐，不能据此误判成表格
  if (aligned / reference.length < 0.85) return false;
  const chars = groups.flat().map((line) => line.charCount);
  if (median(chars) <= 16) return true;
  // 首列短标签 + 行距远大于字高：允许长单元格折行的表格
  const anchor = [...reference].sort((a, b) => (a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2);
  if (anchor.length < 3) return false;
  if (median(anchor.map((line) => line.charCount)) > 28) return false;
  const deltas: number[] = [];
  for (let i = 1; i < anchor.length; i += 1) {
    const prev = anchor[i - 1];
    const cur = anchor[i];
    if (prev === undefined || cur === undefined) continue;
    const delta = (cur.y0 + cur.y1) / 2 - (prev.y0 + prev.y1) / 2;
    if (delta > 0) deltas.push(delta);
  }
  const font = weightedMedianFont(anchor);
  return deltas.length > 0 && median(deltas) > Math.max(4, font) * 2.05;
}

/**
 * 表格按行合并：以首列为行锚点，其余列的折行续行并回所属行，单元格之间用 ` | ` 连接。
 */
function buildTableRows(groups: readonly (readonly RawLine[])[]): RawLine[] {
  const anchor = [...(groups[0] ?? [])].sort((a, b) => (a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2);
  if (anchor.length === 0) return [];
  const rowLines: RawLine[][] = anchor.map((line) => [line]);
  const anchorCenters = anchor.map((line) => (line.y0 + line.y1) / 2);
  const firstCenter = anchorCenters[0] ?? 0;
  const pre: RawLine[] = [];
  for (let g = 1; g < groups.length; g += 1) {
    const column = groups[g];
    if (column === undefined) continue;
    for (const line of column) {
      const cy = (line.y0 + line.y1) / 2;
      const tolerance = Math.max(2, line.fontHeight * 0.5);
      if (cy + tolerance < firstCenter) {
        pre.push(line);
        continue;
      }
      let target = 0;
      for (let i = anchor.length - 1; i >= 0; i -= 1) {
        const anchorCenter = anchorCenters[i] ?? 0;
        if (anchorCenter <= cy + tolerance) {
          target = i;
          break;
        }
      }
      rowLines[target]?.push(line);
      // 行锚列表本身只由首列决定，无需扩容
    }
  }
  const rows: RawLine[] = [];
  if (pre.length > 0) {
    const sortedPre = sortTopDown(pre);
    const preGroups: RawLine[][] = [];
    for (const line of sortedPre) {
      const cy = (line.y0 + line.y1) / 2;
      const last = preGroups[preGroups.length - 1];
      const ref = last?.[0];
      const tolerance = Math.max(2, line.fontHeight * 0.5);
      if (last !== undefined && ref !== undefined && Math.abs((ref.y0 + ref.y1) / 2 - cy) <= tolerance) last.push(line);
      else preGroups.push([line]);
    }
    for (const group of preGroups) {
      const ordered = [...group].sort((a, b) => a.x0 - b.x0);
      const text = ordered.map((line) => line.text.trim()).filter((t) => t.length > 0).join(' ');
      if (text.length === 0) continue;
      rows.push({
        text,
        x0: Math.min(...ordered.map((line) => line.x0)),
        x1: Math.max(...ordered.map((line) => line.x1)),
        y0: Math.min(...ordered.map((line) => line.y0)),
        y1: Math.max(...ordered.map((line) => line.y1)),
        fontHeight: median(ordered.map((line) => line.fontHeight)),
        charCount: text.length,
      });
    }
  }
  for (const lines of rowLines) {
    if (lines.length === 0) continue;
    const cells: string[] = [];
    for (let g = 0; g < groups.length; g += 1) {
      const cellLines = lines.filter((line) => groups[g]?.includes(line)).sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
      const text = joinLogicalLines(cellLines.map((line) => line.text)).trim();
      if (text.length > 0) cells.push(text);
    }
    if (cells.length === 0) continue;
    const text = cells.join(' | ');
    const x0 = Math.min(...lines.map((line) => line.x0));
    const x1 = Math.max(...lines.map((line) => line.x1));
    const y0 = Math.min(...lines.map((line) => line.y0));
    const y1 = Math.max(...lines.map((line) => line.y1));
    const row: RawLine = {
      text,
      x0,
      x1,
      y0,
      y1,
      fontHeight: median(lines.map((line) => line.fontHeight)),
      charCount: text.length,
    };
    rows.push(cells.length >= 2 ? { ...row, tableRow: true } : row);
  }
  return rows;
}

function sortTopDown(lines: readonly RawLine[]): RawLine[] {
  return [...lines].sort((a, b) => (a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2 || a.x0 - b.x0);
}

function lineCenterY(line: RawLine): number {
  return (line.y0 + line.y1) / 2;
}

function sameRow(a: RawLine, b: RawLine): boolean {
  const tolerance = Math.max(2, Math.min(a.fontHeight, b.fontHeight) * 0.55);
  return Math.abs(lineCenterY(a) - lineCenterY(b)) <= tolerance;
}

/**
 * 同一行里横向分离的两个片段（分栏并行行）所涉及的行。
 *
 * 只收集「同行恰好两段」的行：3 列以上的表格行、页脚复习词表行不参与
 * 分栏判据，否则它们位于中缝的单元格会把左右两栏的横向跨度桥接成一段，
 * 导致整页分栏失效；多列表格仍由后续 xGroups 与 isTableGroups 识别。
 */
function collectRowPeers(lines: readonly RawLine[]): Set<RawLine> {
  const peers = new Set<RawLine>();
  for (const a of lines) {
    let horizontalPeers = 0;
    for (const b of lines) {
      if (a === b) continue;
      if (Math.abs(lineCenterY(b) - lineCenterY(a)) > Math.max(12, a.fontHeight * 1.2)) continue;
      if (!sameRow(a, b)) continue;
      if (b.x0 > a.x1 + 1 || a.x0 > b.x1 + 1) horizontalPeers += 1;
    }
    if (horizontalPeers === 1) peers.add(a);
  }
  return peers;
}

function groupSpan(group: readonly RawLine[]): { x0: number; x1: number } {
  return {
    x0: Math.min(...group.map((line) => line.x0)),
    x1: Math.max(...group.map((line) => line.x1)),
  };
}

function overlapLength(a0: number, a1: number, b0: number, b1: number): number {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
}

/**
 * 按行的横向分离片段找分栏。通栏段落 / 跨栏标题不会桥接分栏：
 * 只根据「同一行有左右两个片段」的行确定栏位，其余行按横向重叠归入栏或作为栏外段落。
 */
function splitByRowColumns(
  lines: readonly RawLine[],
  bodyFont: number,
): { groups: RawLine[][]; above: RawLine[]; below: RawLine[] } | null {
  const peers = collectRowPeers(lines);
  if (peers.size < 2) return null;
  const peerGroups = clusterAxis([...peers], (line) => line.x0, (line) => line.x1, Math.max(8, bodyFont * 1.2));
  if (peerGroups.length < 2) return null;
  const spans = peerGroups.map(groupSpan);
  const groups: RawLine[][] = peerGroups.map(() => []);
  const groupIndex = new Map<RawLine, number>();
  for (let g = 0; g < peerGroups.length; g += 1) {
    for (const line of peerGroups[g] ?? []) groupIndex.set(line, g);
  }
  const peerCenters = [...peers].map(lineCenterY);
  const minPeerY = Math.min(...peerCenters);
  const maxPeerY = Math.max(...peerCenters);
  const rowTolerance = Math.max(3, bodyFont * 0.7);
  const above: RawLine[] = [];
  const below: RawLine[] = [];
  const assignToColumn = (line: RawLine): boolean => {
    const width = Math.max(1, line.x1 - line.x0);
    const cy = lineCenterY(line);
    const distanceToPeers = cy < minPeerY ? minPeerY - cy : cy > maxPeerY ? cy - maxPeerY : 0;
    // 只处理紧邻同行片段区的跨页续行；远离的窄行可能是嵌套分栏（页脚词表）被误吸，
    // 应继续按栏上/栏下段落处理。
    if (distanceToPeers > Math.max(40, bodyFont * 8)) return false;
    let best = -1;
    let bestOverlap = 0;
    let positive = 0;
    for (let g = 0; g < spans.length; g += 1) {
      const span = spans[g];
      if (span === undefined) continue;
      const overlap = overlapLength(line.x0, line.x1, span.x0, span.x1);
      if (overlap > 0) {
        positive += 1;
        if (overlap > bestOverlap) {
          bestOverlap = overlap;
          best = g;
        }
      }
    }
    const target = best >= 0 ? spans[best] : undefined;
    const slack = Math.max(2, bodyFont * 0.5);
    // 横跨两栏的标题/通栏段不归入任何一栏；只有完全落在单一栏宽内的续行
    // （例如右栏顶部的跨页续段）才归回所属栏，不能被当作「栏上段落」提前输出。
    if (
      positive === 1
      && target !== undefined
      && bestOverlap >= width * 0.85
      && line.x0 >= target.x0 - slack
      && line.x1 <= target.x1 + slack
    ) {
      groups[best]?.push(line);
      return true;
    }
    return false;
  };
  for (const line of lines) {
    const assigned = groupIndex.get(line);
    if (assigned !== undefined) {
      groups[assigned]?.push(line);
      continue;
    }
    const cy = lineCenterY(line);
    const outsideTable = cy < minPeerY - rowTolerance || cy > maxPeerY + rowTolerance;
    if (outsideTable) {
      if (assignToColumn(line)) continue;
      if (cy < minPeerY) above.push(line);
      else below.push(line);
      continue;
    }
    // 行范围内的续行（折行的单元格、跨栏的短续行）归入横向重叠最多的栏；都不重叠时归入最近栏
    let best = -1;
    let bestOverlap = 0;
    let bestDistance = Infinity;
    for (let g = 0; g < spans.length; g += 1) {
      const span = spans[g];
      if (span === undefined) continue;
      const overlap = overlapLength(line.x0, line.x1, span.x0, span.x1);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        best = g;
      }
      const distance = line.x1 < span.x0 ? span.x0 - line.x1 : line.x0 > span.x1 ? line.x0 - span.x1 : 0;
      if (distance < bestDistance) {
        bestDistance = distance;
        if (bestOverlap === 0) best = g;
      }
    }
    if (best >= 0) groups[best]?.push(line);
  }
  if (groups.some((group) => group.length === 0)) return null;
  return { groups, above, below };
}

/**
 * XY-cut 阅读顺序：返回按阅读顺序排列的「叶子块」，每个叶子块内的行自上而下。
 * 优先用同行多片段恢复分栏 / 表格；否则退回横向留白分栏与纵向留白切块。
 */
function orderLines(lines: readonly RawLine[], bodyFont: number, depth = 0): RawLine[][] {
  if (lines.length === 0) return [];
  if (lines.length === 1) return [[lines[0] as RawLine]];
  if (depth >= 16) return [sortTopDown(lines)];

  const columnSplit = splitByRowColumns(lines, bodyFont);
  if (columnSplit !== null) {
    const { groups, above, below } = columnSplit;
    const out: RawLine[][] = [];
    if (above.length > 0) out.push(...orderLines(above, bodyFont, depth + 1));
    if (isTableGroups(groups)) {
      out.push(buildTableRows(groups));
    } else {
      for (const group of groups) out.push(...orderLines(group, bodyFont, depth + 1));
    }
    if (below.length > 0) out.push(...orderLines(below, bodyFont, depth + 1));
    return out;
  }

  const xGroups = clusterAxis(lines, (line) => line.x0, (line) => line.x1, Math.max(6, bodyFont * 0.85));
  if (xGroups.length >= 2) {
    if (isTableGroups(xGroups)) return [buildTableRows(xGroups)];
    return xGroups.flatMap((group) => orderLines(group, bodyFont, depth + 1));
  }

  const yGroups = clusterAxis(lines, (line) => line.y0, (line) => line.y1, Math.max(2, bodyFont * 1.4));
  if (yGroups.length >= 2) {
    return yGroups.flatMap((group) => orderLines(group, bodyFont, depth + 1));
  }
  return [sortTopDown(lines)];
}

function headingLevelOf(line: RawLine, bodyFont: number): 1 | 2 | 3 | 4 | null {
  if (line.charCount > 80) return null;
  const ratio = line.fontHeight / Math.max(1, bodyFont);
  if (ratio >= 1.75) return 1;
  if (ratio >= 1.42) return 2;
  if (ratio >= 1.22) return 3;
  return null;
}

const BULLET_RE = /^(?:[•●○◦▪▫■□▶►▸·*–—-]\s+|\d{1,2}[.)、]\s*|[（(]\d{1,2}[)）]\s*|[①-⑳]\s*|[a-zA-Z][.)]\s+)/;

function isBulletLine(text: string): boolean {
  return BULLET_RE.test(text);
}

/** 词条头：英文词头（可带选项/编号）后紧跟音标或括号释义，如 `situation /ˌsɪtʃuˈeɪʃən/`。 */
const VOCAB_HEADWORD_RE = /^[A-Za-z][A-Za-z'’\- ]{0,32}[:：]?\s*[/\[(（]/;
/** 词条例释标签：例句 / 记忆 / 搭配 / 同派反义等，独立成段便于扫读。 */
const VOCAB_LABEL_RE = /^(?:[\[【［(（]\s*(?:例|记|搭|同|派|反|辨|考|真|译|题|用|注|联|扩|比|源|词根|提示)|(?:n|v|vt|vi|adj|adv|prep|conj|pron|num|art|aux|int|pl)\s*[.．])/i;

function isVocabHeadwordLine(line: RawLine, ocr: boolean): boolean {
  if (!ocr || line.charCount > 64) return false;
  return VOCAB_HEADWORD_RE.test(line.text) && /\//.test(line.text);
}

function isVocabLabelStart(text: string, ocr: boolean): boolean {
  if (!ocr) return false;
  return VOCAB_LABEL_RE.test(text.trim());
}

/** 拼接同一个段落里的多行：英文补空格/还原行尾连字符，CJK 直接相连。 */
export function joinLogicalLines(lines: readonly string[]): string {
  let out = '';
  for (const raw of lines) {
    const line = raw.trim();
    if (line.length === 0) continue;
    if (out.length === 0) {
      out = line;
      continue;
    }
    const last = lastVisibleChar(out);
    const first = firstVisibleChar(line);
    if (last === '-' && first !== null && /^[a-z]$/.test(first)) {
      out = `${out.slice(0, -1)}${line}`;
      continue;
    }
    if (last !== null && first !== null && !isCjkNoSpace(last) && !isCjkNoSpace(first)) {
      out += ` ${line}`;
    } else {
      out += line;
    }
  }
  return cleanupLineText(out);
}

function assembleBlocks(lines: readonly RawLine[], bodyFont: number, ocr = false): PdfTextBlock[] {
  const ordered = sortTopDown(lines);
  if (ordered.length === 0) return [];
  const leafLeft = Math.min(...ordered.map((line) => line.x0));

  const deltas: number[] = [];
  for (let i = 1; i < ordered.length; i += 1) {
    const prev = ordered[i - 1];
    const cur = ordered[i];
    if (prev === undefined || cur === undefined) continue;
    const delta = (cur.y0 + cur.y1) / 2 - (prev.y0 + prev.y1) / 2;
    if (delta > 0 && delta < bodyFont * 3) deltas.push(delta);
  }
  const medianDelta = deltas.length > 0 ? median(deltas) : bodyFont * 1.3;

  const blocks: PdfTextBlock[] = [];
  let para: RawLine[] = [];
  let paraKind: 'paragraph' | 'list' = 'paragraph';
  const flush = (): void => {
    if (para.length === 0) return;
    const text = joinLogicalLines(para.map((line) => line.text));
    if (text.length > 0) blocks.push({ kind: paraKind, text });
    para = [];
    paraKind = 'paragraph';
  };

  for (const line of ordered) {
    if (line.tableRow === true) {
      flush();
      blocks.push({ kind: 'row', text: line.text });
      continue;
    }
    if (isVocabHeadwordLine(line, ocr)) {
      flush();
      blocks.push({ kind: 'heading', level: 3, text: line.text });
      continue;
    }
    if (isVocabLabelStart(line.text, ocr)) {
      flush();
      para.push(line);
      continue;
    }
    const headingLevel = headingLevelOf(line, bodyFont);
    if (headingLevel !== null) {
      flush();
      blocks.push({ kind: 'heading', level: headingLevel, text: line.text });
      continue;
    }
    if (isBulletLine(line.text)) {
      flush();
      paraKind = 'list';
      para.push(line);
      continue;
    }
    if (para.length > 0) {
      const prev = para[para.length - 1];
      if (prev !== undefined) {
        const delta = (line.y0 + line.y1) / 2 - (prev.y0 + prev.y1) / 2;
        const gap = line.y0 - prev.y1;
        const fontDiff = Math.abs(line.fontHeight - bodyFont) / Math.max(1, bodyFont);
        const indent = line.x0 > leafLeft + Math.max(bodyFont * 1.1, 8);
        const prevIndent = prev.x0 > leafLeft + Math.max(bodyFont * 1.1, 8);
        const shouldBreak =
          delta > medianDelta * 1.42 + 1
          || gap > Math.max(3.5, bodyFont * 1.05)
          || fontDiff > 0.28
          || (indent && !prevIndent);
        if (shouldBreak) flush();
      }
    }
    if (para.length === 0) paraKind = 'paragraph';
    para.push(line);
  }
  flush();
  return blocks;
}

export interface PdfOcrWordBox {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PdfOcrLineBox extends PdfOcrWordBox {
  readonly words?: readonly PdfOcrWordBox[];
}

/**
 * 用 OCR 的词级文字框重建一行文本：
 * OCR 引擎常把英文单词间的空格吞掉（"difficultfinancialsituation"），
 * 但词框之间的几何间距还在 —— 英文按小间距补空格，CJK 之间不插空格。
 */
export function joinOcrLineWords(words: readonly PdfOcrWordBox[], lineText: string): string {
  const clean = words
    .map((word) => ({ ...word, text: normalizePdfText(word.text).trim() }))
    .filter((word) => word.text.length > 0 && [word.x, word.y, word.width, word.height].every(Number.isFinite))
    .sort((a, b) => a.x - b.x);
  if (clean.length === 0) return normalizePdfText(lineText).trim();
  const first = clean[0];
  if (first === undefined) return normalizePdfText(lineText).trim();
  if (clean.length === 1) return cleanupLineText(first.text);
  let out = first.text;
  let prev = first;
  for (let i = 1; i < clean.length; i += 1) {
    const word = clean[i];
    if (word === undefined) continue;
    const gap = word.x - (prev.x + prev.width);
    const font = Math.max(1, (prev.height + word.height) / 2);
    const last = lastVisibleChar(out);
    const head = firstVisibleChar(word.text);
    if (last !== null && head !== null && needsSpace(last, head, gap, font)) out += ' ';
    out += word.text;
    prev = word;
  }
  return cleanupLineText(out);
}

/**
 * 把 OCR 检测到的一行按大间距拆成多个片段：
 * 部分引擎（Tesseract / ML Kit）会把同一水平线上左右两栏的文字连成一行，
 * 直接用整行包围盒会横跨两栏导致串栏；词框之间的大留白就是栏间缝。
 */
export function splitOcrLineSegments(line: PdfOcrLineBox): Array<{ text: string; x: number; y: number; width: number; height: number }> {
  const words = (line.words ?? [])
    .map((word) => ({ ...word, text: normalizePdfText(word.text).trim() }))
    .filter((word) => word.text.length > 0 && [word.x, word.y, word.width, word.height].every(Number.isFinite) && word.width > 0)
    .sort((a, b) => a.x - b.x);
  if (words.length === 0) {
    const text = normalizePdfText(line.text).trim();
    return text.length > 0 && line.width > 0
      ? [{ text, x: line.x, y: line.y, width: line.width, height: Math.max(1, line.height) }]
      : [];
  }
  const heights = words.map((word) => Math.max(1, word.height)).sort((a, b) => a - b);
  const font = heights[Math.floor(heights.length / 2)] ?? Math.max(1, line.height);
  const gapLimit = Math.max(8, font * 0.9);
  const segments: Array<{ text: string; x: number; y: number; width: number; height: number }> = [];
  let group: PdfOcrWordBox[] = [];
  const flush = (): void => {
    const first = group[0];
    const last = group[group.length - 1];
    if (first === undefined || last === undefined) {
      group = [];
      return;
    }
    const text = joinOcrLineWords(group, group.map((word) => word.text).join(' '));
    const x = Math.min(...group.map((word) => word.x));
    const right = Math.max(...group.map((word) => word.x + word.width));
    if (text.length > 0 && right > x) {
      segments.push({ text, x, y: line.y, width: right - x, height: Math.max(1, line.height) });
    }
    group = [];
  };
  for (const word of words) {
    const prev = group[group.length - 1];
    if (prev !== undefined && word.x - (prev.x + prev.width) > gapLimit) flush();
    group.push(word);
  }
  flush();
  return segments;
}

/**
 * 把一页的定位文本重排成块；文字层不可用时返回 fallback 原因。
 */
export function reflowPdfPage(input: PdfPageTextInput): PdfReflowPage {
  const rawCombined = input.spans.map((span) => span.text).join(' ');
  const normalizedCombined = normalizePdfText(rawCombined);
  if (informativeCount(normalizedCombined) === 0) {
    return { page: input.page, kind: 'fallback', reason: 'empty' };
  }
  if (
    garbleRatio(rawCombined) > GARBLE_RATIO
    || strongGarbleRatio(rawCombined) > STRONG_GARBLE_RATIO
  ) {
    return { page: input.page, kind: 'fallback', reason: 'garbled' };
  }
  if (isDiagramLike(rawCombined)) {
    return { page: input.page, kind: 'fallback', reason: 'diagram' };
  }
  const lines = buildLines(input.spans);
  if (lines.length === 0) {
    return { page: input.page, kind: 'fallback', reason: 'empty' };
  }
  const totalChars = lines.reduce((sum, line) => sum + line.charCount, 0);
  if (totalChars < MIN_PAGE_CHARS) {
    return { page: input.page, kind: 'fallback', reason: 'scan' };
  }
  const bodyFont = weightedMedianFont(lines);
  const leaves = orderLines(lines, bodyFont);
  const blocks: PdfTextBlock[] = [];
  for (const leaf of leaves) blocks.push(...assembleBlocks(leaf, bodyFont, input.ocr === true));
  if (blocks.length === 0) {
    return { page: input.page, kind: 'fallback', reason: 'empty' };
  }
  return { page: input.page, kind: 'text', blocks };
}

type MarginBand = 'header' | 'footer';

function inMarginBand(span: PdfTextSpan, pageHeight: number, band: MarginBand): boolean {
  if (!(pageHeight > 0) || !Number.isFinite(span.y)) return false;
  return band === 'header'
    ? span.y < pageHeight * MARGIN_BAND_RATIO
    : span.y >= pageHeight * (1 - MARGIN_BAND_RATIO);
}

interface BandLine {
  readonly spans: PdfTextSpan[];
  readonly raw: string;
  /** 版式指纹：字号桶 + 页面相对纵向位置桶 + 数字归一后的文字，避免把封面大标题当成页眉。 */
  readonly key: string;
}

function collectBandLines(
  spans: readonly PdfTextSpan[],
  pageHeight: number,
  band: MarginBand,
): BandLine[] {
  const picked = spans
    .filter((span) => inMarginBand(span, pageHeight, band) && Number.isFinite(span.x) && span.width > 0)
    .map((span) => ({ span, cy: span.y + Math.max(1, span.height) / 2, h: Math.max(1, span.height) }))
    .sort((a, b) => a.cy - b.cy || a.span.x - b.span.x);
  const groups: Array<{ items: typeof picked; center: number; height: number }> = [];
  for (const item of picked) {
    const last = groups[groups.length - 1];
    let target = last;
    if (last !== undefined) {
      const tolerance = Math.max(2, Math.min(last.height, item.h) * 0.55);
      if (Math.abs(last.center - item.cy) > tolerance) target = undefined;
    }
    if (target === undefined) {
      groups.push({ items: [item], center: item.cy, height: item.h });
    } else {
      target.items.push(item);
      target.center = (target.center * (target.items.length - 1) + item.cy) / target.items.length;
      target.height = Math.max(target.height, item.h);
    }
  }
  const lines: BandLine[] = [];
  for (const group of groups) {
    const ordered = [...group.items].sort((a, b) => a.span.x - b.span.x);
    const parts = ordered
      .map((item) => normalizePdfText(item.span.text).trim())
      .filter((text) => text.length > 0);
    if (parts.length === 0) continue;
    const raw = parts.join(' ').replace(/\s+/g, ' ').trim();
    const fontBucket = Math.round(group.height);
    const positionBucket = pageHeight > 0 ? Math.round((group.center / pageHeight) * 40) : 0;
    const textSig = raw.replace(/\d+/g, '#');
    lines.push({
      spans: ordered.map((item) => item.span),
      raw,
      key: `${fontBucket}|${positionBucket}|${textSig}`,
    });
  }
  return lines;
}

/**
 * 剥离跨页重复的页眉 / 页脚与独立页码，避免「第 3 页」「书名标题」插进正文段落中间。
 * 按行识别并带上字号 + 纵向位置指纹，只处理页面顶部 / 底部边距带内的文字。
 */
function stripRunningHeaders(inputs: readonly PdfPageTextInput[]): PdfPageTextInput[] {
  if (inputs.length === 0) return [];
  const perPage = inputs.map((input) => ({
    header: collectBandLines(input.spans, input.height, 'header'),
    footer: collectBandLines(input.spans, input.height, 'footer'),
  }));
  const counts = new Map<string, number>();
  for (const lines of perPage) {
    const seen = new Set<string>();
    for (const line of [...lines.header, ...lines.footer]) {
      if (seen.has(line.key)) continue;
      seen.add(line.key);
      counts.set(line.key, (counts.get(line.key) ?? 0) + 1);
    }
  }
  const minRepeat = Math.max(2, Math.ceil(inputs.length * RUNNING_REPEAT_RATIO));
  return inputs.map((input, index) => {
    const lines = perPage[index];
    if (lines === undefined) return input;
    const drop = new Set<PdfTextSpan>();
    for (const line of [...lines.header, ...lines.footer]) {
      const repeated = (counts.get(line.key) ?? 0) >= minRepeat;
      if (repeated || PAGE_NUMBER_ONLY_RE.test(line.raw)) {
        for (const span of line.spans) drop.add(span);
      }
    }
    if (drop.size === 0) return input;
    return { ...input, spans: input.spans.filter((span) => !drop.has(span)) };
  });
}

/** 整篇重排：多数页面有可用文字层且总字数足够时才适合自动进入文本模式；扫描件与公式乱码为主的 PDF 保持原版。 */
export function reflowPdfDocument(inputs: readonly PdfPageTextInput[]): PdfReflowDocument {
  const cleaned = stripRunningHeaders(inputs);
  const pages = cleaned.map(reflowPdfPage);
  let textPages = 0;
  let charCount = 0;
  for (const page of pages) {
    if (page.kind !== 'text') continue;
    textPages += 1;
    for (const block of page.blocks) charCount += block.text.length;
  }
  const totalPages = pages.length;
  const usable =
    totalPages > 0
    && textPages >= Math.max(1, Math.ceil(totalPages * 0.35))
    && charCount >= Math.max(80, textPages * 30);
  return { pages, totalPages, textPages, charCount, usable };
}
