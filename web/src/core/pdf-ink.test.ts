import { describe, expect, it } from 'vitest';
import {
  inkStrokePathD,
  inkStrokePixelPathD,
  normalizeInkPoint,
  PDF_INK_COLORS,
  PDF_INK_SIZES,
  sanitizeInkStrokes,
  simplifyInkStroke,
  type PdfInkStroke,
} from './pdf-ink';

describe('PDF 涂鸦墨迹纯逻辑', () => {
  it('屏幕坐标换算为相对锚定框的 0..1 归一化坐标，允许超出页面边缘', () => {
    expect(normalizeInkPoint(150, 220, { left: 100, top: 200, width: 200, height: 400 }))
      .toEqual({ x: 0.25, y: 0.05 });
    expect(normalizeInkPoint(50, 700, { left: 100, top: 200, width: 200, height: 400 }))
      .toEqual({ x: -0.25, y: 1.25 });
    expect(normalizeInkPoint(10, 10, { left: 0, top: 0, width: 0, height: 100 })).toBeNull();
  });

  it('简化笔迹：过滤非法点与过近点，但保留单点轻触', () => {
    const simplified = simplifyInkStroke([
      { x: 0, y: 0 },
      { x: 0.0001, y: 0.0001 },
      { x: 0.2, y: 0.1 },
      { x: Number.NaN, y: 0.5 },
      { x: 0.2001, y: 0.1001 },
      { x: 0.5, y: 0.4 },
    ]);
    expect(simplified).toEqual([{ x: 0, y: 0 }, { x: 0.2, y: 0.1 }, { x: 0.5, y: 0.4 }]);
    expect(simplifyInkStroke([{ x: 0.3, y: 0.3 }, { x: 0.3001, y: 0.3001 }])).toEqual([{ x: 0.3, y: 0.3 }]);
    expect(simplifyInkStroke([{ x: Number.NaN, y: 1 }])).toEqual([]);
  });

  it('生成 SVG path：普通多点为折线，单点为零长度圆点线段', () => {
    expect(inkStrokePathD([{ x: 0, y: 0 }, { x: 0.5, y: 0.25 }, { x: 1, y: 0.5 }]))
      .toBe('M 0 0 L 0.5 0.25 L 1 0.5');
    expect(inkStrokePathD([{ x: 0.2, y: 0.3 }])).toBe('M 0.2 0.3 L 0.2 0.3');
    expect(inkStrokePathD([])).toBe('');
  });

  it('按锚定框当前 CSS 像素尺寸换算路径，使墨迹随页面/字号一起缩放', () => {
    expect(inkStrokePixelPathD([{ x: 0.25, y: 0.5 }, { x: 1, y: 1 }], 200, 400))
      .toBe('M 50 200 L 200 400');
    expect(inkStrokePixelPathD([{ x: 0.1, y: 0.2 }], 100, 50))
      .toBe('M 10 10 L 10 10');
    expect(inkStrokePixelPathD([{ x: 0.1, y: 0.2 }], 0, 50)).toBe('');
    expect(inkStrokePixelPathD([{ x: 0.1, y: 0.2 }], 100, 0)).toBe('');
  });

  it('从存储读回时清洗损坏条目，保留合法的页面/文本块锚点笔迹', () => {
    const valid: PdfInkStroke = {
      id: 's1', color: 'red', size: 'medium', mode: 'text', block: 3,
      points: [{ x: 0.1, y: 0.2 }, { x: 0.4, y: 0.5 }],
    };
    const sanitized = sanitizeInkStrokes([
      valid,
      { id: 'bad-color', color: 'neon', size: 'thin', mode: 'page', block: -1, points: [{ x: 0, y: 0 }] },
      { id: 'bad-points', color: 'blue', size: 'thin', mode: 'page', block: -1, points: [{ x: 'a', y: 0 }] },
      { id: 'far', color: 'blue', size: 'thin', mode: 'page', block: -1, points: [{ x: 99, y: 0 }, { x: 0.1, y: 0.1 }] },
      { id: 'page', color: 'ink', size: 'thick', mode: 'weird', block: 2.9, points: [{ x: 0.2, y: -0.1 }] },
      null,
    ]);
    expect(sanitized).toEqual([
      valid,
      { id: 'far', color: 'blue', size: 'thin', mode: 'page', block: -1, points: [{ x: 0.1, y: 0.1 }] },
      { id: 'page', color: 'ink', size: 'thick', mode: 'page', block: 2, points: [{ x: 0.2, y: -0.1 }] },
    ]);
    expect(sanitizeInkStrokes('not-array')).toEqual([]);
    expect(PDF_INK_COLORS).toContain('violet');
    expect(PDF_INK_SIZES).toEqual(['thin', 'medium', 'thick']);
  });
});
