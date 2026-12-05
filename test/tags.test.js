/*
 * app/tags.js 的纯逻辑测试（Node 18+，无依赖）
 * 运行：node test/tags.test.js
 */
'use strict';

const assert = require('assert');
const path = require('path');
const T = require(path.join(__dirname, '..', 'app', 'tags.js'));

function detail(over) {
  return Object.assign({ status: {}, stats: {} }, over || {});
}
function row(over) {
  return Object.assign({ id: 'a', town: 'Alpha', nation: 'Rus', mayor: 'Kuri', other_active: 2 }, over || {});
}

const r1 = row({ id: 'a', town: 'Alpha', nation: 'Rus', mayor: 'Kuri' });
const r2 = row({ id: 'b', town: 'Beta', nation: '无', mayor: 'Otto' });
const r3 = row({ id: 'c', town: 'Gamma' });

const details = {
  a: detail({
    status: {
      isOpen: true, isPublic: true, isForSale: true,
      isCapital: true, isOverClaimed: true
    }
  }),
  b: detail({
    status: {
      isOpen: true, isPublic: false, isForSale: false,
      isCapital: false, isOverClaimed: false
    }
  })
};

// ── 默认值 ─────────────────────────────
assert.deepStrictEqual(T.DEFAULT_IDS, ['open']);
console.log('✓ 默认标签');

// ── 单个标签 ───────────────────────────
assert.strictEqual(T.match(r1, 'open', details), true);
assert.strictEqual(T.match(r2, 'open', details), true);
assert.strictEqual(T.match(r3, 'open', details), true, '缺 status 时开放视为 true');

const closed = { d: { status: { isOpen: false } } };
assert.strictEqual(T.match(row({ id: 'd' }), 'open', closed), false);

assert.strictEqual(T.match(r1, 'public', details), true);
assert.strictEqual(T.match(r2, 'public', details), false, 'isPublic=false');
assert.strictEqual(T.match(r3, 'public', details), false, '缺 status 不能当公开');

assert.strictEqual(T.match(r1, 'sale', details), true);
assert.strictEqual(T.match(r2, 'sale', details), false);
assert.strictEqual(T.match(r1, 'capital', details), true);
assert.strictEqual(T.match(r2, 'capital', details), false);
assert.strictEqual(T.match(r1, 'oc', details), true);
assert.strictEqual(T.match(r2, 'oc', details), false);
console.log('✓ 5 个标签判定');

// ── AND 组合 ───────────────────────────
assert.strictEqual(T.matchAll(r1, ['open', 'sale'], details), true);
assert.strictEqual(T.matchAll(r1, ['open', 'sale', 'capital'], details), true);
assert.strictEqual(T.matchAll(r2, ['open', 'sale'], details), false);
assert.strictEqual(T.matchAll(r1, [], details), true, '空数组不过滤');
assert.strictEqual(T.matchAll(r1, ['open', 'nope'], details), false, '未知 id 返回 false');
console.log('✓ AND 组合');

// ── 联动计数 ───────────────────────────
const pool = [r1, r2, r3];
assert.strictEqual(T.countFor(pool, ['open'], 'sale', details), 1);
assert.strictEqual(T.countFor(pool, ['open'], 'public', details), 1);
assert.strictEqual(T.countFor(pool, ['open'], 'open', details), 3, '已选标签显示当前结果数');
assert.strictEqual(T.countFor(pool, ['sale'], 'capital', details), 1);
assert.strictEqual(T.countFor(pool, ['sale'], 'public', details), 1);
assert.strictEqual(T.countFor(pool, [], 'open', details), 3);
console.log('✓ 联动计数');

// ── 卡片徽章 ───────────────────────────
assert.deepStrictEqual(T.badges(r1, details).map(t => t.id), ['sale', 'capital', 'oc']);
assert.deepStrictEqual(T.badges(r2, details), []);
assert.deepStrictEqual(T.badges(r3, details), []);
console.log('✓ 卡片徽章');

// ── 搜索 ───────────────────────────────
assert.strictEqual(T.queryMatch(r1, 'alp'), true, '城镇名');
assert.strictEqual(T.queryMatch(r1, 'RUS'), true, '国家大小写');
assert.strictEqual(T.queryMatch(r1, 'kur'), true, '市长');
assert.strictEqual(T.queryMatch(r1, 'zzz'), false);
assert.strictEqual(T.queryMatch(r1, ''), true);
assert.strictEqual(T.queryMatch(r1, '   '), true);
assert.strictEqual(T.queryMatch(row({ town: 'A.B', nation: '', mayor: '' }), 'a.b'), true, '点号按字面匹配');
console.log('✓ 搜索匹配');

console.log('\n全部通过');
