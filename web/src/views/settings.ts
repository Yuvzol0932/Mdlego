/**
 * 设置页（分组二级菜单）—— 一级显示分类菜单，二级只展示该分类的控件：
 *   外观与主题 / 阅读与排版 / 查词与生词 / 数据与日志 / 备份与恢复 / 关于与更新
 *
 * 关键设计不变：这里只派发 action，不直接改 CSS、不直接改存储。
 * 状态变化 → main.ts 订阅者 → 写根节点属性 → CSS 立即生效，
 * 所以「外观项即时预览」不需要任何额外刷新逻辑。
 */

import { normalizeQuotes } from '../core/quotes';
import {
  LINE_SCALE_LABELS,
  LINE_SCALE_MAX,
  LINE_SCALE_MIN,
  PARA_SCALE_LABELS,
  PARA_SCALE_MAX,
  PARA_SCALE_MIN,
  TYPE_SCALE_LABELS,
  TYPE_SCALE_MAX,
  TYPE_SCALE_MIN,
} from '../core/typography';
import { ACCENTS, GLASS_LEVEL_MAX, GLASS_LEVEL_MIN, THEME_SCHEME, resolveTheme, styleSwitchPatch } from '../core/theme';
import type { MaterialName, Settings, State, SettingsSection, ThemeChoice, ThemeName, UiStyleName } from '../core/types';
import { el, icon, systemPrefersDark, type ViewDeps } from './app';
import { accentPalette, segmentedControl, slider, stepperControl, switchControl, themeChoice } from './components';
import type { IconName } from './icons';
import { renderTabBar } from './tabbar';

/** 一行设置：图标 + 标题（+ 说明）+ 右侧控件。 */
function settingRow(o: {
  icon: IconName;
  label: string;
  desc?: string;
  control: Node;
  testId?: string;
}): HTMLElement {
  const text = el('span', { class: 'settings-row__text' }, el('span', { class: 'settings-row__label', text: o.label }));
  if (o.desc !== undefined) text.append(el('span', { class: 'settings-row__desc', text: o.desc }));
  return el(
    'div',
    { class: 'settings-row', ...(o.testId !== undefined ? { 'data-testid': o.testId } : {}) },
    el('span', { class: 'settings-row__icon', 'aria-hidden': 'true' }, icon(o.icon)),
    text,
    el('span', { class: 'settings-row__control' }, o.control),
  );
}

/** 分区容器：标题 + 若干行。 */
function section(title: string, iconName: IconName, ...rows: Node[]): HTMLElement {
  return el(
    'section',
    { class: 'settings-section' },
    el(
      'h2',
      { class: 'settings-section__title' },
      el('span', { class: 'settings-section__icon', 'aria-hidden': 'true' }, icon(iconName)),
      el('span', { text: title }),
    ),
    ...rows,
  );
}

interface SettingsCategory {
  readonly id: SettingsSection;
  readonly title: string;
  readonly desc: string;
  readonly icon: IconName;
}

const SETTINGS_CATEGORIES: readonly SettingsCategory[] = [
  { id: 'reading', title: '阅读与排版', desc: '字号、行距与护眼排版', icon: 'type' },
  { id: 'appearance', title: '外观与主题', desc: '主题、强调色、材质与横幅', icon: 'palette' },
  { id: 'lookup', title: '查词与生词', desc: '长按查词、词库与生词本', icon: 'book' },
  { id: 'data', title: '数据与日志', desc: '导入、统计与诊断日志', icon: 'database' },
  { id: 'backup', title: '备份与恢复', desc: '导出或恢复本机备份', icon: 'download' },
  { id: 'about', title: '关于与更新', desc: '版本、构建信息与更新', icon: 'info' },
];

const SETTINGS_GROUPS: readonly { title: string; items: readonly SettingsCategory[] }[] = [
  { title: '阅读与个性', items: SETTINGS_CATEGORIES.slice(0, 3) },
  { title: '系统与数据', items: SETTINGS_CATEGORIES.slice(3) },
];

