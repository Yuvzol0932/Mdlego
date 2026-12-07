/**
 * View Transitions 只剩「主题切换的圆形扩散」一条用途（rc.3 A 项）。
 *
 * 书架 ⇄ 阅读页已改为遮罩展开（views/page-mask.ts），
 * 整条页面转场链路不再出现 view-transition-name / startViewTransition。
 */

import {
  allowsViewTransition,
  computeRevealRadius,
  fadeDuration,
  sheetDuration,
  type MotionLevel,
} from '../core/motion';

interface ViewTransitionLike {
  readonly finished: Promise<void>;
  readonly ready: Promise<void>;
}

type ViewTransitionCapableDocument = Document & {
  startViewTransition?: (callback: () => void) => ViewTransitionLike;
};

const REVEAL_TIMEOUT_BUFFER_MS = 180;
const CROSSFADE_TIMEOUT_BUFFER_MS = 40;

let revealSeq = 0;
let activeTimer: number | undefined;

function clearRevealTimer(): void {
  if (activeTimer !== undefined) {
    window.clearTimeout(activeTimer);
    activeTimer = undefined;
  }
}

function clearViewTransitionAttrs(root: HTMLElement): void {
  root.removeAttribute('data-theme-reveal');
  root.style.removeProperty('--vt-x');
  root.style.removeProperty('--vt-y');
  root.style.removeProperty('--vt-r');
}

/** 浏览器是否支持 View Transitions（Chrome / Android WebView 支持）。 */
export function supportsViewTransitions(): boolean {
  if (typeof document === 'undefined') return false;
  return typeof (document as ViewTransitionCapableDocument).startViewTransition === 'function';
}

/**
 * 主题切换：从点击位置圆形扩散。
 * 只对 `::view-transition-new(root)` 做 clip-path 动画（motion.css），
 * 原点与半径通过 CSS 变量传入。
 *
 * 与页面遮罩一样对 `transition.finished` 竞速超时兜底，防止时间线冻结时
 * 残留 `data-theme-reveal`；同时用序列号保证后来者覆盖前者，旧回调绝不误删新态。
 */
export function runThemeReveal(
  level: MotionLevel,
  origin: { x: number; y: number } | null,
  update: () => void,
): void {
  const seq = ++revealSeq;
  clearRevealTimer();

  if (typeof document === 'undefined') {
    update();
    return;
  }

  const root = document.documentElement;
  clearViewTransitionAttrs(root);
  document.body?.classList.remove('theme-crossfade');

  if (level === 'off') {
    update();
    return;
  }

  const validOrigin =
    origin !== null && Number.isFinite(origin.x) && Number.isFinite(origin.y) ? origin : null;

  if (!allowsViewTransition(level, true) || !supportsViewTransitions() || validOrigin === null) {
    update();
    if (seq !== revealSeq) return;
    const body = document.body;
    if (body !== null) {
      void body.offsetWidth;
      body.classList.add('theme-crossfade');
      activeTimer = window.setTimeout(() => {
        if (seq !== revealSeq) return;
        activeTimer = undefined;
        body.classList.remove('theme-crossfade');
      }, fadeDuration(level) + CROSSFADE_TIMEOUT_BUFFER_MS);
    }
    return;
  }

  const x = Math.round(validOrigin.x);
  const y = Math.round(validOrigin.y);
  const radius = computeRevealRadius(
    { x, y },
    { width: window.innerWidth, height: window.innerHeight },
  );
  root.style.setProperty('--vt-x', `${x}px`);
  root.style.setProperty('--vt-y', `${y}px`);
  root.style.setProperty('--vt-r', `${radius}px`);
  root.setAttribute('data-theme-reveal', '1');

  const doc = document as ViewTransitionCapableDocument;
  let transition: ViewTransitionLike | undefined;
  try {
    transition = doc.startViewTransition?.(update);
  } catch (err) {
    if (seq === revealSeq) clearViewTransitionAttrs(root);
    throw err;
  }
  if (seq !== revealSeq) {
    void transition?.finished.catch(() => undefined);
    return;
  }

  let settled = false;
  const finish = (): void => {
    if (settled || seq !== revealSeq) return;
    settled = true;
    clearRevealTimer();
    clearViewTransitionAttrs(root);
  };

  if (transition === undefined) {
    finish();
    return;
  }

  activeTimer = window.setTimeout(
    finish,
    Math.max(0, sheetDuration(level)) + REVEAL_TIMEOUT_BUFFER_MS,
  );
  void transition.finished.then(finish, finish);
}

const activeTransitions = new Set<'mask' | 'gesture'>();

/**
 * 标记页面转场或预测式返回跟手是否进行中：
 * 期间临时关闭全宽玻璃 backdrop-filter，避免每帧重算模糊导致掉帧。
 */
export function setTransitioning(source: 'mask' | 'gesture', active: boolean): void {
  if (typeof document === 'undefined') return;
  if (active) activeTransitions.add(source);
  else activeTransitions.delete(source);
  if (activeTransitions.size > 0) document.documentElement.setAttribute('data-transitioning', '1');
  else document.documentElement.removeAttribute('data-transitioning');
}
