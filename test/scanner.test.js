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
  // 2026-11-29 10:59 UTC → 当天 11:00（UTC+8 19:00）
  let t = Date.UTC(2026, 10, 29, 10, 59);
  assert.strictEqual(EMC.nextDayBoundary(t), Date.UTC(2026, 10, 29, 11, 0));
  // 11:01 → 次日 11:00
  t = Date.UTC(2026, 10, 29, 11, 1);
  assert.strictEqual(EMC.nextDayBoundary(t), Date.UTC(2026, 10, 30, 11, 0));
  // 恰好 11:00 → 当天
  t = Date.UTC(2026, 10, 29, 11, 0);
  assert.strictEqual(EMC.nextDayBoundary(t), t);
  console.log('✓ 结算点计算');
})();

// ── 断点有效期 ───────────────────────────
(function testResumable() {
  const base = Date.UTC(2026, 11, 14, 1, 0); // 01:00 UTC（UTC+8 09:00），距 11:00 UTC 结算点还早
  const cp = {
    version: EMC.CHECKPOINT_VERSION, scanId: 's1', now: base,
    days: 7, startedAt: base, ids: ['u1']
  };
  assert.strictEqual(EMC.isResumable(cp, 7, base + 5 * 60000), true);
  assert.strictEqual(EMC.isResumable(cp, 7, base + EMC.CHECKPOINT_TTL_MS + 1), false, '超过 TTL');
  assert.strictEqual(EMC.isResumable(cp, 14, base + 60000), false, '窗口不同');
  assert.strictEqual(EMC.isResumable({ ...cp, version: 0 }, 7, base + 60000), false, '版本不同');
  assert.strictEqual(EMC.isResumable({ ...cp, ids: [] }, 7, base + 60000), false, '没有城镇索引');

  // 10:59:30 UTC 开始，1 分钟后跨过 11:00（UTC）结算点 → 失效
  const near = Date.UTC(2026, 11, 14, 10, 59, 30);
  const cp2 = { ...cp, now: near, startedAt: near };
  assert.strictEqual(EMC.isResumable(cp2, 7, near + 5000), true);
  assert.strictEqual(EMC.isResumable(cp2, 7, near + 60000), false, '跨结算点');

  // 恰好 11:00 开始：下一个结算点是次日，不应立即失效
  const at = Date.UTC(2026, 11, 14, 11, 0, 0);
  const cp3 = { ...cp, now: at, startedAt: at };
  assert.strictEqual(EMC.isResumable(cp3, 7, at + 60000), true);
  console.log('✓ 断点有效期');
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
    mayor_good: { name: 'Mayor_Good', timestamps: { lastOnline: now - INACTIVE + 2 * DAY, joinedTownAt: now - 30 * DAY }, status: {} },
    other_good: { name: 'Other_Good', timestamps: { lastOnline: now - DAY, joinedTownAt: now - 2 * DAY }, status: {} },
    mayor_mayorlast: { name: 'Mayor_MayorLast', timestamps: { lastOnline: now - INACTIVE + 3 * DAY, joinedTownAt: null }, status: {} },
    mayor_far: { name: 'Mayor_Far', timestamps: { lastOnline: now - INACTIVE + 20 * DAY, joinedTownAt: now - 50 * DAY }, status: {} },
    other_far: { name: 'Other_Far', timestamps: { lastOnline: now - DAY, joinedTownAt: now - 10 * DAY }, status: {} }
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
  assert.strictEqual(res.rows.length, 2, '只有市长一人的镇也应列出');
  assert.strictEqual(res.rows[0].town, 'Good');
  assert.strictEqual(res.rows[1].town, 'MayorLast');
  assert.strictEqual(res.rows[1].other_active, 0, 'MayorLast 没有其他活跃居民');

  const d = res.details['u1'];
  assert.ok(d, '详情应存在');
  assert.strictEqual(d.residents.length, 2);
  assert.strictEqual(d.ranks.Builder, undefined, '空职位不输出');
  assert.strictEqual(d.spawn.x, 1.7);
  assert.strictEqual(res.rows[0].other_active, 1);
  assert.ok(res.details['u5'], 'MayorLast 也应有详情');

  const otherGood = d.residents.find(r => r.name === 'Other_Good');
  assert.ok(otherGood, 'Good 应有 Other_Good');
  assert.strictEqual(otherGood.joined_town_at, players.other_good.timestamps.joinedTownAt);
  assert.strictEqual(otherGood.joined_town_cn, EMC.fmtCN(players.other_good.timestamps.joinedTownAt));
  assert.ok(!('mayor_joined_town_cn' in d), '继任时间线不再输出市长加入城镇字段');
  const mayorGood = d.residents.find(r => r.name === 'Mayor_Good');
  assert.strictEqual(mayorGood.joined_town_at, players.mayor_good.timestamps.joinedTownAt,
    '市长在居民表里的加入时间');

  const onlyMayor = res.details['u5'].residents[0];
  assert.strictEqual(onlyMayor.joined_town_at, null, '缺失 joinedTownAt 输出 null');
  assert.strictEqual(onlyMayor.joined_town_cn, '无数据');
  console.log('✓ 全流程（含筛选、窗口、继任判定、详情）');
})()
  .then(testTransientAuth)
  .then(testResume)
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
}

