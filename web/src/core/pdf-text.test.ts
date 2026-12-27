import { describe, expect, it } from 'vitest';
import {
  garbleRatio,
  joinLogicalLines,
  normalizePdfText,
  reflowPdfDocument,
  reflowPdfPage,
  type PdfPageTextInput,
  type PdfReflowPage,
  type PdfTextSpan,
} from './pdf-text';

function span(
  text: string,
  x: number,
  y: number,
  width: number,
  height = 12,
  hasEOL = false,
): PdfTextSpan {
  return { text, x, y, width, height, hasEOL };
}

function page(number: number, spans: readonly PdfTextSpan[], width = 600, height = 800): PdfPageTextInput {
  return { page: number, width, height, spans };
}

function textPage(result: PdfReflowPage): Extract<PdfReflowPage, { kind: 'text' }> {
  if (result.kind !== 'text') throw new Error(`期望 text 页，实际是 ${result.kind}`);
  return result;
}

function allText(result: PdfReflowPage): string {
  return textPage(result).blocks.map((block) => block.text).join('\n');
}

describe('normalizePdfText — 字符清洗', () => {
  it('展开连字、去掉软连字符/零宽字符、归一全角空格', () => {
    expect(normalizePdfText('ﬁle\u00AD \u200Bﬂow\u00A0\u3000end')).toBe('file flow end');
  });

  it('去掉控制字符但保留正常正文', () => {
    expect(normalizePdfText('中\u0001文\u007F测试')).toBe('中文测试');
  });

  it('康熙部首 / 部首补充 / 兼容汉字归一为常用汉字', () => {
    expect(normalizePdfText('⼯作⽣⼈⻓⻛⻋⻅')).toBe('工作生人长风车见');
  });
});

describe('garbleRatio — 乱码检测', () => {
  it('干净中文/英文为 0', () => {
    expect(garbleRatio('这是一段正常的中文正文，Hello world!')).toBe(0);
  });

  it('替换符、私用区、控制字符计为可疑', () => {
    expect(garbleRatio('\uFFFD\uFFFDabc')).toBeGreaterThan(0.3);
    expect(garbleRatio('\uE001\uE002\uE003\uE004')).toBe(1);
    expect(garbleRatio('ab\u0001cd')).toBeGreaterThan(0);
  });

  it('(cid:N) 占位符计为可疑', () => {
    expect(garbleRatio('(cid:12)(cid:34)')).toBe(1);
  });
});