export function renderSettings(state: State, deps: ViewDeps, activeSection: SettingsSection | null = null): HTMLElement {
  const { settings } = state;
  const patch = (p: Partial<Settings>): void => {
    deps.dispatch({ type: 'settings/changed', patch: p });
  };

  const buildAppearance = (): HTMLElement => {
    // ── 外观 ─────────────────────────────────────
    const themes = el('div', { class: 'settings-themes', 'data-testid': 'theme' });
    const themeChoices: ThemeChoice[] = [
      'system',
      'obsidian',
      'frost',
      'porcelain',
      'twilight',
      'celadon',
      'warm-paper',
      'warm-night',
      'slate',
    ];
    const syncThemePressed = (active: ThemeChoice): void => {
      for (const node of Array.from(themes.querySelectorAll<HTMLElement>('[data-testid^="theme-"]'))) {
        node.setAttribute('aria-pressed', node.dataset.testid === `theme-${active}` ? 'true' : 'false');
      }
    };
    for (const t of themeChoices) {
      themes.append(
        themeChoice({
          theme: t,
          pressed: settings.theme === t,
          testId: `theme-${t}`,
          onSelect: () => {
            syncThemePressed(t);
            patch({ theme: t as ThemeName | 'system' });
          },
        }),
      );
    }
    const scheme = THEME_SCHEME[resolveTheme(settings.theme, systemPrefersDark())];
    const accentWrap = accentPalette({ value: settings.accent, scheme, accents: ACCENTS, onSelect: (accent) => patch({ accent }) });
    const syncAccentTheme = (): void => {
      for (const node of Array.from(accentWrap.querySelectorAll<HTMLElement>('[data-testid]'))) {
        node.setAttribute('aria-pressed', node.dataset.testid === 'accent-theme' ? 'true' : 'false');
      }
    };
    const styleControl = segmentedControl<UiStyleName>({
      value: settings.uiStyle,
      testId: 'ui-style',
      items: [
        { value: 'obsidian', label: '极简曜石', testId: 'ui-style-obsidian' },
        { value: 'classic', label: '经典装帧', testId: 'ui-style-classic' },
      ],
      onSelect: (uiStyle) => {
        const next = styleSwitchPatch(uiStyle, deps.getState().settings.theme);
        if (next.theme !== undefined) syncThemePressed(next.theme);
        if (next.accent !== undefined) syncAccentTheme();
        patch(next);
      },
    });

    const bannerPreview =
      settings.bannerImage === null
        ? el('span', { class: 'settings-banner__empty', text: '随机风景' })
        : el('img', { class: 'settings-banner__img', src: settings.bannerImage, alt: '' });
    const bannerPick = el('button', {
      class: 'ui-btn ui-press settings-banner__btn',
      type: 'button',
      'data-testid': 'banner-pick',
      text: '选图片',
    });
    bannerPick.addEventListener('click', () => deps.pickBanner());
    const bannerClear = el('button', {
      class: 'ui-btn ui-btn--ghost ui-press settings-banner__btn',
      type: 'button',
      'data-testid': 'banner-clear',
      text: '恢复默认',
    });
    if (settings.bannerImage === null) bannerClear.setAttribute('disabled', '');
    else bannerClear.addEventListener('click', () => deps.clearBanner());

    const quotesInput = el('textarea', {
      class: 'settings-quotes',
      'data-testid': 'quotes-input',
      rows: '3',
      placeholder: '每行一句，留空则使用内置语录',
      'aria-label': '今日一句语录',
    });
    quotesInput.value = settings.quotes.join('\n');
    quotesInput.addEventListener('change', () => {
      patch({ quotes: normalizeQuotes(quotesInput.value.split(/\r?\n/)) });
    });

    return section(
      '界面与视觉',
      'palette',
      settingRow({
        icon: 'book',
        label: '界面风格',
        desc: '一键切换极简双栏纯字卡片与经典装帧封面布局，可随时自由混搭下方主题',
        testId: 'settings-ui-style',
        control: styleControl,
      }),
      settingRow({ icon: 'sun', label: '主题', desc: '曜石 / 霜雪 / 清瓷 / 星海 / 天青 / 米纸 / 暖黑 / 冷灰，或跟随系统', control: themes }),
      settingRow({
        icon: 'sparkle',
        label: '强调色',
        desc: '影响图标、选中态与进度条的强调色',
        control: accentWrap,
      }),
      settingRow({
        icon: 'image',
        label: '材质',
        desc: '玻璃有模糊质感，柔和半透明更省电',
        control: segmentedControl<MaterialName>({
          value: settings.material,
          testId: 'material',
          items: [
            { value: 'glass', label: '玻璃', testId: 'material-glass' },
            { value: 'soft', label: '柔和半透明', testId: 'material-soft' },
            { value: 'solid', label: '纯色', testId: 'material-solid' },
          ],
          onSelect: (material) => patch({ material }),
        }),
      }),
      settingRow({
        icon: 'sliders',
        label: '玻璃强度',
        desc: '弱 / 标准 / 强',
        control: slider({
          value: settings.glassLevel,
          min: GLASS_LEVEL_MIN,
          max: GLASS_LEVEL_MAX,
          testId: 'glass-level',
          ariaLabel: '玻璃强度（弱/标准/强）',
          onInput: (glassLevel) => patch({ glassLevel }),
        }),
      }),
      settingRow({
        icon: 'image',
        label: '横幅背景',
        desc: '默认随机轮播内置精选风景，也可以选一张本地图片',
        control: el(
          'span',
          { class: 'settings-banner' },
          bannerPreview,
          bannerPick,
          bannerClear,
        ),
      }),
      settingRow({
        icon: 'note',
        label: '今日一句',
        desc: '默认随机展示经典阅读名言；每行一句，最多 20 句',
        control: quotesInput,
      }),
    );
  };

  const buildReading = (): HTMLElement => {
    // ── 阅读 ─────────────────────────────────────
    // 实时预览：改档位时这里立刻变化，用户看到的是效果而不是数字。
    const preview = el(
      'div',
      { class: 'preview', 'data-testid': 'type-preview' },
      el('p', { text: '词根 -spect- 表示「看」。掌握它，可以一次记住几十个考研高频词。' }),
      el('p', { text: 'inspect 检查 · retrospect 回顾 · prospect 前景 · conspicuous 显眼的。' }),
    );

    return section(
      '正文排版',
      'type',
      settingRow({
        icon: 'type',
        label: '字号',
        control: stepperControl({
          value: settings.typeScale,
          min: TYPE_SCALE_MIN,
          max: TYPE_SCALE_MAX,
          labels: TYPE_SCALE_LABELS,
          testId: 'type-scale',
          ariaLabel: '字号',
          onChange: (typeScale) => patch({ typeScale }),
        }),
      }),
      settingRow({
        icon: 'sliders',
        label: '行距',
        control: stepperControl({
          value: settings.lineScale,
          min: LINE_SCALE_MIN,
          max: LINE_SCALE_MAX,
          labels: LINE_SCALE_LABELS,
          testId: 'line-scale',
          ariaLabel: '行距',
          onChange: (lineScale) => patch({ lineScale }),
        }),
      }),
      settingRow({
        icon: 'sun',
        label: '护眼模式',
        desc: '纸面偏暖、降低蓝光（不影响批注与正文排版）',
        control: switchControl({
          checked: settings.eyeCare,
          testId: 'eye-care-switch',
          ariaLabel: '护眼模式',
          onChange: (eyeCare) => patch({ eyeCare }),
        }),
      }),
      settingRow({
        icon: 'sliders',
        label: '段距',
        control: stepperControl({
          value: settings.paraScale,
          min: PARA_SCALE_MIN,
          max: PARA_SCALE_MAX,
          labels: PARA_SCALE_LABELS,
          testId: 'para-scale',
          ariaLabel: '段间距',
          onChange: (paraScale) => patch({ paraScale }),
        }),
      }),
      settingRow({
        icon: 'type',
        label: '字体',
        desc: '宋体更书卷，黑体更清晰',
        control: segmentedControl<'sans' | 'serif'>({
          value: settings.fontFamily,
          testId: 'font-family',
          items: [
            { value: 'serif', label: '宋体', testId: 'font-serif' },
            { value: 'sans', label: '黑体', testId: 'font-sans' },
          ],
          onSelect: (value) => patch({ fontFamily: value === 'sans' ? 'sans' : 'serif' }),
        }),
      }),
      settingRow({
        icon: 'sun',
        label: '屏幕常亮',
        desc: '阅读时不自动锁屏（不支持的环境不生效）',
        control: switchControl({
          checked: settings.keepAwake,
          testId: 'keep-awake',
          ariaLabel: '阅读时保持屏幕常亮',
          onChange: (keepAwake) => patch({ keepAwake }),
        }),
      }),
      preview,
    );
  };

  const buildData = (): HTMLElement[] => {
    // ── 数据 ─────────────────────────────────────
    const importBtn = el('button', {
      class: 'ui-btn ui-press',
      type: 'button',
      'data-testid': 'settings-import',
      text: '导入',
    });
    importBtn.addEventListener('click', () => deps.requestImport());

    const clearStatsBtn = el('button', {
      class: 'ui-btn ui-btn--ghost ui-press settings-danger',
      type: 'button',
      'data-testid': 'clear-stats',
      text: '清空',
    });
    clearStatsBtn.addEventListener('click', () => {
      deps.openMenu({
        variant: 'dialog',
        title: '清空阅读统计？',
        items: [
          {
            id: 'confirm-clear-stats',
            label: '清空统计',
            danger: true,
            onSelect: () => deps.clearStats(),
          },
          { id: 'cancel-clear-stats', label: '取消', onSelect: () => undefined },
        ],
      });
    });

    const data = section(
      '本机数据',
      'database',
      settingRow({ icon: 'download', label: '导入文档', desc: '选择 .md / .txt / .pdf 文件', control: importBtn }),
      settingRow({
        icon: 'chart',
        label: '阅读统计',
        desc: '只清空时长与会话记录，文档和批注不受影响',
        control: clearStatsBtn,
      }),
      settingRow({
        icon: 'database',
        label: '存储',
        desc: '文档、进度、收藏与涂鸦批注都只保存在本机，不上传',
        control: el('span', { class: 'settings-row__static', text: '本机' }),
      }),
    );

    // ── 诊断与日志（F3 错误边界）───────────────
    const diagnosticsCountText = el('span', {
      class: 'settings-row__static',
      'data-testid': 'diagnostics-count',
      text: `${deps.diagnosticsCount()} 条`,
    });
    const exportDiagnosticsBtn = el('button', {
      class: 'ui-btn ui-press',
      type: 'button',
      'data-testid': 'diagnostics-export',
      text: '导出日志',
    });
    exportDiagnosticsBtn.addEventListener('click', () => deps.exportDiagnostics());
    const clearDiagnosticsBtn = el('button', {
      class: 'ui-btn ui-btn--ghost ui-press',
      type: 'button',
      'data-testid': 'diagnostics-clear',
      text: '清空',
    });
    clearDiagnosticsBtn.addEventListener('click', () => {
      deps.clearDiagnostics();
      diagnosticsCountText.textContent = '0 条';
    });
    const diagnostics = section(
      '诊断与日志',
      'info',
      settingRow({
        icon: 'info',
        label: '错误记录',
        desc: '全局错误/渲染异常会记录在此，导出 JSON 便于排查；不含正文内容',
        testId: 'settings-diagnostics',
        control: diagnosticsCountText,
      }),
      settingRow({
        icon: 'download',
        label: '导出诊断日志',
        desc: '版本、构建号、设备环境、状态摘要与最近错误',
        testId: 'settings-diagnostics-export',
        control: el('div', { class: 'settings-row__group' }, exportDiagnosticsBtn, clearDiagnosticsBtn),
      }),
    );
    return [data, diagnostics];
  };

  const buildBackup = (): HTMLElement => {
    // ── 备份与恢复（阶段 E3）──────────────────────
    const backupFile = el('input', {
      type: 'file',
      accept: '.json,application/json',
      'data-testid': 'backup-file',
      'aria-hidden': 'true',
      tabindex: '-1',
    });
    backupFile.hidden = true;
    backupFile.addEventListener('change', () => {
      const file = backupFile.files?.[0];
      if (file !== undefined) deps.importBackupFile(file);
      backupFile.value = '';
    });

    const exportBackupBtn = el('button', {
      class: 'ui-btn ui-press',
      type: 'button',
      'data-testid': 'backup-export',
      text: '导出',
    });
    exportBackupBtn.addEventListener('click', () => deps.exportBackup());

    const importBackupBtn = el('button', {
      class: 'ui-btn ui-btn--ghost ui-press',
      type: 'button',
      'data-testid': 'backup-import',
      text: '选择文件',
    });
    importBackupBtn.addEventListener('click', () => backupFile.click());

    const importClipboardBtn = el('button', {
      class: 'ui-btn ui-btn--ghost ui-press',
      type: 'button',
      'data-testid': 'backup-import-clipboard',
      text: '从剪贴板',
    });
    importClipboardBtn.addEventListener('click', () => deps.importBackupClipboard());

    return section(
      '本机备份',
      'download',
      settingRow({
        icon: 'download',
        label: '导出备份',
        desc: 'JSON：文档/批注/进度/任务/设置/收藏；不会上传',
        testId: 'settings-backup-export',
        control: exportBackupBtn,
      }),
      settingRow({
        icon: 'database',
        label: '从文件恢复',
        desc: '选择墨读备份 .json；会覆盖本机数据，恢复前会确认',
        testId: 'settings-backup-import',
        control: importBackupBtn,
      }),
      settingRow({
        icon: 'copy',
        label: '从剪贴板恢复',
        desc: '把导出的 JSON 复制到剪贴板后从这里恢复',
        testId: 'settings-backup-clipboard',
        control: importClipboardBtn,
      }),
      backupFile,
      settingRow({
        icon: 'info',
        label: 'WebDAV 备份',
        desc: '未提供：网络权限仅用于检查更新，文档与批注保持纯本机存储',
        testId: 'settings-backup-webdav',
        control: el('span', { class: 'settings-row__static', text: '未启用' }),
      }),
    );
  };

  const buildLookup = (): HTMLElement => {
    // ── 查词 ─────────────────────────────────────
    const wordbookBtn = el('button', {
      class: 'ui-btn ui-btn--ghost ui-press',
      type: 'button',
      'data-testid': 'settings-wordbook-open',
      text: `${state.words.length} 个`,
    });
    wordbookBtn.addEventListener('click', () => deps.openWordbook('words'));
    const historyBtn = el('button', {
      class: 'ui-btn ui-btn--ghost ui-press',
      type: 'button',
      'data-testid': 'settings-history-open',
      text: `${state.lookupHistory.length} 条`,
    });
    historyBtn.addEventListener('click', () => deps.openWordbook('history'));

    return section(
      '查词偏好',
      'book',
      settingRow({
        icon: 'search',
        label: '长按查词',
        desc: '关闭后长按正文不再弹出查词卡片',
        control: switchControl({
          checked: settings.lookupEnabled,
          testId: 'lookup-enabled-switch',
          ariaLabel: '长按查词',
          onChange: (lookupEnabled) => patch({ lookupEnabled }),
        }),
      }),
      settingRow({
        icon: 'book',
        label: '词库',
        desc: '内置离线词库，查词不需要联网',
        control: el('span', { class: 'settings-row__static', text: '已内置' }),
      }),
      settingRow({
        icon: 'bookmark',
        label: '生词本',
        desc: '查词时收藏的生词，按收藏时间排序',
        testId: 'settings-wordbook',
        control: wordbookBtn,
      }),
      settingRow({
        icon: 'clock',
        label: '查词历史',
        desc: '最近查过的词，最多保留 100 条',
        testId: 'settings-history',
        control: historyBtn,
      }),
    );
  };

  const buildAbout = (): HTMLElement => {
    // ── 关于 ─────────────────────────────────────
    const checkUpdateBtn = el('button', {
      class: 'ui-btn ui-press',
      type: 'button',
      'data-testid': 'check-update-btn',
      text: '检查更新',
    });
    checkUpdateBtn.addEventListener('click', () => {
      if (checkUpdateBtn.disabled) return;
      checkUpdateBtn.disabled = true;
      checkUpdateBtn.textContent = '检查中…';
      void deps.checkUpdate().finally(() => {
        checkUpdateBtn.disabled = false;
        checkUpdateBtn.textContent = '检查更新';
      });
    });

    const buildInfo = el(
      'dl',
      { class: 'build-info', 'data-testid': 'build-info' },
      el('dt', { text: '版本 versionName' }),
      el('dd', { 'data-testid': 'build-version', text: deps.appVersion }),
      el('dt', { text: '构建指纹 buildId' }),
      el('dd', { 'data-testid': 'build-id', text: deps.buildId }),
      el('dt', { text: '网络权限' }),
      el('dd', { text: '仅用于检查更新（文档与批注纯本机存储）' }),
    );
    return section(
      '版本与更新',
      'info',
      settingRow({
        icon: 'refresh',
        label: '检查更新',
        desc: '通过国内加速源比对 GitHub 新版本，发现新版可跳转浏览器下载',
        testId: 'settings-check-update',
        control: checkUpdateBtn,
      }),
      settingRow({
        icon: 'clock',
        label: '启动时自动检查',
        desc: '每天至多在打开应用时检查一次新版本，关闭后仅手动点击时联网',
        testId: 'settings-auto-update',
        control: switchControl({
          checked: settings.autoCheckUpdate,
          testId: 'auto-check-update-switch',
          ariaLabel: '启动时自动检查更新',
          onChange: (autoCheckUpdate) => patch({ autoCheckUpdate }),
        }),
      }),
      buildInfo,
    );
  };

  const activeMeta = activeSection !== null
    ? SETTINGS_CATEGORIES.find((item) => item.id === activeSection) ?? null
    : null;
  const content: Node[] = [];
  let pageTitle = '设置';

  if (activeSection === null) {
    // 一级：分类菜单（不再把全部控件挤在一页）
    const menu = el('nav', { class: 'settings-menu', 'data-testid': 'settings-menu', 'aria-label': '设置分类' });
    for (const group of SETTINGS_GROUPS) {
      const sheet = el('div', { class: 'settings-menu__sheet' });
      for (const item of group.items) {
        const btn = el('button', {
          class: 'settings-menu__item',
          type: 'button',
          'data-testid': `settings-section-${item.id}`,
          onclick: () => deps.dispatch({ type: 'nav/push', page: { kind: 'settings-section', section: item.id } }),
        });
        btn.append(
          el('span', { class: 'settings-menu__icon', 'aria-hidden': 'true' }, icon(item.icon)),
          el(
            'span',
            { class: 'settings-menu__text' },
            el('span', { class: 'settings-menu__title', text: item.title }),
            el('span', { class: 'settings-menu__desc', text: item.desc }),
          ),
          el('span', { class: 'settings-menu__chevron', 'aria-hidden': 'true' }, icon('chevron')),
        );
        sheet.append(btn);
      }
      menu.append(
        el(
          'section',
          { class: 'settings-menu__group' },
          el('h2', { class: 'settings-menu__group-title', text: group.title }),
          sheet,
        ),
      );
    }
    menu.append(el('p', { class: 'settings-footnote', text: '离线优先 · 文档、批注与设置仅保存在本机' }));
    content.push(menu);
  } else {
    pageTitle = activeMeta?.title ?? '设置';
    if (activeMeta !== null) content.push(el('p', { class: 'settings-lead', text: activeMeta.desc }));
    if (activeSection === 'appearance') content.push(buildAppearance());
    else if (activeSection === 'reading') content.push(buildReading());
    else if (activeSection === 'lookup') content.push(buildLookup());
    else if (activeSection === 'data') content.push(...buildData());
    else if (activeSection === 'backup') content.push(buildBackup());
    else content.push(buildAbout());
  }

  // 二级分类页永远可返回；设置作为二级页压在阅读页之上时也可返回；
  // 作为一级 tab 时它在栈底，没有可返回的地方。
  const pushed = activeSection !== null || state.nav.pages.length > 1;
  const actions: Node[] = pushed
    ? [
        el('button', {
          class: 'icon-btn',
          type: 'button',
          'data-testid': 'back-home',
          'aria-label': '返回',
          title: '返回',
          onclick: () => deps.dispatch({ type: 'nav/back' }),
        }, icon('back')),
      ]
    : [el('span', { class: 'appbar__spacer', 'aria-hidden': 'true' })];

  const page = el(
    'div',
    { class: 'shell', 'data-testid': 'shell' },
    el(
      'header',
      { class: 'appbar appbar--center' },
      ...actions,
      el('h1', { class: 'appbar__title', 'data-testid': 'app-title', text: pageTitle }),
      el('span', { class: 'appbar__spacer', 'aria-hidden': 'true' }),
    ),
    el(
      'main',
      { class: pushed ? 'main' : 'main main--tabbed' },
      el(
        'div',
        { class: 'settings', 'data-testid': 'settings-panel' },
        ...content,
      ),
    ),
  );

  if (pushed) return page;
  page.append(renderTabBar('settings', deps));
  return page;
}
