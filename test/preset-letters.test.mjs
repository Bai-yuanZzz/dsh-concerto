/**
 * #275 系统提示注入「信箱未读」段（信件方案 A）：
 * 只报事实（几封未读 + 最新一封），判据是 pendingLetters 的未归档集合（#276 起），
 * 读不到 / 读坏了返回空串不抛。归档（B）与唤醒（C）不在本单。
 */
import './helpers/coordinate-home.mjs'; // 必须第一行：#147 把 marks.json 落盘目录挪到临时目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installPreset } from '../lib/preset.js';
import { lettersPath, replyLetter, sendLetter } from '../lib/studio-letters.js';

const SECTION = 'code-studio: letters pending';

/** 用假 ctx 装一遍预设，取回该段的注册规格（配一个能跑的 systemPrompt 服务）。 */
function lettersSection() {
  const sections = new Map();
  const prompt = {
    section: (spec) => { sections.set(spec.name, spec); return () => {}; },
    getSectionOrder: () => 3100,
  };
  const ctx = { get: (key) => (key === 'systemPrompt' ? prompt : undefined) };
  installPreset({ ctx });
  return sections.get(SECTION);
}

function textOf(section, cwd) {
  return section.text({ scope: { session: { header: { cwd } } } });
}

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), 'cs-preset-letters-'));
  mkdirSync(join(root, '.coordinate'), { recursive: true }); // 让 lettersRoot 钉在这个根，不上溯
  return root;
}

test('段注册：order = base(3100) - 30 = 3070', () => {
  const section = lettersSection();
  assert.ok(section, `没注册 ${SECTION}`);
  assert.equal(section.order, 3070);
});

test('空信箱 → 空串', () => {
  const root = tempRoot();
  try {
    assert.equal(textOf(lettersSection(), root), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2 封未读 → 含「2 封未读」与最新一封的 id', () => {
  const root = tempRoot();
  try {
    sendLetter(root, { from: 'u1', body: '第一封', at: '2026-01-01T00:00:00.000Z' });
    const newest = sendLetter(root, { from: 'u1', body: '第二封', at: '2026-01-01T00:00:01.000Z' });
    const text = textOf(lettersSection(), root);
    assert.match(text, /2 封未读/);
    assert.ok(text.includes(newest.id), `缺最新一封 id：${text}`);
    assert.match(text, /第二封/, '最新一封的正文摘要');
    assert.ok(!text.includes('第一封'), '只显示最新一封：' + text);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('已被 replyLetter 回过的一封仍是未读（回没回 ≠ 读没读，#276 判据换成 pending 集合）', () => {
  const root = tempRoot();
  try {
    const first = sendLetter(root, { from: 'u1', body: '要回的', at: '2026-01-01T00:00:00.000Z' });
    sendLetter(root, { from: 'u1', body: '还在的', at: '2026-01-01T00:00:01.000Z' });
    assert.equal(replyLetter(root, { id: first.id, by: 'director', body: '收到' }).ok, true);
    // 原字段 state 仍是 open（一信一文件，不回写老信），派生后变 replied 只作展示；
    // 「读过」由信文件是否还在 `inbox/` 决定（读即归档到 `archive/`）。
    // 换成按派生 state 数 open 时这条会算出 1，必红。
    const text = textOf(lettersSection(), root);
    assert.match(text, /2 封未读/, text);
    assert.ok(!text.includes('1 封未读'), text);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('正文换行压成一行，超 80 字截断加 …', () => {
  const root = tempRoot();
  try {
    sendLetter(root, { from: 'u1', body: `第一行\n第二行\n${'很'.repeat(100)}` });
    const text = textOf(lettersSection(), root);
    assert.ok(!text.includes('\n'), `摘要必须单行：${JSON.stringify(text)}`);
    const preview = text.slice(text.lastIndexOf('：') + 1);
    assert.ok(preview.endsWith('…'), `超长要加省略号：${preview}`);
    assert.equal(Array.from(preview).length, 81, '80 字 + …');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('根不存在 / 信箱文件坏 / 没有会话头 → 空串不抛', () => {
  const section = lettersSection();
  const missing = join(tmpdir(), `cs-preset-letters-missing-${Date.now()}`);
  assert.equal(textOf(section, missing), '');
  assert.equal(section.text({}), '');

  const root = tempRoot();
  try {
    mkdirSync(join(root, '.coordinate', 'letters'), { recursive: true });
    writeFileSync(lettersPath(root), '{not json}\n', 'utf8');
    assert.equal(textOf(section, root), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
