#!/usr/bin/env node
/**
 * 架构与动效不变量检查。
 *
 * 将原本写在文档里的硬约束转为可执行的静态检查：
 *   1. web/index.html 样式加载顺序（tokens → tokens-themes → ... → app → ... → typography → ... → motion 最后）
 *   2. app.css 必须包含 [hidden] { display: none !important; } 兜底
 *   3. 阅读/排版样式禁止使用 :first-of-type（首段缩进必须用 [data-lede]）
 *   4. 禁止 view-transition-name
 *   5. views/page-mask.ts 中对 .finished 的等待必须经过 settleAnimation（防 Android WebView 息屏挂死）
 *   6. styles/*.css 禁止残留已废弃的旧类名（.doc-item/.fab/.reader-bar/.stepper/.segmented/.switch/.panel）
 */
import ts from 'typescript';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const INDEX_HTML = join(ROOT, 'web', 'index.html');
const STYLES_DIR = join(ROOT, 'web', 'src', 'styles');
const PAGE_MASK = join(ROOT, 'web', 'src', 'views', 'page-mask.ts');

const violations = [];

function stripCssComments(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf('/*', i);
    if (open < 0) return out + text.slice(i);
    const chunk = text.slice(i, open);
    out += chunk;
    const close = text.indexOf('*/', open + 2);
    if (close < 0) break;
    // Preserve newlines so line numbers remain accurate
    const comment = text.slice(open, close + 2);
    out += comment.replace(/[^\r\n]/g, ' ');
    i = close + 2;
  }
  return out;
}

// 1. CSS load order in web/index.html
{
  const html = readFileSync(INDEX_HTML, 'utf8');
  const hrefs = [...html.matchAll(/<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["']/gi)].map(
    (m) => m[1],
  );
  const names = hrefs.map((h) => h.split('/').pop());
  if (names.length < 4) {
    violations.push({ file: 'web/index.html', line: 1, message: '未找到预期的样式表链接列表' });
  } else {
    if (names[0] !== 'tokens.css') {
      violations.push({ file: 'web/index.html', line: 1, message: `第一个样式表必须是 tokens.css（当前为 ${names[0]}）` });
    }
    if (names[1] !== 'tokens-themes.css') {
      violations.push({ file: 'web/index.html', line: 1, message: `第二个样式表必须是 tokens-themes.css（当前为 ${names[1]}）` });
    }
    const appIdx = names.indexOf('app.css');
    const typoIdx = names.indexOf('typography.css');
    if (appIdx < 0 || typoIdx < 0 || typoIdx <= appIdx) {
      violations.push({
        file: 'web/index.html',
        line: 1,
        message: `typography.css（index ${typoIdx}）必须加载在 app.css（index ${appIdx}）之后`,
      });
    }
    if (names[names.length - 1] !== 'motion.css') {
      violations.push({
        file: 'web/index.html',
        line: 1,
        message: `motion.css 必须是最后一个样式表（当前最后为 ${names[names.length - 1]}）`,
      });
    }
  }
}

// 2, 3, 4, 6. CSS checks across web/src/styles/*.css
{
  const cssFiles = readdirSync(STYLES_DIR).filter((f) => f.endsWith('.css')).sort();
  const NO_FIRST_OF_TYPE = new Set(['app.css', 'typography.css', 'reader-shell.css']);
  const DEAD_CLASS_RE = /(?<![-\w])\.(?:doc-item|fab|reader-bar|stepper|stepper__btn|segmented|switch|panel)(?![-\w])/g;

  for (const file of cssFiles) {
    const full = join(STYLES_DIR, file);
    const raw = readFileSync(full, 'utf8');
    const code = stripCssComments(raw);
    const rel = relative(ROOT, full).replace(/\\/g, '/');

    if (file === 'app.css') {
      if (!/\[hidden\]\s*\{[^}]*display\s*:\s*none\s*!important/s.test(code)) {
        violations.push({
          file: rel,
          line: 1,
          message: 'app.css 缺少 [hidden] { display: none !important; } 兜底规则',
        });
      }
    }

    const lines = code.split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (NO_FIRST_OF_TYPE.has(file) && line.includes(':first-of-type')) {
        violations.push({
          file: rel,
          line: idx + 1,
          message: '禁止使用 :first-of-type（分片前插会漂移）；首段缩进请用 [data-lede]',
        });
      }
      if (line.includes('view-transition-name')) {
        violations.push({
          file: rel,
          line: idx + 1,
          message: '禁止使用 view-transition-name（书架⇄阅读页走 FLIP 遮罩转场）',
        });
      }
      for (const m of line.matchAll(DEAD_CLASS_RE)) {
        violations.push({
          file: rel,
          line: idx + 1,
          message: `禁止使用已废弃的旧类名 "${m[0]}"；请使用 .ui-* / .reader-dock 等现行类名`,
        });
      }
    });
  }
}

// 4 & 5. page-mask.ts checks (no view-transition-name, no unguarded .finished)
{
  const raw = readFileSync(PAGE_MASK, 'utf8');
  const rel = relative(ROOT, PAGE_MASK).replace(/\\/g, '/');
  const source = ts.createSourceFile(PAGE_MASK, raw, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);

  const visit = (node, fnName) => {
    if (
      (ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)) &&
      node.text.includes('view-transition-name')
    ) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      violations.push({ file: rel, line: line + 1, message: 'page-mask.ts 不得引用 view-transition-name' });
    }

    let nextFn = fnName;
    if (ts.isFunctionDeclaration(node) && node.name) {
      nextFn = node.name.text;
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isFunctionLike(node.initializer)) {
      nextFn = node.name.text;
    }

    if (ts.isPropertyAccessExpression(node) && node.name.text === 'finished') {
      const parent = node.parent;
      const isCatchOnly =
        ts.isPropertyAccessExpression(parent) &&
        parent.name.text === 'catch' &&
        nextFn === 'runPageFade';
      if (nextFn !== 'settleAnimation' && !isCatchOnly) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        violations.push({
          file: rel,
          line: line + 1,
          message: `在 ${nextFn ?? '<top>'} 中直接消费 .finished；必须经过 settleAnimation() 竞速超时兜底`,
        });
      }
    }

    ts.forEachChild(node, (child) => visit(child, nextFn));
  };

  visit(source, null);
}

if (violations.length > 0) {
  console.error(`\n✗ 不变量检查失败：${violations.length} 处违规\n`);
  for (const v of violations) {
    console.error(`  ${v.file}:${v.line}`);
    console.error(`    ${v.message}\n`);
  }
  process.exit(1);
}

console.log('✓ 架构与动效不变量检查通过');
