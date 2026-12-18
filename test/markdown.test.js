import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from '../src/markdown.js';
const T = '2026-12-17';

test('parses Obsidian Tasks fields', () => {
  const t = m.parseTask('  - [ ] Pay rent ⏫ 🔁 every month 🛫 2026-12-01 📅 2026-12-31 ^abc');
  assert.equal(t.text, 'Pay rent'); assert.equal(t.due, '2026-12-31');
  assert.equal(t.start, '2026-12-01'); assert.equal(t.recur, 'every month'); assert.equal(t.priority, 1);
  assert.equal(m.parseTask('- [link](x)'), null);
});
test('toggle round-trips exactly, including CR and block id', () => {
  for (const l of ['- [ ] a', '> 1. [ ] b 📅 2026-01-01', '* [ ] c ^id', '- [ ] d\r']) {
    const d = m.toggleTask(l, T).lines[0];
    assert.match(d, /\[x\].*✅ 2026-12-17/);
    assert.equal(m.toggleTask(d, T).lines[0], l);
  }
});
test('recurrence', () => {
  assert.deepEqual(m.toggleTask('- [ ] r 🔁 every month 🛫 2026-01-30 📅 2026-01-31', T).lines,
    ['- [ ] r 🔁 every month 🛫 2026-02-27 📅 2026-02-28', '- [x] r 🔁 every month 🛫 2026-01-30 📅 2026-01-31 ✅ 2026-12-17']);
  assert.equal(m.toggleTask('- [ ] r 🔁 every week when done 📅 2026-01-01', T).lines[0], '- [ ] r 🔁 every week when done 📅 2026-12-24');
  assert.equal(m.nextDate('every weekday', '2026-12-18'), '2026-12-21');
  assert.equal(m.nextDate('every monday', '2026-12-14'), '2026-12-21');
  assert.ok(m.toggleTask('- [ ] r 🔁 every 2nd full moon', T).unsupportedRecur);
});
test('setDue adds, changes, removes', () => {
  assert.equal(m.setDue('- [ ] a ^x', T), `- [ ] a 📅 ${T} ^x`);
  assert.equal(m.setDue('- [ ] a 📅 2020-01-01', T), `- [ ] a 📅 ${T}`);
  assert.equal(m.setDue('- [ ] a 📅 2020-01-01', ''), '- [ ] a');
});
test('analyze ignores code and frontmatter', () => {
  const a = m.analyze('---\ntags: [x, y]\n---\n# H\n- [ ] t #tag [[N#h|al]]\n```\n- [ ] no [[No]]\n```\n`[[No]]` [a](b%20c.md) [w](https://x.y)');
  assert.deepEqual(a.tasks.map(t => t.line), [4]);
  assert.deepEqual(a.links.map(l => l.target), ['N', 'b c.md']);
  assert.deepEqual([...a.tags], ['x', 'y', 'tag']);
  assert.equal(a.headings[0].line, 3);
});
test('block-style frontmatter tags', () => {
  assert.deepEqual([...m.analyze('---\ntags:\n  - one\n  - two\nx: 1\n---\n').tags], ['one', 'two']);
});
test('retargetLinks keeps aliases, headings and code', () => {
  assert.equal(m.retargetLinks('[[A|x]] ![[A#h]] [[AB]] `[[A]]`\n```\n[[A]]\n```', t => t === 'A', 'Z'),
    '[[Z|x]] ![[Z#h]] [[AB]] `[[A]]`\n```\n[[A]]\n```');
});
test('tables survive pipes, alignment and surplus cells', () => {
  const t = m.parseTable('| a | b |\n|:--|--:|\n| [[x\\|y]] | 2 | extra |');
  assert.deepEqual(t.rows[1], ['[[x|y]]', '2', 'extra']);
  const s = m.formatTable(t);
  assert.ok(s.includes('[[x\\|y]]')); assert.deepEqual(m.parseTable(s), t);
});
test('Windows-unsafe names are refused', () => {
  for (const b of ['a:b.md', 'CON.md', 'x/ .md', 'a?.md', '../x.md', 'dot.', '']) assert.ok(m.badPath(b), b);
  assert.equal(m.badPath('Daily/2026-12-17.md'), null);
});
test('tags: found outside code, matched whole and nested, any case', () => {
  assert.deepEqual(m.tagsIn('#a and #Work/Meeting, `#code` x#no #123 #1st (#in)'), ['a', 'Work/Meeting', '1st']);
  assert.deepEqual([...m.analyze('---\ntags: [fm]\n---\n# Heading\n#tag ##no\n```\n#nope\n```').tags], ['fm', 'tag']);
  for (const [tag, q, hit] of [['work', '#work', true], ['Work/meeting', '#work', true], ['workshop', '#work', false],
    ['work', '#Work/', true], ['work/a/b', 'work/a', true], ['work', '#work/a', false], ['x', '#', false]]) assert.equal(m.tagMatches(tag, q), hit, `${tag} ${q}`);
  assert.ok(m.isTagQuery('#work/a') && !m.isTagQuery('#work stuff') && !m.isTagQuery('#') && !m.isTagQuery('#12'));
});
test('templates', () => {
  assert.equal(m.fillTemplate('{{date}} {{title}} ${FOAM_DATE_YEAR} $FOAM_TITLE ${FOAM_X}', 'T', new Date(2026, 11, 17)),
    '2026-12-17 T 2026 T ${FOAM_X}');
});
