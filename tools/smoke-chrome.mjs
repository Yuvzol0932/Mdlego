#!/usr/bin/env node
/**
 * 真实 Chrome 冒烟测试 —— 完整链路（M2 基线 + 阶段 C 新外壳）。
 *
 * 用 Chrome DevTools Protocol 在真实浏览器里跑真应用，
 * 以小米 14 Pro 的逻辑尺寸 + DPR 3 + 触摸模拟渲染，并截图留档。
 *
 * 链路：
 *   空书架 → 底部导航（五项、中间＋）→ 通过真实 <input type=file> 导入 .md
 *   → 书卡片出现 → 打开 → 正文渲染 → 目录 → 搜索 → 返回书架 → 设置页
 *
 * 阶段 C 起额外断言：每屏无横向溢出、玻璃层数 ≤ 3、底部导航只在 tab 页出现。
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { serveStatic } from './serve.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const ARTIFACTS = join(ROOT, 'artifacts', 'screenshots');
const DIST_INDEX = join(ROOT, 'www', 'index.html');

/** Chrome 可执行文件候选。 */
const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe',
];

/** 小米 14 Pro 逻辑参数。 */
const VIEWPORT = { width: 393, height: 873, deviceScaleFactor: 3, mobile: true };
const CDP_PORT = 9333;

/** 导入用的临时 Markdown 文件。 */
const SAMPLE_MD = join(ROOT, 'artifacts', '.smoke-sample.md');

