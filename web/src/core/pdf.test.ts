import { describe, expect, it } from 'vitest';
import {
  clampPdfZoom,
  fitPageScale,
  fitWidthScale,
  isPdfDoc,
  parsePdfPageBid,
  pdfPageBid,
  pdfPagePercent,
  pdfProgress,
  readPdfProgress,
  stepPdfZoom,
  PDF_ZOOM_MAX,
  PDF_ZOOM_MIN,
} from './pdf';

describe('PDF 文档类型与页码锚点', () => {
  it('缺省 kind 不是 PDF，kind=pdf 才是', () => {
    expect(isPdfDoc({})).toBe(false);
    expect(isPdfDoc({ kind: 'markdown' })).toBe(false);
    expect(isPdfDoc({ kind: 'pdf' })).toBe(true);
    expect(isPdfDoc(null)).toBe(false);
  });

  it('页码 bid 往返一致', () => {
    expect(pdfPageBid(1)).toBe('page-1');
    expect(pdfPageBid(12.9)).toBe('page-12');
    expect(parsePdfPageBid('page-12')).toBe(12);
    expect(parsePdfPageBid('page-0')).toBeNull();
    expect(parsePdfPageBid('page-abc')).toBeNull();
    expect(parsePdfPageBid('b1')).toBeNull();
  });
});

describe('PDF 缩放', () => {
  it('限制在允许区间内', () => {
    expect(clampPdfZoom(0.1)).toBe(PDF_ZOOM_MIN);
    expect(clampPdfZoom(99)).toBe(PDF_ZOOM_MAX);
    expect(clampPdfZoom(Number.NaN)).toBe(1);
  });

  it('步进结果无浮点尾差且边界稳定', () => {
    expect(stepPdfZoom(1, 1)).toBe(1.25);
    expect(stepPdfZoom(1.25, -1)).toBe(1);
    expect(stepPdfZoom(PDF_ZOOM_MAX, 1)).toBe(PDF_ZOOM_MAX);
    expect(stepPdfZoom(PDF_ZOOM_MIN, -1)).toBe(PDF_ZOOM_MIN);
  });

  it('适应宽度 / 适应整页按页面尺寸计算', () => {
    expect(fitWidthScale(600, 300)).toBe(0.5);
    expect(fitPageScale(600, 800, 300, 800)).toBe(0.5);
    expect(fitPageScale(600, 800, 600, 400)).toBe(0.5);
    expect(fitWidthScale(0, 300)).toBe(1);
    expect(fitPageScale(600, 0, 300, 400)).toBe(1);
  });
});

describe('PDF 进度换算', () => {
  it('百分比按 页序号 + 页内比例 / 总页数 计算', () => {
    expect(pdfPagePercent(1, 0, 10)).toBe(0);
    expect(pdfPagePercent(1, 1, 10)).toBe(10);
    expect(pdfPagePercent(5, 0.5, 10)).toBe(45);
    expect(pdfPagePercent(10, 1, 10)).toBe(100);
    expect(pdfPagePercent(1, 0, 0)).toBe(0);
  });

  it('pdfProgress 构造的 bid / ratio / percent 可被 readPdfProgress 还原', () => {
    const p = pdfProgress(7, 0.25, 20);
    expect(p).toEqual({ bid: 'page-7', ratio: 0.25, percent: 31 });
    expect(readPdfProgress(p, 20)).toEqual({ page: 7, ratio: 0.25 });
  });

  it('越界与非法进度给出安全回落', () => {
    expect(readPdfProgress(null, 5)).toEqual({ page: 1, ratio: 0 });
    expect(readPdfProgress({ bid: 'page-99', ratio: 2, percent: 90 }, 5)).toEqual({ page: 5, ratio: 1 });
    expect(readPdfProgress({ bid: 'b1', ratio: 0, percent: 60 }, 10)).toEqual({ page: 6, ratio: 0 });
    expect(readPdfProgress({ bid: 'bad', ratio: 0 }, 10)).toEqual({ page: 1, ratio: 0 });
  });
});