describe('reflowPdfPage — 基础重排', () => {
  it('英文折行合并为一个段落并补空格', () => {
    const result = reflowPdfPage(page(1, [
      span('The quick brown fox jumps over the lazy dog and', 40, 100, 420),
      span('keeps running.', 40, 116, 110),
    ]));
    const blocks = textPage(result).blocks;
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.kind).toBe('paragraph');
    expect(blocks[0]?.text).toBe('The quick brown fox jumps over the lazy dog and keeps running.');
  });

  it('中文折行直接相连，字间多余空格被清除', () => {
    const result = reflowPdfPage(page(1, [
      span('这 是 第 一 行 中 文 内 容 用 于 测 试 文 本 重 排 功 能', 40, 100, 300),
      span('并且第二行应该与第一行直接相连不带多余空格。', 40, 116, 300),
    ]));
    const blocks = textPage(result).blocks;
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.text).toBe('这是第一行中文内容用于测试文本重排功能并且第二行应该与第一行直接相连不带多余空格。');
  });

  it('英文行尾连字符接小写字母时还原单词', () => {
    const result = reflowPdfPage(page(1, [
      span('This document describes the inter-', 40, 100, 240),
      span('national standard for offline reading.', 40, 116, 260),
    ]));
    expect(textPage(result).blocks[0]?.text).toContain('international standard');
  });

  it('行距明显变大时拆成多个段落', () => {
    const result = reflowPdfPage(page(1, [
      span('First paragraph line one with enough words here.', 40, 100, 300),
      span('First paragraph line two continues the sentence.', 40, 116, 300),
      span('Second paragraph starts after a bigger vertical gap.', 40, 150, 330),
    ]));
    const blocks = textPage(result).blocks;
    expect(blocks).toHaveLength(2);
    expect(blocks[0]?.text).toContain('line two');
    expect(blocks[1]?.text).toContain('Second paragraph');
  });

  it('大字号短行识别为标题，并分级', () => {
    const result = reflowPdfPage(page(1, [
      span('Chapter One', 40, 60, 160, 24),
      span('Body text line that is long enough to establish the body size.', 40, 110, 380),
      span('Another body text line to make the body font dominate by weight.', 40, 126, 380),
    ]));
    const blocks = textPage(result).blocks;
    expect(blocks[0]).toMatchObject({ kind: 'heading', level: 1, text: 'Chapter One' });
    expect(blocks.some((block) => block.kind === 'paragraph')).toBe(true);
  });

  it('项目符号行拆成 list 块，续行并回同一项', () => {
    const result = reflowPdfPage(page(1, [
      span('• First item starts here and continues', 40, 100, 260),
      span('on the next line of the same item.', 52, 116, 220),
      span('• Second item is a separate entry.', 40, 148, 250),
    ]));
    const blocks = textPage(result).blocks;
    expect(blocks.filter((block) => block.kind === 'list')).toHaveLength(2);
    expect(blocks[0]?.text).toContain('on the next line');
  });

  it('相邻片段之间按间距补空格；CJK 字形片段不插空格', () => {
    const result = reflowPdfPage(page(1, [
      span('Hello', 40, 100, 28),
      span('World', 76, 100, 32),
      span('中', 40, 116, 12),
      span('文', 53, 116, 12),
      span('阅读', 66, 116, 24),
      span('测试内容足够长', 40, 132, 100),
    ]));
    const text = allText(result);
    expect(text).toContain('Hello World');
    expect(text).toContain('中文阅读测试内容足够长');
  });

  it('重叠的重复文字（伪粗体/阴影）只保留一份', () => {
    const result = reflowPdfPage(page(1, [
      span('Duplicated shadow line of text appears twice here.', 40, 100, 320),
      span('Duplicated shadow line of text appears twice here.', 40.4, 100.2, 320),
    ]));
    const text = allText(result);
    expect(text.split('Duplicated shadow line').length - 1).toBe(1);
  });
});

describe('reflowPdfPage — 分栏与表格阅读顺序', () => {
  it('双栏文章先读完左栏再读右栏', () => {
    const result = reflowPdfPage(page(1, [
      span('Left column first line of the article.', 40, 100, 240),
      span('Left column second line continues text.', 40, 116, 240),
      span('Left column third line finishes paragraph.', 40, 132, 240),
      span('Right column first line of the article.', 320, 100, 240),
      span('Right column second line continues text.', 320, 116, 240),
      span('Right column third line finishes paragraph.', 320, 132, 240),
    ]));
    const blocks = textPage(result).blocks;
    const joined = blocks.map((block) => block.text).join('\n');
    expect(joined.indexOf('Left column third')).toBeLessThan(joined.indexOf('Right column first'));
  });

  it('跨栏通栏标题存在时仍能正确分栏', () => {
    const result = reflowPdfPage(page(1, [
      span('A Full Width Title Spanning Both Columns', 40, 50, 520, 18),
      span('Left column body text line number one here.', 40, 100, 240),
      span('Left column body text line number two here.', 40, 116, 240),
      span('Right column body text line number one here.', 320, 100, 240),
      span('Right column body text line number two here.', 320, 116, 240),
    ]));
    const blocks = textPage(result).blocks;
    const joined = blocks.map((block) => block.text).join('\n');
    expect(blocks[0]?.kind).toBe('heading');
    expect(joined.indexOf('Left column body text line number two')).toBeLessThan(joined.indexOf('Right column body text line number one'));
  });

  it('表格按行合并单元格并用 | 分隔', () => {
    const result = reflowPdfPage(page(1, [
      span('English', 40, 100, 50),
      span('音标', 150, 100, 24),
      span('中文释义', 260, 100, 48),
      span('apple', 40, 120, 40),
      span('/ˈæpl/', 150, 120, 44),
      span('苹果', 260, 120, 24),
      span('book', 40, 140, 32),
      span('/bʊk/', 150, 140, 36),
      span('书本', 260, 140, 24),
    ]));
    const rows = textPage(result).blocks.filter((block) => block.kind === 'row');
    expect(rows).toHaveLength(3);
    expect(rows[0]?.text).toBe('English | 音标 | 中文释义');
    expect(rows[1]?.text).toBe('apple | /ˈæpl/ | 苹果');
    expect(rows[2]?.text).toBe('book | /bʊk/ | 书本');
  });

  it('长单元格折行的表格：续行并回所属行，不串到下一行', () => {
    const result = reflowPdfPage(page(1, [
      span('接口名称', 40, 100, 40),
      span('调用原因', 220, 100, 40),
      span('pdd.order.list.get', 40, 145, 100),
      span('按时间范围和状态查询店铺订单列表，获取订单号、', 220, 145, 220),
      span('金额、收货人等基本信息', 220, 163, 110),
      span('pdd.goods.list.get', 40, 190, 100),
      span('分页获取店铺在售商品列表', 220, 190, 140),
    ], 480, 300));
    const rows = textPage(result).blocks.filter((block) => block.kind === 'row');
    expect(rows.map((row) => row.text)).toEqual([
      '接口名称 | 调用原因',
      'pdd.order.list.get | 按时间范围和状态查询店铺订单列表，获取订单号、金额、收货人等基本信息',
      'pdd.goods.list.get | 分页获取店铺在售商品列表',
    ]);
  });

  it('通栏段落与跨栏标题不会桥接分栏，表格仍按行读出', () => {
    const result = reflowPdfPage(page(1, [
      span('本系统调用以下接口，所有接口均为只读查询，不涉及数据修改删除。', 40, 80, 500, 10),
      span('接口名称', 40, 120, 40, 10),
      span('调用原因', 200, 120, 40, 10),
      span('order.list.get', 40, 145, 90, 10),
      span('按条件查询订单列表并返回订单号金额等字段', 200, 145, 220, 10),
      span('goods.list.get', 40, 170, 90, 10),
      span('分页获取店铺在售商品列表信息', 200, 170, 180, 10),
    ], 600, 400));
    const blocks = textPage(result).blocks;
    expect(blocks[0]).toMatchObject({ kind: 'paragraph' });
    expect(blocks[0]?.text).toContain('本系统调用以下接口');
    const rows = blocks.filter((block) => block.kind === 'row').map((block) => block.text);
    expect(rows).toEqual([
      '接口名称 | 调用原因',
      'order.list.get | 按条件查询订单列表并返回订单号金额等字段',
      'goods.list.get | 分页获取店铺在售商品列表信息',
    ]);
  });
});

