/*
 * scanner.js 逻辑测试（Node 18+，无需依赖）
 * 运行：node test/scanner.test.js
 */
'use strict';

const assert = require('assert');
const path = require('path');
const EMC = require(path.join(__dirname, '..', 'app', 'scanner.js'));

const DAY = 86400000;
const INACTIVE = 42 * DAY;

function ok(data) {
  return {
    ok: true,
    status: 200,
    json: async () => data,
    text: async () => JSON.stringify(data)
  };
}
function fail(status, text) {
  return {
    ok: false,
    status: status,
    json: async () => { throw new Error('no json'); },
    text: async () => text
  };
}

// ── 时间口径 ─────────────────────────────
(function testBoundary() {
  // 2026-11-29 09:59 UTC → 当天 10:00
  let t = Date.UTC(2026, 10, 29, 9, 59);
  assert.strictEqual(EMC.nextDayBoundary(t), Date.UTC(2026, 10, 29, 10, 0));
  // 10:01 → 次日 10:00
  t = Date.UTC(2026, 10, 29, 10, 1);
  assert.strictEqual(EMC.nextDayBoundary(t), Date.UTC(2026, 10, 30, 10, 0));
  // 恰好 10:00 → 当天
  t = Date.UTC(2026, 10, 29, 10, 0);
  assert.strictEqual(EMC.nextDayBoundary(t), t);
  console.log('✓ 结算点计算');
})();

// ── 规则 1-3 ─────────────────────────────
(function testFilters() {
  const towns = [
    { name: 'A', status: { isOpen: true, isRuined: false }, ranks: { Councillor: [] } },
    { name: 'B', status: { isOpen: false, isRuined: false }, ranks: { Councillor: [] } },
    { name: 'C', status: { isOpen: true, isRuined: true }, ranks: { Councillor: [] } },
    { name: 'D', status: { isOpen: true, isRuined: false }, ranks: { Councillor: [{ name: 'x' }] } }
  ];
  const got = EMC.candidateTowns(towns).map(t => t.name);
  assert.deepStrictEqual(got, ['A']);
  console.log('✓ 开放/非废墟/无议员筛选');
})();

// ── 全流程（mock fetch）─────────────────
function buildFixture() {
  const now = Date.now();
  const town = (name, uuid, opts) => Object.assign({
    name: name,
    uuid: uuid,
    status: { isOpen: true, isRuined: false, isPublic: true },
    ranks: { Councillor: [], Builder: [] },
    mayor: { name: 'Mayor_' + name, uuid: 'm-' + uuid },
    nation: { name: 'N', uuid: 'n' },
    residents: [{ name: 'Mayor_' + name, uuid: 'm-' + uuid }],
    stats: { numTownBlocks: 10, maxTownBlocks: 20, balance: 1.0, numTrusted: 0, numOutlaws: 0 },
    timestamps: { registered: now - 100 * DAY },
    coordinates: { spawn: { world: 'earth', x: 1.7, y: 64, z: -2.3 } },
    board: null, wiki: null, discord: null
  }, opts || {});

  const towns = [
    town('Good', 'u1', {
      residents: [{ name: 'Mayor_Good' }, { name: 'Other_Good' }]
    }),
    town('Ruined', 'u2', { status: { isOpen: true, isRuined: true } }),
    town('Closed', 'u3', { status: { isOpen: false, isRuined: false } }),
    town('Council', 'u4', { ranks: { Councillor: [{ name: 'c1' }] } }),
    town('MayorLast', 'u5', {
      residents: [{ name: 'Mayor_MayorLast' }]
    }),
    town('Far', 'u6', {
      residents: [{ name: 'Mayor_Far' }, { name: 'Other_Far' }]
    })
  ];

  const players = {
    mayor_good: { name: 'Mayor_Good', timestamps: { lastOnline: now - INACTIVE + 2 * DAY }, status: {} },
    other_good: { name: 'Other_Good', timestamps: { lastOnline: now - DAY }, status: {} },
    mayor_mayorlast: { name: 'Mayor_MayorLast', timestamps: { lastOnline: now - INACTIVE + 3 * DAY }, status: {} },
    mayor_far: { name: 'Mayor_Far', timestamps: { lastOnline: now - INACTIVE + 20 * DAY }, status: {} },
    other_far: { name: 'Other_Far', timestamps: { lastOnline: now - DAY }, status: {} }
  };

  return { towns, players };
}

(async function testScan() {
  const { towns, players } = buildFixture();
  const byUuid = {};
  towns.forEach(t => { byUuid[t.uuid] = t; });
  let calls = 0;

  globalThis.fetch = async function (url, opts) {
    calls++;
    const method = (opts && opts.method) || 'GET';
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    if (method === 'GET' && url.endsWith('/towns')) {
      return ok(towns.map(t => ({ name: t.name, uuid: t.uuid })));
    }
    if (method === 'POST' && url.endsWith('/towns')) {
      return ok(body.query.map(id => byUuid[id]).filter(Boolean));
    }
    if (method === 'POST' && url.endsWith('/players')) {
      return ok(body.query.map(n => players[n.toLowerCase()]).filter(Boolean));
    }
    return fail(404, 'not found');
  };

  const res = await EMC.scan({ key: 'fake', days: 7, ratePerSec: 100000, concurrency: 2 });

  assert.strictEqual(res.total_towns, 6);
  assert.strictEqual(res.candidates, 3, '规则1-3 应剩 Good/MayorLast/Far');
  assert.strictEqual(res.near, 2, 'Good + MayorLast 在窗口内');
  assert.strictEqual(res.rows.length, 1, '只有 Good 有继任者');
  assert.strictEqual(res.rows[0].town, 'Good');

  const d = res.details['u1'];
  assert.ok(d, '详情应存在');
  assert.strictEqual(d.residents.length, 2);
  assert.strictEqual(d.ranks.Builder, undefined, '空职位不输出');
  assert.strictEqual(d.spawn.x, 1.7);
  assert.strictEqual(res.rows[0].other_active, 1);
  console.log('✓ 全流程（含筛选、窗口、继任判定、详情）');
})()
  .then(testTransientAuth)
  .catch(e => { console.error('✗ 测试失败:', e); process.exit(1); });

// ── 401 抖动重试 / 无效 key ──────────────
async function testTransientAuth() {
  const { towns } = buildFixture();
  const byUuid = {};
  towns.forEach(t => { byUuid[t.uuid] = t; });
  let first = true;
  globalThis.fetch = async function (url, opts) {
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (opts.method === 'GET') {
      if (first) {
        first = false;
        return fail(401, 'No API key specified. You must specify an API key through headers.');
      }
      return ok(towns.map(t => ({ name: t.name, uuid: t.uuid })));
    }
    if (url.endsWith('/towns')) return ok(body.query.map(id => byUuid[id]).filter(Boolean));
    return ok([]);
  };
  const res = await EMC.scan({ key: 'fake', days: 7, ratePerSec: 100000, concurrency: 1 });
  assert.strictEqual(res.total_towns, towns.length);
  console.log('✓ 401 抖动自动重试');

  globalThis.fetch = async function () {
    return fail(401, 'Could not find an owner for this API key');
  };
  let err = null;
  try {
    await EMC.scan({ key: 'bad', days: 7, ratePerSec: 100000 });
  } catch (e) {
    err = e;
  }
  assert.ok(err && err.name === 'KeyError', '无效 key 应抛 KeyError');
  console.log('✓ 无效 key 识别');

  console.log('\n全部通过');
}
