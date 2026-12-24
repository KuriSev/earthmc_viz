/*
 * EarthMC 可抢城镇扫描器（纯前端，浏览器 / WebView / Node 均可运行）
 *
 * 规则见 README：
 *   开放加入 + 非废墟 + 无议员 + 市长 42 天失活时刻落在窗口内
 *
 * 用法：
 *   EMC.scan({ key, days, onProgress, signal })
 *
 * 断点续扫：
 *   EMC.scan({ key, days, resume, checkpoint })
 *   - resume：已保存的进度（含 now / ids / batches）；续扫固定沿用原 now
 *   - checkpoint：{ saveMeta(meta), saveBatch(scanId, stage, index, data) }
 *   - 是否还能续扫由 EMC.isResumable(cp, days, now) 判断
 */
(function (root) {
  'use strict';

  var API = 'https://api.earthmc.net/v4';
  var DAY = 86400000;
  var INACTIVE = 42 * DAY;
  // 每日结算点：当前为冬令时值 UTC 11:00 = UTC+8 19:00。
  // 11 月夏令时结束后官方把「新的一天」推后 1 小时；次年夏令时开始若恢复 18:00，需改回 10。
  var BOUNDARY_UTC_HOUR = 11;
  var TOWN_BATCH = 100;
  var PLAYER_BATCH = 50;
  var CONCURRENCY = 4;
  var RATE_PER_SEC = 2.4;
  var TRANSIENT_401 = /no api key specified/i;
  // 断点续扫：同一轮扫描的数据基准时间固定为 T0（now），且只在短时间内允许续扫；
  // 超过 TTL 或跨过每日结算点必须重扫，避免把不同时刻的数据当成同一快照。
  var CHECKPOINT_VERSION = 1;
  var CHECKPOINT_TTL_MS = 10 * 60 * 1000;

  // ── 小工具 ─────────────────────────────
  function chunk(arr, n) {
    var out = [];
    for (var i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
    return out;
  }

  function abortError() {
    try { return new DOMException('Aborted', 'AbortError'); }
    catch (e) { var err = new Error('Aborted'); err.name = 'AbortError'; return err; }
  }

  function throwIfAborted(signal) {
    if (signal && signal.aborted) throw abortError();
  }

  function sleep(ms, signal) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(resolve, ms);
      if (!signal) return;
      var onAbort = function () {
        clearTimeout(timer);
        reject(abortError());
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  function lower(s) { return (s == null ? '' : String(s)).toLowerCase(); }

  /** UTC 11:00（UTC+8 19:00）的每日结算点；正好整点返回自身 */
  function nextDayBoundary(ms) {
    var d = new Date(ms);
    var b = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(),
                     BOUNDARY_UTC_HOUR, 0, 0, 0);
    if (ms > b) b += DAY;
    return b;
  }

  /** 严格晚于 ms 的下一个每日结算点 */
  function nextBoundaryAfter(ms) {
    var b = nextDayBoundary(ms);
    if (b <= ms) b += DAY;
    return b;
  }

  /** 断点是否还能续扫：同窗口、未超时、未跨结算点、格式一致 */
  function isResumable(cp, days, now) {
    if (!cp || Number(cp.version) !== CHECKPOINT_VERSION) return false;
    if (!cp.scanId || !cp.now) return false;
    if (Number(cp.days) !== Number(days)) return false;
    var t0 = Number(cp.now);
    var t = now == null ? Date.now() : Number(now);
    if (!isFinite(t0) || !isFinite(t)) return false;
    if (t < t0 - 60000) return false;              // 时钟倒退
    if (t - t0 > CHECKPOINT_TTL_MS) return false;  // 停顿太久
    if (t >= nextBoundaryAfter(t0)) return false;  // 跨过了每日结算点
    if (!Array.isArray(cp.ids) || !cp.ids.length) return false;
    return true;
  }

  /** 毫秒 → UTC+8 的「YYYY-MM-DD HH:mm」 */
  function fmtCN(ms) {
    if (!ms) return '?';
    var d = new Date(ms + 8 * 3600000);
    function p(n) { return String(n).padStart(2, '0'); }
    return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) +
           ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
  }

  // ── 限速 ───────────────────────────────
  function Limiter(perSec) {
    this.interval = 1000 / perSec;
    this.nextAt = 0;
    this.tail = Promise.resolve();
  }
  Limiter.prototype.wait = function (signal) {
    var self = this;
    var run = this.tail.then(function () {
      throwIfAborted(signal);
      var now = Date.now();
      var delay = Math.max(0, self.nextAt - now);
      self.nextAt = Math.max(now, self.nextAt) + self.interval;
      return delay ? sleep(delay, signal) : null;
    });
    this.tail = run.catch(function () {});
    return run;
  };

  // ── HTTP ───────────────────────────────
  function KeyError(detail) {
    var e = new Error('KEY_INVALID');
    e.name = 'KeyError';
    e.detail = detail || '';
    return e;
  }

  function makeClient(key, limiter, signal, onRetry) {
    return async function request(method, path, body) {
      var lastErr = null;
      for (var attempt = 0; attempt < 4; attempt++) {
        await limiter.wait(signal);
        throwIfAborted(signal);
        var resp;
        try {
          resp = await fetch(API + path, {
            method: method,
            headers: {
              'Content-Type': 'application/json',
              'Authorization': 'Bearer ' + key
            },
            body: body ? JSON.stringify(body) : undefined,
            signal: signal
          });
        } catch (e) {
          if (e && e.name === 'AbortError') throw e;
          lastErr = e;
          if (attempt < 3) { await sleep(600 * (attempt + 1), signal); continue; }
          throw e;
        }
        if (resp.status === 429 && attempt < 3) {
          if (onRetry) onRetry(60);
          await sleep(60000, signal);
          continue;
        }
        if (resp.status === 401) {
          var text = '';
          try { text = await resp.text(); } catch (e) {}
          if (TRANSIENT_401.test(text) && attempt < 3) {
            await sleep(400 * (attempt + 1), signal);
            continue;
          }
          throw KeyError(text);
        }
        if (!resp.ok) {
          throw new Error('HTTP ' + resp.status);
        }
        return resp.json();
      }
      throw lastErr || new Error('请求失败');
    };
  }

  // ── 纯逻辑（可单独测试）─────────────────

  /** 规则 1-3：开放加入、非废墟、无议员 */
  function candidateTowns(towns) {
    return towns.filter(function (t) {
      var st = t.status || {};
      var cr = (t.ranks || {}).Councillor || [];
      return st.isOpen && !st.isRuined && cr.length === 0;
    });
  }

  /** 规则 4 前置：市长失活时刻落在 [now-1天, now+days] */
  function nearTowns(cand, playerByName, now, days) {
    var out = [];
    cand.forEach(function (t) {
      var mayor = t.mayor || {};
      var p = playerByName[lower(mayor.name)];
      var lo = p && p.timestamps && p.timestamps.lastOnline;
      if (!lo) return;
      lo = Number(lo);
      var expiry = lo + INACTIVE;
      if (expiry > now + days * DAY || expiry < now - DAY) return;
      var transfer = nextDayBoundary(Math.max(expiry, now));
      out.push({ town: t, mlo: lo, expiry: expiry, transfer: transfer });
    });
    return out;
  }

  /** 规则 4 判定 + 生成表格行与详情 */
  function buildResults(near, playerByName, now) {
    var rows = [];
    var details = {};
    near.forEach(function (n) {
      var t = n.town;
      var mlo = n.mlo, expiry = n.expiry, transfer = n.transfer;
      var mayorName = (t.mayor || {}).name || '?';
      var lastOnline = {};
      var resList = [];
      (t.residents || []).forEach(function (r) {
        var name = r.name || '';
        var p = playerByName[lower(name)] || {};
        var ts = p.timestamps || {};
        var lo = ts.lastOnline;
        lo = lo ? Number(lo) : null;
        var jt = ts.joinedTownAt;
        jt = jt ? Number(jt) : null;
        if (jt != null && !isFinite(jt)) jt = null;
        if (lo) lastOnline[lower(name)] = lo;
        resList.push({
          name: name,
          is_mayor: lower(name) === lower(mayorName),
          online: !!(p.status || {}).isOnline,
          joined_town_at: jt,
          joined_town_cn: jt ? fmtCN(jt) : '无数据',
          last_online: lo,
          last_online_cn: lo ? fmtCN(lo) : '无数据'
        });
      });
      var values = Object.keys(lastOnline).map(function (k) { return lastOnline[k]; });
      if (!values.length) return;   // residents 为空或居民数据缺失：算不出活跃居民，暂不列出
      // 不排除「市长是最后一名活跃居民」的镇（含只有市长一人）：
      // 在结算前加入并保持活跃的新居民会成为最活跃居民并接任，
      // 这类镇反而是没有现有竞争者的目标。

      resList.sort(function (a, b) { return (b.last_online || 0) - (a.last_online || 0); });

      var status = t.status || {};
      var spawn = (t.coordinates || {}).spawn || null;
      var ranks = {};
      Object.keys(t.ranks || {}).forEach(function (k) {
        var arr = (t.ranks[k] || []).filter(function (x) { return x && x.name; })
          .map(function (x) { return x.name; });
        if (arr.length) ranks[k] = arr;
      });
      var daysLeft = Math.max(0, Math.floor((transfer - now) / DAY));
      var uuid = t.uuid || t.name;

      rows.push({
        id: uuid,
        town: t.name,
        nation: (t.nation || {}).name || '无',
        mayor: mayorName,
        active_residents: (t.residents || []).length,
        other_active: Object.keys(lastOnline).filter(function (k) {
          return k !== lower(mayorName);
        }).length,
        bank_balance: (t.stats || {}).balance,
        councillors: ((t.ranks || {}).Councillor || [])
          .map(function (x) { return x && x.name; }).filter(Boolean),
        mayor_last_online: fmtCN(mlo),
        mayor_last_online_at: mlo,
        mayor_expire_cn: fmtCN(expiry),
        transfer_at: transfer,
        transfer_cn: fmtCN(transfer),
        days_left: daysLeft
      });

      details[uuid] = {
        town: t.name,
        nation: (t.nation || {}).name || '无',
        mayor: mayorName,
        founded_cn: fmtCN((t.timestamps || {}).registered),
        status: Object.keys(status).reduce(function (acc, k) {
          acc[k] = !!status[k];
          return acc;
        }, {}),
        stats: t.stats || {},
        spawn: spawn ? { world: spawn.world, x: spawn.x, y: spawn.y, z: spawn.z } : null,
        board: t.board || null,
        wiki: t.wiki || null,
        discord: t.discord || null,
        ranks: ranks,
        residents: resList,
        mayor_last_online_cn: fmtCN(mlo),
        mayor_last_online_at: mlo,
        mayor_expire_cn: fmtCN(expiry),
        transfer_cn: fmtCN(transfer),
        days_left: daysLeft
      };
    });
    rows.sort(function (a, b) {
      return (a.transfer_at - b.transfer_at) ||
             a.town.toLowerCase().localeCompare(b.town.toLowerCase());
    });
    return { rows: rows, details: details };
  }

  // ── 全流程 ─────────────────────────────
  async function scan(opts) {
    var key = (opts.key || '').trim();
    if (!key) throw new Error('NO_KEY');
    var days = opts.days == null ? 7 : Number(opts.days);
    var signal = opts.signal;
    var onProgress = opts.onProgress || function () {};
    var onRetry = opts.onRetry || null;
    var limiter = new Limiter(opts.ratePerSec || RATE_PER_SEC);
    var concurrency = opts.concurrency || CONCURRENCY;
    var req = makeClient(key, limiter, signal, onRetry);

    var checkpoint = opts.checkpoint || null;
    var resume = opts.resume || null;
    if (resume && (Number(resume.version) !== CHECKPOINT_VERSION ||
        Number(resume.days) !== days || !resume.now || !resume.scanId ||
        !Array.isArray(resume.ids))) {
      resume = null;
    }
    var resumedAt = resume ? Date.now() : null;
    var now = resume ? Number(resume.now) : Date.now();
    var startedAt = resume ? Number(resume.startedAt || resume.now) : now;
    var scanId = resume ? String(resume.scanId) : String(now);
    var ids = resume ? resume.ids.slice() : (opts.townIds ? opts.townIds.slice() : null);
    var pre = (resume && resume.batches) || {};
    var checkpointOn = !!checkpoint;

    async function saveMeta(meta) {
      if (!checkpointOn || !checkpoint || typeof checkpoint.saveMeta !== 'function') return;
      try { await checkpoint.saveMeta(meta); }
      catch (e) {
        checkpointOn = false;
        if (opts.onCheckpointError) opts.onCheckpointError(e);
      }
    }
    async function saveBatch(stage, index, data) {
      if (!checkpointOn || !checkpoint || typeof checkpoint.saveBatch !== 'function') return;
      try { await checkpoint.saveBatch(scanId, stage, index, data); }
      catch (e) {
        checkpointOn = false;
        if (opts.onCheckpointError) opts.onCheckpointError(e);
      }
    }

    function runBatches(path, items, size, stage) {
      var batches = chunk(items, size);
      var saved = pre[stage] || {};
      var out = [];
      var skip = {};
      var done = 0;
      for (var bi = 0; bi < batches.length; bi++) {
        if (Object.prototype.hasOwnProperty.call(saved, bi) && Array.isArray(saved[bi])) {
          skip[bi] = true;
          out.push.apply(out, saved[bi]);
          done++;
        }
      }
      onProgress({ stage: stage, done: done, total: batches.length });
      if (done >= batches.length) return Promise.resolve(out);
      var next = 0;
      async function worker() {
        while (true) {
          throwIfAborted(signal);
          var i = next++;
          if (i >= batches.length) return;
          if (skip[i]) continue;
          var data = await req('POST', path, { query: batches[i] });
          if (opts.townIds && !Array.isArray(data)) throw new Error('城镇或玩家数据格式错误');
          if (Array.isArray(data)) {
            out.push.apply(out, data);
            await saveBatch(stage, i, data);
          }
          done++;
          onProgress({ stage: stage, done: done, total: batches.length });
        }
      }
      var workers = [];
      for (var w = 0; w < Math.min(concurrency, batches.length); w++) workers.push(worker());
      return Promise.all(workers).then(function () { return out; });
    }

    onProgress({ stage: 'index', done: 0, total: 1 });
    if (!ids) {
      var index = await req('GET', '/towns');
      throwIfAborted(signal);
      ids = index.filter(function (t) { return t && t.uuid; }).map(function (t) { return t.uuid; });
      await saveMeta({
        version: CHECKPOINT_VERSION,
        scanId: scanId,
        now: now,
        days: days,
        startedAt: startedAt,
        ids: ids
      });
    }
    onProgress({ stage: 'index', done: 1, total: 1 });

    var towns = await runBatches('/towns', ids, TOWN_BATCH, 'towns');
    var cand = candidateTowns(towns);

    var mayorNames = Array.from(new Set(cand.map(function (t) {
      return ((t.mayor || {}).name || '').trim();
    }).filter(Boolean)));
    var mayorPlayers = await runBatches('/players', mayorNames, PLAYER_BATCH, 'mayors');
    var pByName = {};
    mayorPlayers.forEach(function (p) { if (p && p.name) pByName[lower(p.name)] = p; });

    var near = nearTowns(cand, pByName, now, days);

    var residentNames = Array.from(new Set(near.flatMap(function (n) {
      return (n.town.residents || []).map(function (r) { return (r.name || '').trim(); });
    }).filter(Boolean)));
    var resPlayers = await runBatches('/players', residentNames, PLAYER_BATCH, 'residents');
    resPlayers.forEach(function (p) { if (p && p.name) pByName[lower(p.name)] = p; });

    var built = buildResults(near, pByName, now);
    var finishedAt = Date.now();
    if (finishedAt - now > CHECKPOINT_TTL_MS || finishedAt >= nextBoundaryAfter(now)) {
      var stale = new Error('本次扫描耗时过长或跨过了每日结算点');
      stale.name = 'StaleScanError';
      throw stale;
    }
    var result = {
      now: now,
      days: days,
      total_towns: towns.length,
      candidates: cand.length,
      near: near.length,
      rows: built.rows,
      details: built.details,
      started_at: startedAt,
      completed_at: finishedAt,
      checkpoint_id: scanId
    };
    if (opts.townIds) {
      var needsResidents = new Set(near.map(function (item) { return item.town.uuid; }));
      result.unverified_ids = cand.filter(function (town) {
        var mayor = pByName[lower((town.mayor || {}).name)];
        return !mayor || !mayor.timestamps || !Number(mayor.timestamps.lastOnline) ||
          (needsResidents.has(town.uuid) && (town.residents || []).length && !built.details[town.uuid]);
      }).map(function (town) { return town.uuid; });
    }
    if (resumedAt) result.resumed_at = resumedAt;
    return result;
  }

  async function testConnection(key, signal) {
    var req = makeClient(key, new Limiter(RATE_PER_SEC), signal, function () {
      throw new Error('官方 API 正在限流，请稍后再试。');
    });
    var index = await req('GET', '/towns');
    if (!Array.isArray(index)) throw new Error('官方 API 返回的数据格式异常。');
  }

  var EMC = {
    API: API,
    DAY: DAY,
    INACTIVE: INACTIVE,
    CHECKPOINT_VERSION: CHECKPOINT_VERSION,
    CHECKPOINT_TTL_MS: CHECKPOINT_TTL_MS,
    nextDayBoundary: nextDayBoundary,
    isResumable: isResumable,
    fmtCN: fmtCN,
    candidateTowns: candidateTowns,
    nearTowns: nearTowns,
    buildResults: buildResults,
    testConnection: testConnection,
    scan: scan
  };

  root.EMC = EMC;
  if (typeof module !== 'undefined' && module.exports) module.exports = EMC;
})(typeof globalThis !== 'undefined' ? globalThis : this);
