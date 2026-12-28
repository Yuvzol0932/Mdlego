/**
 * PDF 阅读页 —— 与 Markdown 阅读页并列的第二种阅读页面（page.kind === 'reader' 且 doc.kind === 'pdf'）。
 *
 * 能力：
 *   - 连续滚动 / 单页阅读 两种阅读模式；适应宽度 / 适应整页 / 手动缩放；
 *   - 双指缩放、双击放大、放大后拖动平移；单页模式左右滑动或按钮翻页；
 *   - 点击空白处切换沉浸模式（收起顶栏与底栏），滚动时自动收放；
 *   - 进度按「页码 + 页内比例」记进 Doc.progress，重新打开精确回到原页；
 *   - 只渲染视口附近的页面，远离的页面释放 canvas 内存。
 *
 * 架构约束：
 *   - 所有 IO（读取 IndexedDB 字节、pdf.js 渲染）都走 data/pdf.ts，视图不直接碰存储与 pdf.js；
 *   - 状态变更只 dispatch；进度落库由 main.ts 在关闭/滚动停顿时经 getActivePdfProgress 读取。
 */

import type { ReadProgress, State } from '../core/types';
import { SYSTEM_DARK, SYSTEM_LIGHT } from '../core/theme';
import {
  clampPdfZoom,
  fitPageScale,
  fitWidthScale,
  parsePdfPageBid,
  pdfProgress,
  readPdfProgress,
  stepPdfZoom,
  PDF_ZOOM_MAX,
  PDF_ZOOM_MIN,
} from '../core/pdf';
import { openPdfDocument, type PdfDocumentHandle, type PdfPageInfo, type PdfRender } from '../data/pdf';
import { extractPdfReflow } from '../data/pdftext';
import { loadPdfInk, savePdfInkPage } from '../data/pdfink';
import type { PdfReflowDocument, PdfReflowPage, PdfTextBlock } from '../core/pdf-text';
import {
  inkStrokePixelPathD,
  normalizeInkPoint,
  PDF_INK_COLORS,
  PDF_INK_COLOR_LABELS,
  PDF_INK_SIZES,
  PDF_INK_WIDTH_PX,
  simplifyInkStroke,
  type PdfInkColor,
  type PdfInkMode,
  type PdfInkPoint,
  type PdfInkSize,
  type PdfInkStroke,
} from '../core/pdf-ink';
import { el, icon, type PageView, type ViewDeps } from './app';
import type { MenuItem, MenuSpec } from './menu';

type PdfLayout = 'scroll' | 'single';
/** 原版页面（位图缩放平移） / 文本重排（提取文字按排版流式阅读）。 */
type PdfContentMode = 'page' | 'text';

const DOUBLE_TAP_MS = 280;
const TAP_SLOP = 8;
const SWIPE_THRESHOLD = 60;
/** 连续滚动时视口外多预渲染半屏，滑动时不露白。 */
const RENDER_BUFFER_RATIO = 0.5;
/** 文本重排模式的字号缩放上限（相对 100%）。 */
const TEXT_ZOOM_MAX = 2.5;
const SVG_NS = 'http://www.w3.org/2000/svg';
/** 正文默认字号 18px：文本重排里墨迹可按当前字号相对它等比缩放。 */
const PDF_INK_REF_FONT_PX = 18;

interface ActiveInkStroke {
  readonly pointerId: number;
  readonly mode: PdfInkMode;
  readonly page: number;
  readonly block: number;
  readonly anchor: HTMLElement;
  readonly rect: { readonly left: number; readonly top: number; readonly width: number; readonly height: number };
  readonly points: PdfInkPoint[];
  readonly color: PdfInkColor;
  readonly size: PdfInkSize;
}

/** 当前挂载的 PDF 阅读页进度读取器；main.ts 在保存进度时调用。 */
let activePdfProgress: { readonly docId: string; readonly get: () => ReadProgress | null } | null = null;

/** 读取当前活动 PDF 阅读页的进度；docId 不匹配或页面未挂载返回 null。 */
export function getActivePdfProgress(docId: string): ReadProgress | null {
  if (activePdfProgress === null || activePdfProgress.docId !== docId) return null;
  return activePdfProgress.get();
}