describe('reflowPdfPage — 不可用页面回退', () => {
  it('替换符/乱码为主时回退为 garbled', () => {
    const result = reflowPdfPage(page(1, [
      span('\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD正常文字\uE001\uE002', 40, 100, 200),
    ]));
    expect(result).toMatchObject({ kind: 'fallback', reason: 'garbled' });
  });

  it('私用区字符为主时回退为 garbled', () => {
    const result = reflowPdfPage(page(1, [
      span('\uE001\uE002\uE003\uE004\uE005\uE006\uE007\uE008abc', 40, 100, 200),
    ]));
    expect(result).toMatchObject({ kind: 'fallback', reason: 'garbled' });
  });

  it('正文里混入少量 MathType/Symbol 私用区符号也回退为 garbled', () => {
    const result = reflowPdfPage(page(1, [
      span('设函数在区间上有定义且对任意实数都成立\uF03D结论显然成立因此函数为单调函数', 40, 100, 400),
    ]));
    expect(result).toMatchObject({ kind: 'fallback', reason: 'garbled' });
  });

  it('制表符拼出的流程图回退为 diagram', () => {
    const result = reflowPdfPage(page(1, [
      span('业务流程图', 40, 60, 80),
      span('┌────────────┐', 40, 100, 200),
      span('│ 步骤一      │', 40, 118, 200),
      span('├────────────┤', 40, 136, 200),
      span('│ 步骤二      │', 40, 154, 200),
      span('└────────────┘', 40, 172, 200),
    ]));
    expect(result).toMatchObject({ kind: 'fallback', reason: 'diagram' });
  });

  it('只有页码等极短文字的页面按扫描页回退', () => {
    const result = reflowPdfPage(page(1, [span('Page 1', 280, 760, 60)]));
    expect(result).toMatchObject({ kind: 'fallback', reason: 'scan' });
  });

  it('没有任何文本片段（纯图片）回退为 empty', () => {
    const result = reflowPdfPage(page(1, []));
    expect(result).toMatchObject({ kind: 'fallback', reason: 'empty' });
  });

  it('空白字符片段回退为 empty', () => {
    const result = reflowPdfPage(page(1, [span('   \u3000  ', 40, 100, 40)]));
    expect(result).toMatchObject({ kind: 'fallback', reason: 'empty' });
  });
});

