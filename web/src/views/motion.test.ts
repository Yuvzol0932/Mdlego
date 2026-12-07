// @vitest-environment jsdom
/**
 * 主题切换动效 `runThemeReveal` 与转场状态标记单测。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sheetDuration } from '../core/motion';
import { runThemeReveal, setTransitioning, supportsViewTransitions } from './motion';

interface DeferredTransition {
  finished: Promise<void>;
  ready: Promise<void>;
  resolveFinished: () => void;
  rejectFinished: (err?: unknown) => void;
}

function createDeferredTransition(): DeferredTransition {
  let resolveFinished!: () => void;
  let rejectFinished!: (err?: unknown) => void;
  const finished = new Promise<void>((res, rej) => {
    resolveFinished = res;
    rejectFinished = rej;
  });
  return {
    finished,
    ready: Promise.resolve(),
    resolveFinished,
    rejectFinished,
  };
}

function setViewport(width: number, height: number): void {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: height, configurable: true });
}

function setStartViewTransition(
  impl: ((cb: () => void) => { finished: Promise<void>; ready: Promise<void> } | undefined) | undefined,
): void {
  if (impl === undefined) {
    delete (document as unknown as Record<string, unknown>)['startViewTransition'];
    return;
  }
  Object.defineProperty(document, 'startViewTransition', {
    value: impl,
    configurable: true,
    writable: true,
  });
}

function clearRevealDom(): void {
  const root = document.documentElement;
  root.removeAttribute('data-theme-reveal');
  root.removeAttribute('data-transitioning');
  root.style.removeProperty('--vt-x');
  root.style.removeProperty('--vt-y');
  root.style.removeProperty('--vt-r');
  document.body.className = '';
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('runThemeReveal', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setViewport(400, 800);
    setStartViewTransition(undefined);
    clearRevealDom();
  });

  afterEach(() => {
    runThemeReveal('off', null, () => {});
    setStartViewTransition(undefined);
    clearRevealDom();
    setTransitioning('mask', false);
    setTransitioning('gesture', false);
    vi.useRealTimers();
  });

  it('off 档立即调用 update，不挂属性/类名/定时器，也不调 startViewTransition', () => {
    const startVT = vi.fn(() => createDeferredTransition());
    setStartViewTransition(startVT);
    const update = vi.fn();

    runThemeReveal('off', { x: 100, y: 150 }, update);

    expect(update).toHaveBeenCalledTimes(1);
    expect(startVT).not.toHaveBeenCalled();
    expect(document.documentElement.hasAttribute('data-theme-reveal')).toBe(false);
    expect(document.documentElement.style.getPropertyValue('--vt-x')).toBe('');
    expect(document.body.classList.contains('theme-crossfade')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('simple 档走 crossfade 降级，不调 startViewTransition，260ms 后清理类名', () => {
    const startVT = vi.fn(() => createDeferredTransition());
    setStartViewTransition(startVT);
    const update = vi.fn();

    runThemeReveal('simple', { x: 100, y: 150 }, update);

    expect(update).toHaveBeenCalledTimes(1);
    expect(startVT).not.toHaveBeenCalled();
    expect(document.documentElement.hasAttribute('data-theme-reveal')).toBe(false);
    expect(document.body.classList.contains('theme-crossfade')).toBe(true);

    vi.advanceTimersByTime(259);
    expect(document.body.classList.contains('theme-crossfade')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(document.body.classList.contains('theme-crossfade')).toBe(false);
  });

  it('full 档在不支持 ViewTransitions 或 origin 为 null / 非有限数时降级为 crossfade', () => {
    const update = vi.fn();
    expect(supportsViewTransitions()).toBe(false);

    runThemeReveal('full', { x: 100, y: 150 }, update);
    expect(document.body.classList.contains('theme-crossfade')).toBe(true);
    expect(document.documentElement.hasAttribute('data-theme-reveal')).toBe(false);
    vi.advanceTimersByTime(260);
    expect(document.body.classList.contains('theme-crossfade')).toBe(false);

    const startVT = vi.fn(() => createDeferredTransition());
    setStartViewTransition(startVT);
    expect(supportsViewTransitions()).toBe(true);

    runThemeReveal('full', null, update);
    expect(startVT).not.toHaveBeenCalled();
    expect(document.body.classList.contains('theme-crossfade')).toBe(true);
    vi.advanceTimersByTime(260);
    expect(document.body.classList.contains('theme-crossfade')).toBe(false);

    runThemeReveal('full', { x: Number.NaN, y: 100 }, update);
    expect(startVT).not.toHaveBeenCalled();
    expect(document.body.classList.contains('theme-crossfade')).toBe(true);
    expect(document.documentElement.style.getPropertyValue('--vt-x')).toBe('');
  });

  it('full 档写入圆形扩散坐标与半径，并在 finished 兑现后清理属性与定时器', async () => {
    const deferred = createDeferredTransition();
    const startVT = vi.fn((cb: () => void) => {
      cb();
      return deferred;
    });
    setStartViewTransition(startVT);
    const update = vi.fn();

    runThemeReveal('full', { x: 100.4, y: 149.6 }, update);

    expect(startVT).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
    const root = document.documentElement;
    expect(root.getAttribute('data-theme-reveal')).toBe('1');
    expect(root.style.getPropertyValue('--vt-x')).toBe('100px');
    expect(root.style.getPropertyValue('--vt-y')).toBe('150px');
    expect(root.style.getPropertyValue('--vt-r')).toBe('716px');
    expect(vi.getTimerCount()).toBe(1);

    deferred.resolveFinished();
    await flushMicrotasks();

    expect(root.hasAttribute('data-theme-reveal')).toBe(false);
    expect(root.style.getPropertyValue('--vt-x')).toBe('');
    expect(root.style.getPropertyValue('--vt-y')).toBe('');
    expect(root.style.getPropertyValue('--vt-r')).toBe('');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('transition.finished 被 reject 时同样清理属性且不抛出未捕获异常', async () => {
    const deferred = createDeferredTransition();
    setStartViewTransition((cb) => {
      cb();
      return deferred;
    });

    runThemeReveal('full', { x: 50, y: 50 }, () => {});
    expect(document.documentElement.getAttribute('data-theme-reveal')).toBe('1');

    deferred.rejectFinished(new Error('AbortError'));
    await flushMicrotasks();

    expect(document.documentElement.hasAttribute('data-theme-reveal')).toBe(false);
    expect(document.documentElement.style.getPropertyValue('--vt-r')).toBe('');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('时间线冻结（finished 永不兑现）时在 sheetDuration(level) + 180ms 后超时兜底清理', () => {
    const neverFinished = new Promise<void>(() => {});
    setStartViewTransition((cb) => {
      cb();
      return { finished: neverFinished, ready: Promise.resolve() };
    });

    runThemeReveal('full', { x: 20, y: 40 }, () => {});
    const timeoutMs = sheetDuration('full') + 180;
    expect(timeoutMs).toBe(540);

    vi.advanceTimersByTime(timeoutMs - 1);
    const root = document.documentElement;
    expect(root.getAttribute('data-theme-reveal')).toBe('1');
    expect(root.style.getPropertyValue('--vt-x')).toBe('20px');

    vi.advanceTimersByTime(1);
    expect(root.hasAttribute('data-theme-reveal')).toBe(false);
    expect(root.style.getPropertyValue('--vt-x')).toBe('');
    expect(root.style.getPropertyValue('--vt-y')).toBe('');
    expect(root.style.getPropertyValue('--vt-r')).toBe('');
  });

  it('startViewTransition 返回 undefined 时立即清理，不残留属性或定时器', () => {
    setStartViewTransition((cb) => {
      cb();
      return undefined;
    });

    runThemeReveal('full', { x: 20, y: 40 }, () => {});

    expect(document.documentElement.hasAttribute('data-theme-reveal')).toBe(false);
    expect(document.documentElement.style.getPropertyValue('--vt-x')).toBe('');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('连续两次 ViewTransition：旧 finished 兑现与旧超时绝不误删新转场的属性', async () => {
    const t1 = createDeferredTransition();
    const t2 = createDeferredTransition();
    let count = 0;
    setStartViewTransition((cb) => {
      cb();
      count += 1;
      return count === 1 ? t1 : t2;
    });

    runThemeReveal('full', { x: 10, y: 20 }, () => {});
    vi.advanceTimersByTime(200);
    runThemeReveal('full', { x: 300, y: 600 }, () => {});

    const root = document.documentElement;
    expect(root.getAttribute('data-theme-reveal')).toBe('1');
    expect(root.style.getPropertyValue('--vt-x')).toBe('300px');
    expect(root.style.getPropertyValue('--vt-y')).toBe('600px');

    t1.resolveFinished();
    await flushMicrotasks();
    expect(root.getAttribute('data-theme-reveal')).toBe('1');
    expect(root.style.getPropertyValue('--vt-x')).toBe('300px');

    vi.advanceTimersByTime(340);
    expect(root.getAttribute('data-theme-reveal')).toBe('1');
    expect(root.style.getPropertyValue('--vt-x')).toBe('300px');

    t2.resolveFinished();
    await flushMicrotasks();
    expect(root.hasAttribute('data-theme-reveal')).toBe(false);
    expect(root.style.getPropertyValue('--vt-x')).toBe('');
  });

  it('连续两次 crossfade：旧定时器不得提前摘掉新转场的 theme-crossfade', () => {
    runThemeReveal('simple', null, () => {});
    expect(document.body.classList.contains('theme-crossfade')).toBe(true);

    vi.advanceTimersByTime(150);
    runThemeReveal('simple', null, () => {});
    expect(document.body.classList.contains('theme-crossfade')).toBe(true);

    vi.advanceTimersByTime(110);
    expect(document.body.classList.contains('theme-crossfade')).toBe(true);

    vi.advanceTimersByTime(150);
    expect(document.body.classList.contains('theme-crossfade')).toBe(false);
  });

  it('ViewTransition 被 simple / off 覆盖时立即清除旧属性，旧 finished 也不干扰新态', async () => {
    const t1 = createDeferredTransition();
    setStartViewTransition((cb) => {
      cb();
      return t1;
    });

    runThemeReveal('full', { x: 40, y: 80 }, () => {});
    expect(document.documentElement.getAttribute('data-theme-reveal')).toBe('1');

    runThemeReveal('simple', { x: 40, y: 80 }, () => {});
    expect(document.documentElement.hasAttribute('data-theme-reveal')).toBe(false);
    expect(document.documentElement.style.getPropertyValue('--vt-x')).toBe('');
    expect(document.body.classList.contains('theme-crossfade')).toBe(true);

    t1.resolveFinished();
    await flushMicrotasks();
    expect(document.body.classList.contains('theme-crossfade')).toBe(true);

    runThemeReveal('off', null, () => {});
    expect(document.body.classList.contains('theme-crossfade')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('crossfade 被 full ViewTransition 覆盖时旧定时器不会干扰新转场', () => {
    const t2 = createDeferredTransition();
    setStartViewTransition((cb) => {
      cb();
      return t2;
    });

    runThemeReveal('simple', null, () => {});
    expect(document.body.classList.contains('theme-crossfade')).toBe(true);

    vi.advanceTimersByTime(100);
    runThemeReveal('full', { x: 120, y: 240 }, () => {});
    expect(document.body.classList.contains('theme-crossfade')).toBe(false);
    expect(document.documentElement.getAttribute('data-theme-reveal')).toBe('1');

    vi.advanceTimersByTime(200);
    expect(document.documentElement.getAttribute('data-theme-reveal')).toBe('1');
  });

  it('update() 内部同步重入 runThemeReveal 时外层调用不得回写旧状态或定时器', () => {
    const t1 = createDeferredTransition();
    setStartViewTransition((cb) => {
      cb();
      return t1;
    });

    runThemeReveal('full', { x: 100, y: 100 }, () => {
      runThemeReveal('off', null, () => {});
    });
    expect(document.documentElement.hasAttribute('data-theme-reveal')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    runThemeReveal('simple', null, () => {
      runThemeReveal('off', null, () => {});
    });
    expect(document.body.classList.contains('theme-crossfade')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('setTransitioning', () => {
  afterEach(() => {
    setTransitioning('mask', false);
    setTransitioning('gesture', false);
  });

  it('mask 与 gesture 多源引用计数独立，全部结束才移除 data-transitioning', () => {
    const root = document.documentElement;
    setTransitioning('mask', true);
    setTransitioning('gesture', true);
    expect(root.getAttribute('data-transitioning')).toBe('1');

    setTransitioning('mask', false);
    expect(root.getAttribute('data-transitioning')).toBe('1');

    setTransitioning('gesture', false);
    expect(root.hasAttribute('data-transitioning')).toBe(false);
  });
});
