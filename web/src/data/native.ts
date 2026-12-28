/**
 * 原生能力封装 —— Web 层唯一的原生调用出口。
 *
 * 规则（docs/ARCHITECTURE.md §8）：
 *   - 全部带浏览器降级，浏览器里能跑完整流程（用 <input type=file>）
 *   - 视图层不直接 import Capacitor，只依赖本模块导出的接口
 *   - 任何原生调用失败都返回明确的降级结果，不抛到渲染路径上
 */

import { Capacitor, registerPlugin } from '@capacitor/core';
import { setNativeBackBridge } from '../core/back-gesture';

/** 原生插件返回的单个文件描述。 */
export interface NativeFile {
  readonly name: string;
  readonly uri: string;
  readonly size: number;
  readonly mtimeMs: number | null;
  readonly base64: string;
  /** 大 PDF 走分块缓存传输时直接带字节，避免几十 MB 的 base64 字符串撑爆内存。 */
  readonly bytes?: Uint8Array;
  readonly cacheId?: string;
  readonly textOnly: boolean;
}

/** 分块读取大文件时每块大小（base64 后约 1.33 MB，WebView 桥接无压力）。 */
const IMPORT_CHUNK_BYTES = 1024 * 1024;

/** 原生 OCR 返回的单个文字框（图片像素坐标）。 */
export interface NativeOcrWord {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** 原生 OCR 返回的一行文本 + 词级文字框。 */
export interface NativeOcrLine extends NativeOcrWord {
  readonly words?: readonly NativeOcrWord[];
}

/** 原生 OCR 单页识别结果。 */
export interface NativeOcrResult {
  readonly width: number;
  readonly height: number;
  readonly lines: readonly NativeOcrLine[];
}

/** 插件接口。 */
interface MdlegoNativePlugin {
  /** 查看待处理 URI，不清空（导入成功后才由 clearPendingUris 清）。 */
  peekPendingUris(): Promise<{ uris: string[] }>;
  /** 导入成功后清空待处理 URI。 */
  clearPendingUris(): Promise<void>;
  readDocuments(options: { uris: string[] }): Promise<{ files: NativeFile[] }>;
  /** 大 PDF 分块读取：原生把文件流式落到缓存，再按块取回。 */
  readImportChunk(options: { cacheId: string; offset: number; length: number }):
    Promise<{ base64: string; bytesRead: number }>;
  /** 读取完成（或失败）后释放原生缓存文件。 */
  releaseImportCache(options: { cacheId: string }): Promise<{ ok: boolean }>;
  /** 离线 OCR：识别一页 JPEG 图片，返回行框与词框。 */
  recognizeText(options: { base64: string }): Promise<NativeOcrResult>;
  pickFiles(): Promise<{ uris: string[]; cancelled: boolean }>;
  writeDocument(options: { uri: string; base64: string }): Promise<{ ok: boolean }>;
  /**
   * 让状态栏/导航栏图标明暗跟随主题（lookup #5）。
   *
   * `dark: true` = 浅色主题 → 图标用深色；`dark: false` = 深色主题 → 图标用浅色。
   * 只改图标明暗，不改背景色：背景由 edge-to-edge 让 Web 内容自己画到顶部，
   * 原生再涂一层会多出一条色带。
   */
  setSystemBarsDark(options: { dark: boolean }): Promise<void>;
  /**
   * 开启 / 关闭 Android 14+ 预测式返回拦截。
   *
   * `enabled: true` 注册原生返回回调（跟手动画）；
   * `enabled: false` 注销回调，把返回权完整交还系统桌面。
   */
  setBackIntercept(options: { enabled: boolean }): Promise<void>;
  /** 请求白名单内的 HTTPS 更新清单（方案 A1）。 */
  fetchUpdateJson(options: { url: string }): Promise<{ status: number; body: string; error?: string }>;
  /** 交由系统浏览器打开外部 HTTPS 链接（方案 A1）。 */
  openExternalUrl(options: { url: string }): Promise<{ ok: boolean }>;
  /** 切换屏幕方向（表格全屏查看用）。 */
  setScreenOrientation(options: { mode: 'landscape' | 'unspecified' }): Promise<void>;
  addListener(eventName: 'filesReceived', cb: () => void): Promise<{ remove: () => Promise<void> }>;
}

const Native = registerPlugin<MdlegoNativePlugin>('MdlegoNative');

/** 是否运行在真正的 Android 原生环境。 */
export function isNative(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

/** 原生离线 OCR 是否可用（浏览器返回 false，由浏览器端 Tesseract 兜底）。 */
export function isNativeOcrAvailable(): boolean {
  return isNative();
}

/** 调用原生 ML Kit 中文 OCR 识别一页 JPEG。 */
export function recognizeTextNative(base64: string): Promise<NativeOcrResult> {
  return Native.recognizeText({ base64 });
}

/** base64 → Uint8Array。 */
export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Uint8Array → base64。 */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * 查看启动 Intent 里待处理的 URI，不清空。
 *
 * 关键：不能「取出即清空」。读取 content:// 可能因权限或 provider 时序失败，
 * 一旦清空就永久丢失、用户再点「打开」也不会有反应。只有导入成功后
 * 才由 clearPendingUris() 清空。浏览器里永远返回空数组。
 */
export async function peekPendingUris(): Promise<string[]> {
  if (!isNative()) return [];
  try {
    const result = await Native.peekPendingUris();
    return result.uris ?? [];
  } catch {
    return [];
  }
}

/** 导入成功后清空待处理 URI；失败时保留，允许下次重试。 */
export async function clearPendingUris(): Promise<void> {
  if (!isNative()) return;
  try {
    await Native.clearPendingUris();
  } catch {
    /* 清空失败不影响已导入结果，最坏是下次重复导入（会被去重挡住） */
  }
}

/** 把一段 base64 解码写入目标数组的指定偏移，返回写入的字节数。 */
export function decodeBase64Into(base64: string, target: Uint8Array, offset: number): number {
  const binary = atob(base64);
  const len = Math.min(binary.length, Math.max(0, target.length - offset));
  for (let i = 0; i < len; i += 1) target[offset + i] = binary.charCodeAt(i);
  return len;
}

/** 把原生分块缓存的大文件完整读入内存，无论成功失败都释放原生缓存。 */
async function readChunkedNativeFile(file: NativeFile): Promise<NativeFile> {
  const cacheId = file.cacheId ?? '';
  const total = Math.max(0, Math.floor(file.size));
  const bytes = new Uint8Array(total);
  let offset = 0;
  try {
    while (offset < total) {
      const want = Math.min(IMPORT_CHUNK_BYTES, total - offset);
      const chunk = await Native.readImportChunk({ cacheId, offset, length: want });
      const written = decodeBase64Into(chunk.base64 ?? '', bytes, offset);
      if (written <= 0) break;
      offset += written;
    }
  } finally {
    void Native.releaseImportCache({ cacheId }).catch(() => undefined);
  }
  if (offset !== total) throw new Error(`读取 ${file.name} 不完整，请重新选择文件`);
  return { ...file, base64: '', bytes, cacheId: undefined };
}

/**
 * 读取若干 content:// URI，返回原始文件描述。
 *
 * 不再吞异常：读取失败必须让上层知道，变成可见反馈而不是「点了没反应」。
 * 上层用 try/catch 把它转成 failures 与 toast。
 * 大 PDF 由原生分块回传后在这里拼成 bytes，兼容旧的小文件 base64 路径。
 */
export async function readNativeFiles(uris: readonly string[]): Promise<NativeFile[]> {
  if (!isNative() || uris.length === 0) return [];
  const result = await Native.readDocuments({ uris: [...uris] });
  const files = result.files ?? [];
  const out: NativeFile[] = [];
  try {
    for (const file of files) {
      if (file.cacheId !== undefined && file.cacheId.length > 0) {
        out.push(await readChunkedNativeFile(file));
      } else {
        out.push(file);
      }
    }
  } catch (error) {
    // 中途失败时把同批尚未读取的缓存文件也一并释放
    for (const file of files) {
      if (file.cacheId !== undefined && file.cacheId.length > 0) {
        void Native.releaseImportCache({ cacheId: file.cacheId }).catch(() => undefined);
      }
    }
    throw error;
  }
  return out;
}

/**
 * 调起系统文件选择器，返回选中的 URI。
 *
 * 加超时兜底：某些 ROM 的 SAF 回调可能丢失，若原生 Promise 永远不 settle，
 * 用户会停在「点了导入没反应」。宁可 90 秒后按取消处理并给提示，也不卡死。
 * 正常选择通常在几秒内返回，不受影响。
 */
export async function pickNativeFiles(): Promise<{ uris: string[]; cancelled: boolean }> {
  if (!isNative()) return { uris: [], cancelled: true };

  const cancelled = { uris: [], cancelled: true };
  let timer: ReturnType<typeof setTimeout> | null = null;

  try {
    return await Promise.race([
      Native.pickFiles(),
      new Promise<{ uris: string[]; cancelled: boolean }>((resolve) => {
        timer = setTimeout(() => resolve(cancelled), 90_000);
      }),
    ]);
  } catch {
    return cancelled;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * 浏览器降级：用 <input type=file> 多选。
 * 返回与原生层同构的 NativeFile[]，上层无需分支。
 *
 * 不做「用户取消」的探测：input.change 不触发就是取消，
 * 上层拿到空数组后什么都不做即可。曾经用过 focus 回来兜底，
 * 反而会在正常选择后误判为空，已移除。
 */
export function pickBrowserFiles(): Promise<NativeFile[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = '.md,.markdown,.txt,.pdf,text/markdown,text/plain,application/pdf';

    // 挂到 DOM 上：一是让 CDP/自动化能给这个 input 设文件，
    // 二是某些浏览器对「游离的 input」不派发 change 事件。
    input.style.display = 'none';
    document.body.append(input);

    const cleanup = (): void => { input.remove(); };
    input.addEventListener('change', async () => {
      const files = Array.from(input.files ?? []);
      const out: NativeFile[] = [];
      for (const file of files) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        out.push({
          name: file.name,
          uri: '',
          size: file.size,
          mtimeMs: file.lastModified,
          base64: '',
          bytes,
          textOnly: false,
        });
      }
      cleanup();
      resolve(out);
    }, { once: true });

    input.click();
  });
}

/** 统一的「选择文件」入口：原生走 SAF，浏览器走 input。 */
export async function pickFiles(): Promise<NativeFile[]> {
  if (isNative()) {
    const picked = await pickNativeFiles();
    if (picked.cancelled || picked.uris.length === 0) return [];
    return readNativeFiles(picked.uris);
  }
  return pickBrowserFiles();
}

/** 把编辑后的文本写回原文件（M6 用）。 */
export async function writeDocument(uri: string, bytes: Uint8Array): Promise<boolean> {
  if (!isNative() || uri.length === 0) return false;
  try {
    const result = await Native.writeDocument({ uri, base64: bytesToBase64(bytes) });
    return result.ok === true;
  } catch {
    return false;
  }
}

/** 订阅「系统分享又来了」事件。 */
export async function onFilesReceived(callback: () => void): Promise<() => void> {
  if (!isNative()) {
    window.addEventListener('mdlego:files', callback);
    return () => window.removeEventListener('mdlego:files', callback);
  }
  try {
    const handle = await Native.addListener('filesReceived', callback);
    return () => { void handle.remove(); };
  } catch {
    return () => { /* 不支持时静默 */ };
  }
}

// ─────────────────────────────────────────────
// 屏幕常亮（阶段 C5）
// ─────────────────────────────────────────────

/**
 * Screen Wake Lock 持有句柄。
 * 不支持该 API 的环境（旧 WebView / 桌面浏览器）静默降级：
 * 设置照常保存，阅读不受影响，只是屏幕不会强制常亮。
 */
let wakeSentinel: WakeLockSentinel | null = null;

/** 请求屏幕常亮；已持有或环境不支持时是空操作。 */
export async function requestScreenWakeLock(): Promise<void> {
  if (wakeSentinel !== null) return;
  if (typeof navigator === 'undefined' || navigator.wakeLock === undefined) return;
  try {
    const sentinel = await navigator.wakeLock.request('screen');
    sentinel.addEventListener('release', () => {
      // 系统在切后台/低电量时会自己释放；标记空，回到前台后再申请
      if (wakeSentinel === sentinel) wakeSentinel = null;
    });
    wakeSentinel = sentinel;
  } catch {
    wakeSentinel = null;
  }
}

/** 释放屏幕常亮。 */
export function releaseScreenWakeLock(): void {
  const sentinel = wakeSentinel;
  wakeSentinel = null;
  if (sentinel === null) return;
  void sentinel.release().catch(() => {
    /* 已释放/不可用都无所谓 */
  });
}

/**
 * 同步状态栏/导航栏图标的明暗（lookup #5）。
 *
 * 只影响系统栏图标的颜色，不画背景：状态栏背景由 edge-to-edge 让 Web 内容
 * 自己画上去（顶栏的 --safe-top 内边距就是给它的），原生再涂一层背景色
 * 会多出一条与主题不一致的色带。
 *
 * 所有失败都吞掉：浏览器里没有这个能力，旧版 APK 上这个 plugin 方法也不存在，
 * 两种情况都只影响图标明暗，绝不能因此打断主题切换。
 */
export function syncSystemBars(dark: boolean): void {
  if (!isNative()) return;
  void Native.setSystemBarsDark({ dark }).catch(() => {
    /* 旧 APK 没有这个方法，忽略 */
  });
}

/**
 * 开启 / 关闭 Android 14+ 的预测式返回拦截（转场改造 Step 4）。
 *
 * 铁律：书架根页面且没有任何浮层时**必须**传 false，
 * 否则系统会认为应用要自己消费返回，废掉「缩回桌面图标」的原生动画。
 *
 * 所有失败都吞掉：浏览器里没有这个能力，旧版 APK 上也没有这个方法；
 * 两种情况都只是退回 Capacitor 的 backButton 监听，不影响功能可用性。
 *
 * 旧 APK 探测：调用成功（即使方法不存在 Capacitor 也会 reject）时
 * 把「桥接可用」通知给视图层，让 Web 侧左缘手势让位，避免双重触发。
 */
export async function setNativeBackIntercept(enabled: boolean): Promise<void> {
  if (!isNative()) {
    setNativeBackBridge(false);
    return;
  }
  try {
    await Native.setBackIntercept({ enabled });
    setNativeBackBridge(true);
  } catch {
    // 旧 APK 没有该方法：本轮仍能用 Capacitor backButton 返回，只是没有跟手动画
    setNativeBackBridge(false);
  }
}

const UPDATE_FETCH_TIMEOUT_MS = 5500;
const UPDATE_MAX_CHARS = 64 * 1024;

/** 拉取检查更新 JSON：Android 原生走白名单 HTTPS 直连，浏览器调试走 fetch。 */
export async function fetchUpdateJson(url: string): Promise<{ status: number; body: string } | null> {
  if (!url.startsWith('https://')) return null;
  if (isNative()) {
    try {
      const res = await Native.fetchUpdateJson({ url });
      return { status: res.status, body: res.body ?? '' };
    } catch {
      return null;
    }
  }
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(UPDATE_FETCH_TIMEOUT_MS)
        : undefined,
    });
    const body = res.ok ? await res.text() : '';
    if (body.length > UPDATE_MAX_CHARS) return null;
    return { status: res.status, body };
  } catch {
    return null;
  }
}