export function createPdfReaderPage(initial: State, deps: ViewDeps): PageView {
  // 涂鸦笔当前工具状态（颜色/粗细在本次会话内保留，不写设置页）
  let penActive = false;
  let inkColor: PdfInkColor = 'red';
  let inkSize: PdfInkSize = 'medium';

  // ── 顶栏 ──
  const title = el('h1', { class: 'appbar__title reader-title', 'data-testid': 'app-title', text: '墨读' });
  const backBtn = el('button', {
    class: 'icon-btn',
    type: 'button',
    'data-testid': 'back-to-shelf',
    'aria-label': '返回书架',
    title: '返回书架',
  }, icon('back'));
  backBtn.addEventListener('click', () => deps.dispatch({ type: 'doc/closed' }));

  const bookmarkBtn = el('button', {
    class: 'icon-btn reader-bookmark',
    type: 'button',
    'data-testid': 'bookmark-toggle',
    'aria-label': '收藏这篇文档',
    title: '收藏',
    'aria-pressed': 'false',
  }, icon('bookmark'));
  bookmarkBtn.addEventListener('click', () => {
    const docId = deps.getState().currentDocId;
    if (docId !== null) deps.toggleBookmark(docId);
  });

  const moreBtn = el('button', {
    class: 'icon-btn',
    type: 'button',
    'data-testid': 'reader-more',
    'aria-label': '更多',
    title: '更多',
  }, icon('more'));
  moreBtn.addEventListener('click', () => openMoreMenu());

  const header = el(
    'header',
    { class: 'appbar appbar--reader', 'data-scrolled': '0' },
    backBtn,
    title,
    el('div', { class: 'appbar__actions' }, bookmarkBtn, moreBtn),
  );

  // ── 阅读区 ──
  const pages = el('div', { class: 'pdf-pages', 'data-testid': 'pdf-pages' });
  const textRoot = el('div', { class: 'pdf-text', 'data-testid': 'pdf-text', hidden: '' });
  const status = el('p', { class: 'pdf-status', 'data-testid': 'pdf-status', text: '正在打开 PDF…' });
  const stage = el('div', { class: 'pdf-stage', 'data-testid': 'pdf-stage' }, pages, textRoot, status);
  const main = el('main', { class: 'main main--reader pdf-main' }, stage);

  // ── 阅读底栏 ──
  const pageText = el('span', { class: 'reader-dock__percent', 'data-testid': 'pdf-progress-text', text: '第 0 / 0 页' });
  const percentFill = el('i');
  const percentBar = el('span', { class: 'progress reader-dock__progress', 'data-testid': 'pdf-progress' }, percentFill);

  const modeBtn = el('button', {
    class: 'reader-dock__btn',
    type: 'button',
    'data-testid': 'pdf-mode',
    'aria-label': '阅读模式',
    title: '阅读模式',
  }, icon('book'));
  modeBtn.addEventListener('click', () => openModeMenu());

  const zoomOutBtn = el('button', {
    class: 'reader-dock__btn',
    type: 'button',
    'data-testid': 'pdf-zoom-out',
    'aria-label': '缩小',
    title: '缩小',
  }, icon('minus'));
  zoomOutBtn.addEventListener('click', () => adjustZoom(-1));

  const zoomLabel = el('button', {
    class: 'pdf-zoom',
    type: 'button',
    'data-testid': 'pdf-zoom-label',
    'aria-label': '恢复适应宽度',
    title: '恢复适应宽度',
    text: '100%',
  });
  zoomLabel.addEventListener('click', () => resetZoom());

  const zoomInBtn = el('button', {
    class: 'reader-dock__btn',
    type: 'button',
    'data-testid': 'pdf-zoom-in',
    'aria-label': '放大',
    title: '放大',
  }, icon('plus'));
  zoomInBtn.addEventListener('click', () => adjustZoom(1));

  const themeBtn = el('button', {
    class: 'reader-dock__btn',
    type: 'button',
    'data-testid': 'reader-theme-toggle',
    'aria-label': '切换明暗',
    title: '切换明暗',
  }, icon('sun'));
  themeBtn.addEventListener('click', () => toggleTheme());

  const penBtn = el('button', {
    class: 'reader-dock__btn',
    type: 'button',
    'data-testid': 'pdf-pen-toggle',
    'aria-label': '涂鸦批注',
    title: '涂鸦批注',
    'aria-pressed': 'false',
  }, icon('pen'));
  penBtn.addEventListener('click', () => setPenActive(!penActive));

  const dock = el(
    'nav',
    { class: 'reader-dock glass', 'data-testid': 'reader-bar', 'aria-label': 'PDF 工具' },
    el('div', { class: 'reader-dock__meta' }, pageText, percentBar),
    el('div', { class: 'reader-dock__actions' }, modeBtn, penBtn, zoomOutBtn, zoomLabel, zoomInBtn, themeBtn),
  );

  // 单页模式的上一页 / 下一页浮钮（仅单页模式显示）
  const prevBtn = el('button', {
    class: 'pdf-nav__btn pdf-nav--prev',
    type: 'button',
    'data-testid': 'pdf-prev',
    'aria-label': '上一页',
    title: '上一页',
    hidden: '',
  }, icon('chevron'));
  prevBtn.addEventListener('click', () => turnSinglePage(-1));

  const nextBtn = el('button', {
    class: 'pdf-nav__btn pdf-nav--next',
    type: 'button',
    'data-testid': 'pdf-next',
    'aria-label': '下一页',
    title: '下一页',
    hidden: '',
  }, icon('chevron'));
  nextBtn.addEventListener('click', () => turnSinglePage(1));

  // ── 涂鸦笔工具条 ──
  const inkColorsRow = el('div', { class: 'pdf-ink-bar__group', role: 'group', 'aria-label': '画笔颜色' });
  const inkColorButtons = new Map<PdfInkColor, HTMLButtonElement>();
  for (const color of PDF_INK_COLORS) {
    const btn = el('button', {
      class: 'pdf-ink-color',
      type: 'button',
      'data-testid': `pdf-pen-color-${color}`,
      'data-color': color,
      'aria-label': PDF_INK_COLOR_LABELS[color],
      'aria-pressed': color === inkColor ? 'true' : 'false',
    }, el('span', { class: 'pdf-ink-color__dot', 'data-color': color }));
    btn.addEventListener('click', () => {
      inkColor = color;
      syncInkUi();
    });
    inkColorButtons.set(color, btn);
    inkColorsRow.append(btn);
  }
  const inkSizeLabels: Record<PdfInkSize, string> = { thin: '细', medium: '中', thick: '粗' };
  const inkSizeButtons = new Map<PdfInkSize, HTMLButtonElement>();
  const inkSizesRow = el('div', { class: 'pdf-ink-bar__group', role: 'group', 'aria-label': '笔触粗细' });
  for (const size of PDF_INK_SIZES) {
    const btn = el('button', {
      class: 'pdf-ink-size',
      type: 'button',
      'data-testid': `pdf-pen-size-${size}`,
      'data-size': size,
      'aria-label': `笔触${inkSizeLabels[size]}`,
      'aria-pressed': size === inkSize ? 'true' : 'false',
    }, el('span', { class: 'pdf-ink-size__dot', 'data-size': size }));
    btn.addEventListener('click', () => {
      inkSize = size;
      syncInkUi();
    });
    inkSizeButtons.set(size, btn);
    inkSizesRow.append(btn);
  }
  const inkUndoBtn = el('button', {
    class: 'pdf-ink-action',
    type: 'button',
    'data-testid': 'pdf-pen-undo',
    'aria-label': '撤销上一笔',
    title: '撤销上一笔',
  }, icon('undo'));
  inkUndoBtn.addEventListener('click', () => undoInk());
  const inkClearBtn = el('button', {
    class: 'pdf-ink-action',
    type: 'button',
    'data-testid': 'pdf-pen-clear',
    'aria-label': '清空本页涂鸦',
    title: '清空本页涂鸦',
  }, icon('trash'));
  inkClearBtn.addEventListener('click', () => clearInkPage());
  const inkDoneBtn = el('button', {
    class: 'pdf-ink-action pdf-ink-action--done',
    type: 'button',
    'data-testid': 'pdf-pen-done',
    text: '完成',
  });
  inkDoneBtn.addEventListener('click', () => setPenActive(false));
  const inkBar = el(
    'div',
    { class: 'pdf-ink-bar', 'data-testid': 'pdf-ink-bar', hidden: '' },
    el(
      'div',
      { class: 'pdf-ink-bar__row' },
      el('span', { class: 'pdf-ink-bar__label', text: '颜色' }),
      inkColorsRow,
      el('span', { class: 'pdf-ink-bar__spacer', 'aria-hidden': 'true' }),
      inkSizesRow,
    ),
    el(
      'div',
      { class: 'pdf-ink-bar__row' },
      el('span', { class: 'pdf-ink-bar__label', text: '批注' }),
      inkUndoBtn,
      inkClearBtn,
      el('span', { class: 'pdf-ink-bar__spacer', 'aria-hidden': 'true' }),
      inkDoneBtn,
    ),
  );

  // ── 扫描版 OCR 进度条 ──
  const ocrStatusText = el('span', { class: 'pdf-ocr__text', 'data-testid': 'pdf-ocr-status', text: '' });
  const ocrFill = el('i');
  const ocrProgress = el('span', { class: 'progress pdf-ocr__progress' }, ocrFill);
  const ocrReadBtn = el('button', {
    class: 'ui-btn ui-press pdf-ocr__btn',
    type: 'button',
    'data-testid': 'pdf-ocr-read',
    text: '转为文字',
    hidden: '',
  });
  ocrReadBtn.addEventListener('click', () => handleOcrPrimary());
  const ocrStopBtn = el('button', {
    class: 'ui-btn ui-btn--ghost ui-press pdf-ocr__btn',
    type: 'button',
    'data-testid': 'pdf-ocr-stop',
    text: '停止',
  });
  ocrStopBtn.addEventListener('click', () => {
    ocrStopRequested = true;
    ocrStatusText.textContent = '正在停止文字识别…';
  });
  const ocrResumeBtn = el('button', {
    class: 'ui-btn ui-press pdf-ocr__btn',
    type: 'button',
    'data-testid': 'pdf-ocr-resume',
    text: '继续识别',
    hidden: '',
  });
  ocrResumeBtn.addEventListener('click', () => resumeOcr());
  const ocrCloseBtn = el('button', {
    class: 'icon-btn pdf-ocr__close',
    type: 'button',
    'data-testid': 'pdf-ocr-close',
    'aria-label': '收起识别提示',
    title: '收起',
  }, icon('close'));
  ocrCloseBtn.addEventListener('click', () => {
    if (ocrActive) ocrStopRequested = true;
    ocrDismissed = true;
    refreshOcrBar();
  });
  const ocrBar = el(
    'div',
    { class: 'pdf-ocr', 'data-testid': 'pdf-ocr-bar', hidden: '' },
    ocrStatusText,
    ocrProgress,
    ocrReadBtn,
    ocrStopBtn,
    ocrResumeBtn,
    ocrCloseBtn,
  );

  const pageRoot = el(
    'div',
    {
      class: 'shell reader-page pdf-reader',
      'data-testid': 'shell',
      'data-bars': 'shown',
      'data-immersive': '0',
      'data-layout': 'scroll',
      'data-content': 'page',
      'data-pen': '0',
    },
    header,
    main,
    dock,
    inkBar,
    ocrBar,
    prevBtn,
    nextBtn,
  );

  // ── 引擎与布局状态 ──
  let loadedDocId: string | null = null;
  let handle: PdfDocumentHandle | null = null;
  let destroyed = false;
  let loadToken = 0;
  let pageCount = 0;
  let baseSize: PdfPageInfo = { width: 595, height: 842 };
  const pageSizes = new Map<number, PdfPageInfo>();
  let layout: PdfLayout = 'scroll';
  /** 手动缩放倍率，1 = 适应宽度。 */
  let zoom = 1;
  let fitPage = false;
  let currentSingle = 1;
  let tx = 0;
  let ty = 0;
  let lastScale = 1;

  let slots: HTMLElement[] = [];
  let canvases: HTMLCanvasElement[] = [];
  let renderedScales: number[] = [];
  let pendingScales: number[] = [];
  let renderTasks: Array<PdfRender | null> = [];
  let renderGens: number[] = [];
  /** 每个 slot 相对 `.pdf-pages` 顶部的偏移（layoutNow 时缓存，滚动时只读缓存）。 */
  let offsets: number[] = [];
  let heights: number[] = [];
  let pagesTopDoc = 0;

  // ── 文本重排模式状态 ──
  let contentMode: PdfContentMode = 'page';
  let reflow: PdfReflowDocument | null = null;
  let reflowToken = 0;
  /** 用户是否已手动选择过版式（手动选择后，异步提取完成不再自动切换）。 */
  let userChoseMode = false;
  let textBody: HTMLElement | null = null;
  let textSections: HTMLElement[] = [];
  const textFallbackCanvases = new Map<number, HTMLCanvasElement>();
  const textFallbackRendered = new Map<number, number>();
  const textFallbackPending = new Map<number, number>();
  const textFallbackTasks = new Map<number, PdfRender>();

  let scrollRaf = 0;
  let resizeRaf = 0;
  let tapTimer: number | null = null;
  let lastBarY = 0;
  /** 程序化滚动（缩放锚点、翻页回顶）后的目标位置；对应的 scroll 事件不应触发底栏自动收起。 */
  let programmaticScrollTarget: number | null = null;

  // ── 扫描版 PDF OCR 状态 ──
  let ocrRunId = 0;
  let ocrActive = false;
  let ocrStopRequested = false;
  let ocrDismissed = false;
  let ocrAutoSwitched = false;
  let ocrComplete = false;
  let ocrOffered = false;
  let ocrMode: 'hidden' | 'offer' | 'running' | 'paused' = 'hidden';
  let ocrDone = 0;
  let ocrTotal = 0;
  let activeExtraction: { docId: string; engine: PdfDocumentHandle; token: number; extractToken: number } | null = null;

  // ── 涂鸦批注状态 ──
  let pageInkLayers: Array<SVGSVGElement | null> = [];
  const docInk = new Map<number, PdfInkStroke[]>();
  let inkLoadToken = 0;
  let previewCanvas: HTMLCanvasElement | null = null;
  let activeStroke: ActiveInkStroke | null = null;

  // ── 可用区域与缩放换算 ──
  function availableBox(): { readonly width: number; readonly height: number } {
    const style = getComputedStyle(stage);
    const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
    const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
    const width = Math.max(120, stage.clientWidth - padX);
    const height = layout === 'single'
      ? Math.max(140, stage.clientHeight - padY)
      : Math.max(160, window.innerHeight - 176);
    return { width, height };
  }

  function currentScale(): number {
    const box = availableBox();
    if (fitPage) return fitPageScale(baseSize.width, baseSize.height, box.width, box.height);
    return fitWidthScale(baseSize.width, box.width) * zoom;
  }

  function pageSizeOf(page: number): PdfPageInfo {
    return pageSizes.get(page) ?? baseSize;
  }

  function isZoomed(): boolean {
    return fitPage ? false : zoom > 1.02;
  }

  // ── DOM 槽位 ──
  function buildSlots(count: number): void {
    pages.replaceChildren();
    slots = [];
    canvases = [];
    renderedScales = [];
    pendingScales = [];
    renderTasks = [];
    renderGens = [];
    offsets = [];
    heights = [];
    pageInkLayers = [];
    for (let i = 0; i < count; i += 1) {
      const canvas = el('canvas', { class: 'pdf-canvas' });
      const slot = el('div', {
        class: 'pdf-slot',
        'data-page': String(i + 1),
        'data-testid': `pdf-page-${i + 1}`,
      }, canvas);
      slots.push(slot);
      canvases.push(canvas);
      renderedScales.push(0);
      pendingScales.push(0);
      renderTasks.push(null);
      renderGens.push(0);
      pages.append(slot);
    }
  }

  // ── 平移与变换 ──
  function clampPan(): void {
    const box = availableBox();
    if (layout === 'single') {
      const info = pageSizeOf(currentSingle);
      const w = info.width * lastScale;
      const h = info.height * lastScale;
      const maxX = Math.max(0, (w - box.width) / 2 + 16);
      const maxY = Math.max(0, (h - box.height) / 2 + 16);
      tx = Math.max(-maxX, Math.min(maxX, tx));
      ty = Math.max(-maxY, Math.min(maxY, ty));
    } else {
      let maxW = 0;
      for (let i = 0; i < slots.length; i += 1) {
        const info = pageSizeOf(i + 1);
        maxW = Math.max(maxW, info.width * lastScale);
      }
      const maxX = Math.max(0, (maxW - box.width) / 2 + 12);
      tx = Math.max(-maxX, Math.min(maxX, tx));
      ty = 0;
    }
    if (Math.abs(tx) < 0.5) tx = 0;
    if (Math.abs(ty) < 0.5) ty = 0;
  }

  function applyTransform(): void {
    pages.style.transform = tx !== 0 || ty !== 0 ? `translate3d(${tx}px, ${ty}px, 0)` : '';
  }

  // ── 滚动容器适配（与 reader.ts 的 scrollContainer 同一思路）──
  //
  // 打开转场（约 300–420ms）期间页面被放进 fixed 全屏滚动层
  // `.page-mask__reader`，此时 window 滚动被夹在 0，转场收尾才会把该层的
  // scrollTop 交还给 window。PDF 加载是异步的，恢复进度可能正好落在转场期间，
  // 所以读写滚动位置都必须感知这层遮罩容器，否则定位会被收尾清回第 1 页。
  function maskScroller(): HTMLElement | null {
    return pageRoot.closest<HTMLElement>('[data-testid="page-mask-reader"]');
  }

  function scrollTopNow(): number {
    const mask = maskScroller();
    return mask !== null ? mask.scrollTop : window.scrollY;
  }

  function scrollToY(y: number): void {
    const target = Math.max(0, y);
    const mask = maskScroller();
    if (mask !== null) mask.scrollTop = target;
    else window.scrollTo(0, target);
    programmaticScrollTarget = scrollTopNow();
  }

  /**
   * 容器顶部在滚动内容坐标系里的位置（原版页面槽位与文本重排容器共用）。
   * 遮罩层带 FLIP 缩放时 getBoundingClientRect 是视觉坐标，需要按视觉比例换算回布局坐标。
   */
  function measureTopOf(container: HTMLElement): number {
    const mask = maskScroller();
    if (mask === null) return container.getBoundingClientRect().top + window.scrollY;
    const layerRect = mask.getBoundingClientRect();
    const pageRect = pageRoot.getBoundingClientRect();
    const scale = pageRoot.offsetWidth > 0 && pageRect.width > 0 ? pageRect.width / pageRoot.offsetWidth : 1;
    const safeScale = scale > 0 ? scale : 1;
    return mask.scrollTop + (container.getBoundingClientRect().top - layerRect.top) / safeScale;
  }

  function measureOffsets(): void {
    offsets = [];
    heights = [];
    if (contentMode === 'text') {
      for (let i = 0; i < textSections.length; i += 1) {
        const section = textSections[i];
        if (section === undefined) continue;
        offsets.push(section.offsetTop);
        heights.push(section.offsetHeight);
      }
      pagesTopDoc = measureTopOf(textRoot);
      return;
    }
    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i];
      if (slot === undefined) continue;
      offsets.push(slot.offsetTop);
      heights.push(slot.offsetHeight);
    }
    pagesTopDoc = measureTopOf(pages);
  }

  // ── 进度 ──
  /** 按顶栏下沿基准线，从缓存的页面偏移数组求当前页码与页内比例。 */
  function progressAtBaseline(): ReadProgress | null {
    if (pageCount <= 0) return null;
    if (offsets.length !== pageCount) return pdfProgress(1, 0, pageCount);
    // 基准线：顶栏下沿所在的文档位置（与 Markdown 阅读页的持久化基准一致）
    const anchorRel = scrollTopNow() + header.offsetHeight - pagesTopDoc;
    if (layout === 'single') {
      const idx = Math.max(0, Math.min(pageCount - 1, currentSingle - 1));
      const top = offsets[idx] ?? 0;
      const height = Math.max(1, heights[idx] ?? 1);
      const ratio = contentMode === 'text' ? Math.max(0, Math.min(1, (anchorRel - top) / height)) : 0;
      return pdfProgress(idx + 1, ratio, pageCount);
    }
    const first = offsets[0] ?? 0;
    if (anchorRel <= first) return pdfProgress(1, 0, pageCount);
    let lo = 0;
    let hi = pageCount - 1;
    let idx = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if ((offsets[mid] ?? 0) <= anchorRel) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const top = offsets[idx] ?? 0;
    const height = Math.max(1, heights[idx] ?? 1);
    const ratio = Math.max(0, Math.min(1, (anchorRel - top) / height));
    return pdfProgress(idx + 1, ratio, pageCount);
  }

  function progressNow(): ReadProgress | null {
    if (pageCount <= 0) return null;
    // 原版页面的单页模式锁在一屏内，没有页内滚动
    if (contentMode === 'page' && layout === 'single') return pdfProgress(currentSingle, 0, pageCount);
    return progressAtBaseline();
  }

  function scrollToAnchor(anchor: ReadProgress | null): void {
    if (pageCount === 0) return;
    const { page, ratio } = readPdfProgress(anchor, pageCount);
    if (layout === 'single') {
      currentSingle = page;
      // 文本重排的单页仍可纵向滚动，按页内比例定位；原版页面单页锁屏无需滚动
      if (contentMode !== 'text') return;
    }
    const idx = page - 1;
    const top = offsets[idx] ?? 0;
    const height = Math.max(1, heights[idx] ?? 1);
    const target = pagesTopDoc + top + ratio * height - header.offsetHeight;
    scrollToY(target);
  }

  let lastPaintedText = '';
  function paintProgress(): void {
    if (pageCount <= 0) return;
    const progress = progressNow();
    if (progress === null) return;
    const page = parsePdfPageBid(progress.bid) ?? 1;
    const text = `第 ${page} / ${pageCount} 页 · 已读 ${progress.percent}%`;
    if (text !== lastPaintedText) {
      lastPaintedText = text;
      pageText.textContent = text;
    }
    percentFill.style.width = `${progress.percent}%`;
    syncInkUi();
  }

  // ── 渲染 ──
  function cancelRender(index: number): void {
    renderGens[index] = (renderGens[index] ?? 0) + 1;
    pendingScales[index] = 0;
    const task = renderTasks[index];
    renderTasks[index] = null;
    task?.cancel();
  }

  function releaseOthers(keep: ReadonlySet<number>): void {
    for (let i = 0; i < slots.length; i += 1) {
      const page = i + 1;
      if (keep.has(page)) continue;
      if (renderedScales[i] === 0 && pendingScales[i] === 0) continue;
      cancelRender(i);
      renderedScales[i] = 0;
      const canvas = canvases[i];
      if (canvas !== undefined) {
        canvas.width = 0;
        canvas.height = 0;
        canvas.style.width = '';
        canvas.style.height = '';
      }
      slots[i]?.removeAttribute('data-rendered');
    }
  }

  function renderPageIfNeeded(page: number, scale: number): void {
    const i = page - 1;
    if (i < 0 || i >= slots.length) return;
    if (renderedScales[i] === scale || pendingScales[i] === scale) return;
    const slot = slots[i];
    if (slot === undefined) return;
    cancelRender(i);
    const gen = renderGens[i] ?? 0;
    pendingScales[i] = scale;

    void (async () => {
      // 离屏画布先渲染，完成后整体替换旧画布：缩放/翻页过程中始终有当前页可看，
      // 避免直接清空可见画布导致的闪黑或半截白页。
      const target = document.createElement('canvas');
      target.className = 'pdf-canvas';
      try {
        const engine = handle;
        if (engine === null || destroyed) return;
        const info = await engine.pageSize(page);
        if (destroyed || (renderGens[i] ?? 0) !== gen || handle !== engine) return;
        if (!pageSizes.has(page)) {
          pageSizes.set(page, info);
          // 个别页面尺寸与首页不同：更新槽位尺寸后再渲染（保持同一缩放比例）
          if (Math.abs(info.width - baseSize.width) > 0.5 || Math.abs(info.height - baseSize.height) > 0.5) {
            slot.style.width = `${Math.max(1, Math.floor(info.width * scale))}px`;
            slot.style.height = `${Math.max(1, Math.floor(info.height * scale))}px`;
          }
        }
        const task = engine.renderPage(page, target, scale);
        renderTasks[i] = task;
        await task.promise;
        if (destroyed || (renderGens[i] ?? 0) !== gen) {
          target.width = 0;
          target.height = 0;
          return;
        }
        pendingScales[i] = 0;
        renderTasks[i] = null;
        renderedScales[i] = scale;
        const previous = canvases[i];
        if (previous !== undefined && previous !== target) {
          previous.width = 0;
          previous.height = 0;
          previous.remove();
        }
        canvases[i] = target;
        // 只替换纸张画布，保留同槽位里的涂鸦墨迹层（并保持在最上层）
        if (target.parentElement !== slot) slot.prepend(target);
        const inkLayer = pageInkLayers[i];
        if (inkLayer !== undefined && inkLayer !== null) slot.append(inkLayer);
        slot.setAttribute('data-rendered', '1');
        measureOffsets();
      } catch {
        target.width = 0;
        target.height = 0;
        // 渲染被取消或单页失败：保留旧画布 / 占位背景，不打断整篇阅读
        if ((renderGens[i] ?? 0) === gen) {
          pendingScales[i] = 0;
          renderTasks[i] = null;
        }
      }
    })();
  }

  function releaseAllPageRenders(): void {
    for (let i = 0; i < slots.length; i += 1) {
      cancelRender(i);
      renderedScales[i] = 0;
      const canvas = canvases[i];
      if (canvas !== undefined) {
        canvas.width = 0;
        canvas.height = 0;
        canvas.style.width = '';
        canvas.style.height = '';
      }
      slots[i]?.removeAttribute('data-rendered');
    }
  }

  // ── 文本重排 DOM 与回退页渲染 ──
  function appendTextBlocks(section: HTMLElement, blocks: readonly PdfTextBlock[]): void {
    for (const block of blocks) {
      let node: HTMLElement;
      if (block.kind === 'heading') {
        const level = block.level ?? 3;
        if (level === 1) {
          node = el('h2', { class: 'pdf-text__heading', 'data-level': '1', 'data-text-block': '1', text: block.text });
        } else if (level === 2) {
          node = el('h3', { class: 'pdf-text__heading', 'data-level': '2', 'data-text-block': '1', text: block.text });
        } else {
          node = el('h4', { class: 'pdf-text__heading', 'data-level': '3', 'data-text-block': '1', text: block.text });
        }
      } else if (block.kind === 'list') {
        node = el('p', { class: 'pdf-text__list', 'data-text-block': '1', text: block.text });
      } else if (block.kind === 'row') {
        node = el('p', { class: 'pdf-text__row', 'data-text-block': '1', text: block.text });
      } else {
        node = el('p', { class: 'pdf-text__para', 'data-text-block': '1', text: block.text });
      }
      section.append(node);
    }
  }

  /** 用单页重排结果填充（或原地替换）文本页 section；OCR 增量到达时复用同一 section。 */
  function fillTextSection(section: HTMLElement, page: PdfReflowPage): void {
    const pageNo = page.page;
    if (textFallbackCanvases.has(pageNo)) {
      releaseTextFallback(pageNo);
      textFallbackCanvases.delete(pageNo);
      textFallbackPending.delete(pageNo);
      textFallbackTasks.delete(pageNo);
    }
    section.removeAttribute('data-rendered');
    section.setAttribute('data-kind', page.kind);
    if (page.kind === 'text') {
      section.replaceChildren();
      appendTextBlocks(section, page.blocks);
      return;
    }
    if (page.kind === 'pending') {
      section.replaceChildren(
        el(
          'div',
          { class: 'pdf-text__pending', 'data-testid': `pdf-text-pending-${pageNo}` },
          el('span', { class: 'pdf-text__pending-dot', 'aria-hidden': 'true' }),
          el('span', { class: 'pdf-text__pending-label', text: `第 ${pageNo} 页 · 正在识别文字…` }),
        ),
      );
      return;
    }
    const canvas = el('canvas', { class: 'pdf-canvas' });
    const reason = page.reason === 'garbled'
      ? '文字层编码异常，已按原版显示'
      : page.reason === 'diagram'
        ? '复杂图示，已按原版显示'
        : page.reason === 'empty'
          ? '无文字层，已按原版显示'
          : '扫描页，已按原版显示';
    section.replaceChildren(
      el(
        'figure',
        { class: 'pdf-text__fallback', 'data-testid': `pdf-text-fallback-${pageNo}` },
        canvas,
        el('figcaption', { class: 'pdf-text__fallback-cap', text: `第 ${pageNo} 页 · ${reason}` }),
      ),
    );
    textFallbackCanvases.set(pageNo, canvas);
  }

  function buildTextDom(doc: PdfReflowDocument): void {
    cancelAllTextFallbacks();
    for (const page of [...textFallbackRendered.keys()]) releaseTextFallback(page);
    textFallbackCanvases.clear();
    textFallbackRendered.clear();
    textFallbackPending.clear();
    textSections = [];
    const body = el('article', { class: 'pdf-text__body' });
    for (const page of doc.pages) {
      const section = el('section', {
        class: 'pdf-text__page',
        'data-page': String(page.page),
        'data-testid': `pdf-text-page-${page.page}`,
      });
      fillTextSection(section, page);
      textSections.push(section);
      body.append(section);
    }
    textBody = body;
    textRoot.replaceChildren(body);
    repaintAllTextInk();
  }

  /** OCR 单页结果到达时原地更新对应 section，不重建整篇文本 DOM。 */
  function updateTextDomPage(pageResult: PdfReflowPage): void {
    if (textBody === null) return;
    const pageNo = pageResult.page;
    const section = textSections[pageNo - 1];
    if (section === undefined) return;
    const anchor = contentMode === 'text' ? progressNow() : null;
    const anchorPage = anchor !== null ? (parsePdfPageBid(anchor.bid) ?? pageNo) : pageNo;
    fillTextSection(section, pageResult);
    repaintInkPage(pageNo);
    if (contentMode !== 'text') return;
    if (layout === 'single') {
      layoutNow(false);
      if (anchor !== null) scrollToAnchor(anchor);
      renderVisible();
      paintProgress();
      return;
    }
    ensureFallbackPlaceholders();
    measureOffsets();
    if (pageNo <= anchorPage) {
      if (anchor !== null) scrollToAnchor(anchor);
      renderVisible();
      paintProgress();
    } else {
      paintProgress();
    }
  }

  /** OCR 全部完成后用整篇结果替换（页眉页脚清理后的最终版），保持当前阅读位置。 */
  function rebuildTextDom(doc: PdfReflowDocument): void {
    const anchor = contentMode === 'text' ? progressNow() : null;
    buildTextDom(doc);
    if (contentMode === 'text') {
      layoutNow(false);
      if (anchor !== null) scrollToAnchor(anchor);
      renderVisible();
      paintProgress();
    }
  }

  function textContentWidth(): number {
    if (textBody === null) return 0;
    const style = getComputedStyle(textBody);
    const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
    return Math.max(120, textBody.clientWidth - padX);
  }

  /** 回退页画布未渲染前先占住与纸张同比例的高度，避免进度测量/滚动跳动。 */
  function ensureFallbackPlaceholders(): void {
    const width = textContentWidth();
    if (width <= 0) return;
    for (const [page, canvas] of textFallbackCanvases) {
      const info = pageSizeOf(page);
      const height = info.width > 0 ? Math.round(width * (info.height / info.width)) : Math.round(width * 1.3);
      const widthPx = `${width}px`;
      const heightPx = `${height}px`;
      if (canvas.style.width !== widthPx) canvas.style.width = widthPx;
      if (canvas.style.height !== heightPx) canvas.style.height = heightPx;
    }
  }

  function cancelTextFallback(page: number): void {
    const task = textFallbackTasks.get(page);
    textFallbackTasks.delete(page);
    textFallbackPending.delete(page);
    task?.cancel();
  }

  function cancelAllTextFallbacks(): void {
    for (const page of [...textFallbackTasks.keys()]) cancelTextFallback(page);
    for (const page of [...textFallbackPending.keys()]) cancelTextFallback(page);
  }

  function releaseTextFallback(page: number): void {
    cancelTextFallback(page);
    if (!textFallbackRendered.has(page)) return;
    textFallbackRendered.delete(page);
    const canvas = textFallbackCanvases.get(page);
    if (canvas !== undefined) {
      // 保留 CSS 尺寸，避免释放像素缓冲后页面高度塌陷导致滚动位置跳动
      canvas.width = 1;
      canvas.height = 1;
    }
    textSections[page - 1]?.removeAttribute('data-rendered');
  }

  function releaseStaleTextFallbacks(): void {
    const width = textContentWidth();
    if (width <= 0) return;
    for (const [page, renderedWidth] of [...textFallbackRendered.entries()]) {
      if (Math.abs(renderedWidth - width) > 2) releaseTextFallback(page);
    }
  }

  function renderTextFallbackIfNeeded(page: number): void {
    const canvas = textFallbackCanvases.get(page);
    if (canvas === undefined || handle === null) return;
    const width = textContentWidth();
    if (width <= 0) return;
    if (textFallbackRendered.get(page) === width || textFallbackPending.get(page) === width) return;
    cancelTextFallback(page);
    textFallbackPending.set(page, width);
    void (async () => {
      try {
        const engine = handle;
        if (engine === null || destroyed) return;
        const info = await engine.pageSize(page);
        if (destroyed || handle !== engine || textFallbackPending.get(page) !== width) return;
        const scale = fitWidthScale(info.width, textContentWidth());
        const task = engine.renderPage(page, canvas, scale);
        textFallbackTasks.set(page, task);
        await task.promise;
        if (destroyed || handle !== engine) return;
        textFallbackTasks.delete(page);
        textFallbackPending.delete(page);
        textFallbackRendered.set(page, width);
        textSections[page - 1]?.setAttribute('data-rendered', '1');
        measureOffsets();
        paintProgress();
      } catch {
        if (textFallbackPending.get(page) === width) {
          textFallbackPending.delete(page);
          textFallbackTasks.delete(page);
        }
      }
    })();
  }

  function renderVisibleText(): void {
    releaseStaleTextFallbacks();
    if (layout === 'single') {
      for (const page of [...textFallbackRendered.keys()]) {
        if (page !== currentSingle) releaseTextFallback(page);
      }
      renderTextFallbackIfNeeded(currentSingle);
      return;
    }
    const viewTop = scrollTopNow() - pagesTopDoc;
    const viewBottom = viewTop + window.innerHeight;
    const buffer = window.innerHeight * RENDER_BUFFER_RATIO;
    const visible = new Set<number>();
    for (let i = 0; i < textSections.length; i += 1) {
      const top = offsets[i] ?? 0;
      const bottom = top + Math.max(1, heights[i] ?? 1);
      if (bottom < viewTop - buffer) continue;
      if (top > viewBottom + buffer) break;
      visible.add(i + 1);
    }
    for (const page of visible) renderTextFallbackIfNeeded(page);
    for (const page of [...textFallbackRendered.keys()]) {
      if (!visible.has(page)) releaseTextFallback(page);
    }
  }

  function renderVisible(): void {
    if (handle === null || pageCount === 0) return;
    if (contentMode === 'text') {
      renderVisibleText();
      return;
    }
    if (slots.length === 0) return;
    const scale = lastScale;
    if (layout === 'single') {
      const keep = new Set<number>([currentSingle]);
      // 预取相邻两页，翻页时更跟手
      if (currentSingle > 1) renderPageIfNeeded(currentSingle - 1, scale);
      if (currentSingle < pageCount) renderPageIfNeeded(currentSingle + 1, scale);
      keep.add(currentSingle - 1);
      keep.add(currentSingle + 1);
      releaseOthers(keep);
      renderPageIfNeeded(currentSingle, scale);
      return;
    }
    const viewTop = scrollTopNow() - pagesTopDoc;
    const viewBottom = viewTop + window.innerHeight;
    const buffer = window.innerHeight * RENDER_BUFFER_RATIO;
    const visible = new Set<number>();
    for (let i = 0; i < slots.length; i += 1) {
      const top = offsets[i] ?? 0;
      const bottom = top + Math.max(1, heights[i] ?? 1);
      if (bottom < viewTop - buffer) continue;
      if (top > viewBottom + buffer) break;
      visible.add(i + 1);
      if (visible.size >= 6) break;
    }
    if (visible.size === 0 && pageCount > 0) visible.add(1);
    for (const page of visible) renderPageIfNeeded(page, scale);
    releaseOthers(visible);
  }

  // ── 涂鸦批注渲染与持久化 ──
  function inkModeCurrent(): PdfInkMode {
    return contentMode === 'text' ? 'text' : 'page';
  }

  function inkTargetPage(): number {
    if (pageCount <= 0) return 1;
    const progress = progressNow();
    const page = parsePdfPageBid(progress?.bid ?? '') ?? currentSingle ?? 1;
    return Math.max(1, Math.min(pageCount, page));
  }

  function hasInkForPage(page: number): boolean {
    const mode = inkModeCurrent();
    return (docInk.get(page) ?? []).some((stroke) => stroke.mode === mode);
  }

  /**
   * 墨迹等比缩放系数：原版页面跟随页面相对适应宽度的比例，文本重排跟随当前字号。
   * 墨迹的 SVG 路径按锚定框当前 CSS 像素坐标重绘，描边宽度乘上这个系数，
   * 这样缩小页面/字号时笔迹和内容一起变细，不会出现「页面缩了笔还那么粗」。
   */
  function inkStrokeScale(mode: PdfInkMode): number {
    if (mode === 'text') {
      const fontSize = parseFloat(getComputedStyle(textRoot).fontSize);
      return Number.isFinite(fontSize) && fontSize > 0 ? fontSize / PDF_INK_REF_FONT_PX : zoom;
    }
    const fit = fitWidthScale(baseSize.width, availableBox().width);
    return fit > 0 ? lastScale / fit : 1;
  }

  function syncInkUi(): void {
    for (const [color, btn] of inkColorButtons) btn.setAttribute('aria-pressed', color === inkColor ? 'true' : 'false');
    for (const [size, btn] of inkSizeButtons) btn.setAttribute('aria-pressed', size === inkSize ? 'true' : 'false');
    const has = hasInkForPage(inkTargetPage());
    inkUndoBtn.disabled = !has;
    inkClearBtn.disabled = !has;
  }

  function createInkLayer(layer: 'page' | 'text', testId: string): SVGSVGElement {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'pdf-ink-layer');
    svg.setAttribute('data-ink-layer', layer);
    svg.setAttribute('data-testid', testId);
    svg.setAttribute('aria-hidden', 'true');
    return svg;
  }

  function appendInkPaths(
    layer: SVGSVGElement,
    strokes: readonly PdfInkStroke[],
    width: number,
    height: number,
    strokeScale: number,
  ): void {
    for (const stroke of strokes) {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('class', 'pdf-ink-path');
      path.setAttribute('d', inkStrokePixelPathD(stroke.points, width, height));
      path.setAttribute('data-ink-color', stroke.color);
      path.setAttribute('data-ink-size', stroke.size);
      path.setAttribute('data-ink-id', stroke.id);
      path.style.strokeWidth = `${PDF_INK_WIDTH_PX[stroke.size] * strokeScale}px`;
      layer.append(path);
    }
  }

  function paintPageInk(page: number): void {
    const index = page - 1;
    const slot = slots[index];
    if (slot === undefined) return;
    const strokes = (docInk.get(page) ?? []).filter((stroke) => stroke.mode === 'page');
    let layer = pageInkLayers[index] ?? null;
    if (strokes.length > 0 && layer === null) {
      layer = createInkLayer('page', `pdf-ink-page-${page}`);
      slot.append(layer);
      pageInkLayers[index] = layer;
    }
    if (layer === null) return;
    if (layer.parentElement !== slot) slot.append(layer);
    layer.replaceChildren();
    if (strokes.length === 0) return;
    const width = slot.clientWidth;
    const height = slot.clientHeight;
    if (!(width > 0) || !(height > 0)) return;
    appendInkPaths(layer, strokes, width, height, inkStrokeScale('page'));
  }

  function paintTextInk(page: number): void {
    const section = textSections[page - 1];
    if (section === undefined) return;
    for (const old of Array.from(section.querySelectorAll<SVGSVGElement>('[data-ink-layer="text"]'))) old.remove();
    const strokes = (docInk.get(page) ?? []).filter((stroke) => stroke.mode === 'text');
    if (strokes.length === 0) return;
    const blocks: HTMLElement[] = [];
    if (section.getAttribute('data-kind') === 'text') {
      for (const child of Array.from(section.children)) {
        if (child instanceof HTMLElement && child.hasAttribute('data-text-block')) blocks.push(child);
      }
    }
    const grouped = new Map<number, PdfInkStroke[]>();
    for (const stroke of strokes) {
      const target = stroke.block >= 0 && stroke.block < blocks.length ? stroke.block : -1;
      const list = grouped.get(target) ?? [];
      list.push(stroke);
      grouped.set(target, list);
    }
    const strokeScale = inkStrokeScale('text');
    for (const [target, list] of grouped) {
      const anchor = target >= 0 ? blocks[target] : section;
      if (anchor === undefined) continue;
      const width = anchor.clientWidth;
      const height = anchor.clientHeight;
      if (!(width > 0) || !(height > 0)) continue;
      const layer = createInkLayer('text', `pdf-ink-text-${page}-${target}`);
      appendInkPaths(layer, list, width, height, strokeScale);
      anchor.append(layer);
    }
  }

  function repaintInkPage(page: number): void {
    if (contentMode === 'text') paintTextInk(page);
    else paintPageInk(page);
  }

  function repaintAllPageInk(): void {
    for (let page = 1; page <= slots.length; page += 1) paintPageInk(page);
  }

  function repaintAllTextInk(): void {
    for (let page = 1; page <= textSections.length; page += 1) paintTextInk(page);
  }

  function repaintAllInk(): void {
    repaintAllPageInk();
    repaintAllTextInk();
  }

  function loadInkForDoc(docId: string): void {
    const token = (inkLoadToken += 1);
    docInk.clear();
    void loadPdfInk(docId)
      .then((map) => {
        if (destroyed || token !== inkLoadToken || loadedDocId !== docId) return;
        docInk.clear();
        for (const [page, strokes] of map) docInk.set(page, strokes);
        repaintAllInk();
        syncInkUi();
      })
      .catch(() => {
        if (destroyed || token !== inkLoadToken || loadedDocId !== docId) return;
        syncInkUi();
      });
  }

  function undoInk(): void {
    const docId = loadedDocId;
    if (docId === null) return;
    const page = inkTargetPage();
    const mode = inkModeCurrent();
    const strokes = docInk.get(page) ?? [];
    let removeIndex = -1;
    for (let i = strokes.length - 1; i >= 0; i -= 1) {
      if (strokes[i]?.mode === mode) {
        removeIndex = i;
        break;
      }
    }
    if (removeIndex < 0) return;
    const next = strokes.filter((_, index) => index !== removeIndex);
    if (next.length > 0) docInk.set(page, next);
    else docInk.delete(page);
    void savePdfInkPage(docId, page, next).catch(() => deps.toast('批注保存失败，请重试'));
    repaintInkPage(page);
    syncInkUi();
    deps.toast('已撤销上一笔');
  }

  function clearInkPage(): void {
    const docId = loadedDocId;
    if (docId === null) return;
    const page = inkTargetPage();
    const mode = inkModeCurrent();
    const strokes = docInk.get(page) ?? [];
    const next = strokes.filter((stroke) => stroke.mode !== mode);
    if (next.length === strokes.length) return;
    if (next.length > 0) docInk.set(page, next);
    else docInk.delete(page);
    void savePdfInkPage(docId, page, next).catch(() => deps.toast('批注保存失败，请重试'));
    repaintInkPage(page);
    syncInkUi();
    deps.toast('已清空本页涂鸦');
  }

  function ensureInkPreviewCanvas(): HTMLCanvasElement {
    if (previewCanvas !== null) return previewCanvas;
    const canvas = document.createElement('canvas');
    canvas.className = 'pdf-ink-preview';
    canvas.setAttribute('data-testid', 'pdf-ink-preview');
    canvas.setAttribute('aria-hidden', 'true');
    canvas.hidden = true;
    pageRoot.append(canvas);
    previewCanvas = canvas;
    return canvas;
  }

  function clearInkPreview(): void {
    const canvas = previewCanvas;
    if (canvas === null) return;
    canvas.hidden = true;
    const ctx = canvas.getContext('2d');
    if (ctx !== null) ctx.clearRect(0, 0, canvas.width, canvas.height);
  }

  function redrawInkPreview(): void {
    const stroke = activeStroke;
    if (stroke === null) return;
    const canvas = ensureInkPreviewCanvas();
    const dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 3);
    const width = Math.max(1, Math.round(window.innerWidth * dpr));
    const height = Math.max(1, Math.round(window.innerHeight * dpr));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    canvas.hidden = false;
    const ctx = canvas.getContext('2d');
    if (ctx === null) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    const color = getComputedStyle(pageRoot).getPropertyValue(`--pdf-pen-${stroke.color}`).trim();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = PDF_INK_WIDTH_PX[stroke.size] * inkStrokeScale(stroke.mode);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const rect = stroke.rect;
    const toClient = (point: PdfInkPoint): { readonly x: number; readonly y: number } => ({
      x: rect.left + point.x * rect.width,
      y: rect.top + point.y * rect.height,
    });
    const first = stroke.points[0];
    if (first === undefined) return;
    if (stroke.points.length === 1) {
      const at = toClient(first);
      ctx.beginPath();
      ctx.arc(at.x, at.y, Math.max(1, ctx.lineWidth / 2), 0, Math.PI * 2);
      ctx.fill();
      return;
    }
    ctx.beginPath();
    stroke.points.forEach((point, index) => {
      const at = toClient(point);
      if (index === 0) ctx.moveTo(at.x, at.y);
      else ctx.lineTo(at.x, at.y);
    });
    ctx.stroke();
  }

  interface InkHit {
    readonly page: number;
    readonly anchor: HTMLElement;
    readonly block: number;
    readonly rect: { readonly left: number; readonly top: number; readonly width: number; readonly height: number };
  }

  function inkHitAt(clientX: number, clientY: number): InkHit | null {
    if (contentMode === 'text') {
      for (let i = 0; i < textSections.length; i += 1) {
        const section = textSections[i];
        if (section === undefined || section.hidden) continue;
        const sr = section.getBoundingClientRect();
        if (sr.width <= 0 || sr.height <= 0) continue;
        if (clientX < sr.left - 2 || clientX > sr.right + 2 || clientY < sr.top - 2 || clientY > sr.bottom + 2) continue;
        if (section.getAttribute('data-kind') === 'pending') return null;
        if (section.getAttribute('data-kind') === 'text') {
          const blocks: HTMLElement[] = [];
          for (const child of Array.from(section.children)) {
            if (child instanceof HTMLElement && child.hasAttribute('data-text-block')) blocks.push(child);
          }
          for (let b = 0; b < blocks.length; b += 1) {
            const block = blocks[b];
            if (block === undefined) continue;
            const br = block.getBoundingClientRect();
            if (clientX >= br.left && clientX <= br.right && clientY >= br.top && clientY <= br.bottom) {
              return { page: i + 1, anchor: block, block: b, rect: { left: br.left, top: br.top, width: br.width, height: br.height } };
            }
          }
        }
        return { page: i + 1, anchor: section, block: -1, rect: { left: sr.left, top: sr.top, width: sr.width, height: sr.height } };
      }
      return null;
    }
    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i];
      if (slot === undefined || slot.hidden) continue;
      const rect = slot.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (clientX < rect.left - 4 || clientX > rect.right + 4 || clientY < rect.top - 4 || clientY > rect.bottom + 4) continue;
      return { page: i + 1, anchor: slot, block: -1, rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height } };
    }
    return null;
  }

  function beginInkStroke(event: PointerEvent): boolean {
    const hit = inkHitAt(event.clientX, event.clientY);
    if (hit === null) return false;
    const rect = hit.rect;
    const first = normalizeInkPoint(event.clientX, event.clientY, rect);
    activeStroke = {
      pointerId: event.pointerId,
      mode: contentMode === 'text' ? 'text' : 'page',
      page: hit.page,
      block: hit.block,
      anchor: hit.anchor,
      rect,
      points: first === null ? [] : [first],
      color: inkColor,
      size: inkSize,
    };
    redrawInkPreview();
    return true;
  }

  function appendInkPoint(event: PointerEvent): void {
    const stroke = activeStroke;
    if (stroke === null || stroke.pointerId !== event.pointerId) return;
    const point = normalizeInkPoint(event.clientX, event.clientY, stroke.rect);
    if (point === null) return;
    const last = stroke.points[stroke.points.length - 1];
    if (last !== undefined && Math.hypot(point.x - last.x, point.y - last.y) < 0.0012) return;
    stroke.points.push(point);
    redrawInkPreview();
  }

  function discardInkStroke(): void {
    activeStroke = null;
    clearInkPreview();
  }

  function finishInkStroke(commit: boolean): void {
    const stroke = activeStroke;
    activeStroke = null;
    clearInkPreview();
    if (stroke === null || !commit) return;
    const points = simplifyInkStroke(stroke.points);
    if (points.length === 0) return;
    const docId = loadedDocId;
    if (docId === null) return;
    const ink: PdfInkStroke = {
      id: `ink-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      color: stroke.color,
      size: stroke.size,
      mode: stroke.mode,
      block: stroke.block,
      points,
    };
    const list = [...(docInk.get(stroke.page) ?? []), ink];
    docInk.set(stroke.page, list);
    void savePdfInkPage(docId, stroke.page, list).catch(() => deps.toast('批注保存失败，请重试'));
    repaintInkPage(stroke.page);
    syncInkUi();
  }

  function setPenActive(active: boolean): void {
    if (penActive === active) return;
    penActive = active;
    if (!active) discardInkStroke();
    if (tapTimer !== null) {
      window.clearTimeout(tapTimer);
      tapTimer = null;
    }
    penBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
    pageRoot.setAttribute('data-pen', active ? '1' : '0');
    inkBar.hidden = !active;
    // 玻璃材质只在浮层真正可见时挂上，避免隐藏层占用同屏玻璃层预算
    inkBar.classList.toggle('glass', active);
    if (active) {
      setBars('shown');
      pageRoot.setAttribute('data-immersive', '0');
      lastBarY = scrollTopNow();
    }
    syncInkUi();
  }

  // ── 扫描版 PDF OCR 进度与增量切换 ──
  function setPendingCaptions(text: string): void {
    for (const section of textSections) {
      if (section.getAttribute('data-kind') !== 'pending') continue;
      const page = section.getAttribute('data-page') ?? '';
      const label = section.querySelector<HTMLElement>('.pdf-text__pending-label');
      if (label !== null) label.textContent = `第 ${page} 页 · ${text}`;
    }
  }

  function refreshOcrBar(): void {
    if (ocrMode === 'hidden' || ocrDismissed) {
      ocrBar.hidden = true;
      ocrBar.classList.remove('glass');
      return;
    }
    ocrBar.hidden = false;
    ocrBar.classList.add('glass');
    ocrBar.setAttribute('data-state', ocrMode);
    ocrFill.style.width = `${ocrTotal > 0 ? Math.round((ocrDone / ocrTotal) * 100) : 0}%`;
    ocrProgress.hidden = ocrMode === 'offer' && ocrDone === 0;
    if (ocrMode === 'offer') {
      ocrStatusText.textContent = ocrDone > 0
        ? `扫描版 PDF · 已识别 ${ocrDone} / ${ocrTotal} 页`
        : '扫描版 PDF · 可离线转为文字阅读';
      ocrReadBtn.textContent = ocrComplete ? '进入文字阅读' : (ocrDone > 0 ? '继续识别' : '转为文字');
      ocrReadBtn.hidden = false;
      ocrStopBtn.hidden = true;
      ocrResumeBtn.hidden = true;
    } else if (ocrMode === 'running') {
      ocrStatusText.textContent = `扫描版 PDF · 正在识别文字 ${ocrDone} / ${ocrTotal}`;
      ocrReadBtn.hidden = true;
      ocrStopBtn.hidden = false;
      ocrResumeBtn.hidden = true;
    } else {
      ocrStatusText.textContent = `已暂停文字识别 ${ocrDone} / ${ocrTotal}`;
      ocrReadBtn.hidden = true;
      ocrStopBtn.hidden = true;
      ocrResumeBtn.hidden = false;
    }
    const closeLabel = ocrMode === 'offer' ? '暂不转换' : '收起识别提示';
    ocrCloseBtn.setAttribute('aria-label', closeLabel);
    ocrCloseBtn.setAttribute('title', ocrMode === 'offer' ? '暂不' : '收起');
  }

  function setOcrBar(mode: 'hidden' | 'offer' | 'running' | 'paused', done: number, total: number): void {
    ocrMode = mode;
    ocrDone = done;
    ocrTotal = total;
    refreshOcrBar();
    if (mode === 'running') setPendingCaptions('正在识别文字…');
    else if (mode === 'paused') setPendingCaptions('识别已暂停，点击顶部「继续识别」');
    else if (mode === 'offer') setPendingCaptions('点击顶部「转为文字」开始离线识别');
  }

  function ocrFocusPage(): number {
    if (pageCount <= 0) return 1;
    const progress = progressNow();
    const page = parsePdfPageBid(progress?.bid ?? '') ?? currentSingle ?? 1;
    return Math.max(1, Math.min(pageCount, page));
  }

  /** 首次打开只探测：数字版保持自动文字重排，扫描版仅提示用户是否转为文字，不自动开始识别。 */
  function probeReflowExtraction(docId: string, engine: PdfDocumentHandle, token: number, extractToken: number): void {
    activeExtraction = { docId, engine, token, extractToken };
    const runId = (ocrRunId += 1);
    let offered = false;
    const valid = (): boolean => !(
      destroyed
      || token !== loadToken
      || extractToken !== reflowToken
      || handle !== engine
      || runId !== ocrRunId
    );
    void extractPdfReflow(docId, engine, pageCount, {
      autoRun: false,
      startPage: ocrFocusPage(),
      isCancelled: () => !valid(),
      onOcrAvailable: ({ done, total, complete, reflow: partial }) => {
        if (!valid()) return;
        offered = true;
        ocrOffered = true;
        ocrComplete = complete;
        ocrActive = false;
        ocrDismissed = false;
        reflow = partial;
        setOcrBar('offer', done, total);
      },
    })
      .then((doc) => {
        if (!valid() || offered) return;
        reflow = doc;
        if (doc.usable && !userChoseMode) {
          switchContentMode('text', false);
          deps.toast('已切换为文本重排阅读');
        } else if (!doc.usable && !userChoseMode) {
          deps.toast('未检测到可读文字层，保持原版页面');
        }
      })
      .catch(() => {
        // 后台探测失败保持原版页面，不打断阅读
      });
  }

  /** 用户明确选择后开始/继续离线 OCR；识别到当前阅读页后自动切换到文本重排。 */
  function startOcrRun(docId: string, engine: PdfDocumentHandle, token: number, extractToken: number): void {
    activeExtraction = { docId, engine, token, extractToken };
    const runId = (ocrRunId += 1);
    ocrStopRequested = false;
    ocrDismissed = false;
    ocrComplete = false;
    ocrOffered = true;
    ocrActive = true;
    ocrAutoSwitched = false;
    setOcrBar('running', ocrDone, ocrTotal);
    let finished = false;
    const valid = (): boolean => !(
      destroyed
      || token !== loadToken
      || extractToken !== reflowToken
      || handle !== engine
      || runId !== ocrRunId
    );
    const startPage = ocrFocusPage();
    void extractPdfReflow(docId, engine, pageCount, {
      startPage,
      isCancelled: () => !valid() || ocrStopRequested,
      onOcrStart: ({ done, total, reflow: partial }) => {
        if (!valid()) return;
        reflow = partial;
        ocrDone = done;
        ocrTotal = total;
        setOcrBar('running', done, total);
        if (!userChoseMode && contentMode === 'page' && partial.pages[startPage - 1]?.kind === 'text') {
          switchContentMode('text', false);
          ocrAutoSwitched = true;
          deps.toast('已识别为文字并切换整页阅读');
        }
      },
      onOcrPage: (pageResult, partial, done, total) => {
        if (!valid()) return;
        reflow = partial;
        ocrDone = done;
        ocrTotal = total;
        setOcrBar('running', done, total);
        if (contentMode === 'text') updateTextDomPage(pageResult);
        if (!userChoseMode && contentMode === 'page' && !ocrAutoSwitched
          && pageResult.page === startPage && pageResult.kind === 'text') {
          switchContentMode('text', false);
          ocrAutoSwitched = true;
          deps.toast('已识别为文字并切换整页阅读');
        }
      },
      onOcrDone: ({ reflow: finalDoc, done, total, cancelled }) => {
        if (!valid()) return;
        finished = true;
        ocrActive = false;
        reflow = finalDoc;
        ocrDone = done;
        ocrTotal = total;
        if (cancelled) {
          ocrComplete = false;
          setOcrBar('paused', done, total);
          return;
        }
        rebuildTextDom(finalDoc);
        if (!userChoseMode && !ocrAutoSwitched && finalDoc.usable) {
          switchContentMode('text', false);
          ocrAutoSwitched = true;
          deps.toast(`已完成文字识别（${total} 页），已切换整页阅读`);
        } else if (ocrAutoSwitched) {
          deps.toast(`文字识别完成（${total} 页）`);
        } else if (finalDoc.usable) {
          deps.toast(`文字识别完成（${total} 页），可在阅读模式中切换文本重排`);
        } else {
          deps.toast('未识别出可读文字，已保留原版页面');
        }
        ocrComplete = finalDoc.usable;
        setOcrBar('hidden', done, total);
      },
    })
      .then((doc) => {
        if (!valid()) return;
        ocrActive = false;
        if (finished) return;
        if (ocrStopRequested) {
          ocrComplete = false;
          setOcrBar('paused', ocrDone, ocrTotal);
          return;
        }
        if (doc.usable) {
          reflow = doc;
          ocrComplete = true;
        }
      })
      .catch(() => {
        if (!valid()) return;
        ocrActive = false;
        if (ocrMode === 'running') setOcrBar('paused', ocrDone, ocrTotal);
        deps.toast('文字识别失败，已保留原版页面');
      });
  }

  function resumeOcr(): void {
    const active = activeExtraction;
    if (active === null || ocrActive || destroyed || handle !== active.engine || ocrComplete) return;
    const nextExtractToken = (reflowToken += 1);
    startOcrRun(active.docId, active.engine, active.token, nextExtractToken);
  }

  function handleOcrPrimary(): void {
    if (ocrActive) return;
    if (ocrComplete && reflow !== null) {
      ocrDismissed = true;
      refreshOcrBar();
      if (contentMode !== 'text') switchContentMode('text', true);
      return;
    }
    resumeOcr();
  }

  function requestTextMode(): void {
    if (ocrActive) {
      switchContentMode('text', true);
      return;
    }
    if (reflow !== null && ocrComplete) {
      handleOcrPrimary();
      return;
    }
    if (ocrOffered) {
      resumeOcr();
      return;
    }
    switchContentMode('text', true);
  }

  // ── 布局与界面状态 ──
  function maxZoom(): number {
    return contentMode === 'text' ? TEXT_ZOOM_MAX : PDF_ZOOM_MAX;
  }

  function updateZoomUi(): void {
    if (contentMode === 'text') {
      zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
      zoomOutBtn.disabled = zoom <= PDF_ZOOM_MIN + 0.001;
      zoomInBtn.disabled = zoom >= TEXT_ZOOM_MAX - 0.001;
      return;
    }
    zoomLabel.textContent = fitPage ? '整页' : `${Math.round(zoom * 100)}%`;
    zoomOutBtn.disabled = !fitPage && zoom <= PDF_ZOOM_MIN + 0.001;
    zoomInBtn.disabled = !fitPage && zoom >= PDF_ZOOM_MAX - 0.001;
  }

  function updateNavButtons(): void {
    prevBtn.hidden = layout !== 'single' || currentSingle <= 1;
    nextBtn.hidden = layout !== 'single' || currentSingle >= pageCount;
  }

  function layoutTextNow(render: boolean): void {
    pages.hidden = true;
    textRoot.hidden = false;
    textRoot.style.setProperty('--pdf-text-scale', String(zoom));
    textRoot.setAttribute('data-layout', layout);
    for (let i = 0; i < textSections.length; i += 1) {
      const section = textSections[i];
      if (section === undefined) continue;
      section.hidden = layout === 'single' ? i + 1 !== currentSingle : false;
    }
    ensureFallbackPlaceholders();
    updateZoomUi();
    updateNavButtons();
    measureOffsets();
    repaintAllTextInk();
    if (render) renderVisible();
    paintProgress();
  }

  function layoutNow(render: boolean): void {
    pageRoot.setAttribute('data-layout', layout);
    pageRoot.setAttribute('data-content', contentMode);
    if (contentMode === 'text') {
      layoutTextNow(render);
      return;
    }
    pages.hidden = false;
    textRoot.hidden = true;
    lastScale = currentScale();
    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i];
      if (slot === undefined) continue;
      const page = i + 1;
      const info = pageSizeOf(page);
      slot.style.width = `${Math.max(1, Math.floor(info.width * lastScale))}px`;
      slot.style.height = `${Math.max(1, Math.floor(info.height * lastScale))}px`;
      slot.hidden = layout === 'single' ? page !== currentSingle : false;
    }
    clampPan();
    applyTransform();
    updateZoomUi();
    updateNavButtons();
    measureOffsets();
    repaintAllPageInk();
    if (render) renderVisible();
    paintProgress();
  }

  function relayoutPreserving(anchor: ReadProgress | null): void {
    if (layout === 'single') {
      currentSingle = readPdfProgress(anchor, pageCount).page;
      layoutNow(false);
      scrollToAnchor(anchor);
      renderVisible();
      paintProgress();
      return;
    }
    layoutNow(false);
    scrollToAnchor(anchor);
    renderVisible();
    paintProgress();
  }

  /** 在原版页面与文本重排之间切换；manual=false 为提取完成后的自动切换。 */
  function switchContentMode(next: PdfContentMode, manual: boolean): void {
    if (contentMode === next) return;
    if (next === 'text' && reflow === null) {
      if (manual) deps.toast('正在提取文字，请稍候');
      return;
    }
    discardInkStroke();
    const anchor = progressNow();
    if (manual || next === 'page') userChoseMode = true;
    contentMode = next;
    tx = 0;
    ty = 0;
    zoom = 1;
    if (next === 'text') {
      if (textBody === null && reflow !== null) buildTextDom(reflow);
      else repaintAllTextInk();
      releaseAllPageRenders();
      pages.hidden = true;
      textRoot.hidden = false;
      fitPage = false;
    } else {
      cancelAllTextFallbacks();
      for (const page of [...textFallbackRendered.keys()]) releaseTextFallback(page);
      textRoot.hidden = true;
      pages.hidden = false;
      fitPage = layout === 'single';
      repaintAllPageInk();
    }
    const target = readPdfProgress(anchor, pageCount);
    if (layout === 'single' && next === 'text') currentSingle = target.page;
    layoutNow(false);
    if (next === 'page' && layout === 'single') scrollToY(0);
    else scrollToAnchor(anchor);
    renderVisible();
    paintProgress();
    refreshOcrBar();
    syncInkUi();
  }

  // ── 缩放 / 模式 / 翻页 ──
  function setFit(nextFitPage: boolean): void {
    if (pageCount === 0) return;
    if (contentMode === 'text') {
      resetZoom();
      return;
    }
    const anchor = progressNow();
    fitPage = nextFitPage;
    zoom = 1;
    tx = 0;
    ty = 0;
    relayoutPreserving(anchor);
  }

  function adjustZoom(direction: 1 | -1): void {
    if (pageCount === 0) return;
    const anchor = progressNow();
    if (contentMode === 'text') {
      zoom = Math.min(TEXT_ZOOM_MAX, stepPdfZoom(zoom, direction));
      tx = 0;
      ty = 0;
      relayoutPreserving(anchor);
      return;
    }
    if (fitPage) {
      const fitW = fitWidthScale(baseSize.width, availableBox().width);
      const relative = fitW > 0 ? lastScale / fitW : 1;
      fitPage = false;
      zoom = stepPdfZoom(clampPdfZoom(relative), direction);
    } else {
      zoom = stepPdfZoom(zoom, direction);
    }
    tx = 0;
    ty = 0;
    relayoutPreserving(anchor);
  }

  function resetZoom(): void {
    if (pageCount === 0) return;
    if (fitPage === false && zoom === 1) return;
    const anchor = progressNow();
    fitPage = false;
    zoom = 1;
    tx = 0;
    ty = 0;
    relayoutPreserving(anchor);
  }

  function setLayout(next: PdfLayout): void {
    if (layout === next) return;
    const anchor = progressNow();
    layout = next;
    tx = 0;
    ty = 0;
    if (contentMode === 'page') zoom = 1;
    if (next === 'single') {
      fitPage = contentMode === 'page';
      currentSingle = readPdfProgress(anchor, pageCount).page;
    } else {
      fitPage = false;
    }
    layoutNow(false);
    if (next === 'single' && contentMode === 'page') scrollToY(0);
    else scrollToAnchor(anchor);
    renderVisible();
    paintProgress();
  }

  function turnSinglePage(delta: number): void {
    if (layout !== 'single' || pageCount === 0) return;
    const next = Math.min(pageCount, Math.max(1, currentSingle + delta));
    if (next === currentSingle) return;
    currentSingle = next;
    tx = 0;
    ty = 0;
    if (contentMode === 'text') scrollToY(0);
    layoutNow(true);
    paintProgress();
  }

  function toggleDoubleTapZoom(clientX: number, clientY: number): void {
    if (pageCount === 0) return;
    const focal = focalAtPoint(clientX, clientY);
    if (focal === null) return;
    if (contentMode === 'text') {
      const target = zoom > 1.02 ? 1 : 1.5;
      commitFocalZoom({ ...focal, viewX: clientX, viewY: clientY, zoom: target, fitPage: false });
      return;
    }
    if (isZoomed()) {
      commitFocalZoom({ ...focal, viewX: clientX, viewY: clientY, zoom: 1, fitPage: layout === 'single' });
    } else {
      commitFocalZoom({ ...focal, viewX: clientX, viewY: clientY, zoom: 2, fitPage: false });
    }
  }

  // ── 主题 / 顶栏 ──
  function toggleTheme(): void {
    const scheme = document.documentElement.getAttribute('data-scheme');
    deps.dispatch({ type: 'settings/changed', patch: { theme: scheme === 'dark' ? SYSTEM_LIGHT : SYSTEM_DARK } });
  }

  function setBars(mode: 'shown' | 'hidden'): void {
    if (pageRoot.getAttribute('data-bars') === mode) return;
    pageRoot.setAttribute('data-bars', mode);
  }

  function toggleImmersive(): void {
    const hidden = pageRoot.getAttribute('data-bars') === 'hidden';
    setBars(hidden ? 'shown' : 'hidden');
    pageRoot.setAttribute('data-immersive', hidden ? '0' : '1');
    lastBarY = scrollTopNow();
  }

  function updateBarsOnScroll(): void {
    const y = scrollTopNow();
    const scrolled = y > 8 ? '1' : '0';
    if (header.getAttribute('data-scrolled') !== scrolled) header.setAttribute('data-scrolled', scrolled);
    if (pageRoot.getAttribute('data-immersive') === '1') return;
    if (programmaticScrollTarget !== null) {
      const matches = Math.abs(y - programmaticScrollTarget) <= 2;
      programmaticScrollTarget = null;
      if (matches) {
        // 缩放 / 翻页引起的滚动位置修正不算「用户向上滑动」，保持底栏可见
        lastBarY = y;
        return;
      }
    }
    if (y <= 8) {
      setBars('shown');
      lastBarY = y;
      return;
    }
    if (y > lastBarY + 6) {
      setBars('hidden');
      lastBarY = y;
    } else if (y < lastBarY - 6) {
      setBars('shown');
      lastBarY = y;
    }
  }

  // ── 菜单 ──
  function openModeMenu(): void {
    if (pageCount === 0) return;
    const items: MenuItem[] = [
      {
        id: 'pdf-content-text',
        testId: 'pdf-content-text',
        label: '文本重排',
        icon: 'type',
        checked: contentMode === 'text',
        onSelect: () => requestTextMode(),
      },
      {
        id: 'pdf-content-page',
        testId: 'pdf-content-page',
        label: '原版页面',
        icon: 'image',
        checked: contentMode === 'page',
        onSelect: () => switchContentMode('page', true),
      },
      {
        id: 'pdf-mode-scroll',
        testId: 'pdf-mode-scroll',
        label: '连续滚动',
        icon: 'list',
        checked: layout === 'scroll',
        onSelect: () => setLayout('scroll'),
      },
      {
        id: 'pdf-mode-single',
        testId: 'pdf-mode-single',
        label: '单页阅读',
        icon: 'book',
        checked: layout === 'single',
        onSelect: () => setLayout('single'),
      },
    ];
    if (contentMode === 'page') {
      items.push(
        {
          id: 'pdf-fit-width',
          testId: 'pdf-fit-width',
          label: '适应宽度',
          icon: 'sliders',
          checked: !fitPage && zoom === 1,
          onSelect: () => setFit(false),
        },
        {
          id: 'pdf-fit-page',
          testId: 'pdf-fit-page',
          label: '适应整页',
          icon: 'sliders',
          checked: fitPage,
          onSelect: () => setFit(true),
        },
      );
    }
    const spec: MenuSpec = {
      variant: 'sheet',
      title: '阅读模式',
      items,
    };
    deps.openMenu(spec);
  }

  function openMoreMenu(): void {
    const rect = moreBtn.getBoundingClientRect();
    const spec: MenuSpec = {
      variant: 'popover',
      anchor: { top: rect.top, bottom: rect.bottom, right: rect.right },
      items: [
        {
          id: 'more-edit-cover',
          testId: 'more-edit-cover',
          label: '编辑封面',
          icon: 'palette',
          onSelect: () => {
            const docId = deps.getState().currentDocId;
            if (docId !== null) deps.openCoverEditor(docId);
          },
        },
        {
          id: 'reader-settings',
          testId: 'reader-settings',
          label: '设置',
          icon: 'settings',
          onSelect: () => deps.dispatch({ type: 'nav/push', page: { kind: 'tab', tab: 'settings' } }),
        },
      ],
    };
    deps.openMenu(spec);
  }

  // ── 指针手势：点击沉浸 / 双击缩放 / 双指缩放 / 拖动平移 / 单页滑动翻页 ──
  const pointers = new Map<number, { x: number; y: number }>();

  interface PinchState {
    readonly startDist: number;
    /** 捏合开始时的相对缩放倍数（1 = 适应宽度）。 */
    readonly startZoom: number;
    readonly page: number;
    readonly element: HTMLElement;
    readonly ratioX: number;
    readonly ratioY: number;
    readonly startMidX: number;
    readonly startMidY: number;
    curMidX: number;
    curMidY: number;
    curZoom: number;
  }

  interface FocalPoint {
    readonly page: number;
    readonly ratioX: number;
    readonly ratioY: number;
  }

  interface FocalZoomTarget extends FocalPoint {
    readonly viewX: number;
    readonly viewY: number;
    readonly zoom: number;
    readonly fitPage: boolean;
  }

  let pinch: PinchState | null = null;
  let pan: { x: number; y: number; tx: number; ty: number; mode: 'x' | 'xy' | 'swipe' } | null = null;
  let panDx = 0;
  let panDy = 0;
  let moved = false;
  let lastTapAt = 0;
  let lastTapX = 0;
  let lastTapY = 0;

  function clamp01(value: number): number {
    return Math.max(0, Math.min(1, value));
  }

  /** 触点纵坐标所在的页码（单页模式固定当前页）。 */
  function focalPageAt(clientY: number): number {
    if (layout === 'single') return Math.max(1, Math.min(pageCount, currentSingle));
    if (offsets.length !== pageCount) return 1;
    const rel = scrollTopNow() + clientY - pagesTopDoc;
    let last = 1;
    for (let i = 0; i < pageCount; i += 1) {
      const top = offsets[i] ?? 0;
      if (rel >= top) last = i + 1;
      else break;
    }
    return Math.max(1, Math.min(pageCount, last));
  }

  function pageElementAt(page: number): HTMLElement | null {
    return contentMode === 'text'
      ? textSections[page - 1] ?? null
      : slots[page - 1] ?? null;
  }

  function focalAtPoint(clientX: number, clientY: number): FocalPoint | null {
    const page = focalPageAt(clientY);
    const element = pageElementAt(page);
    if (element === null) return null;
    const rect = element.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return null;
    return {
      page,
      ratioX: clamp01((clientX - rect.left) / rect.width),
      ratioY: clamp01((clientY - rect.top) / rect.height),
    };
  }

  /**
   * 以页面上的某个点为锚点提交缩放：缩放后该点仍停在手指所在位置。
   * 原版页面同时修正横向/纵向平移，文本重排则在重排后滚回同一页内比例。
   */
  function commitFocalZoom(target: FocalZoomTarget): void {
    const page = Math.max(1, Math.min(pageCount, target.page));
    if (layout === 'single') currentSingle = page;
    fitPage = contentMode === 'page' && target.fitPage;
    zoom = fitPage ? 1 : target.zoom;
    tx = 0;
    ty = 0;
    if (contentMode === 'page') {
      layoutNow(false);
      if (fitPage) {
        renderVisible();
        paintProgress();
        return;
      }
      const idx = page - 1;
      if (layout === 'scroll') {
        const docY = pagesTopDoc + (offsets[idx] ?? 0) + target.ratioY * Math.max(1, heights[idx] ?? 1);
        scrollToY(docY - target.viewY);
        const slot = slots[idx];
        if (slot !== undefined) {
          const rect = slot.getBoundingClientRect();
          tx = target.viewX - (rect.left + target.ratioX * rect.width);
          clampPan();
          applyTransform();
        }
      } else {
        const slot = slots[page - 1];
        if (slot !== undefined) {
          const rect = slot.getBoundingClientRect();
          tx = target.viewX - (rect.left + target.ratioX * rect.width);
          ty = target.viewY - (rect.top + target.ratioY * rect.height);
          clampPan();
          applyTransform();
        }
      }
      renderVisible();
      paintProgress();
      return;
    }
    // 文本重排：提交后按新字号重排，并保持同一页内位置停在触点处
    layoutNow(false);
    const idx = page - 1;
    const docY = pagesTopDoc + (offsets[idx] ?? 0) + target.ratioY * Math.max(1, heights[idx] ?? 1);
    scrollToY(docY - target.viewY);
    renderVisible();
    paintProgress();
  }

  function onTap(x: number, y: number): void {
    const now = performance.now();
    if (now - lastTapAt < DOUBLE_TAP_MS && Math.hypot(x - lastTapX, y - lastTapY) < 40) {
      lastTapAt = 0;
      if (tapTimer !== null) {
        window.clearTimeout(tapTimer);
        tapTimer = null;
      }
      toggleDoubleTapZoom(x, y);
      return;
    }
    lastTapAt = now;
    lastTapX = x;
    lastTapY = y;
    if (tapTimer !== null) window.clearTimeout(tapTimer);
    tapTimer = window.setTimeout(() => {
      tapTimer = null;
      toggleImmersive();
    }, DOUBLE_TAP_MS);
  }

  function canPan(): boolean {
    if (contentMode === 'text') return false;
    if (layout === 'single') {
      const info = pageSizeOf(currentSingle);
      const box = availableBox();
      return info.width * lastScale > box.width + 4 || info.height * lastScale > box.height + 4;
    }
    const box = availableBox();
    for (let i = 0; i < slots.length; i += 1) {
      if (pageSizeOf(i + 1).width * lastScale > box.width + 4) return true;
    }
    return false;
  }

  function beginPinch(): void {
    const [a, b] = [...pointers.values()];
    if (a === undefined || b === undefined) return;
    const midX = (a.x + b.x) / 2;
    const midY = (a.y + b.y) / 2;
    const dist = Math.hypot(a.x - b.x, a.y - b.y);
    if (!(dist > 0)) return;
    const focal = focalAtPoint(midX, midY);
    if (focal === null) return;
    const element = pageElementAt(focal.page);
    if (element === null) return;
    const rect = element.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return;
    const originX = clamp01((midX - rect.left) / rect.width) * rect.width;
    const originY = clamp01((midY - rect.top) / rect.height) * rect.height;
    const fitW = fitWidthScale(baseSize.width, availableBox().width);
    const startZoom = fitPage && fitW > 0 ? lastScale / fitW : zoom;
    pinch = {
      startDist: dist,
      startZoom,
      page: focal.page,
      element,
      ratioX: originX / rect.width,
      ratioY: originY / rect.height,
      startMidX: midX,
      startMidY: midY,
      curMidX: midX,
      curMidY: midY,
      curZoom: startZoom,
    };
    // 只对当前页做 GPU transform 预览：不改布局、不滚动整篇文档，松手后才提交缩放
    element.style.transformOrigin = `${originX}px ${originY}px`;
    element.style.transform = 'translate3d(0px, 0px, 0) scale(1)';
    element.setAttribute('data-pinch-active', '1');
    pageRoot.setAttribute('data-pinching', '1');
  }

  function onPointerDown(event: PointerEvent): void {
    if (pageCount === 0) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (penActive) {
      if (pointers.size === 2) {
        if (activeStroke !== null) discardInkStroke();
        pan = null;
        moved = true;
        beginPinch();
        return;
      }
      if (pointers.size === 1) {
        moved = true;
        pan = null;
        panDx = 0;
        panDy = 0;
        if (beginInkStroke(event)) {
          event.preventDefault();
          try {
            stage.setPointerCapture(event.pointerId);
          } catch {
            /* 合成事件可能没有活动指针 */
          }
        }
      }
      return;
    }
    if (pointers.size === 2) {
      pan = null;
      moved = true;
      beginPinch();
      return;
    }
    if (pointers.size === 1) {
      moved = false;
      panDx = 0;
      panDy = 0;
      if (canPan()) {
        pan = { x: event.clientX, y: event.clientY, tx, ty, mode: layout === 'single' ? 'xy' : 'x' };
      } else if (layout === 'single') {
        pan = { x: event.clientX, y: event.clientY, tx, ty, mode: 'swipe' };
      } else {
        pan = null;
      }
    }
  }

  let pinchRaf = 0;
  function applyPinch(): void {
    if (pinchRaf !== 0) return;
    pinchRaf = requestAnimationFrame(() => {
      pinchRaf = 0;
      const p = pinch;
      if (p === null || pageCount === 0) return;
      const ratio = p.startZoom > 0 ? p.curZoom / p.startZoom : 1;
      const dx = p.curMidX - p.startMidX;
      const dy = p.curMidY - p.startMidY;
      p.element.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(${ratio})`;
      zoomLabel.textContent = `${Math.round(p.curZoom * 100)}%`;
      zoomOutBtn.disabled = p.curZoom <= PDF_ZOOM_MIN + 0.001;
      zoomInBtn.disabled = p.curZoom >= maxZoom() - 0.001;
    });
  }

  function onPointerMove(event: PointerEvent): void {
    if (!pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (activeStroke !== null && activeStroke.pointerId === event.pointerId) {
      appendInkPoint(event);
      return;
    }
    if (pinch !== null && pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      if (a === undefined || b === undefined) return;
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinch.startDist > 0) {
        pinch.curMidX = (a.x + b.x) / 2;
        pinch.curMidY = (a.y + b.y) / 2;
        pinch.curZoom = clampPdfZoom((dist / pinch.startDist) * pinch.startZoom, maxZoom());
        applyPinch();
      }
      return;
    }
    if (pan === null || pointers.size !== 1) return;
    panDx = event.clientX - pan.x;
    panDy = event.clientY - pan.y;
    if (Math.abs(panDx) > TAP_SLOP || Math.abs(panDy) > TAP_SLOP) moved = true;
    if (pan.mode === 'swipe' || !moved) return;
    tx = pan.tx + panDx;
    ty = pan.mode === 'xy' ? pan.ty + panDy : pan.ty;
    clampPan();
    applyTransform();
  }

  function finishPinch(commit: boolean): void {
    const p = pinch;
    pinch = null;
    if (pinchRaf !== 0) {
      cancelAnimationFrame(pinchRaf);
      pinchRaf = 0;
    }
    if (p === null) return;
    p.element.style.transform = '';
    p.element.style.transformOrigin = '';
    p.element.removeAttribute('data-pinch-active');
    pageRoot.removeAttribute('data-pinching');
    const changed = Math.abs(p.curZoom - p.startZoom) > 0.01;
    if (!commit || !changed) {
      updateZoomUi();
      paintProgress();
      return;
    }
    commitFocalZoom({
      page: p.page,
      ratioX: p.ratioX,
      ratioY: p.ratioY,
      viewX: p.curMidX,
      viewY: p.curMidY,
      zoom: p.curZoom,
      fitPage: false,
    });
  }

  function onPointerEnd(event: PointerEvent, cancelled: boolean): void {
    if (!pointers.has(event.pointerId)) return;
    pointers.delete(event.pointerId);
    if (activeStroke !== null && activeStroke.pointerId === event.pointerId) {
      finishInkStroke(!cancelled);
      return;
    }
    if (penActive && pinch === null) return;
    if (pinch !== null) {
      if (pointers.size < 2) finishPinch(!cancelled);
      return;
    }
    if (pointers.size > 0) return;
    const activePan = pan;
    pan = null;
    if (cancelled) return;
    if (activePan !== null && activePan.mode === 'swipe') {
      if (Math.abs(panDx) > SWIPE_THRESHOLD && Math.abs(panDx) > Math.abs(panDy) * 1.5) {
        turnSinglePage(panDx < 0 ? 1 : -1);
        return;
      }
    }
    if (!moved) onTap(event.clientX, event.clientY);
  }

  const pointerDown = (event: PointerEvent): void => { onPointerDown(event); };
  const pointerMove = (event: PointerEvent): void => { onPointerMove(event); };
  const pointerUp = (event: PointerEvent): void => { onPointerEnd(event, false); };
  const pointerCancel = (event: PointerEvent): void => { onPointerEnd(event, true); };
  stage.addEventListener('pointerdown', pointerDown);
  stage.addEventListener('pointermove', pointerMove);
  stage.addEventListener('pointerup', pointerUp);
  stage.addEventListener('pointercancel', pointerCancel);

  // ── 滚动与窗口尺寸 ──
  function onScroll(): void {
    if (scrollRaf !== 0) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      if (destroyed || !pageRoot.isConnected) return;
      updateBarsOnScroll();
      paintProgress();
      renderVisible();
    });
  }
  window.addEventListener('scroll', onScroll, { passive: true });

  function onResize(): void {
    if (resizeRaf !== 0) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      if (destroyed || !pageRoot.isConnected || pageCount === 0) return;
      const anchor = progressNow();
      relayoutPreserving(anchor);
    });
  }
  window.addEventListener('resize', onResize);

  // ── 加载 / 销毁 ──
  function destroyHandle(): void {
    cancelAllTextFallbacks();
    for (let i = 0; i < slots.length; i += 1) cancelRender(i);
    renderTasks = [];
    handle?.destroy();
    handle = null;
  }

  function init(docId: string): void {
    loadedDocId = docId;
    const token = (loadToken += 1);
    reflowToken += 1;
    destroyHandle();
    ocrRunId += 1;
    ocrActive = false;
    ocrStopRequested = false;
    ocrDismissed = false;
    ocrAutoSwitched = false;
    ocrComplete = false;
    ocrOffered = false;
    activeExtraction = null;
    setOcrBar('hidden', 0, 0);
    discardInkStroke();
    setPenActive(false);
    inkLoadToken += 1;
    docInk.clear();
    loadInkForDoc(docId);
    contentMode = 'page';
    reflow = null;
    userChoseMode = false;
    cancelAllTextFallbacks();
    for (const page of [...textFallbackRendered.keys()]) releaseTextFallback(page);
    textFallbackCanvases.clear();
    textFallbackRendered.clear();
    textFallbackPending.clear();
    textFallbackTasks.clear();
    textSections = [];
    textBody = null;
    textRoot.replaceChildren();
    textRoot.hidden = true;
    pages.hidden = false;
    pageCount = 0;
    pageSizes.clear();
    baseSize = { width: 595, height: 842 };
    lastPaintedText = '';
    currentSingle = 1;
    fitPage = false;
    zoom = 1;
    tx = 0;
    ty = 0;
    buildSlots(0);
    pages.replaceChildren();
    status.hidden = false;
    status.textContent = '正在打开 PDF…';
    activePdfProgress = { docId, get: () => (destroyed ? null : progressNow()) };
    layoutNow(false);

    void openPdfDocument(docId)
      .then(async (engine) => {
        if (destroyed || token !== loadToken) {
          engine.destroy();
          return;
        }
        handle = engine;
        pageCount = engine.pageCount;
        if (pageCount <= 0) throw new Error('PDF 没有可显示的页面');
        baseSize = await engine.pageSize(1);
        if (destroyed || token !== loadToken) return;
        pageSizes.set(1, baseSize);

        // 页数首次得知：回填到 Doc（main 收到 pdf 的 doc/updated 会落库）
        const current = deps.getState().docs.find((d) => d.id === docId);
        if (current !== undefined && current.pageCount !== pageCount) {
          deps.dispatch({ type: 'doc/updated', doc: { ...current, pageCount } });
        }

        buildSlots(pageCount);
        status.hidden = true;
        const saved = deps.getState().docs.find((d) => d.id === docId)?.progress ?? current?.progress ?? null;
        if (layout === 'single') currentSingle = readPdfProgress(saved, pageCount).page;
        layoutNow(false);
        if (saved !== null) scrollToAnchor(saved);
        repaintAllInk();
        syncInkUi();
        renderVisible();
        paintProgress();

        // 后台探测：数字版自动进入文本重排；扫描版只提示是否转为文字，由用户选择后再 OCR
        const extractToken = (reflowToken += 1);
        probeReflowExtraction(docId, engine, token, extractToken);
      })
      .catch((error: unknown) => {
        if (destroyed || token !== loadToken) return;
        pageCount = 0;
        buildSlots(0);
        pages.replaceChildren();
        status.hidden = false;
        status.textContent = error instanceof Error ? error.message : `无法打开 PDF：${String(error)}`;
      });
  }

  // ── 状态 → DOM ──
  let lastBookmarked: boolean | null = null;
  function update(state: State): void {
    const docId = state.currentDocId;
    const doc = state.docs.find((d) => d.id === docId) ?? null;
    const nextTitle = doc?.title ?? '墨读';
    if (title.textContent !== nextTitle) title.textContent = nextTitle;

    const bookmarked = docId !== null && state.bookmarks.includes(docId);
    if (bookmarked !== lastBookmarked) {
      lastBookmarked = bookmarked;
      bookmarkBtn.setAttribute('aria-pressed', bookmarked ? 'true' : 'false');
      bookmarkBtn.setAttribute('aria-label', bookmarked ? '取消收藏' : '收藏这篇文档');
    }

    const scheme = document.documentElement.getAttribute('data-scheme');
    const wantedThemeIcon = scheme === 'dark' ? 'sun' : 'moon';
    const use = themeBtn.querySelector('use');
    if (use !== null && use.getAttribute('href') !== `#i-${wantedThemeIcon}`) {
      themeBtn.replaceChildren(icon(wantedThemeIcon));
    }

    if (docId !== null && docId !== loadedDocId) init(docId);
  }

  update(initial);

  return {
    el: pageRoot,
    update,
    destroy(): void {
      destroyed = true;
      loadToken += 1;
      reflowToken += 1;
      ocrRunId += 1;
      inkLoadToken += 1;
      activeExtraction = null;
      ocrActive = false;
      ocrComplete = false;
      ocrOffered = false;
      discardInkStroke();
      if (previewCanvas !== null) {
        previewCanvas.remove();
        previewCanvas = null;
      }
      if (activePdfProgress !== null && activePdfProgress.docId === loadedDocId) activePdfProgress = null;
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onResize);
      stage.removeEventListener('pointerdown', pointerDown);
      stage.removeEventListener('pointermove', pointerMove);
      stage.removeEventListener('pointerup', pointerUp);
      stage.removeEventListener('pointercancel', pointerCancel);
      if (scrollRaf !== 0) cancelAnimationFrame(scrollRaf);
      if (resizeRaf !== 0) cancelAnimationFrame(resizeRaf);
      if (pinchRaf !== 0) cancelAnimationFrame(pinchRaf);
      if (tapTimer !== null) window.clearTimeout(tapTimer);
      if (pinch !== null) {
        pinch.element.style.transform = '';
        pinch.element.style.transformOrigin = '';
        pinch.element.removeAttribute('data-pinch-active');
        pageRoot.removeAttribute('data-pinching');
        pinch = null;
      }
      destroyHandle();
    },
  };
}
