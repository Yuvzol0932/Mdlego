#!/usr/bin/env node
/**
 * 架构与动效不变量检查。
 *
 * 将原本写在文档与评审经验里的硬约束转为可执行的静态检查：
 *   1. web/index.html 样式加载顺序（tokens → tokens-themes → ... → app → ... → typography → ... → motion 最后）
 *   2. app.css 必须包含 [hidden] { display: none !important; } 兜底
 *   3. 阅读/排版样式禁止使用 :first-of-type（首段缩进必须用 [data-lede]）
 *   4. 禁止 view-transition-name
 *   5. views/*.ts 中对 .finished 的等待必须经过超时兜底（settleAnimation / runThemeReveal）
 *   6. styles/*.css 禁止残留已废弃的旧类名（.doc-item/.fab/.reader-bar/.stepper/.segmented/.switch/.panel）
 *   7. views/*.ts 中静态写出的 CSS 类名必须在 styles/*.css 有定义（防止死类名与无效状态样式）
 */
import ts from 'typescript';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const INDEX_HTML = join(ROOT, 'web', 'index.html');
const STYLES_DIR = join(ROOT, 'web', 'src', 'styles');
const VIEWS_DIR = join(ROOT, 'web', 'src', 'views');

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

// 2, 3, 4, 6. CSS checks across web/src/styles/*.css + collect defined CSS classes
const definedCssClasses = new Set();
{
  const cssFiles = readdirSync(STYLES_DIR).filter((f) => f.endsWith('.css')).sort();
  const NO_FIRST_OF_TYPE = new Set(['app.css', 'typography.css', 'reader-shell.css']);
  const DEAD_CLASS_RE = /(?<![-\w])\.(?:doc-item|fab|reader-bar|stepper|stepper__btn|segmented|switch|panel)(?![-\w])/g;

  for (const file of cssFiles) {
    const full = join(STYLES_DIR, file);
    const raw = readFileSync(full, 'utf8');
    const code = stripCssComments(raw);
    const rel = relative(ROOT, full).replace(/\\/g, '/');

    for (const m of code.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)) {
      definedCssClasses.add(m[1]);
    }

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

// 4, 5, 7. AST checks across all non-test web/src/views/*.ts
{
  const viewFiles = readdirSync(VIEWS_DIR)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .sort();

  // Existing legacy/structural-only classes without CSS rules (do not grow this list)
  const ALLOWED_UNSTYLED_CLASSES = new Set([
    'editor-status',
    'reader-dock__btn--marks',
    'settings-row__group',
  ]);

  const checkClassString = (clsStr, source, node, rel) => {
    for (const cls of clsStr.split(/\s+/).filter(Boolean)) {
      if (ALLOWED_UNSTYLED_CLASSES.has(cls)) continue;
      if (!definedCssClasses.has(cls)) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        violations.push({
          file: rel,
          line: line + 1,
          message: `视图中使用了未在 styles/*.css 定义的死类名 ".${cls}"`,
        });
      }
    }
  };

  for (const file of viewFiles) {
    const full = join(VIEWS_DIR, file);
    const raw = readFileSync(full, 'utf8');
    const rel = relative(ROOT, full).replace(/\\/g, '/');
    const source = ts.createSourceFile(full, raw, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);

    const visit = (node, fnName) => {
      // Ban view-transition-name string literals
      if (
        (ts.isStringLiteral(node) ||
          ts.isNoSubstitutionTemplateLiteral(node) ||
          ts.isTemplateHead(node) ||
          ts.isTemplateMiddle(node) ||
          ts.isTemplateTail(node)) &&
        node.text.includes('view-transition-name')
      ) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        violations.push({ file: rel, line: line + 1, message: `${file} 不得引用 view-transition-name` });
      }

      let nextFn = fnName;
      if (ts.isFunctionDeclaration(node) && node.name) {
        nextFn = node.name.text;
      } else if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        ts.isFunctionLike(node.initializer)
      ) {
        nextFn = node.name.text;
      }

      // Guard .finished across all views/*.ts
      if (ts.isPropertyAccessExpression(node) && node.name.text === 'finished') {
        const parent = node.parent;
        const isCatchOnly = ts.isPropertyAccessExpression(parent) && parent.name.text === 'catch';
        const isAllowedTimedFn =
          (file === 'page-mask.ts' && nextFn === 'settleAnimation') ||
          (file === 'motion.ts' && nextFn === 'runThemeReveal');
        if (!isAllowedTimedFn && !isCatchOnly) {
          const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
          violations.push({
            file: rel,
            line: line + 1,
            message: `在 ${nextFn ?? '<top>'} 中直接消费 .finished；必须经过超时兜底（settleAnimation / runThemeReveal）`,
          });
        }
      }

      // Catch unstyled static class literals in el({ class: '...' }), el.className = '...', classList.add/toggle('...')
      if (ts.isPropertyAssignment(node)) {
        const key = ts.isIdentifier(node.name)
          ? node.name.text
          : ts.isStringLiteral(node.name)
            ? node.name.text
            : null;
        if ((key === 'class' || key === 'className') && ts.isStringLiteral(node.initializer)) {
          checkClassString(node.initializer.text, source, node.initializer, rel);
        }
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(node.left) &&
        node.left.name.text === 'className' &&
        ts.isStringLiteral(node.right)
      ) {
        checkClassString(node.right.text, source, node.right, rel);
      } else if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        (node.expression.name.text === 'add' ||
          node.expression.name.text === 'toggle' ||
          node.expression.name.text === 'remove') &&
        ts.isPropertyAccessExpression(node.expression.expression) &&
        node.expression.expression.name.text === 'classList'
      ) {
        for (const arg of node.arguments) {
          if (ts.isStringLiteral(arg)) checkClassString(arg.text, source, arg, rel);
        }
      }

      ts.forEachChild(node, (child) => visit(child, nextFn));
    };

    visit(source, null);
  }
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