/** 交由系统浏览器打开下载链接或发布页（只允许 HTTPS）。 */
export async function openExternalUrl(url: string): Promise<boolean> {
  if (!url.startsWith('https://')) return false;
  if (isNative()) {
    try {
      const res = await Native.openExternalUrl({ url });
      return res.ok === true;
    } catch {
      return false;
    }
  }
  try {
    window.open(url, '_blank', 'noopener,noreferrer');
    return true;
  } catch {
    return false;
  }
}

/**
 * 切换屏幕方向：表格全屏时切横屏，退出后恢复随系统。
 * 浏览器/不支持锁定方向的环境静默忽略。
 */
export async function setScreenOrientation(mode: 'landscape' | 'unspecified'): Promise<void> {
  if (isNative()) {
    try {
      await Native.setScreenOrientation({ mode });
    } catch {
      /* 旧版 APK 无此方法时忽略 */
    }
    return;
  }
  try {
    const orientation = screen?.orientation as unknown as {
      lock?: (o: string) => Promise<void>;
      unlock?: () => void;
    } | undefined;
    if (orientation === undefined) return;
    if (mode === 'landscape' && typeof orientation.lock === 'function') {
      await orientation.lock('landscape');
    } else if (mode === 'unspecified' && typeof orientation.unlock === 'function') {
      orientation.unlock();
    }
  } catch {
    /* 浏览器未进全屏通常拒绝 orientation.lock，静默跳过 */
  }
}