describe('reflowPdfDocument — 整篇可用性', () => {
  const textInput = (n: number): PdfPageTextInput =>
    page(n, [span('This is a normal text page with plenty of readable content.', 40, 100, 400)]);

  it('多数页面有文字层时 usable 为 true', () => {
    const doc = reflowPdfDocument([textInput(1), textInput(2), page(3, [])]);
    expect(doc.totalPages).toBe(3);
    expect(doc.textPages).toBe(2);
    expect(doc.usable).toBe(true);
    expect(doc.pages[2]).toMatchObject({ kind: 'fallback', reason: 'empty' });
  });

  it('扫描件（全是空页）usable 为 false', () => {
    const doc = reflowPdfDocument([page(1, []), page(2, [])]);
    expect(doc.textPages).toBe(0);
    expect(doc.usable).toBe(false);
  });

  it('文字过少时 usable 为 false', () => {
    // 每页只有 20 个不到的有效字符：按扫描页/过短内容处理
    const doc = reflowPdfDocument([page(1, [span('short', 40, 100, 40)])]);
    expect(doc.textPages).toBe(0);
    expect(doc.usable).toBe(false);
  });

  it('跨页重复的页眉、页脚与独立页码会被剔除', () => {
    const withChrome = (n: number): PdfPageTextInput =>
      page(n, [
        span('产品需求说明书', 60, 30, 120),
        span(`第${n}章正文：这是一段足够长的可读正文，用于验证页眉页脚过滤后的重排结果。`, 60, 200, 400),
        span(`第 ${n} 页`, 280, 770, 50),
      ]);
    const doc = reflowPdfDocument([withChrome(1), withChrome(2), withChrome(3)]);
    expect(doc.textPages).toBe(3);
    const texts = doc.pages.map((p) => (p.kind === 'text' ? p.blocks.map((b) => b.text).join('\n') : ''));
    expect(texts[0]).toBe('第1章正文：这是一段足够长的可读正文，用于验证页眉页脚过滤后的重排结果。');
    expect(texts[1]).not.toContain('产品需求说明书');
    expect(texts[1]).not.toContain('第 2 页');
    expect(texts[2]).toContain('第3章正文');
  });

  it('与页眉同文的封面大标题不会被误删', () => {
    const withChrome = (n: number, withTitle: boolean): PdfPageTextInput =>
      page(n, [
        span('阅读手册', 60, 20, 40, 6),
        ...(withTitle ? [span('阅读手册', 60, 40, 120, 24)] : []),
        span(`第${n}页正文内容足够长，用于验证封面大标题不会被页眉过滤误删。`, 60, 200, 400),
      ]);
    const doc = reflowPdfDocument([withChrome(1, true), withChrome(2, false), withChrome(3, false)]);
    const texts = doc.pages.map((p) => (p.kind === 'text' ? p.blocks.map((b) => b.text).join('\n') : ''));
    expect(texts[0]).toContain('阅读手册');
    expect(texts[0]).toContain('第1页正文');
    expect(texts[1]).not.toContain('阅读手册');
  });

  it('边距带外或仅出现一次的页眉文字不会被误删', () => {
    const inputs = [
      page(1, [
        span('封面标题', 60, 30, 80),
        span('第一页的正文内容足够长，用于验证页眉过滤不会误删正文文字。', 60, 200, 400),
      ]),
      page(2, [
        span('另一本书名', 60, 30, 80),
        span('第二页的正文内容足够长，用于验证页眉过滤不会误删正文文字。', 60, 200, 400),
      ]),
    ];
    const doc = reflowPdfDocument(inputs);
    const first = doc.pages[0];
    expect(first?.kind === 'text' ? first.blocks[0]?.text : '').toContain('封面标题');
  });
});

describe('joinLogicalLines', () => {
  it('英文以空格连接，连字符接小写时去掉连字符', () => {
    expect(joinLogicalLines(['This is an inter-', 'national standard.'])).toBe('This is an international standard.');
    expect(joinLogicalLines(['hello', 'world'])).toBe('hello world');
  });

  it('中文直接连接', () => {
    expect(joinLogicalLines(['第一行', '第二行'])).toBe('第一行第二行');
  });
});
