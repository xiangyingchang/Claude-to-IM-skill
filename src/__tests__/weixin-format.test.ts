import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { stripFormatting } from '../adapters/weixin-adapter.js';

// WeChat's ilink text message has no markup renderer: it prints every character
// literally. These cases pin the flattening so replies stay readable on a phone.

describe('stripFormatting line breaks', () => {
  it('turns a single newline into the double form WeChat honours', () => {
    assert.equal(stripFormatting('A\nB\nC', 'plain'), 'A\n\nB\n\nC');
  });

  it('leaves an existing double newline alone', () => {
    assert.equal(stripFormatting('A\n\nB', 'plain'), 'A\n\nB');
  });

  it('collapses a run of newlines rather than growing it', () => {
    assert.equal(stripFormatting('A\n\n\nB', 'plain'), 'A\n\nB');
  });

  it('drops trailing spaces that would render as gaps', () => {
    assert.equal(stripFormatting('A  \nB', 'plain'), 'A\n\nB');
  });

  it('normalises CRLF', () => {
    assert.equal(stripFormatting('A\r\nB', 'plain'), 'A\n\nB');
  });

  it('leaves text without newlines untouched', () => {
    assert.equal(stripFormatting('ABC', 'plain'), 'ABC');
  });
});

describe('stripFormatting tables', () => {
  it('keeps a Markdown table as Markdown with rows on adjacent lines', () => {
    const table = [
      '| 单子 | 方式 | 费用 |',
      '|---|---|---|',
      '| 20261103-204523-L | bare 写文件 | $0.015 |',
      '| 20261103-204721-L | 非 bare 只读 | $0.185 |',
    ].join('\n');
    assert.equal(stripFormatting(table, 'plain'), table);
  });

  it('separates the table from surrounding text with a blank line', () => {
    const out = stripFormatting('表前\n| a | b |\n|---|---|\n| 1 | 2 |\n表后正文', 'plain');
    assert.equal(out, '表前\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n表后正文');
  });

  it('strips bold inside cells but keeps inline code', () => {
    const out = stripFormatting('| a | b |\n|---|---|\n| **x** | `y` |', 'plain');
    assert.equal(out, '| a | b |\n|---|---|\n| x | y |');
  });

  it('keeps a pipe that is not part of a table', () => {
    assert.equal(stripFormatting('A | B', 'plain'), 'A | B');
  });
});

describe('stripFormatting markup removal', () => {
  it('strips headings and bold', () => {
    assert.equal(
      stripFormatting('## 1. 怎么评估\n\n**省下多少**（已有数据）：', 'plain'),
      '1. 怎么评估\n\n省下多少（已有数据）：',
    );
  });

  it('turns list markers into bullets', () => {
    assert.equal(
      stripFormatting('- worker 用不了飞书\n- 风险不大', 'plain'),
      '• worker 用不了飞书\n\n• 风险不大',
    );
  });

  it('keeps file names with underscores intact', () => {
    assert.equal(stripFormatting('靠 `worker_rules.md` 补上', 'plain'), '靠 worker_rules.md 补上');
  });

  it('drops fenced-block fences but keeps the code', () => {
    assert.equal(
      stripFormatting('```bash\nbash bin/dispatch.sh -t L "test"\n```', 'plain'),
      'bash bin/dispatch.sh -t L "test"',
    );
  });

  it('keeps a link target so it is still reachable on a phone', () => {
    assert.equal(
      stripFormatting('详见 [文档](https://example.com/x/abc)。', 'plain'),
      '详见 文档（https://example.com/x/abc）。',
    );
  });

  it('does not mangle a bare asterisk between spaces', () => {
    assert.equal(stripFormatting('2 * 3 = 6', 'plain'), '2 * 3 = 6');
  });

  it('strips HTML tags and unescapes entities from command replies', () => {
    assert.equal(
      stripFormatting('已切换到 <b>Opus</b>\n<code>claude-opus-5-5[1m]</code>\n&lt;保留&gt;', 'HTML'),
      '已切换到 Opus\n\nclaude-opus-5-5[1m]\n\n<保留>',
    );
  });

  it('leaves text with no parse mode as Markdown', () => {
    assert.equal(stripFormatting('**not markdown**', undefined), 'not markdown');
  });
});
