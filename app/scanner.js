/*
 * EarthMC 可抢城镇扫描器（纯前端，浏览器 / WebView / Node 均可运行）
 *
 * 规则见 README：
 *   开放加入 + 非废墟 + 无议员 + 市长 42 天失活时刻落在窗口内 + 市长不是最后一名活跃居民
 *
 * 用法：
 *   EMC.scan({ key, days, onProgress, signal })
 */
(function (root) {
  'use strict';

  var API = 'https://api.earthmc.net/v4';
  var DAY = 86400000;
  var INACTIVE = 42 * DAY;
  var BOUNDARY_UTC_HOUR = 10;
  var TOWN_BATCH = 100;
  var PLAYER_BATCH = 50;
  var CONCURRENCY = 4;
  var RATE_PER_SEC = 2.4;
  var TRANSIENT_401 = /no api key specified/i;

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

  /** UTC 10:00 之后的第一个每日结算点（毫秒） */
  function nextDayBoundary(ms) {
    var d = new Date(ms);
    var b = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(),
                     BOUNDARY_UTC_HOUR, 0, 0, 0);
    if (ms > b) b += DAY;
    return b;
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
        var lo = (p.timestamps || {}).lastOnline;
        lo = lo ? Number(lo) : null;
        if (lo) lastOnline[lower(name)] = lo;
        resList.push({
          name: name,
          is_mayor: lower(name) === lower(mayorName),
          online: !!(p.status || {}).isOnline,
          last_online: lo,
          last_online_cn: lo ? fmtCN(lo) : '无数据'
        });
      });
      var values = Object.keys(lastOnline).map(function (k) { return lastOnline[k]; });
      if (!values.length) return;
      if (Math.max.apply(null, values) === mlo) return;   // 市长是最后一人 → 废墟，不是转移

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
    var now = Date.now();

    function runBatches(path, items, size, stage) {
      var batches = chunk(items, size);
      var out = [];
      var next = 0, done = 0;
      onProgress({ stage: stage, done: 0, total: batches.length });
      if (!batches.length) return Promise.resolve(out);
      async function worker() {
        while (true) {
          throwIfAborted(signal);
          var i = next++;
          if (i >= batches.length) return;
          var data = await req('POST', path, { query: batches[i] });
          if (Array.isArray(data)) out.push.apply(out, data);
          done++;
          onProgress({ stage: stage, done: done, total: batches.length });
        }
      }
      var workers = [];
      for (var w = 0; w < Math.min(concurrency, batches.length); w++) workers.push(worker());
      return Promise.all(workers).then(function () { return out; });
    }

    onProgress({ stage: 'index', done: 0, total: 1 });
    var index = await req('GET', '/towns');
    throwIfAborted(signal);
    var ids = index.filter(function (t) { return t && t.uuid; }).map(function (t) { return t.uuid; });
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
    return {
      now: now,
      days: days,
      total_towns: towns.length,
      candidates: cand.length,
      near: near.length,
      rows: built.rows,
      details: built.details
    };
  }

  var EMC = {
    API: API,
    DAY: DAY,
    INACTIVE: INACTIVE,
    nextDayBoundary: nextDayBoundary,
    fmtCN: fmtCN,
    candidateTowns: candidateTowns,
    nearTowns: nearTowns,
    buildResults: buildResults,
    scan: scan
  };

  root.EMC = EMC;
  if (typeof module !== 'undefined' && module.exports) module.exports = EMC;
})(typeof globalThis !== 'undefined' ? globalThis : this);