/** 导入用的最小两页 PDF（现场组装，带正确 xref 偏移，避免往仓库塞二进制夹具）。 */
const SAMPLE_PDF = join(ROOT, 'artifacts', '.smoke-sample.pdf');
/** 无文本层的合成扫描版 PDF：验证离线 OCR、文字重排与逐页缓存。 */
const SAMPLE_SCANNED_PDF = join(ROOT, 'tools', 'fixtures', 'scanned-ocr-sample.pdf');
function buildSamplePdf() {
  const pages = [
    [
      [20, 540, 'Chapter One'],
      [12, 500, 'This is the first paragraph line that continues on the next line'],
      [12, 484, 'and joins into one readable paragraph for the reflow test.'],
      [12, 450, '1. First item of the list'],
      [12, 434, '2. Second item of the list'],
    ],
    [
      [20, 540, 'Chapter Two'],
      [12, 500, 'The second page has its own heading and body text so the'],
      [12, 484, 'text reader can show more than one page cleanly.'],
    ],
  ];
  const streams = pages.map((lines) => lines
    .map(([size, y, text]) => `BT /F1 ${size} Tf 40 ${y} Td (${String(text).replace(/([()\\])/g, '\\$1')}) Tj ET`)
    .join('\n'));
  // 对象 1 Catalog、2 Pages，随后每页 (Page, Contents)，最后是字体对象
  const pageIds = pages.map((_, i) => 3 + i * 2);
  const fontId = 3 + pages.length * 2;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`,
  ];
  pages.forEach((_, i) => {
    const contentId = pageIds[i] + 1;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 600] /Contents ${contentId} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`);
    const stream = streams[i];
    objects.push(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
  });
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  let out = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((body, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
}
const SAMPLE_CONTENT = `# 词根 -spect-（看）

来自拉丁语 *specere*，表示「看」。同源词根还有 -spic-。

| 单词 | 词性 | 释义 |
| --- | --- | --- |
| inspect | v. | 检查，仔细看 |
| retrospect | n. | 回顾，回想 |
| prospect | n. | 前景，展望 |

## 长难句拆解

> It is the interaction between the two that gives rise to the phenomenon.

主干是 \`It is ... that ...\` 强调句。

- [x] 拆分主干与修饰成分
- [ ] 标记三个并列的介词短语

## 代码示例

\`\`\`ts
const roots = ['spect', 'spic'];
\`\`\`

这里有 ==需要重点记忆== 的内容，也有 ~~已经排除~~ 的旧结论。
`;

function findChrome() {
  for (const p of CHROME_CANDIDATES) if (p && existsSync(p)) return p;
  return null;
}

/** 极简 CDP 客户端。 */
class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve: res, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else res(msg.result);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    this.ws.send(JSON.stringify(payload));
    return new Promise((res, reject) => {
      this.pending.set(id, { resolve: res, reject });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 超时：${method}`));
        }
      }, 30000);
    });
  }
}

async function connect(port) {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return (await res.json()).webSocketDebuggerUrl;
    } catch { /* 尚未就绪 */ }
    await sleep(250);
  }
  throw new Error('Chrome 调试端口未就绪');
}

async function evaluate(cdp, sessionId, expression) {
  const result = await cdp.send(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true },
    sessionId,
  );
  if (result.exceptionDetails) {
    const detail = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text;
    throw new Error(`页面脚本出错：${detail}`);
  }
  return result.result.value;
}

async function capture(cdp, sessionId, name) {
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, sessionId);
  const file = join(ARTIFACTS, `${name}.png`);
  writeFileSync(file, Buffer.from(shot.data, 'base64'));
  return file;
}

/** 点击带 data-testid 的元素，带重试。 */
async function click(cdp, sid, testId) {
  for (let i = 0; i < 15; i++) {
    const ok = await evaluate(cdp, sid, `(() => {
      const e = document.querySelector('[data-testid="${testId}"]');
      if (!e) return false;
      e.click();
      return true;
    })()`);
    if (ok === true) { await sleep(250); return true; }
    await sleep(120);
  }
  return false;
}

/** 同屏 backdrop-filter 层数（材质=glass 时才是真实成本）。 */
async function glassCount(cdp, sid) {
  return evaluate(cdp, sid, `(() => {
    let n = 0;
    for (const e of document.querySelectorAll('*')) {
      const v = getComputedStyle(e).backdropFilter;
      if (v && v !== 'none') n++;
    }
    return n;
  })()`);
}

/**
 * 每屏的通用布局断言：不允许横向溢出；玻璃层 ≤ 3（设计硬约束）。
 * 溢出会表现为 `scrollWidth > innerWidth`，通常是某个 fixed 悬浮件或长单词把页面撑宽。
 */
async function checkLayout(cdp, sid, label) {
  const info = await evaluate(cdp, sid, `(() => ({
    scrollW: document.documentElement.scrollWidth,
    innerW: window.innerWidth,
    bodyW: document.body.scrollWidth,
  }))()`);
  check(`${label}：无横向溢出`, info !== null && info.scrollW <= info.innerW + 1 && info.bodyW <= info.innerW + 1,
    info === null ? '(取不到尺寸)' : `${info.scrollW}/${info.innerW}`);
  const glass = await glassCount(cdp, sid);
  check(`${label}：同屏玻璃层 ≤ 3`, glass <= 3, `${glass} 层`);
}

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok, detail });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function main() {
  if (!existsSync(DIST_INDEX)) {
    console.error('✗ 未找到 www/index.html，请先运行 npm run build');
    process.exit(1);
  }
  const chrome = findChrome();
  if (chrome === null) {
    console.error('✗ 未找到 Chrome');
    process.exit(1);
  }

  mkdirSync(ARTIFACTS, { recursive: true });
  writeFileSync(SAMPLE_MD, SAMPLE_CONTENT, 'utf8');
  writeFileSync(SAMPLE_PDF, buildSamplePdf(), 'latin1');

  // ES module 在 file:// 下会被 CORS 静默拦截，必须走 HTTP
  const server = await serveStatic(join(ROOT, 'www'));
  console.log(`静态服务：${server.url}`);
  console.log(`启动 Chrome：${chrome}`);

  const proc = spawn(chrome, [
    `--remote-debugging-port=${CDP_PORT}`,
    '--headless=new', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking',
    '--user-data-dir=' + join(ROOT, 'artifacts', '.chrome-profile'),
    'about:blank',
  ], { stdio: 'ignore' });

  let cdp;
  try {
    const wsUrl = await connect(CDP_PORT);
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', () => rej(new Error('WebSocket 连接失败')), { once: true });
    });
    cdp = new Cdp(ws);

    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    // 阶段 E3：备份导出后要读回剪贴板做往返验证，headless 需要显式授权
    try {
      await cdp.send('Browser.grantPermissions', {
        origin: new URL(server.url).origin,
        permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
      });
    } catch {
      /* 权限授予失败不致命：下面的断言会显示为「剪贴板不可用」 */
    }
    await cdp.send('Page.enable', {}, sid);
    await cdp.send('Runtime.enable', {}, sid);
    await cdp.send('DOM.enable', {}, sid);
    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      { ...VIEWPORT, screenWidth: VIEWPORT.width, screenHeight: VIEWPORT.height }, sid,
    );
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, sid);

    // 干净起点：清掉 IndexedDB 与 localStorage，保证每次可重复
    await cdp.send('Page.navigate', { url: server.url }, sid);
    await sleep(800);
    await evaluate(cdp, sid, `(() => {
      localStorage.clear();
      return new Promise((res) => {
        const r = indexedDB.deleteDatabase('mdlego');
        r.onsuccess = r.onerror = r.onblocked = () => res(true);
      });
    })()`);
    await cdp.send('Page.reload', {}, sid);
    await sleep(1600);

    console.log('\n【空书架】');

    const mounted = await evaluate(cdp, sid, `!!document.querySelector('[data-testid="shell"]')`);
    check('应用挂载', mounted === true);

    const empty = await evaluate(cdp, sid, `!!document.querySelector('[data-testid="shelf-empty"]')`);
    check('首次启动显示空书架', empty === true);

    const title = await evaluate(cdp, sid, `document.querySelector('[data-testid="app-title"]')?.textContent ?? ''`);
    check('顶栏标题为「墨读」', title === '墨读', title);

    const brand = await evaluate(cdp, sid, `(() => {
      const bar = document.querySelector('.appbar');
      const title = bar?.querySelector('[data-testid="app-title"]')?.textContent?.trim() ?? '';
      const buttons = bar ? [...bar.querySelectorAll('a, button')] : [];
      return {
        title,
        count: buttons.length,
        iconOnly: buttons.every((n) => (n.textContent ?? '').trim().length === 0 && !!n.querySelector('svg.icon')),
        labelled: buttons.every((n) => n.hasAttribute('aria-label')),
      };
    })()`);
    check('顶栏显示应用名', brand.title === '墨读', brand.title);
    check('顶栏按钮都是带无障碍标签的图标按钮', brand.iconOnly && brand.labelled, `入口 ${brand.count} 个`);

    const tabbar = await evaluate(cdp, sid, `(() => {
      const nav = document.querySelector('[data-testid="tabbar"]');
      if (!nav) return null;
      const items = [...nav.querySelectorAll('.tabbar__item')];
      const r = nav.getBoundingClientRect();
      return {
        items: items.length,
        active: items.filter((n) => n.getAttribute('aria-current') === 'page').map((n) => n.getAttribute('data-testid')),
        plus: !!nav.querySelector('[data-testid="import-file"]'),
        top: r.top, bottom: r.bottom, vh: window.innerHeight,
      };
    })()`);
    check('底部导航五项（4 个 tab + 中间＋）', tabbar !== null && tabbar.items === 4 && tabbar.plus === true,
      tabbar === null ? '(未找到 tabbar)' : `tab ${tabbar.items} + plus ${tabbar.plus}`);
    check('底部导航当前项高亮为书架', tabbar !== null && tabbar.active.length === 1 && tabbar.active[0] === 'tab-shelf',
      tabbar?.active.join(','));
    check('底部导航在视口内（安全区占用正确）',
      tabbar !== null && tabbar.bottom <= tabbar.vh + 2 && tabbar.top > tabbar.vh - 160,
      tabbar === null ? '' : `top ${Math.round(tabbar.top)} / bottom ${Math.round(tabbar.bottom)} / vh ${tabbar.vh}`);

    await checkLayout(cdp, sid, '书架');
    await capture(cdp, sid, 'm2-01-empty-shelf');

    // ── 真实文件导入（通过 <input type=file> + CDP setFileInputFiles） ──
    console.log('\n【导入真实 .md 文件】');

    // 真实链路：点底部导航中间的「＋」→ 应用创建 <input type=file> 并 click()
    // → 用 CDP 给那个 input 设文件 → change 事件自然触发导入流程。
    // 这样测的是产品自己的代码路径，不是测试专用的捷径。
    await click(cdp, sid, 'import-file');
    await sleep(300);

    const { root: domRoot } = await cdp.send('DOM.getDocument', {}, sid);
    const { nodeId } = await cdp.send(
      'DOM.querySelector',
      { nodeId: domRoot.nodeId, selector: 'input[type=file]' },
      sid,
    );
    if (!nodeId) throw new Error('应用未创建文件输入框');
    await cdp.send('DOM.setFileInputFiles', { files: [SAMPLE_MD], nodeId }, sid);
    await sleep(1400);

    const toastText = await evaluate(cdp, sid,
      `document.querySelector('[data-testid="toast"]')?.textContent ?? ''`);
    check('导入后有反馈提示', toastText.includes('导入'), toastText || '(无 toast)');

    // 重载，让真实的启动流程从 IndexedDB 读出来（验证持久化）
    await cdp.send('Page.reload', {}, sid);
    await sleep(1600);

    const cardCount = await evaluate(cdp, sid, `document.querySelectorAll('[data-testid="doc-item"]').length`);
    check('书架上出现 1 张卡片', cardCount === 1, `${cardCount} 张`);
    check('空状态消失', await evaluate(cdp, sid, `!document.querySelector('[data-testid="shelf-empty"]')`) === true);

    const cardTitle = await evaluate(cdp, sid,
      `document.querySelector('.book-card__title, .book-row__title, .doc-item__title')?.textContent ?? ''`);
    check('卡片标题从 Markdown 推断', cardTitle.includes('spect'), cardTitle);

    check('底部导航仍在书架页', await evaluate(cdp, sid, `!!document.querySelector('[data-testid="tabbar"]')`) === true);
    await checkLayout(cdp, sid, '书架（有文档）');

    await capture(cdp, sid, 'm2-02-shelf');

    // ── 书架更多菜单：排序 / 视图切换（阶段 C2） ──
    console.log('\n【书架菜单】');
    await click(cdp, sid, 'shelf-more');
    check('书架菜单打开', await evaluate(cdp, sid, `!!document.querySelector('[data-testid="menu-panel"]')`) === true);
    check('菜单里有排序与视图项', await evaluate(cdp, sid,
      `!!document.querySelector('[data-testid="menu-shelf-sort-name"]') && !!document.querySelector('[data-testid="menu-shelf-view-list"]')`) === true);
    await checkLayout(cdp, sid, '书架菜单');
    await capture(cdp, sid, 'c-03-shelf-menu');

    await click(cdp, sid, 'menu-shelf-view-list');
    await sleep(300);
    check('切到列表视图', await evaluate(cdp, sid,
      `!!document.querySelector('.shelf-list') && !!document.querySelector('.book-row')`) === true);
    await checkLayout(cdp, sid, '书架列表视图');
    await capture(cdp, sid, 'c-04-shelf-list');
    await click(cdp, sid, 'shelf-more');
    await click(cdp, sid, 'menu-shelf-view-grid');
    await sleep(300);

    // ── 阶段 E1：长按多选 → 加标签 → 按标签筛选 ──
    console.log('\n【书架筛选与标签】');
    await evaluate(cdp, sid, `(() => {
      const card = document.querySelector('[data-testid="doc-item"]');
      if (!card) return false;
      const rect = card.getBoundingClientRect();
      card.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, clientX: rect.left + 12, clientY: rect.top + 12,
      }));
      return true;
    })()`);
    await sleep(700);
    check('长按进入多选', await evaluate(cdp, sid,
      `!document.querySelector('[data-testid="shelf-selectbar"]')?.hasAttribute('hidden')`) === true);
    const tagSheetOpened = await click(cdp, sid, 'shelf-select-tag');
    await sleep(450);
    check('标签面板打开', tagSheetOpened === true
      && await evaluate(cdp, sid, `!!document.querySelector('[data-testid="collection-sheet"]')`) === true);
    await evaluate(cdp, sid, `(() => {
      const input = document.querySelector('[data-testid="collection-input"]');
      if (!input) return false;
      input.value = '考研';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await click(cdp, sid, 'collection-submit');
    await sleep(450);
    check('标签写入并出现在面板', await evaluate(cdp, sid,
      `!!document.querySelector('[data-testid="collection-tag-chip"][data-tag="考研"]')`) === true);
    await click(cdp, sid, 'collection-close');
    await sleep(500);
    await click(cdp, sid, 'shelf-select-cancel');
    await sleep(500);
    check('筛选条出现标签 chip', await evaluate(cdp, sid,
      `!!document.querySelector('[data-testid="shelf-filter-tag-0"]')`) === true);
    await click(cdp, sid, 'shelf-filter-tag-0');
    await sleep(450);
    check('按标签筛选生效（计数文案）', await evaluate(cdp, sid,
      `document.querySelector('[data-testid="shelf-count"]')?.textContent?.includes('筛选出')`) === true);
    await click(cdp, sid, 'shelf-filter-tag-0');
    await sleep(350);
    check('再点一次回到全部', await evaluate(cdp, sid,
      `document.querySelector('[data-testid="shelf-count"]')?.textContent?.includes('共 ')`) === true);
    await checkLayout(cdp, sid, '书架筛选');

    // ── 打开文档 ──
    console.log('\n【阅读器】');
    await click(cdp, sid, 'doc-item');
    await sleep(900);

    const blockCount = await evaluate(cdp, sid, `document.querySelectorAll('[data-bid]').length`);
    check('可标注块已生成', blockCount > 10, `${blockCount} 个`);

    const uniqueBids = await evaluate(cdp, sid,
      `new Set([...document.querySelectorAll('[data-bid]')].map(e => e.getAttribute('data-bid'))).size`);
    check('块锚点唯一', uniqueBids === blockCount, `${uniqueBids} vs ${blockCount}`);
    check('==高亮== 扩展生效',
      await evaluate(cdp, sid, `document.querySelectorAll('.article mark').length`) > 0);
    const taskCount = await evaluate(cdp, sid, `document.querySelectorAll('.task-box').length`);
    check('任务清单复选框', taskCount === 2, `${taskCount} 个`);

    // ── 阶段 E2：划词批注（程序化选区走原生 selectionchange 兼容路径）──
    console.log('\n【划词批注】');
    const selectRange = async (maxLen) => evaluate(cdp, sid, `(() => {
      const art = document.querySelector('[data-testid="article"]');
      const p = art.querySelector('p[data-bid]');
      if (!p) return 0;
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      const t = walker.nextNode();
      if (!t || t.data.trim().length === 0) return 0;
      const len = Math.min(${maxLen}, t.data.length);
      const range = document.createRange();
      range.setStart(t, 0);
      range.setEnd(t, len);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      return len;
    })()`);
    const selectedLength = await selectRange(10);
    await sleep(400);
    check('选中文字后出现标注工具条', await evaluate(cdp, sid, `!!document.querySelector('[data-testid="mark-toolbar"]')`) === true, `${selectedLength} 字`);
    check('系统支持 CSS Highlight API',
      await evaluate(cdp, sid, `!!(CSS.highlights && window.Highlight)`) === true);
    await click(cdp, sid, 'mark-color-yellow');
    await sleep(350);
    const yellowRanges = await evaluate(cdp, sid, `CSS.highlights?.get('mdlego-hl-yellow')?.size ?? 0`);
    check('黄色高亮已绘制到正文', yellowRanges >= 1, `${yellowRanges} 段`);
    await selectRange(12);
    await sleep(350);
    await click(cdp, sid, 'mark-underline');
    await sleep(350);
    check('下划线已绘制',
      (await evaluate(cdp, sid, `CSS.highlights?.get('mdlego-underline')?.size ?? 0`)) >= 1);
    await selectRange(8);
    await sleep(350);
    await click(cdp, sid, 'mark-note');
    await sleep(500);
    check('批注备注面板打开', await evaluate(cdp, sid, `!!document.querySelector('[data-testid="note-sheet"]')`) === true);
    await evaluate(cdp, sid, `(() => {
      const area = document.querySelector('[data-testid="note-input"]');
      if (!area) return false;
      area.value = '这是一条 smoke 批注';
      area.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await click(cdp, sid, 'note-save');
    await sleep(500);
    await click(cdp, sid, 'reader-more');
    await sleep(400);
    await click(cdp, sid, 'open-marks');
    await sleep(600);
    check('批注列表打开', await evaluate(cdp, sid, `!!document.querySelector('[data-testid="marks-sheet"]')`) === true);
    const markItems = await evaluate(cdp, sid, `document.querySelectorAll('[data-testid="mark-item"]').length`);
    check('批注列表列出 3 条', markItems === 3, `${markItems} 条`);
    check('列表显示备注文本', await evaluate(cdp, sid,
      `[...document.querySelectorAll('[data-testid="mark-item"]')].some((e) => e.textContent.includes('smoke 批注'))`) === true);
    await checkLayout(cdp, sid, '批注列表');
    await capture(cdp, sid, 'e2-01-marks-list');
    await click(cdp, sid, 'marks-export');
    await sleep(450);
    // headless 下 Clipboard 权限可能被拒：成功/失败提示都算「导出动作可达」，内容正确性由单测保证
    const exportToast = await evaluate(cdp, sid,
      `document.querySelector('[data-testid="toast"]')?.textContent ?? ''`);
    check('导出触发剪贴板提示', exportToast.includes('批注') || exportToast.includes('复制'), exportToast || '(无提示)');
    await click(cdp, sid, 'marks-close');
    await sleep(500);

    // 刷新后标注仍在（持久化 + 重新打开时重定位）
    await cdp.send('Page.navigate', { url: server.url }, sid);
    await sleep(1000);
    await click(cdp, sid, 'doc-item');
    await sleep(1400);
    const afterReload = await evaluate(cdp, sid, `CSS.highlights?.get('mdlego-hl-yellow')?.size ?? 0`);
    check('刷新后标注仍在（已持久化 + 重定位）', afterReload >= 1, `${afterReload} 段`);

    const tableWrap = await evaluate(cdp, sid,
      `!!document.querySelector('.article .table-wrap table')`);
    check('表格由滚动容器包裹', tableWrap === true);
    check('代码块可横向滚动',
      await evaluate(cdp, sid, `getComputedStyle(document.querySelector('.article pre')).overflowX`) === 'auto');
    check('原文 HTML 未执行',
      await evaluate(cdp, sid, `document.querySelectorAll('.article script, .article iframe').length`) === 0);
    check('阅读工具栏存在', await evaluate(cdp, sid, `!!document.querySelector('[data-testid="reader-bar"]')`) === true);
    check('阅读页隐藏底部导航', await evaluate(cdp, sid, `!document.querySelector('[data-testid="tabbar"]')`) === true);
    check('阅读底栏有进度条与百分比', await evaluate(cdp, sid, `(() => {
      const bar = document.querySelector('[data-testid="reader-progress"]');
      const text = document.querySelector('[data-testid="reader-progress-text"]')?.textContent ?? '';
      return !!bar && /已读 \\d+%/.test(text);
    })()`) === true);
    await checkLayout(cdp, sid, '阅读页');

    await capture(cdp, sid, 'm2-03-reader');

    // ── 顶栏收放（随滚动方向）与沉浸模式 ──
    console.log('\n【顶栏收放 / 收藏】');
    await evaluate(cdp, sid, `window.scrollTo(0, 600); true`);
    await sleep(350);
    const barsAfterDown = await evaluate(cdp, sid, `document.querySelector('.reader-page')?.getAttribute('data-bars')`);
    check('向下滚动后顶栏收起', barsAfterDown === 'hidden', String(barsAfterDown));
    await evaluate(cdp, sid, `window.scrollTo(0, 200); true`);
    await sleep(350);
    const barsAfterUp = await evaluate(cdp, sid, `document.querySelector('.reader-page')?.getAttribute('data-bars')`);
    check('向上滚动后顶栏回来', barsAfterUp === 'shown', String(barsAfterUp));
    await evaluate(cdp, sid, `window.scrollTo(0, 0); true`);
    await sleep(300);

    const bookmarkBefore = await evaluate(cdp, sid,
      `document.querySelector('[data-testid="bookmark-toggle"]')?.getAttribute('aria-pressed')`);
    await click(cdp, sid, 'bookmark-toggle');
    const bookmarkAfter = await evaluate(cdp, sid,
      `document.querySelector('[data-testid="bookmark-toggle"]')?.getAttribute('aria-pressed')`);
    check('收藏按钮切换 aria-pressed', bookmarkBefore === 'false' && bookmarkAfter === 'true',
      `${bookmarkBefore} → ${bookmarkAfter}`);
    await click(cdp, sid, 'bookmark-toggle');

    // ── Aa 排版面板 ──
    console.log('\n【Aa 排版面板】');
    const typesetOpened = await click(cdp, sid, 'open-typeset');
    check('排版面板能打开', typesetOpened === true
      && await evaluate(cdp, sid, `!!document.querySelector('[data-testid="typeset-sheet"]')`) === true);
    await checkLayout(cdp, sid, '排版面板');
    await capture(cdp, sid, 'c-05-typeset');
    const scaleBefore = await evaluate(cdp, sid, `document.documentElement.getAttribute('data-type-scale')`);
    await evaluate(cdp, sid, `(() => {
      const s = document.querySelector('[data-testid="typeset-type-scale"]');
      if (!s) return false;
      s.value = String(Number(s.value) + 1);
      s.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(300);
    const scaleAfter = await evaluate(cdp, sid, `document.documentElement.getAttribute('data-type-scale')`);
    check('Aa 面板改字号即时生效', scaleBefore !== scaleAfter, `${scaleBefore} → ${scaleAfter}`);
    await click(cdp, sid, 'typeset-close');
    check('排版面板能关闭',
      await evaluate(cdp, sid, `!document.querySelector('[data-testid="typeset-sheet"]')`) === true);

    // ── 目录（在「更多」菜单里） ──
    console.log('\n【目录】');
    await click(cdp, sid, 'reader-more');
    check('阅读更多菜单打开', await evaluate(cdp, sid, `!!document.querySelector('[data-testid="menu-panel"]')`) === true);
    const tocOpened = await click(cdp, sid, 'open-toc');
    check('目录抽屉能打开', tocOpened === true);
    const tocCount = await evaluate(cdp, sid, `document.querySelectorAll('[data-testid="toc-item"]').length`);
    check('目录列出标题', tocCount >= 3, `${tocCount} 项`);
    await checkLayout(cdp, sid, '目录抽屉');
    await capture(cdp, sid, 'm2-04-toc');
    await click(cdp, sid, 'toc-drawer-close');

    // ── 搜索 ──
    console.log('\n【单篇搜索】');
    const searchOpened = await click(cdp, sid, 'open-search');
    check('搜索浮层能打开', searchOpened === true);
    await evaluate(cdp, sid, `(() => {
      const i = document.querySelector('[data-testid="search-input"]');
      if (i) { i.value = 'spect'; i.dispatchEvent(new Event('input', { bubbles: true })); }
      return true;
    })()`);
    await sleep(700);
    const hits = await evaluate(cdp, sid, `document.querySelectorAll('[data-testid="search-hit"]').length`);
    check('搜索到命中结果', hits > 0, `${hits} 处`);
    await checkLayout(cdp, sid, '搜索浮层');
    await capture(cdp, sid, 'm2-05-search');
    await click(cdp, sid, 'search-close');

    // ── 阶段 C 新 tab：搜索 / 统计 ──
    console.log('\n【搜索 tab（全库搜索）】');
    await evaluate(cdp, sid, `location.hash = '#/search'; true`);
    await sleep(600);
    check('搜索 tab 挂载', await evaluate(cdp, sid, `!!document.querySelector('[data-testid="search-page"]')`) === true);
    check('搜索 tab 高亮的是搜索', await evaluate(cdp, sid, `(() => {
      const nav = document.querySelector('[data-testid="tabbar"]');
      return nav?.querySelector('[aria-current="page"]')?.getAttribute('data-testid') === 'tab-search';
    })()`) === true);
    const libraryHits = await evaluate(cdp, sid, `(async () => {
      const input = document.querySelector('[data-testid="library-search-input"]');
      if (!input) return -1;
      input.value = 'spect';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 600));
      return document.querySelectorAll('[data-testid="library-search-hit"]').length;
    })()`);
    check('全库搜索有命中', libraryHits > 0, `${libraryHits} 条`);
    check('搜索结果按文档分组', await evaluate(cdp, sid,
      `document.querySelectorAll('[data-testid="library-search-group"]').length > 0`) === true);
    check('搜索范围 chip 存在', await evaluate(cdp, sid,
      `!!document.querySelector('[data-testid="search-scope-all"]') && !!document.querySelector('[data-testid="search-scope-favorites"]')`) === true);
    await click(cdp, sid, 'search-scope-favorites');
    await sleep(500);
    check('仅收藏范围有明确文案', await evaluate(cdp, sid,
      `document.querySelector('[data-testid="library-search-hint"]')?.textContent?.includes('收藏')`) === true);
    await click(cdp, sid, 'search-scope-all');
    await sleep(400);
    await checkLayout(cdp, sid, '搜索 tab');
    await capture(cdp, sid, 'c-01-search-tab');

    console.log('\n【统计 tab】');
    await evaluate(cdp, sid, `location.hash = '#/stats'; true`);
    await sleep(600);
    check('统计 tab 挂载', await evaluate(cdp, sid,
      `!!document.querySelector('[data-testid="stats"]') || !!document.querySelector('[data-testid="stats-empty"]')`) === true);
    await checkLayout(cdp, sid, '统计 tab');
    await capture(cdp, sid, 'c-02-stats-tab');

    // 端到端：刚才真的读过一篇（≥3 秒），会话应已落库并算出统计
    let statsToday = '';
    for (let i = 0; i < 20 && statsToday === ''; i++) {
      statsToday = await evaluate(cdp, sid,
        `document.querySelector('[data-testid="stats-today"]')?.textContent ?? ''`);
      if (statsToday === '') await sleep(150);
    }
    check('统计页出现阅读时长（会话已落库）', statsToday.length > 0, statsToday || '(空状态)');
    check('统计页有 7 日柱状图', await evaluate(cdp, sid, `!!document.querySelector('[data-testid="stats-chart"]')`) === true);

    // ── 阶段 E4：查词卡片 / 生词本 / 查词历史 ──
    console.log('\n【查词与生词本】');
    // 上一段停在统计 tab，先回到书架再打开文档（查词需要正文）
    await evaluate(cdp, sid, `location.hash = '#/'; true`);
    await sleep(600);
    await click(cdp, sid, 'doc-item');
    await sleep(1100);
    const selectNeedle = async (needle) => evaluate(cdp, sid, `(() => {
      const art = document.querySelector('[data-testid="article"]');
      const walker = document.createTreeWalker(art, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const at = node.data.indexOf(${JSON.stringify(needle)});
        if (at >= 0) {
          const range = document.createRange();
          range.setStart(node, at);
          range.setEnd(node, at + ${needle.length});
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          document.dispatchEvent(new Event('selectionchange'));
          return true;
        }
      }
      return false;
    })()`);
    check('选中单词 inspect', (await selectNeedle('inspect')) === true);
    await sleep(450);
    await click(cdp, sid, 'mark-lookup');
    await sleep(1200);
    check('查词卡片打开', await evaluate(cdp, sid,
      `!!document.querySelector('[data-testid="lookup-card"]')`) === true);
    check('卡片显示单词与释义', await evaluate(cdp, sid, `(() => {
      const word = document.querySelector('[data-testid="lookup-word"]')?.textContent ?? '';
      const translation = document.querySelector('[data-testid="lookup-translation"]')?.textContent ?? '';
      return word.toLowerCase() === 'inspect' && translation.length > 0;
    })()`) === true);
    check('查词卡片是玻璃底面板', await evaluate(cdp, sid,
      `!!document.querySelector('[data-testid="lookup-card"] .lookup-panel.glass')`) === true);
    await capture(cdp, sid, 'e4-01-lookup-card');
    await click(cdp, sid, 'lookup-save-word');
    await sleep(500);
    check('加入生词本有提示', await evaluate(cdp, sid,
      `(document.querySelector('[data-testid="toast"]')?.textContent ?? '').includes('生词本')`) === true);
    await click(cdp, sid, 'lookup-close');
    await sleep(500);

    await evaluate(cdp, sid, `location.hash = '#/settings'; true`);
    await sleep(900);
    await click(cdp, sid, 'settings-section-lookup');
    await sleep(500);
    check('设置页显示生词本数量', await evaluate(cdp, sid,
      `document.querySelector('[data-testid="settings-wordbook-open"]')?.textContent?.includes('1')`) === true);
    check('设置页显示查词历史数量', await evaluate(cdp, sid,
      `document.querySelector('[data-testid="settings-history-open"]')?.textContent?.includes('1')`) === true);
    await click(cdp, sid, 'settings-wordbook-open');
    await sleep(800);
    check('生词本面板打开', await evaluate(cdp, sid,
      `!!document.querySelector('[data-testid="wordbook-sheet"]')`) === true);
    check('生词本含 inspect', await evaluate(cdp, sid,
      `[...document.querySelectorAll('[data-testid="wordbook-item"]')].some((e) => e.getAttribute('data-word') === 'inspect')`) === true);
    await checkLayout(cdp, sid, '生词本');
    await capture(cdp, sid, 'e4-02-wordbook');
    await click(cdp, sid, 'wordbook-tab-history');
    await sleep(500);
    check('查词历史含 inspect', await evaluate(cdp, sid,
      `[...document.querySelectorAll('[data-testid="history-item"]')].some((e) => e.getAttribute('data-word') === 'inspect')`) === true);
    await click(cdp, sid, 'wordbook-close');
    await sleep(500);

    // ── 返回书架 & 设置 ──
    console.log('\n【返回与设置】');
    await evaluate(cdp, sid, `location.hash = '#/'; true`);
    await sleep(400);
    await click(cdp, sid, 'doc-item');
    await sleep(900);
    await click(cdp, sid, 'back-to-shelf');
    await sleep(400);
    check('返回书架', await evaluate(cdp, sid, `!!document.querySelector('[data-testid="shelf"]')`) === true);

    await evaluate(cdp, sid, `location.hash = '#/settings'; true`);
    await sleep(700);
    const settingsMenu = await evaluate(cdp, sid, `(() => {
      const panel = document.querySelector('[data-testid="settings-panel"]');
      const sheet = document.querySelector('.settings-menu__sheet');
      const panelRect = panel?.getBoundingClientRect();
      const sheetRect = sheet?.getBoundingClientRect();
      return {
        menu: !!document.querySelector('[data-testid="settings-menu"]'),
        items: ['reading', 'appearance', 'lookup', 'data', 'backup', 'about'].filter((id) => !!document.querySelector('[data-testid="settings-section-' + id + '"]')).length,
        inlineControls: !!document.querySelector('[data-testid="theme-slate"]') || !!document.querySelector('[data-testid="eye-care-switch"]'),
        title: document.querySelector('[data-testid="app-title"]')?.textContent ?? '',
        groups: document.querySelectorAll('.settings-menu__group-title').length,
        sheetLeft: sheetRect ? Math.round(sheetRect.left) : -1,
        sheetRight: sheetRect ? Math.round(window.innerWidth - sheetRect.right) : -1,
        aligned: panelRect && sheetRect ? Math.abs(panelRect.left - sheetRect.left) < 1 && Math.abs(panelRect.right - sheetRect.right) < 1 : false,
      };
    })()`);
    check('设置首页改为分组分类菜单，不再把全部控件堆在一页',
      settingsMenu.menu && settingsMenu.items === 6 && !settingsMenu.inlineControls && settingsMenu.title === '设置'
      && settingsMenu.groups === 2 && settingsMenu.aligned
      && settingsMenu.sheetLeft <= 18 && settingsMenu.sheetRight <= 18,
      JSON.stringify(settingsMenu));
    await checkLayout(cdp, sid, '设置页·分类菜单');
    await capture(cdp, sid, 'm2-06-settings');
    await click(cdp, sid, 'settings-section-about');
    await sleep(500);
    check('设置二级页显示分组标题', await evaluate(cdp, sid,
      `document.querySelector('[data-testid="app-title"]')?.textContent === '关于与更新'`) === true);
    const version = await evaluate(cdp, sid, `document.querySelector('[data-testid="build-version"]')?.textContent ?? ''`);
    // 允许语义化预发布段：1.0.0-rc.2（此前只认 x.y.z，rc 版本会被误报）
    check('设置页显示版本号', /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version), version);
    const buildId = await evaluate(cdp, sid, `document.querySelector('[data-testid="build-id"]')?.textContent ?? ''`);
    check('设置页显示构建指纹', buildId.length > 5, buildId);
    await checkLayout(cdp, sid, '设置页·关于与更新');
    await click(cdp, sid, 'back-home');
    await sleep(450);
    check('设置二级页返回分类菜单', await evaluate(cdp, sid,
      `!!document.querySelector('[data-testid="settings-menu"]') && document.querySelector('[data-testid="app-title"]')?.textContent === '设置'`) === true);

    // ── 阶段 E3：备份与恢复 ──
    console.log('\n【备份与恢复】');
    await click(cdp, sid, 'settings-section-backup');
    await sleep(500);
    check('设置页有备份入口', await evaluate(cdp, sid,
      `!!document.querySelector('[data-testid="settings-backup-export"]') && !!document.querySelector('[data-testid="settings-backup-import"]')`) === true);
    const backupLayout = await evaluate(cdp, sid, `(() => {
      const panel = document.querySelector('[data-testid="settings-panel"]');
      const card = document.querySelector('.settings-section');
      const panelRect = panel?.getBoundingClientRect();
      const cardRect = card?.getBoundingClientRect();
      return {
        lead: document.querySelector('.settings-lead')?.textContent ?? '',
        sectionTitle: document.querySelector('.settings-section__title')?.textContent?.trim() ?? '',
        appTitle: document.querySelector('[data-testid="app-title"]')?.textContent ?? '',
        aligned: panelRect && cardRect ? Math.abs(panelRect.left - cardRect.left) < 1 && Math.abs(panelRect.right - cardRect.right) < 1 : false,
        cardLeft: cardRect ? Math.round(cardRect.left) : -1,
      };
    })()`);
    check('设置二级页使用整宽纸面卡片且不重复顶栏标题',
      backupLayout.lead.length > 0 && backupLayout.sectionTitle.length > 0
      && backupLayout.sectionTitle !== backupLayout.appTitle
      && backupLayout.aligned && backupLayout.cardLeft <= 18,
      JSON.stringify(backupLayout));
    await checkLayout(cdp, sid, '设置页·备份');
    await capture(cdp, sid, 'e3-01-backup-section');
    await click(cdp, sid, 'backup-export');
    await sleep(800);
    const backupExportToast = await evaluate(cdp, sid,
      `document.querySelector('[data-testid="toast"]')?.textContent ?? ''`);
    check('导出备份有明确提示', backupExportToast.includes('备份'), backupExportToast || '(无提示)');
    const backupText = await evaluate(cdp, sid, `(async () => {
      try { return await navigator.clipboard.readText(); } catch (error) { return 'ERR:' + String(error); }
    })()`);
    check('备份可从剪贴板读回', typeof backupText === 'string' && backupText.includes('"format": "mdlego-backup"'),
      typeof backupText === 'string' ? backupText.slice(0, 26) : '(非字符串)');
    check('备份含文档/批注/设置字段',
      backupText.includes('"docs"') && backupText.includes('"marks"') && backupText.includes('"settings"') === true);
    check('备份为 schemaVersion 2 且含生词本字段',
      backupText.includes('"schemaVersion": 2') && backupText.includes('"vocabulary"') === true);
    await click(cdp, sid, 'backup-import-clipboard');
    await sleep(700);
    check('恢复前弹确认层', await evaluate(cdp, sid,
      `!!document.querySelector('[data-testid="restore-confirm"]')`) === true);
    await capture(cdp, sid, 'e3-02-restore-confirm');
    await click(cdp, sid, 'restore-confirm');
    await sleep(1200);
    const restoredToast = await evaluate(cdp, sid,
      `document.querySelector('[data-testid="toast"]')?.textContent ?? ''`);
    check('恢复后有明确提示', restoredToast.includes('已恢复'), restoredToast || '(无提示)');
    await evaluate(cdp, sid, `location.hash = '#/'; true`);
    await sleep(800);
    const restoredDocs = await evaluate(cdp, sid,
      `document.querySelectorAll('[data-testid="doc-item"]').length`);
    check('恢复后文档仍在（往返一致）', restoredDocs === 1, `${restoredDocs} 篇`);

    // 损坏备份必须被拒绝，而不是写坏本机
    await evaluate(cdp, sid, `(async () => {
      try { await navigator.clipboard.writeText('not a json'); } catch {}
      return true;
    })()`);
    await evaluate(cdp, sid, `location.hash = '#/settings'; true`);
    await sleep(700);
    await click(cdp, sid, 'settings-section-backup');
    await sleep(450);
    await click(cdp, sid, 'backup-import-clipboard');
    await sleep(700);
    const invalidToast = await evaluate(cdp, sid,
      `document.querySelector('[data-testid="toast"]')?.textContent ?? ''`);
    check('损坏备份被拒绝并说明原因', invalidToast.includes('JSON'), invalidToast || '(无提示)');
    check('拒绝后没有出现恢复确认层', await evaluate(cdp, sid,
      `!document.querySelector('[data-testid="restore-confirm"]')`) === true);

    // ── 阶段 E5：编辑原文 ──
    console.log('\n【编辑原文】');
    await evaluate(cdp, sid, `location.hash = '#/'; true`);
    await sleep(600);
    await click(cdp, sid, 'doc-item');
    await sleep(1100);
    await click(cdp, sid, 'reader-more');
    await sleep(400);
    await click(cdp, sid, 'open-editor');
    await sleep(900);
    check('编辑器打开', await evaluate(cdp, sid,
      `!!document.querySelector('[data-testid="editor-page"]')`) === true);
    const originalLength = await evaluate(cdp, sid,
      `document.querySelector('[data-testid="editor-input"]')?.value.length ?? 0`);
    check('编辑器载入原文', originalLength > 100, `${originalLength} 字`);
    await evaluate(cdp, sid, `(() => {
      const input = document.querySelector('[data-testid="editor-input"]');
      if (!input) return false;
      input.value += '\\n\\n## smoke 追加标题\\n\\n编辑保存验证。';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(300);
    check('输入后出现未保存标记', await evaluate(cdp, sid,
      `document.querySelector('[data-testid="editor-dirty"]')?.textContent?.includes('未保存')`) === true);
    await click(cdp, sid, 'editor-tab-preview');
    await sleep(600);
    check('实时预览显示新内容', await evaluate(cdp, sid,
      `(document.querySelector('[data-testid="editor-preview"]')?.textContent ?? '').includes('smoke 追加标题')`) === true);
    await capture(cdp, sid, 'e56-01-editor');
    await click(cdp, sid, 'editor-save');
    await sleep(900);
    // 浏览器里拿不到原文件 → 弹「没有可写回的原文件」，选择存为应用内副本
    check('无原文件时弹保存方式选择', await evaluate(cdp, sid,
      `!!document.querySelector('[data-testid="editor-save-copy"]')`) === true);
    await capture(cdp, sid, 'e56-02-save-dialog');
    await click(cdp, sid, 'editor-save-copy');
    await sleep(900);
    check('已存为应用内副本', await evaluate(cdp, sid,
      `(document.querySelector('[data-testid="toast"]')?.textContent ?? '').includes('副本')`) === true);
    // 保存副本后回到阅读页；再返回书架确认新文档已落库
    if (await evaluate(cdp, sid, `!!document.querySelector('[data-testid="back-to-shelf"]')`)) {
      await click(cdp, sid, 'back-to-shelf');
      await sleep(700);
    }
    if (!(await evaluate(cdp, sid, `!!document.querySelector('[data-testid="shelf"]')`))) {
      await evaluate(cdp, sid, `location.hash = '#/'; true`);
      await sleep(700);
    }
    const docCountAfterCopy = await evaluate(cdp, sid,
      `document.querySelectorAll('[data-testid="doc-item"]').length`);
    check('副本出现在书架', docCountAfterCopy >= 2, `${docCountAfterCopy} 篇`);

    // ── 阶段 E6：朗读 / 护眼 / 导出 HTML ──
    console.log('\n【阅读增强】');
    await evaluate(cdp, sid, `location.hash = '#/settings'; true`);
    await sleep(900);
    await click(cdp, sid, 'settings-section-reading');
    await sleep(500);
    await click(cdp, sid, 'eye-care-switch');
    await sleep(500);
    check('护眼模式写入 html 属性', await evaluate(cdp, sid,
      `document.documentElement.getAttribute('data-eyecare') === '1'`) === true);
    await capture(cdp, sid, 'e56-03-eyecare');
    await click(cdp, sid, 'eye-care-switch');
    await sleep(400);
    check('护眼模式可关闭', await evaluate(cdp, sid,
      `!document.documentElement.hasAttribute('data-eyecare')`) === true);

    await evaluate(cdp, sid, `location.hash = '#/'; true`);
    await sleep(700);
    await click(cdp, sid, 'doc-item');
    await sleep(1100);
    await click(cdp, sid, 'reader-more');
    await sleep(400);
    await click(cdp, sid, 'reader-tts');
    await sleep(1200);
    const ttsState = await evaluate(cdp, sid, `(() => ({
      bar: !!document.querySelector('[data-testid="tts-bar"]'),
      toast: document.querySelector('[data-testid="toast"]')?.textContent ?? '',
    }))()`);
    check('朗读播放条出现或明确提示不支持',
      ttsState.bar === true || ttsState.toast.includes('不支持') || ttsState.toast.includes('朗读'), JSON.stringify(ttsState));
    await capture(cdp, sid, 'e56-04-tts');
    await evaluate(cdp, sid, `(() => {
      const stop = document.querySelector('[data-testid="tts-stop"]');
      if (stop) stop.click();
      return true;
    })()`);
    await sleep(400);

    await click(cdp, sid, 'reader-more');
    await sleep(400);
    await click(cdp, sid, 'reader-export-html');
    await sleep(900);
    check('导出 HTML 有明确提示', await evaluate(cdp, sid,
      `(document.querySelector('[data-testid="toast"]')?.textContent ?? '').includes('HTML')`) === true);
    await click(cdp, sid, 'reader-more');
    await sleep(400);
    check('打印/PDF 入口存在', await evaluate(cdp, sid,
      `!!document.querySelector('[data-testid="reader-print"]')`) === true);
    await evaluate(cdp, sid, `document.querySelector('[data-testid="menu-panel"]')?.remove(); true`);

    // ── PDF 导入与阅读 ──────────────────────────────────────────
    console.log('\n【PDF 导入与阅读】');
    await evaluate(cdp, sid, `document.querySelector('[data-testid="back-to-shelf"]')?.click(); true`);
    await sleep(900);
    await click(cdp, sid, 'import-file');
    await sleep(300);
    const { root: pdfDomRoot } = await cdp.send('DOM.getDocument', {}, sid);
    const { nodeId: pdfInputId } = await cdp.send(
      'DOM.querySelector',
      { nodeId: pdfDomRoot.nodeId, selector: 'input[type=file]' },
      sid,
    );
    if (!pdfInputId) throw new Error('PDF 导入未创建文件输入框');
    await cdp.send('DOM.setFileInputFiles', { files: [SAMPLE_PDF], nodeId: pdfInputId }, sid);
    await sleep(1600);

    const pdfCardFound = await evaluate(cdp, sid,
      `!![...document.querySelectorAll('[data-testid="doc-item"]')].find((el) => (el.textContent ?? '').includes('smoke-sample'))`);
    check('PDF 导入后出现在书架', pdfCardFound === true);

    await evaluate(cdp, sid, `(() => {
      const card = [...document.querySelectorAll('[data-testid="doc-item"]')].find((el) => (el.textContent ?? '').includes('smoke-sample'));
      if (card) card.click();
      return !!card;
    })()`);
    await sleep(2400);
    await evaluate(cdp, sid, `(async () => {
      for (let i = 0; i < 30; i++) {
        if (document.querySelector('[data-testid="shell"]')?.getAttribute('data-content') === 'text') return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    })()`);

    const textState = await evaluate(cdp, sid, `(() => {
      const root = document.querySelector('[data-testid="shell"]');
      const sections = [...document.querySelectorAll('.pdf-text__page')];
      return {
        content: root?.getAttribute('data-content') ?? '',
        layout: root?.getAttribute('data-layout') ?? '',
        prog: document.querySelector('[data-testid="pdf-progress-text"]')?.textContent ?? '',
        sections: sections.length,
        text: sections.map((s) => s.innerText ?? '').join('\\n'),
        visibleText: document.querySelector('.pdf-text')?.hidden === false,
      };
    })()`);
    check('PDF 阅读页识别页数', textState.prog.includes('第 1 / 2 页'), textState.prog);
    check('PDF 自动进入文本重排模式', textState.content === 'text' && textState.visibleText && textState.sections === 2,
      JSON.stringify({ content: textState.content, visibleText: textState.visibleText, sections: textState.sections }));
    check('PDF 文本重排：标题与跨行段落正确重建',
      textState.text.includes('Chapter One')
      && textState.text.includes('Chapter Two')
      && textState.text.includes('next line and joins into one readable paragraph')
      && textState.text.includes('First item of the list'),
      textState.text.replace(/\n+/g, ' / ').slice(0, 160));
    await checkLayout(cdp, sid, 'PDF 文本重排（连续滚动）');

    const fontBefore = await evaluate(cdp, sid,
      `parseFloat(getComputedStyle(document.querySelector('.pdf-text')).fontSize)`);
    await click(cdp, sid, 'pdf-zoom-in');
    await sleep(450);
    const textZoom = await evaluate(cdp, sid, `({
      label: document.querySelector('[data-testid="pdf-zoom-label"]')?.textContent ?? '',
      font: parseFloat(getComputedStyle(document.querySelector('.pdf-text')).fontSize),
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
    })`);
    check('PDF 文本重排：放大改为字号重排而非放大位图',
      textZoom.label === '125%' && textZoom.font > fontBefore && textZoom.scrollW <= textZoom.innerW + 1,
      JSON.stringify({ before: fontBefore, ...textZoom }));
    await click(cdp, sid, 'pdf-zoom-label');
    await sleep(350);
    check('PDF 文本重排：点缩放标签回到 100%', await evaluate(cdp, sid,
      `document.querySelector('[data-testid="pdf-zoom-label"]')?.textContent === '100%'`) === true);

    await click(cdp, sid, 'pdf-mode');
    await sleep(300);
    await click(cdp, sid, 'pdf-content-page');
    await sleep(1000);
    const pdfState = await evaluate(cdp, sid, `(() => {
      const pages = [...document.querySelectorAll('[data-testid^="pdf-page-"]')];
      const canvas = document.querySelector('[data-testid="pdf-page-1"] canvas');
      return {
        content: document.querySelector('[data-testid="shell"]')?.getAttribute('data-content') ?? '',
        prog: document.querySelector('[data-testid="pdf-progress-text"]')?.textContent ?? '',
        pageSlots: pages.length,
        rendered: pages.filter((s) => s.getAttribute('data-rendered') === '1').length,
        canvasW: canvas ? canvas.width : 0,
        zoom: document.querySelector('[data-testid="pdf-zoom-label"]')?.textContent ?? '',
        layout: document.querySelector('[data-testid="shell"]')?.getAttribute('data-layout') ?? '',
      };
    })()`);
    check('PDF 可切回原版页面', pdfState.content === 'page' && pdfState.prog.includes('第 1 / 2 页'), pdfState.content);
    check('PDF 首页画布已渲染', pdfState.pageSlots === 2 && pdfState.rendered >= 1 && pdfState.canvasW > 0,
      JSON.stringify(pdfState));
    await checkLayout(cdp, sid, 'PDF 阅读页（连续滚动）');

    await click(cdp, sid, 'pdf-zoom-in');
    await sleep(500);
    check('PDF 放大按钮生效', await evaluate(cdp, sid,
      `document.querySelector('[data-testid="pdf-zoom-label"]')?.textContent === '125%'`) === true);
    await click(cdp, sid, 'pdf-zoom-label');
    await sleep(400);

    // 连续点击加号：滚动锚点修正后底栏不能被自动收起
    const rapidZoom = await evaluate(cdp, sid, `(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const root = document.querySelector('[data-testid="shell"]');
      window.scrollTo(0, 160);
      await sleep(400);
      const barsAfterScroll = root?.getAttribute('data-bars');
      const stage = document.querySelector('.pdf-stage');
      const fire = (type) => stage.dispatchEvent(new PointerEvent(type, {
        pointerId: 901, pointerType: 'touch', clientX: 200, clientY: 260, bubbles: true,
      }));
      fire('pointerdown');
      fire('pointerup');
      await sleep(400);
      const barsAfterTap = root?.getAttribute('data-bars');
      const plus = document.querySelector('[data-testid="pdf-zoom-in"]');
      const steps = [];
      for (let i = 0; i < 2; i += 1) {
        plus.click();
        await sleep(120);
        steps.push({
          label: document.querySelector('[data-testid="pdf-zoom-label"]')?.textContent ?? '',
          bars: root?.getAttribute('data-bars') ?? '',
        });
      }
      await sleep(700);
      return {
        barsAfterScroll, barsAfterTap, steps,
        finalLabel: document.querySelector('[data-testid="pdf-zoom-label"]')?.textContent ?? '',
        finalBars: root?.getAttribute('data-bars') ?? '',
      };
    })()`);
    check('PDF 连续点击加号缩放不会收起底栏',
      rapidZoom.finalLabel === '150%' && rapidZoom.finalBars === 'shown'
      && rapidZoom.barsAfterTap === 'shown'
      && rapidZoom.steps.every((s) => s.bars === 'shown'),
      JSON.stringify(rapidZoom));
    await click(cdp, sid, 'pdf-zoom-label');
    await sleep(450);
    await evaluate(cdp, sid, `window.scrollTo(0, 0); true`);
    await sleep(500);

    // 双指捏合：预览只 transform 触点所在页，布局/滚动不变；松手后提交并保留旧画布直到新画布就绪
    const pagePinch = await evaluate(cdp, sid, `(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const raf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null))));
      const root = document.querySelector('[data-testid="shell"]');
      const stage = document.querySelector('.pdf-stage');
      const slot = document.querySelector('[data-testid="pdf-page-1"]');
      const r = slot.getBoundingClientRect();
      const fx = r.left + r.width / 2;
      const fy = Math.min(window.innerHeight - 140, Math.max(180, r.top + r.height / 2));
      const fire = (type, id, x, y) => stage.dispatchEvent(new PointerEvent(type, {
        pointerId: id, pointerType: 'touch', clientX: x, clientY: y, bubbles: true,
      }));
      const widthsBefore = [...document.querySelectorAll('.pdf-slot')].map((s) => s.style.width);
      const yBefore = Math.round(window.scrollY);
      fire('pointerdown', 911, fx - 40, fy);
      fire('pointerdown', 912, fx + 40, fy);
      await raf();
      fire('pointermove', 911, fx - 60, fy + 10);
      fire('pointermove', 912, fx + 60, fy + 10);
      await raf();
      await sleep(60);
      const active = document.querySelector('[data-pinch-active="1"]');
      const during = {
        pinching: root?.getAttribute('data-pinching') ?? '',
        activePage: active?.getAttribute('data-page') ?? '',
        transform: active?.style.transform ?? '',
        widths: [...document.querySelectorAll('.pdf-slot')].map((s) => s.style.width),
        y: Math.round(window.scrollY),
        bars: root?.getAttribute('data-bars') ?? '',
        zoom: document.querySelector('[data-testid="pdf-zoom-label"]')?.textContent ?? '',
      };
      fire('pointerup', 911, fx - 60, fy + 10);
      fire('pointerup', 912, fx + 60, fy + 10);
      const immediate = {
        pinching: root?.getAttribute('data-pinching') ?? '',
        rendered: slot.getAttribute('data-rendered') ?? '',
        canvasW: slot.querySelector('canvas')?.width ?? 0,
      };
      await sleep(700);
      const after = {
        pinching: root?.getAttribute('data-pinching') ?? '',
        activeCount: document.querySelectorAll('[data-pinch-active]').length,
        zoom: document.querySelector('[data-testid="pdf-zoom-label"]')?.textContent ?? '',
        prog: document.querySelector('[data-testid="pdf-progress-text"]')?.textContent ?? '',
        width: document.querySelector('[data-testid="pdf-page-1"]')?.style.width ?? '',
        rendered: document.querySelector('[data-testid="pdf-page-1"]')?.getAttribute('data-rendered') ?? '',
        canvasW: document.querySelector('[data-testid="pdf-page-1"] canvas')?.width ?? 0,
      };
      return { widthsBefore, yBefore, during, immediate, after };
    })()`);
    check('PDF 双指捏合：仅当前页平滑缩放预览，不重排整篇文档',
      pagePinch.during.pinching === '1' && pagePinch.during.activePage === '1'
      && pagePinch.during.transform.includes('scale(1.5)')
      && pagePinch.during.zoom === '150%'
      && JSON.stringify(pagePinch.during.widths) === JSON.stringify(pagePinch.widthsBefore)
      && pagePinch.during.y === pagePinch.yBefore
      && pagePinch.during.bars === 'shown',
      JSON.stringify(pagePinch.during));
    check('PDF 双指捏合松手后提交并保持画布不空白',
      pagePinch.immediate.rendered === '1' && pagePinch.immediate.canvasW > 0
      && pagePinch.after.pinching === '' && pagePinch.after.activeCount === 0
      && pagePinch.after.zoom === '150%' && pagePinch.after.prog.includes('第 1 / 2 页')
      && parseInt(pagePinch.after.width, 10) > parseInt(pagePinch.widthsBefore[0], 10)
      && pagePinch.after.rendered === '1' && pagePinch.after.canvasW > 0,
      JSON.stringify({ immediate: pagePinch.immediate, after: pagePinch.after }));
    await click(cdp, sid, 'pdf-zoom-label');
    await sleep(500);
    await evaluate(cdp, sid, `window.scrollTo(0, 0); true`);
    await sleep(500);

    await click(cdp, sid, 'pdf-mode');
    await sleep(300);
    await click(cdp, sid, 'pdf-mode-single');
    await sleep(700);
    check('PDF 切到单页阅读', await evaluate(cdp, sid,
      `document.querySelector('[data-testid="shell"]')?.getAttribute('data-layout') === 'single'`) === true);
    await click(cdp, sid, 'pdf-next');
    await sleep(600);
    const pdfPage2 = await evaluate(cdp, sid,
      `document.querySelector('[data-testid="pdf-progress-text"]')?.textContent ?? ''`);
    check('PDF 单页翻到第 2 页', pdfPage2.includes('第 2 / 2 页'), pdfPage2);
    await checkLayout(cdp, sid, 'PDF 阅读页（单页）');
    await capture(cdp, sid, 'pdf-01-reader-single');

    await click(cdp, sid, 'pdf-mode');
    await sleep(300);
    await click(cdp, sid, 'pdf-content-text');
    await sleep(700);
    const textSingle = await evaluate(cdp, sid, `(() => {
      const root = document.querySelector('[data-testid="shell"]');
      const visible = [...document.querySelectorAll('.pdf-text__page')].filter((s) => !s.hidden);
      return {
        content: root?.getAttribute('data-content') ?? '',
        layout: root?.getAttribute('data-layout') ?? '',
        prog: document.querySelector('[data-testid="pdf-progress-text"]')?.textContent ?? '',
        visiblePages: visible.map((s) => s.getAttribute('data-page')),
        text: visible.map((s) => s.innerText ?? '').join('\\n'),
      };
    })()`);
    check('PDF 文本重排支持单页模式且保持当前页',
      textSingle.content === 'text' && textSingle.layout === 'single'
      && textSingle.visiblePages.length === 1 && textSingle.visiblePages[0] === '2'
      && textSingle.text.includes('Chapter Two') && textSingle.prog.includes('第 2 / 2 页'),
      JSON.stringify({ content: textSingle.content, layout: textSingle.layout, visible: textSingle.visiblePages, prog: textSingle.prog }));

    await click(cdp, sid, 'pdf-mode');
    await sleep(300);
    await click(cdp, sid, 'pdf-mode-scroll');
    await sleep(500);
    const textScroll = await evaluate(cdp, sid, `(() => ({
      layout: document.querySelector('[data-testid="shell"]')?.getAttribute('data-layout') ?? '',
      visible: [...document.querySelectorAll('.pdf-text__page')].filter((s) => !s.hidden).length,
      textAll: [...document.querySelectorAll('.pdf-text__page')].map((s) => s.innerText ?? '').join('\\n'),
    }))()`);
    check('PDF 文本重排连续滚动展示全部页面',
      textScroll.layout === 'scroll' && textScroll.visible === 2
      && textScroll.textAll.includes('Chapter One') && textScroll.textAll.includes('Chapter Two'),
      JSON.stringify({ layout: textScroll.layout, visible: textScroll.visible }));
    await checkLayout(cdp, sid, 'PDF 文本重排（切回连续滚动）');

    // 文本重排捏合：预览阶段不改字号不重排，松手后一次性提交字号重排
    const textPinch = await evaluate(cdp, sid, `(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const raf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null))));
      window.scrollTo(0, 0);
      await sleep(400);
      const root = document.querySelector('[data-testid="shell"]');
      const stage = document.querySelector('.pdf-stage');
      const textEl = document.querySelector('.pdf-text');
      const section = document.querySelector('[data-testid="pdf-text-page-1"]');
      const r = section.getBoundingClientRect();
      const fx = r.left + r.width / 2;
      const fy = Math.min(window.innerHeight - 160, Math.max(140, r.top + 120));
      const fire = (type, id, x, y) => stage.dispatchEvent(new PointerEvent(type, {
        pointerId: id, pointerType: 'touch', clientX: x, clientY: y, bubbles: true,
      }));
      const before = {
        fs: parseFloat(getComputedStyle(textEl).fontSize),
        zoom: document.querySelector('[data-testid="pdf-zoom-label"]')?.textContent ?? '',
      };
      fire('pointerdown', 921, fx - 40, fy);
      fire('pointerdown', 922, fx + 40, fy);
      await raf();
      fire('pointermove', 921, fx - 60, fy);
      fire('pointermove', 922, fx + 60, fy);
      await raf();
      await sleep(60);
      const active = document.querySelector('[data-pinch-active="1"]');
      const during = {
        pinching: root?.getAttribute('data-pinching') ?? '',
        fs: parseFloat(getComputedStyle(textEl).fontSize),
        transform: active?.style.transform ?? '',
        activePage: active?.getAttribute('data-page') ?? '',
        zoom: document.querySelector('[data-testid="pdf-zoom-label"]')?.textContent ?? '',
      };
      fire('pointerup', 921, fx - 60, fy);
      fire('pointerup', 922, fx + 60, fy);
      await sleep(500);
      const after = {
        pinching: root?.getAttribute('data-pinching') ?? '',
        fs: parseFloat(getComputedStyle(textEl).fontSize),
        zoom: document.querySelector('[data-testid="pdf-zoom-label"]')?.textContent ?? '',
        overflowX: document.documentElement.scrollWidth + '/' + window.innerWidth,
      };
      return { before, during, after };
    })()`);
    check('PDF 文本重排捏合：预览不实时重排，松手后提交字号',
      textPinch.before.zoom === '100%'
      && textPinch.during.pinching === '1'
      && textPinch.during.activePage === '1'
      && textPinch.during.transform.includes('scale(1.5)')
      && textPinch.during.fs === textPinch.before.fs
      && textPinch.after.pinching === ''
      && textPinch.after.zoom === '150%'
      && textPinch.after.fs > textPinch.before.fs,
      JSON.stringify(textPinch));
    await checkLayout(cdp, sid, 'PDF 文本重排捏合后');
    await capture(cdp, sid, 'pdf-02-text-scroll');

    // ── PDF 自由涂鸦批注：颜色/粗细、预览、撤销、清空与刷新后记忆 ──
    await click(cdp, sid, 'pdf-zoom-label');
    await sleep(500);
    await evaluate(cdp, sid, `window.scrollTo(0, 0); true`);
    await sleep(500);
    await click(cdp, sid, 'pdf-pen-toggle');
    await sleep(250);
    await click(cdp, sid, 'pdf-pen-color-blue');
    await click(cdp, sid, 'pdf-pen-size-thick');
    await sleep(150);
    const textInkDraw = await evaluate(cdp, sid, `(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const root = document.querySelector('[data-testid="shell"]');
      const stage = document.querySelector('.pdf-stage');
      const section = document.querySelector('[data-testid="pdf-text-page-1"]');
      const blocks = [...section.querySelectorAll('[data-text-block]')];
      const block = blocks.find((b) => {
        const r = b.getBoundingClientRect();
        return r.top > 130 && r.bottom < window.innerHeight - 170;
      }) ?? blocks[0];
      const r = block.getBoundingClientRect();
      const x0 = r.left + Math.min(r.width * 0.2, 80);
      const y0 = r.top + Math.min(r.height / 2, 18);
      const fire = (type, x, y) => stage.dispatchEvent(new PointerEvent(type, {
        pointerId: 931, pointerType: 'touch', clientX: x, clientY: y, bubbles: true, cancelable: true,
      }));
      fire('pointerdown', x0, y0);
      fire('pointermove', x0 + 28, y0 + 2);
      fire('pointermove', x0 + 70, y0 + 10);
      await sleep(60);
      const preview = document.querySelector('[data-testid="pdf-ink-preview"]');
      const previewShown = preview !== null && preview.hidden === false;
      fire('pointerup', x0 + 70, y0 + 10);
      await sleep(350);
      const path = document.querySelector('[data-testid^="pdf-ink-text-1-"] path');
      return {
        pen: root?.getAttribute('data-pen') ?? '',
        barShown: document.querySelector('[data-testid="pdf-ink-bar"]')?.hidden === false,
        pressed: document.querySelector('[data-testid="pdf-pen-toggle"]')?.getAttribute('aria-pressed') ?? '',
        previewShown,
        previewHiddenAfter: document.querySelector('[data-testid="pdf-ink-preview"]')?.hidden !== false,
        paths: document.querySelectorAll('[data-testid^="pdf-ink-text-1-"] path').length,
        color: path?.getAttribute('data-ink-color') ?? '',
        size: path?.getAttribute('data-ink-size') ?? '',
        d: path?.getAttribute('d') ?? '',
        undoDisabled: document.querySelector('[data-testid="pdf-pen-undo"]')?.disabled === true,
      };
    })()`);
    check('PDF 涂鸦：文本重排模式可调颜色/粗细并自由绘制',
      textInkDraw.pen === '1' && textInkDraw.barShown && textInkDraw.pressed === 'true'
      && textInkDraw.previewShown && textInkDraw.previewHiddenAfter
      && textInkDraw.paths === 1 && textInkDraw.color === 'blue' && textInkDraw.size === 'thick'
      && textInkDraw.d.includes('M ') && textInkDraw.d.includes(' L ') && !textInkDraw.undoDisabled,
      JSON.stringify(textInkDraw));
    const textInkScaling = await evaluate(cdp, sid, `(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const measure = () => {
        const path = document.querySelector('[data-testid^="pdf-ink-text-1-"] path');
        const textEl = document.querySelector('.pdf-text');
        const fs = parseFloat(getComputedStyle(textEl).fontSize);
        const width = parseFloat(path?.style.strokeWidth ?? '0');
        return { fs, width, ratio: fs > 0 ? width / fs : 0, zoom: document.querySelector('[data-testid="pdf-zoom-label"]')?.textContent ?? '' };
      };
      const before = measure();
      const out = document.querySelector('[data-testid="pdf-zoom-out"]');
      out?.click();
      await sleep(120);
      out?.click();
      await sleep(500);
      const shrunk = measure();
      document.querySelector('[data-testid="pdf-zoom-label"]')?.click();
      await sleep(500);
      const restored = measure();
      return { before, shrunk, restored };
    })()`);
    check('PDF 涂鸦：缩小字号时墨迹描边与文字等比变细',
      textInkScaling.before.zoom === '100%'
      && textInkScaling.shrunk.zoom === '50%'
      && textInkScaling.shrunk.fs < textInkScaling.before.fs
      && Math.abs(textInkScaling.shrunk.width - textInkScaling.before.width * 0.5) < 0.2
      && Math.abs(textInkScaling.shrunk.ratio - textInkScaling.before.ratio) < 0.02
      && Math.abs(textInkScaling.restored.width - textInkScaling.before.width) < 0.2,
      JSON.stringify(textInkScaling));
    await click(cdp, sid, 'pdf-pen-undo');
    await sleep(300);
    const textUndo = await evaluate(cdp, sid, `({
      paths: document.querySelectorAll('[data-testid^="pdf-ink-text-1-"] path').length,
      toast: document.querySelector('[data-testid="toast"]')?.textContent ?? '',
    })`);
    check('PDF 涂鸦：撤销可移除上一笔',
      textUndo.paths === 0 && textUndo.toast.includes('撤销'), JSON.stringify(textUndo));
    const textInkAgain = await evaluate(cdp, sid, `(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const stage = document.querySelector('.pdf-stage');
      const section = document.querySelector('[data-testid="pdf-text-page-1"]');
      const blocks = [...section.querySelectorAll('[data-text-block]')];
      const block = blocks.find((b) => {
        const r = b.getBoundingClientRect();
        return r.top > 130 && r.bottom < window.innerHeight - 170;
      }) ?? blocks[0];
      const r = block.getBoundingClientRect();
      const x0 = r.left + Math.min(r.width * 0.2, 80);
      const y0 = r.top + Math.min(r.height / 2, 18);
      const fire = (type, x, y) => stage.dispatchEvent(new PointerEvent(type, {
        pointerId: 932, pointerType: 'touch', clientX: x, clientY: y, bubbles: true, cancelable: true,
      }));
      fire('pointerdown', x0, y0);
      fire('pointermove', x0 + 45, y0 + 8);
      fire('pointerup', x0 + 45, y0 + 8);
      await sleep(300);
      return document.querySelectorAll('[data-testid^="pdf-ink-text-1-"] path').length;
    })()`);
    check('PDF 涂鸦：撤销后可以继续绘制', textInkAgain === 1, String(textInkAgain));
    await checkLayout(cdp, sid, 'PDF 涂鸦（文本重排）');
    await capture(cdp, sid, 'pdf-03-ink-text');
    await click(cdp, sid, 'pdf-pen-done');
    await sleep(250);
    check('PDF 涂鸦：点完成退出画笔并恢复底栏',
      await evaluate(cdp, sid, `document.querySelector('[data-testid="shell"]')?.getAttribute('data-pen') === '0'
        && document.querySelector('[data-testid="pdf-ink-bar"]')?.hidden === true
        && document.querySelector('[data-testid="pdf-pen-toggle"]')?.getAttribute('aria-pressed') === 'false'
        && document.querySelector('[data-testid="pdf-pen-toggle"]') !== null`) === true);

    await click(cdp, sid, 'pdf-mode');
    await sleep(250);
    await click(cdp, sid, 'pdf-content-page');
    await sleep(900);
    await click(cdp, sid, 'pdf-pen-toggle');
    await sleep(200);
    await click(cdp, sid, 'pdf-pen-color-green');
    await click(cdp, sid, 'pdf-pen-size-thin');
    await sleep(120);
    const drawPageInkOnce = async (pointerId) => evaluate(cdp, sid, `(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const stage = document.querySelector('.pdf-stage');
      const slot = document.querySelector('[data-testid="pdf-page-1"]');
      const r = slot.getBoundingClientRect();
      const x0 = r.left + r.width * 0.25;
      const y0 = r.top + 90;
      const fire = (type, x, y) => stage.dispatchEvent(new PointerEvent(type, {
        pointerId: ${pointerId}, pointerType: 'touch', clientX: x, clientY: y, bubbles: true, cancelable: true,
      }));
      fire('pointerdown', x0, y0);
      fire('pointermove', x0 + 26, y0 + 14);
      fire('pointermove', x0 + 54, y0 + 36);
      fire('pointerup', x0 + 54, y0 + 36);
      await sleep(320);
      const path = document.querySelector('[data-testid="pdf-ink-page-1"] path');
      const strokeWidth = parseFloat(path?.style.strokeWidth ?? '0');
      const pageWidth = slot?.clientWidth ?? 0;
      return {
        paths: document.querySelectorAll('[data-testid="pdf-ink-page-1"] path').length,
        color: path?.getAttribute('data-ink-color') ?? '',
        size: path?.getAttribute('data-ink-size') ?? '',
        strokeWidth,
        pageWidth,
        ratio: pageWidth > 0 ? strokeWidth / pageWidth : 0,
      };
    })()`);
    const pageInkDraw = await drawPageInkOnce(941);
    check('PDF 涂鸦：原版页面可绘制并绑定到当前页',
      pageInkDraw.paths === 1 && pageInkDraw.color === 'green' && pageInkDraw.size === 'thin'
      && pageInkDraw.strokeWidth > 0,
      JSON.stringify(pageInkDraw));
    const pageInkScaling = await evaluate(cdp, sid, `(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const measure = () => {
        const path = document.querySelector('[data-testid="pdf-ink-page-1"] path');
        const slot = document.querySelector('[data-testid="pdf-page-1"]');
        const strokeWidth = parseFloat(path?.style.strokeWidth ?? '0');
        const pageWidth = slot?.clientWidth ?? 0;
        return {
          strokeWidth,
          pageWidth,
          ratio: pageWidth > 0 ? strokeWidth / pageWidth : 0,
          zoom: document.querySelector('[data-testid="pdf-zoom-label"]')?.textContent ?? '',
        };
      };
      const before = measure();
      const out = document.querySelector('[data-testid="pdf-zoom-out"]');
      out?.click();
      await sleep(150);
      out?.click();
      await sleep(650);
      const shrunk = measure();
      document.querySelector('[data-testid="pdf-zoom-label"]')?.click();
      await sleep(650);
      const restored = measure();
      return { before, shrunk, restored };
    })()`);
    check('PDF 涂鸦：缩小页面时墨迹描边与页面等比变细',
      pageInkScaling.before.zoom === '100%'
      && pageInkScaling.shrunk.zoom === '50%'
      && pageInkScaling.shrunk.pageWidth < pageInkScaling.before.pageWidth
      && Math.abs(pageInkScaling.shrunk.strokeWidth - pageInkScaling.before.strokeWidth * 0.5) < 0.15
      && Math.abs(pageInkScaling.shrunk.ratio - pageInkScaling.before.ratio) < 0.0001
      && Math.abs(pageInkScaling.restored.strokeWidth - pageInkScaling.before.strokeWidth) < 0.15,
      JSON.stringify(pageInkScaling));
    await checkLayout(cdp, sid, 'PDF 涂鸦（原版页面）');
    await capture(cdp, sid, 'pdf-03-ink-page');
    await click(cdp, sid, 'pdf-pen-clear');
    await sleep(280);
    const pageInkCleared = await evaluate(cdp, sid, `document.querySelectorAll('[data-testid="pdf-ink-page-1"] path').length`);
    check('PDF 涂鸦：清空本页可移除本页墨迹', pageInkCleared === 0, String(pageInkCleared));
    const pageInkAgain = await drawPageInkOnce(942);
    check('PDF 涂鸦：清空后可重新绘制', pageInkAgain.paths === 1 && pageInkAgain.color === 'green', JSON.stringify(pageInkAgain));
    await click(cdp, sid, 'pdf-pen-done');
    await sleep(250);

    // 刷新页面后重开同一份 PDF：文本重排与原版页面的批注都要记得
    await click(cdp, sid, 'back-to-shelf');
    await sleep(900);
    await evaluate(cdp, sid, `location.reload(); true`);
    await sleep(1800);
    await evaluate(cdp, sid, `(() => {
      const card = [...document.querySelectorAll('[data-testid="doc-item"]')].find((el) => (el.textContent ?? '').includes('smoke-sample'));
      if (card) card.click();
      return !!card;
    })()`);
    await evaluate(cdp, sid, `(async () => {
      for (let i = 0; i < 40; i += 1) {
        if (document.querySelector('[data-testid="shell"]')?.getAttribute('data-content') === 'text') return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    })()`);
    await sleep(900);
    const restoredTextInk = await evaluate(cdp, sid, `(() => {
      const path = document.querySelector('[data-testid^="pdf-ink-text-1-"] path');
      return {
        content: document.querySelector('[data-testid="shell"]')?.getAttribute('data-content') ?? '',
        paths: document.querySelectorAll('[data-testid^="pdf-ink-text-1-"] path').length,
        color: path?.getAttribute('data-ink-color') ?? '',
        size: path?.getAttribute('data-ink-size') ?? '',
      };
    })()`);
    check('PDF 涂鸦：刷新后文本重排批注仍被记住',
      restoredTextInk.content === 'text' && restoredTextInk.paths === 1
      && restoredTextInk.color === 'blue' && restoredTextInk.size === 'thick',
      JSON.stringify(restoredTextInk));
    await click(cdp, sid, 'pdf-mode');
    await sleep(250);
    await click(cdp, sid, 'pdf-content-page');
    await sleep(1000);
    const restoredPageInk = await evaluate(cdp, sid, `(() => {
      const path = document.querySelector('[data-testid="pdf-ink-page-1"] path');
      return {
        content: document.querySelector('[data-testid="shell"]')?.getAttribute('data-content') ?? '',
        paths: document.querySelectorAll('[data-testid="pdf-ink-page-1"] path').length,
        color: path?.getAttribute('data-ink-color') ?? '',
        size: path?.getAttribute('data-ink-size') ?? '',
      };
    })()`);
    check('PDF 涂鸦：刷新后原版页面批注仍被记住',
      restoredPageInk.content === 'page' && restoredPageInk.paths === 1
      && restoredPageInk.color === 'green' && restoredPageInk.size === 'thin',
      JSON.stringify(restoredPageInk));
    await checkLayout(cdp, sid, 'PDF 批注恢复（原版页面）');

    await evaluate(cdp, sid, `document.querySelector('[data-testid="back-to-shelf"]')?.click(); true`);
    await sleep(900);

    // ── 扫描版 PDF 离线 OCR：自动转文字、整页阅读与缓存 ──
    console.log('\n【扫描版 PDF OCR 文字化】');
    await click(cdp, sid, 'import-file');
    await sleep(400);
    const { root: scanDomRoot } = await cdp.send('DOM.getDocument', {}, sid);
    const { nodeId: scanInputId } = await cdp.send(
      'DOM.querySelector',
      { nodeId: scanDomRoot.nodeId, selector: 'input[type=file]' },
      sid,
    );
    if (!scanInputId) throw new Error('扫描版 PDF 导入未创建文件输入框');
    await cdp.send('DOM.setFileInputFiles', { files: [SAMPLE_SCANNED_PDF], nodeId: scanInputId }, sid);
    await sleep(1700);
    const scanCardFound = await evaluate(cdp, sid,
      `!![...document.querySelectorAll('[data-testid="doc-item"]')].find((el) => (el.textContent ?? '').includes('scanned-ocr-sample'))`);
    check('扫描版 PDF 导入后出现在书架', scanCardFound === true);
    await evaluate(cdp, sid, `(() => {
      const card = [...document.querySelectorAll('[data-testid="doc-item"]')].find((el) => (el.textContent ?? '').includes('scanned-ocr-sample'));
      if (card) card.click();
      return !!card;
    })()`);
    await sleep(1700);
    const scanOffer = await evaluate(cdp, sid, `(() => {
      const bar = document.querySelector('[data-testid="pdf-ocr-bar"]');
      const read = document.querySelector('[data-testid="pdf-ocr-read"]');
      return {
        content: document.querySelector('[data-testid="shell"]')?.getAttribute('data-content') ?? '',
        barShown: bar !== null && !bar.hidden,
        state: bar?.getAttribute('data-state') ?? '',
        status: document.querySelector('[data-testid="pdf-ocr-status"]')?.textContent ?? '',
        readText: read?.textContent?.trim() ?? '',
        readShown: read !== null && !read.hidden,
        stopShown: document.querySelector('[data-testid="pdf-ocr-stop"]')?.hidden === false,
        textSections: document.querySelectorAll('.pdf-text__page').length,
      };
    })()`);
    check('扫描版 PDF 首次打开不自动识别，保持原版页面并给出转换选择',
      scanOffer.content === 'page' && scanOffer.barShown && scanOffer.state === 'offer'
      && scanOffer.status.includes('扫描版 PDF') && scanOffer.readText === '转为文字' && scanOffer.readShown
      && !scanOffer.stopShown && scanOffer.textSections === 0,
      JSON.stringify(scanOffer));
    await checkLayout(cdp, sid, 'PDF 扫描版首次打开选择提示');
    await capture(cdp, sid, 'pdf-04-ocr-offer');

    await click(cdp, sid, 'pdf-ocr-read');
    await sleep(300);
    const scanRunning = await evaluate(cdp, sid, `(() => {
      const bar = document.querySelector('[data-testid="pdf-ocr-bar"]');
      return {
        state: bar?.getAttribute('data-state') ?? '',
        stopShown: document.querySelector('[data-testid="pdf-ocr-stop"]')?.hidden === false,
      };
    })()`);
    check('扫描版 PDF 点击「转为文字」后才开始离线识别',
      scanRunning.state === 'running' && scanRunning.stopShown,
      JSON.stringify(scanRunning));

    const scanResult = await evaluate(cdp, sid, `(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 160; i += 1) {
        const text = [...document.querySelectorAll('.pdf-text__page')].map((s) => s.innerText ?? '').join('\\n');
        if (text.includes('Chapter One') && text.includes('Chapter Two')) break;
        await sleep(250);
      }
      await sleep(700);
      return {
        content: document.querySelector('[data-testid="shell"]')?.getAttribute('data-content') ?? '',
        barHidden: document.querySelector('[data-testid="pdf-ocr-bar"]')?.hidden === true,
        pages: document.querySelectorAll('.pdf-text__page').length,
        kinds: [...document.querySelectorAll('.pdf-text__page')].map((s) => s.getAttribute('data-kind')),
        text: [...document.querySelectorAll('.pdf-text__page')].map((s) => s.innerText ?? '').join('\\n'),
        toast: document.querySelector('[data-testid="toast"]')?.textContent ?? '',
      };
    })()`);
    check('扫描版 PDF 用户确认后离线 OCR 并转为整页文字阅读',
      scanResult.content === 'text' && scanResult.barHidden && scanResult.pages === 2
      && scanResult.kinds.every((k) => k === 'text')
      && scanResult.text.includes('Chapter One') && scanResult.text.includes('Chapter Two')
      && scanResult.text.includes('image only PDF') && scanResult.text.includes('cached and reflowed')
      && scanResult.text.includes('扫描版文字识别测试') && scanResult.text.includes('文字重排与进度识别'),
      JSON.stringify({
        content: scanResult.content, barHidden: scanResult.barHidden, pages: scanResult.pages,
        kinds: scanResult.kinds, text: scanResult.text.replace(/\n+/g, ' / ').slice(0, 220),
      }));
    await checkLayout(cdp, sid, 'PDF 扫描版 OCR 文本重排');
    await capture(cdp, sid, 'pdf-04-ocr-scanned');

    await click(cdp, sid, 'back-to-shelf');
    await sleep(900);
    await evaluate(cdp, sid, `(() => {
      const card = [...document.querySelectorAll('[data-testid="doc-item"]')].find((el) => (el.textContent ?? '').includes('scanned-ocr-sample'));
      if (card) card.click();
      return !!card;
    })()`);
    await sleep(1900);
    const scanCachedOffer = await evaluate(cdp, sid, `(() => {
      const bar = document.querySelector('[data-testid="pdf-ocr-bar"]');
      return {
        content: document.querySelector('[data-testid="shell"]')?.getAttribute('data-content') ?? '',
        barShown: bar !== null && !bar.hidden,
        state: bar?.getAttribute('data-state') ?? '',
        status: document.querySelector('[data-testid="pdf-ocr-status"]')?.textContent ?? '',
        readText: document.querySelector('[data-testid="pdf-ocr-read"]')?.textContent?.trim() ?? '',
      };
    })()`);
    check('扫描版 OCR 已缓存时重新打开仍先询问，不直接跳文字重排',
      scanCachedOffer.content === 'page' && scanCachedOffer.barShown && scanCachedOffer.state === 'offer'
      && scanCachedOffer.status.includes('已识别 2 / 2 页') && scanCachedOffer.readText === '进入文字阅读',
      JSON.stringify(scanCachedOffer));
    await click(cdp, sid, 'pdf-ocr-close');
    await sleep(250);
    const scanClosed = await evaluate(cdp, sid, `({
      content: document.querySelector('[data-testid="shell"]')?.getAttribute('data-content') ?? '',
      barHidden: document.querySelector('[data-testid="pdf-ocr-bar"]')?.hidden === true,
    })`);
    check('扫描版 PDF 可暂不转换，关闭提示后仍停留在原版页面',
      scanClosed.content === 'page' && scanClosed.barHidden, JSON.stringify(scanClosed));
    await click(cdp, sid, 'pdf-mode');
    await sleep(250);
    await click(cdp, sid, 'pdf-content-text');
    await sleep(500);
    const scanCached = await evaluate(cdp, sid, `(() => {
      const text = [...document.querySelectorAll('.pdf-text__page')].map((s) => s.innerText ?? '').join('\\n');
      return {
        content: document.querySelector('[data-testid="shell"]')?.getAttribute('data-content') ?? '',
        barHidden: document.querySelector('[data-testid="pdf-ocr-bar"]')?.hidden === true,
        text,
      };
    })()`);
    check('扫描版 PDF 暂不转换后仍可从模式菜单选择进入文字阅读',
      scanCached.content === 'text' && scanCached.barHidden
      && scanCached.text.includes('Chapter One') && scanCached.text.includes('Chapter Two'),
      JSON.stringify({ content: scanCached.content, barHidden: scanCached.barHidden, text: scanCached.text.slice(0, 120) }));

    await evaluate(cdp, sid, `document.querySelector('[data-testid="back-to-shelf"]')?.click(); true`);
    await sleep(900);

    const noErrors = await evaluate(cdp, sid, `window.__smokeErrors ? window.__smokeErrors.length : 0`);
    check('页面无未捕获错误', noErrors === 0);
  } finally {
    try { proc.kill(); } catch { /* ignore */ }
    await server.close();
    try { unlinkSync(SAMPLE_MD); } catch { /* ignore */ }
    try { unlinkSync(SAMPLE_PDF); } catch { /* ignore */ }
  }

  const failed = checks.filter((c) => !c.ok);
  console.log('');
  if (failed.length > 0) {
    console.error(`✗ 冒烟测试失败：${failed.length}/${checks.length} 项未通过`);
    for (const f of failed) console.error(`  - ${f.name}${f.detail ? `：${f.detail}` : ''}`);
    process.exit(1);
  }
  console.log(`✓ 冒烟测试通过：${checks.length}/${checks.length} 项`);
}

main().catch((error) => {
  console.error('✗ 冒烟测试异常：', error.message);
  process.exit(1);
});
