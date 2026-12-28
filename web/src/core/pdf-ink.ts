/**
 * PDF 自由涂鸦批注（纯逻辑）—— 墨迹点的归一化坐标、简化和 SVG 路径生成。
 *
 * 坐标约定：
 *   - mode === 'page'：points 相对整页槽位矩形归一化（0..1，可略超出）；
 *   - mode === 'text'：points 相对文本重排后的单个块（block >= 0）或整页 section（block = -1）
 *     矩形归一化。字号/版面重排后墨迹跟着锚定块移动或缩放，不会飘到别的段落。
 *
 * 本模块零 IO、零 DOM，可在 Node 里直接测试。
 */

export type PdfInkColor = 'red' | 'blue' | 'green' | 'orange' | 'violet' | 'ink';
export type PdfInkSize = 'thin' | 'medium' | 'thick';
/** 原版页面整页锚定，或文本重排中的段落块锚定。 */
export type PdfInkMode = 'page' | 'text';

export interface PdfInkPoint {
  /** 相对锚定矩形宽度的比例。 */
  readonly x: number;
  /** 相对锚定矩形高度的比例。 */
  readonly y: number;
}

export interface PdfInkStroke {
  readonly id: string;
  readonly color: PdfInkColor;
  readonly size: PdfInkSize;
  readonly mode: PdfInkMode;
  /** 文本模式下的块索引；-1 表示整页 section；原版页面恒为 -1。 */
  readonly block: number;
  readonly points: readonly PdfInkPoint[];
}

export const PDF_INK_COLORS: readonly PdfInkColor[] = ['red', 'blue', 'green', 'orange', 'violet', 'ink'];
export const PDF_INK_SIZES: readonly PdfInkSize[] = ['thin', 'medium', 'thick'];

/** 三档笔触基准宽度（CSS 像素；按页面/字号缩放比例等比放大缩小）。 */
export const PDF_INK_WIDTH_PX: Readonly<Record<PdfInkSize, number>> = {
  thin: 2,
  medium: 3.5,
  thick: 6,
};

/** 笔尖视觉直径（工具栏预览用，CSS 像素）。 */
export const PDF_INK_DOT_PX: Readonly<Record<PdfInkSize, number>> = {
  thin: 5,
  medium: 8,
  thick: 12,
};

export const PDF_INK_COLOR_LABELS: Readonly<Record<PdfInkColor, string>> = {
  red: '红色',
  blue: '蓝色',
  green: '绿色',
  orange: '橙色',
  violet: '紫色',
  ink: '墨黑',
};

export function isPdfInkColor(value: unknown): value is PdfInkColor {
  return typeof value === 'string' && (PDF_INK_COLORS as readonly string[]).includes(value);
}

export function isPdfInkSize(value: unknown): value is PdfInkSize {
  return typeof value === 'string' && (PDF_INK_SIZES as readonly string[]).includes(value);
}

/** 把屏幕坐标换算成相对矩形（left/top/width/height）的归一化点；宽高异常时返回 null。 */
export function normalizeInkPoint(
  clientX: number,
  clientY: number,
  rect: { readonly left: number; readonly top: number; readonly width: number; readonly height: number },
): PdfInkPoint | null {
  if (!(rect.width > 0) || !(rect.height > 0)) return null;
  return {
    x: (clientX - rect.left) / rect.width,
    y: (clientY - rect.top) / rect.height,
  };
}

/** 笔迹抽稀：相邻过近的点丢掉，避免长按/慢速滑动生成上千个冗余点。 */
export function simplifyInkStroke(points: readonly PdfInkPoint[], minDistance = 0.0025): PdfInkPoint[] {
  const out: PdfInkPoint[] = [];
  for (const point of points) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
    const prev = out[out.length - 1];
    if (prev === undefined) {
      out.push({ x: point.x, y: point.y });
      continue;
    }
    if (Math.hypot(point.x - prev.x, point.y - prev.y) >= minDistance) {
      out.push({ x: point.x, y: point.y });
    }
  }
  // 单点轻触也保留（绘制成圆点），但不能因为全是重复点就变成空笔迹
  if (out.length === 0) {
    const first = points.find((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
    if (first !== undefined) out.push({ x: first.x, y: first.y });
  }
  return out;
}

/** SVG path 的 d 属性：归一化坐标系 0..1；单点用零长度线段配合 round linecap 画圆点。 */
export function inkStrokePathD(points: readonly PdfInkPoint[]): string {
  if (points.length === 0) return '';
  const first = points[0];
  if (first === undefined) return '';
  const fmt = (n: number): string => {
    // 4 位小数在手机屏幕上已经远小于 1 像素
    const rounded = Math.round(n * 10000) / 10000;
    return Object.is(rounded, -0) ? '0' : String(rounded);
  };
  if (points.length === 1) {
    return `M ${fmt(first.x)} ${fmt(first.y)} L ${fmt(first.x)} ${fmt(first.y)}`;
  }
  let d = `M ${fmt(first.x)} ${fmt(first.y)}`;
  for (let i = 1; i < points.length; i += 1) {
    const point = points[i];
    if (point === undefined) continue;
    d += ` L ${fmt(point.x)} ${fmt(point.y)}`;
  }
  return d;
}

/** SVG path 的 d 属性：按锚定框当前 CSS 像素尺寸换算，使墨迹与内容一起缩放。 */
export function inkStrokePixelPathD(
  points: readonly PdfInkPoint[],
  width: number,
  height: number,
): string {
  if (!(width > 0) || !(height > 0)) return '';
  return inkStrokePathD(points.map((point) => ({ x: point.x * width, y: point.y * height })));
}

/** 清洗从存储读回的墨迹，丢弃损坏/越界条目而不是让整页批注打不开。 */
export function sanitizeInkStrokes(raw: unknown): PdfInkStroke[] {
  if (!Array.isArray(raw)) return [];
  const out: PdfInkStroke[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record['id'] !== 'string' || record['id'].length === 0) continue;
    if (!isPdfInkColor(record['color']) || !isPdfInkSize(record['size'])) continue;
    const mode: PdfInkMode = record['mode'] === 'text' ? 'text' : 'page';
    const blockRaw = record['block'];
    const block = typeof blockRaw === 'number' && Number.isFinite(blockRaw) ? Math.floor(blockRaw) : -1;
    const pointsRaw = record['points'];
    if (!Array.isArray(pointsRaw)) continue;
    const points: PdfInkPoint[] = [];
    for (const p of pointsRaw) {
      if (typeof p !== 'object' || p === null) continue;
      const pr = p as Record<string, unknown>;
      const x = pr['x'];
      const y = pr['y'];
      if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) continue;
      // 允许略超出锚定框（跨段笔画），但拒绝明显损坏的巨大/负值坐标
      if (x < -4 || x > 5 || y < -4 || y > 5) continue;
      points.push({ x, y });
    }
    if (points.length === 0) continue;
    out.push({ id: record['id'], color: record['color'], size: record['size'], mode, block, points });
  }
  return out;
}
