#!/usr/bin/env node
/**
 * 依赖单向检查 + core 纯净度 + 禁用 any。
 *
 * 用 TypeScript 编译器 API 解析真实的 import 图与作用域绑定（不是正则猜），
 * 违规即退出码 1。
 */
import ts from 'typescript';
import { readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const SRC = join(ROOT, 'web', 'src');

/** 禁止规则：from 层 不得 import to 层。 */
const FORBIDDEN = [
  { from: 'core', to: ['data', 'views', 'ui', 'state'], why: 'core 必须是纯逻辑，不得依赖上层' },
  { from: 'data', to: ['views', 'ui', 'state'], why: 'data 是 IO 边界，不得依赖表现层' },
  { from: 'ui', to: ['views', 'data'], why: 'ui 不得直接读写数据或组织页面' },
];

/** 即使未 import 上层模块，也禁止在指定层引用这些全局对象。 */
const FORBIDDEN_GLOBALS = [
  {
    layer: ['views', 'ui'],
    names: new Set(['indexedDB', 'localStorage', 'sessionStorage', 'fetch', 'Capacitor']),
    why: 'IO 与原生桥接必须经过 data/ 层',
  },
  {
    layer: ['core'],
    names: new Set(['window', 'document', 'localStorage', 'sessionStorage', 'indexedDB', 'fetch', 'navigator', 'Capacitor']),
    why: 'core/ 必须是纯函数层，不得直接访问浏览器或存储全局对象',
  },
];

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (full.endsWith('.ts') && !full.endsWith('.test.ts')) out.push(full);
  }
  return out;
}

/** 从文件路径推断所属层，如 web/src/core/x.ts → "core"。 */
function layerOf(file) {
  const rel = relative(SRC, file).split(sep);
  return rel.length > 1 ? rel[0] : null;
}

/** 把 import 的模块说明符解析成目标层。 */
function targetLayer(spec, fromFile) {
  if (!spec.startsWith('.')) return null;
  const abs = resolve(fromFile, '..', spec);
  const rel = relative(SRC, abs).split(sep);
  return rel.length > 1 ? rel[0] : null;
}

/** 收集绑定模式中的所有局部标识符。 */
function collectBindingNames(nameNode, out) {
  if (!nameNode) return;
  if (ts.isIdentifier(nameNode)) {
    out.add(nameNode.text);
  } else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    for (const el of nameNode.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
    }
  }
}

/** 收集当前词法作用域（块/函数/源文件）直接声明的标识符。 */
function collectDirectBindings(container) {
  const names = new Set();
  const addStatements = (stmts) => {
    for (const st of stmts) {
      if (ts.isVariableStatement(st)) {
        for (const decl of st.declarationList.declarations) collectBindingNames(decl.name, names);
      } else if (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) {
        if (st.name) names.add(st.name.text);
      } else if (ts.isImportDeclaration(st) && st.importClause) {
        if (st.importClause.name) names.add(st.importClause.name.text);
        const nb = st.importClause.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) names.add(nb.name.text);
        else if (nb && ts.isNamedImports(nb)) {
          for (const spec of nb.elements) names.add(spec.name.text);
        }
      }
    }
  };

  if (ts.isSourceFile(container) || ts.isBlock(container) || ts.isModuleBlock(container)) {
    addStatements(container.statements);
  } else if (ts.isCatchClause(container)) {
    if (container.variableDeclaration) collectBindingNames(container.variableDeclaration.name, names);
  } else if (ts.isForStatement(container) || ts.isForInStatement(container) || ts.isForOfStatement(container)) {
    if (container.initializer && ts.isVariableDeclarationList(container.initializer)) {
      for (const decl of container.initializer.declarations) collectBindingNames(decl.name, names);
    }
  }
  if ('parameters' in container && Array.isArray(container.parameters)) {
    for (const p of container.parameters) collectBindingNames(p.name, names);
  }
  return names;
}

function isScopeBoundary(node) {
  return (
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isModuleBlock(node) ||
    ts.isCatchClause(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isFunctionLike(node)
  );
}

function isDeclarationOrPropertyName(node) {
  const p = node.parent;
  if (!p) return false;
  if (ts.isPropertyAccessExpression(p) && p.name === node) return true;
  if (ts.isPropertyAssignment(p) && p.name === node) return true;
  if (ts.isShorthandPropertyAssignment(p)) return false; // { window } 仍读取了全局变量 window
  if (ts.isBindingElement(p) && p.propertyName === node) return true;
  if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p)) && p.name === node) return true;
  if (ts.isLabeledStatement(p) && p.label === node) return true;
  return false;
}

const violations = [];
const files = walk(SRC);

for (const file of files) {
  const layer = layerOf(file);

  const source = ts.createSourceFile(
    file,
    ts.sys.readFile(file) ?? '',
    ts.ScriptTarget.ESNext,
    true,
    ts.ScriptKind.TS,
  );

  const report = (node, message) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    violations.push({
      file: relative(ROOT, file),
      line: line + 1,
      message,
    });
  };

  const visit = (node, scope, inTypeOnly) => {
    // 禁止显式 any（tsc --strict 不会拦截显式标注的 any）
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      report(node, '禁止使用显式 any；请使用具名类型或 unknown');
    }

    const nextInType =
      inTypeOnly ||
      ts.isTypeNode(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isTypeParameterDeclaration(node) ||
      (ts.isImportClause(node) && node.isTypeOnly) ||
      (ts.isImportSpecifier(node) && node.isTypeOnly);

    if (layer !== null) {
      // import ... from '...'
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        const to = targetLayer(spec, file);
        for (const rule of FORBIDDEN) {
          if (rule.from !== layer) continue;
          if (to !== null && rule.to.includes(to)) {
            report(node, `禁止 import "${to}" 层（${rule.why}）：${spec}`);
          }
        }
      }

      // 动态 import('...')
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteral(arg)) {
          const to = targetLayer(arg.text, file);
          for (const rule of FORBIDDEN) {
            if (rule.from !== layer) continue;
            if (to !== null && rule.to.includes(to)) {
              report(node, `禁止动态 import "${to}" 层（${rule.why}）：${arg.text}`);
            }
          }
        }
      }

      // 禁止的未遮蔽全局对象（跳过纯类型位置与属性名/声明名）
      if (!nextInType && ts.isIdentifier(node) && !isDeclarationOrPropertyName(node) && !scope.has(node.text)) {
        for (const rule of FORBIDDEN_GLOBALS) {
          if (!rule.layer.includes(layer)) continue;
          if (rule.names.has(node.text)) {
            report(node, `禁止在此层使用全局 "${node.text}"（${rule.why}）`);
          }
        }
      }
    }

    let nextScope = scope;
    if (isScopeBoundary(node)) {
      const added = collectDirectBindings(node);
      if (added.size > 0) {
        nextScope = new Set(scope);
        for (const n of added) nextScope.add(n);
      }
    }

    ts.forEachChild(node, (child) => visit(child, nextScope, nextInType));
  };

  visit(source, new Set(), false);
}

if (violations.length > 0) {
  console.error(`\n✗ 依赖单向与纯净度检查失败：${violations.length} 处违规\n`);
  for (const v of violations) {
    console.error(`  ${v.file}:${v.line}`);
    console.error(`    ${v.message}\n`);
  }
  process.exit(1);
}

console.log(`✓ 依赖单向检查通过（扫描 ${files.length} 个文件）`);