// ── 断点续扫 ─────────────────────────────
async function testResume() {
  const { towns, players } = buildFixture();
  const byUuid = {};
  towns.forEach(t => { byUuid[t.uuid] = t; });

  function makeCheckpointStore() {
    let meta = null;
    const batches = {};
    return {
      adapter: {
        saveMeta: async function (m) { meta = JSON.parse(JSON.stringify(m)); },
        saveBatch: async function (scanId, stage, index, data) {
          (batches[stage] = batches[stage] || {})[index] = JSON.parse(JSON.stringify(data));
        }
      },
      load: function () {
        if (!meta) return null;
        return Object.assign({}, JSON.parse(JSON.stringify(meta)), {
          batches: JSON.parse(JSON.stringify(batches))
        });
      }
    };
  }

  function installFetch(counter) {
    globalThis.fetch = async function (url, opts) {
      counter.n++;
      const method = (opts && opts.method) || 'GET';
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      if (method === 'GET' && url.endsWith('/towns')) {
        return ok(towns.map(t => ({ name: t.name, uuid: t.uuid })));
      }
      if (url.endsWith('/towns')) {
        return ok(body.query.map(id => byUuid[id]).filter(Boolean));
      }
      if (url.endsWith('/players')) {
        return ok(body.query.map(n => players[n.toLowerCase()]).filter(Boolean));
      }
      return fail(404, 'not found');
    };
  }

  const store = makeCheckpointStore();
  let counter = { n: 0 };
  installFetch(counter);
  const first = await EMC.scan({
    key: 'fake', days: 7, ratePerSec: 100000, concurrency: 2,
    checkpoint: store.adapter
  });
  assert.strictEqual(first.rows.length, 2);
  const cp = store.load();
  assert.ok(cp && cp.batches && cp.batches.towns, '应保存城镇批次');
  assert.ok(cp.batches.mayors && cp.batches.residents, '应保存市长/居民批次');

  // 所有批次都在断点里：续扫不再发请求，且沿用原基准时间
  counter = { n: 0 };
  installFetch(counter);
  const second = await EMC.scan({
    key: 'fake', days: 7, ratePerSec: 100000, concurrency: 2,
    resume: cp, checkpoint: store.adapter
  });
  assert.strictEqual(counter.n, 0, '断点完整时不应再请求 API');
  assert.strictEqual(second.now, first.now, '续扫沿用原 now');
  assert.deepStrictEqual(second.rows.map(r => r.town), first.rows.map(r => r.town));

  // 删掉一个城镇批次：只补拉这一批
  const cp2 = store.load();
  const townKeys = Object.keys(cp2.batches.towns);
  delete cp2.batches.towns[townKeys[0]];
  counter = { n: 0 };
  installFetch(counter);
  const third = await EMC.scan({
    key: 'fake', days: 7, ratePerSec: 100000, concurrency: 2,
    resume: cp2, checkpoint: store.adapter
  });
  assert.strictEqual(counter.n, 1, '只应补拉缺失的 1 个批次');
  assert.deepStrictEqual(third.rows.map(r => r.town), first.rows.map(r => r.town));
  assert.strictEqual(third.now, first.now);
  assert.ok(third.resumed_at, '应记录续扫开始时间');

  // 即使所有批次都在断点里，超过 TTL 的会话也必须作废
  const cpOld = store.load();
  cpOld.now = Date.now() - EMC.CHECKPOINT_TTL_MS - 1000;
  cpOld.startedAt = cpOld.now;
  let staleErr = null;
  try {
    await EMC.scan({
      key: 'fake', days: 7, ratePerSec: 100000, concurrency: 2,
      resume: cpOld
    });
  } catch (e) {
    staleErr = e;
  }
  assert.ok(staleErr && staleErr.name === 'StaleScanError', '过期会话应抛 StaleScanError');
  console.log('✓ 断点续扫');

  console.log('\n全部通过');
}
