// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { renderMarkdown } from '../core/markdown';
import { ACCENTS } from '../core/theme';
import type { StateAction } from '../core/types';
import { DEFAULT_SETTINGS } from '../data/settings-store';
import { createInitialState, createStore } from '../state/store';
import { icon, type ViewDeps } from './app';
import { ICON_PATHS, spriteMarkup } from './icons';
import { renderKit } from './kit';
import { renderSettings } from './settings';

function rig() {
  window.matchMedia = ((q: string) => ({
    matches: false, media: q, addEventListener: () => undefined, removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
  const store = createStore(createInitialState(DEFAULT_SETTINGS));
  const dispatch = (a: StateAction): void => store.dispatch(a);
  const deps: ViewDeps = {
    dispatch, getState: () => store.getState(), requestImport: () => undefined,
    openToc: () => undefined, openSearch: () => undefined,
    searchLibrary: () => [], openHit: () => undefined,
    openMenu: () => undefined, requestDelete: () => undefined,
    toggleBookmark: () => undefined, openImage: () => undefined, openTable: () => undefined, openTypeset: () => undefined, openTagEditor: () => undefined, openFolderEditor: () => undefined, openCoverEditor: () => undefined, addSelectionMark: () => undefined, openNoteForSelection: () => undefined, openNoteForMark: () => undefined, removeMark: () => undefined, openMarks: () => undefined, copyText: () => undefined, lookupWord: () => undefined, isReanchorPending: () => false, exportBackup: () => undefined, importBackupFile: () => undefined, importBackupClipboard: () => undefined, openWordbook: () => undefined, openEditor: () => undefined, saveEditedDoc: async () => "saved" as const, exportHtml: () => undefined, printDocument: () => undefined, reanchorSelection: () => undefined, pickBanner: () => undefined, clearBanner: () => undefined, clearStats: () => undefined,
    exportDiagnostics: () => undefined,
    clearDiagnostics: () => undefined,
    diagnosticsCount: () => 0, checkUpdate: async () => undefined, toast: () => undefined,
    appVersion: 't', buildId: 't', sample: '', renderMarkdown,
  };
  return { store, deps };
}

beforeEach(() => { document.body.innerHTML = ''; });

describe('图标精灵', () => {
  it('每个图标都有 symbol，且只注入一次', () => {
    const markup = spriteMarkup();
    for (const name of Object.keys(ICON_PATHS)) expect(markup).toContain(`id="i-${name}"`);
    icon('back'); icon('search');
    expect(document.querySelectorAll('#mdlego-sprite')).toHaveLength(1);
  });
  it('icon() 用 <use> 引用精灵，不内联路径', () => {
    const svg = icon('book');
    expect(svg.querySelector('use')?.getAttribute('href')).toBe('#i-book');
    expect(svg.querySelector('path')).toBeNull();
  });
});

describe('组件展示页', () => {
  it('渲染所有主题、8 个强调色、三档材质', () => {
    const { store, deps } = rig();
    const kit = renderKit(store.getState(), deps);
    document.body.append(kit);
    for (const t of ['system', 'obsidian', 'frost', 'porcelain', 'celadon', 'twilight', 'warm-night', 'warm-paper', 'forest', 'slate', 'magazine', 'night', 'paper']) {
      expect(kit.querySelector(`[data-testid="kit-theme-${t}"]`)).not.toBeNull();
    }
    for (const a of ACCENTS) expect(kit.querySelector(`[data-testid="accent-${a}"]`)).not.toBeNull();
    for (const m of ['glass', 'soft', 'solid']) expect(kit.querySelector(`[data-testid="kit-material-${m}"]`)).not.toBeNull();
  });

  it('点主题/强调色/材质 → 派发设置变更', () => {
    const { store, deps } = rig();
    const kit = renderKit(store.getState(), deps);
    document.body.append(kit);
    kit.querySelector<HTMLElement>('[data-testid="kit-theme-forest"]')?.click();
    kit.querySelector<HTMLElement>('[data-testid="accent-jade"]')?.click();
    kit.querySelector<HTMLElement>('[data-testid="kit-material-solid"]')?.click();
    expect(store.getState().settings).toMatchObject({ theme: 'forest', accent: 'jade', material: 'solid' });
  });

  it('色块不含任何内联色值（颜色全部由令牌解析）', () => {
    const { store, deps } = rig();
    const html = renderKit(store.getState(), deps).outerHTML;
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(html).not.toMatch(/rgb\(/);
  });
});

describe('设置页外观区', () => {
  it('一级设置页展示分组分类入口，不再把全部控件挤在一页', () => {
    const { store, deps } = rig();
    const page = renderSettings(store.getState(), deps);
    for (const id of ['reading', 'appearance', 'lookup', 'data', 'backup', 'about']) {
      expect(page.querySelector(`[data-testid="settings-section-${id}"]`), id).not.toBeNull();
    }
    expect(page.querySelector('[data-testid="theme-slate"]')).toBeNull();
    expect(page.querySelector('[data-testid="eye-care-switch"]')).toBeNull();
    page.querySelector<HTMLElement>('[data-testid="settings-section-appearance"]')?.click();
    expect(store.getState().nav.pages.at(-1)).toEqual({ kind: 'settings-section', section: 'appearance' });
  });

  it('外观二级页展示界面风格切换与 9 套主题选项，并保留材质与玻璃强度控件', () => {
    const { store, deps } = rig();
    const page = renderSettings(store.getState(), deps, 'appearance');
    for (const id of ['ui-style-obsidian', 'ui-style-classic', 'theme-system', 'theme-obsidian', 'theme-frost', 'theme-porcelain', 'theme-twilight', 'theme-celadon', 'theme-warm-paper', 'theme-warm-night', 'theme-slate', 'material-glass', 'glass-level']) {
      expect(page.querySelector(`[data-testid="${id}"]`), id).not.toBeNull();
    }
    expect(page.querySelector('[data-testid="theme-night"]')).toBeNull();
    expect(page.querySelector('[data-testid="theme-magazine"]')).toBeNull();
  });
  it('点界面风格可一键切换经典装帧与极简曜石并联动推荐主题', () => {
    const { store, deps } = rig();
    const page = renderSettings(store.getState(), deps, 'appearance');
    page.querySelector<HTMLElement>('[data-testid="ui-style-classic"]')?.click();
    expect(store.getState().settings.uiStyle).toBe('classic');
    page.querySelector<HTMLElement>('[data-testid="ui-style-obsidian"]')?.click();
    expect(store.getState().settings).toMatchObject({ uiStyle: 'obsidian', theme: 'obsidian' });
  });
  it('点主题立刻改状态（即时预览走根节点属性，不需要刷新）', () => {
    const { store, deps } = rig();
    renderSettings(store.getState(), deps, 'appearance').querySelector<HTMLElement>('[data-testid="theme-slate"]')?.click();
    expect(store.getState().settings.theme).toBe('slate');
  });

  it('阅读二级页保留字号/行距/护眼等控件与实时预览', () => {
    const { store, deps } = rig();
    const page = renderSettings(store.getState(), deps, 'reading');
    for (const id of ['type-scale', 'line-scale', 'eye-care-switch', 'para-scale', 'font-serif', 'font-sans', 'keep-awake', 'type-preview']) {
      expect(page.querySelector(`[data-testid="${id}"]`), id).not.toBeNull();
    }
    expect(page.querySelector('[data-testid="check-update-btn"]')).toBeNull();
  });

  it('关于二级页展示检查更新按钮与自动检查开关，开关切换即时更新设置', () => {
    const { store, deps } = rig();
    const page = renderSettings(store.getState(), deps, 'about');
    const btn = page.querySelector<HTMLButtonElement>('[data-testid="check-update-btn"]');
    const sw = page.querySelector<HTMLButtonElement>('[data-testid="auto-check-update-switch"]');
    expect(btn).not.toBeNull();
    expect(sw).not.toBeNull();
    expect(store.getState().settings.autoCheckUpdate).toBe(true);
    sw?.click();
    expect(store.getState().settings.autoCheckUpdate).toBe(false);
  });
});
