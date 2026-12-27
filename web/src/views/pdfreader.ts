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
import { el, icon, type PageView, type ViewDeps } from './app';
import type { MenuSpec } from './menu';

type PdfLayout = 'scroll' | 'single';

const DOUBLE_TAP_MS = 280;
const TAP_SLOP = 8;
const SWIPE_THRESHOLD = 60;
/** 连续滚动时视口外多预渲染半屏，滑动时不露白。 */
const RENDER_BUFFER_RATIO = 0.5;

/** 当前挂载的 PDF 阅读页进度读取器；main.ts 在保存进度时调用。 */
let activePdfProgress: { readonly docId: string; readonly get: () => ReadProgress | null } | null = null;

/** 读取当前活动 PDF 阅读页的进度；docId 不匹配或页面未挂载返回 null。 */
export function getActivePdfProgress(docId: string): ReadProgress | null {
  if (activePdfProgress === null || activePdfProgress.docId !== docId) return null;
  return activePdfProgress.get();
}

export function createPdfReaderPage(initial: State, deps: ViewDeps): PageView {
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
  const status = el('p', { class: 'pdf-status', 'data-testid': 'pdf-status', text: '正在打开 PDF…' });
  const stage = el('div', { class: 'pdf-stage', 'data-testid': 'pdf-stage' }, pages, status);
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

  const dock = el(
    'nav',
    { class: 'reader-dock glass', 'data-testid': 'reader-bar', 'aria-label': 'PDF 工具' },
    el('div', { class: 'reader-dock__meta' }, pageText, percentBar),
    el('div', { class: 'reader-dock__actions' }, modeBtn, zoomOutBtn, zoomLabel, zoomInBtn, themeBtn),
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

  const pageRoot = el(
    'div',
    {
      class: 'shell reader-page pdf-reader',
      'data-testid': 'shell',
      'data-bars': 'shown',
      'data-immersive': '0',
      'data-layout': 'scroll',
    },
    header,
    main,
    dock,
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

  let scrollRaf = 0;
  let resizeRaf = 0;
  let tapTimer: number | null = null;
  let lastBarY = 0;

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
  }

  /**
   * `.pdf-pages` 顶部在滚动内容坐标系里的位置。
   * 遮罩层带 FLIP 缩放时 getBoundingClientRect 是视觉坐标，需要按视觉比例换算回布局坐标。
   */
  function measurePagesTop(): number {
    const mask = maskScroller();
    if (mask === null) return pages.getBoundingClientRect().top + window.scrollY;
    const layerRect = mask.getBoundingClientRect();
    const pageRect = pageRoot.getBoundingClientRect();
    const scale = pageRoot.offsetWidth > 0 && pageRect.width > 0 ? pageRect.width / pageRoot.offsetWidth : 1;
    const safeScale = scale > 0 ? scale : 1;
    return mask.scrollTop + (pages.getBoundingClientRect().top - layerRect.top) / safeScale;
  }

  function measureOffsets(): void {
    offsets = [];
    heights = [];
    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i];
      if (slot === undefined) continue;
      offsets.push(slot.offsetTop);
      heights.push(slot.offsetHeight);
    }
    pagesTopDoc = measurePagesTop();
  }

  // ── 进度 ──
  function progressNow(): ReadProgress | null {
    if (pageCount <= 0) return null;
    if (layout === 'single') return pdfProgress(currentSingle, 0, pageCount);
    if (offsets.length !== pageCount || pageCount === 0) return pdfProgress(1, 0, pageCount);
    // 基准线：顶栏下沿所在的文档位置（与 Markdown 阅读页的持久化基准一致）
    const anchorRel = scrollTopNow() + header.offsetHeight - pagesTopDoc;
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

  function scrollToAnchor(anchor: ReadProgress | null): void {
    if (pageCount === 0) return;
    const { page, ratio } = readPdfProgress(anchor, pageCount);
    if (layout === 'single') {
      currentSingle = page;
      return;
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
    const canvas = canvases[i];
    const slot = slots[i];
    if (canvas === undefined || slot === undefined) return;
    cancelRender(i);
    renderedScales[i] = 0;
    slot.removeAttribute('data-rendered');
    const gen = renderGens[i] ?? 0;
    pendingScales[i] = scale;

    void (async () => {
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
        const task = engine.renderPage(page, canvas, scale);
        renderTasks[i] = task;
        await task.promise;
        if (destroyed || (renderGens[i] ?? 0) !== gen) return;
        pendingScales[i] = 0;
        renderTasks[i] = null;
        renderedScales[i] = scale;
        slot.setAttribute('data-rendered', '1');
        measureOffsets();
      } catch {
        // 渲染被取消或单页失败：保留占位背景，不打断整篇阅读
        if ((renderGens[i] ?? 0) === gen) {
          pendingScales[i] = 0;
          renderTasks[i] = null;
        }
      }
    })();
  }

  function renderVisible(): void {
    if (handle === null || pageCount === 0 || slots.length === 0) return;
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

  // ── 布局与界面状态 ──
  function updateZoomUi(): void {
    zoomLabel.textContent = fitPage ? '整页' : `${Math.round(zoom * 100)}%`;
    zoomOutBtn.disabled = !fitPage && zoom <= PDF_ZOOM_MIN + 0.001;
    zoomInBtn.disabled = !fitPage && zoom >= PDF_ZOOM_MAX - 0.001;
  }

  function updateNavButtons(): void {
    prevBtn.hidden = layout !== 'single' || currentSingle <= 1;
    nextBtn.hidden = layout !== 'single' || currentSingle >= pageCount;
  }

  function layoutNow(render: boolean): void {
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
    pageRoot.setAttribute('data-layout', layout);
    clampPan();
    applyTransform();
    updateZoomUi();
    updateNavButtons();
    measureOffsets();
    if (render) renderVisible();
    paintProgress();
  }

  function relayoutPreserving(anchor: ReadProgress | null): void {
    if (layout === 'single') {
      currentSingle = readPdfProgress(anchor, pageCount).page;
      layoutNow(false);
      renderVisible();
      paintProgress();
      return;
    }
    layoutNow(false);
    scrollToAnchor(anchor);
    renderVisible();
    paintProgress();
  }

  // ── 缩放 / 模式 / 翻页 ──
  function setFit(nextFitPage: boolean): void {
    if (pageCount === 0) return;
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
    if (next === 'single') {
      fitPage = true;
      zoom = 1;
      currentSingle = readPdfProgress(anchor, pageCount).page;
    } else {
      fitPage = false;
      zoom = 1;
    }
    layoutNow(false);
    if (next === 'scroll') scrollToAnchor(anchor);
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
    layoutNow(true);
    paintProgress();
  }

  function toggleDoubleTapZoom(): void {
    if (pageCount === 0) return;
    const anchor = progressNow();
    if (isZoomed()) {
      fitPage = layout === 'single';
      zoom = 1;
    } else {
      fitPage = false;
      zoom = 2;
    }
    tx = 0;
    ty = 0;
    relayoutPreserving(anchor);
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
    const spec: MenuSpec = {
      variant: 'sheet',
      title: '阅读模式',
      items: [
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
      ],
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
  let pinch: { dist: number; zoom: number; anchor: ReadProgress | null } | null = null;
  let pan: { x: number; y: number; tx: number; ty: number; mode: 'x' | 'xy' | 'swipe' } | null = null;
  let panDx = 0;
  let panDy = 0;
  let moved = false;
  let lastTapAt = 0;
  let lastTapX = 0;
  let lastTapY = 0;

  function onTap(x: number, y: number): void {
    const now = performance.now();
    if (now - lastTapAt < DOUBLE_TAP_MS && Math.hypot(x - lastTapX, y - lastTapY) < 40) {
      lastTapAt = 0;
      if (tapTimer !== null) {
        window.clearTimeout(tapTimer);
        tapTimer = null;
      }
      toggleDoubleTapZoom();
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

  function onPointerDown(event: PointerEvent): void {
    if (pageCount === 0) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot((a?.x ?? 0) - (b?.x ?? 0), (a?.y ?? 0) - (b?.y ?? 0));
      const fitW = fitWidthScale(baseSize.width, availableBox().width);
      const relative = fitPage && fitW > 0 ? lastScale / fitW : zoom;
      pinch = { dist, zoom: relative, anchor: progressNow() };
      pan = null;
      moved = true;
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
      if (pinch === null || pageCount === 0) return;
      layoutNow(false);
    });
  }

  function onPointerMove(event: PointerEvent): void {
    if (!pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pinch !== null && pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot((a?.x ?? 0) - (b?.x ?? 0), (a?.y ?? 0) - (b?.y ?? 0));
      if (pinch.dist > 0) {
        fitPage = false;
        zoom = clampPdfZoom((dist / pinch.dist) * pinch.zoom);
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

  function finishPinch(): void {
    if (pinch === null) return;
    const anchor = pinch.anchor;
    pinch = null;
    if (pinchRaf !== 0) {
      cancelAnimationFrame(pinchRaf);
      pinchRaf = 0;
    }
    relayoutPreserving(anchor);
  }

  function onPointerEnd(event: PointerEvent, cancelled: boolean): void {
    if (!pointers.has(event.pointerId)) return;
    pointers.delete(event.pointerId);
    if (pinch !== null) {
      if (pointers.size < 2) finishPinch();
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
    for (let i = 0; i < slots.length; i += 1) cancelRender(i);
    renderTasks = [];
    handle?.destroy();
    handle = null;
  }

  function init(docId: string): void {
    loadedDocId = docId;
    const token = (loadToken += 1);
    destroyHandle();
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
        renderVisible();
        paintProgress();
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
      destroyHandle();
    },
  };
}
