/*
 * 本地数据库（IndexedDB）—— 为后续版本升级保留数据
 *
 * 设计目标：
 *   - 扫描结果、城镇详情持久化，升级 App 后仍可读取
 *   - schema 版本号 + 迁移入口（新增 store / 字段时在这里追加）
 *   - 支持整体备份 / 恢复（换机、重装、跨 WebView 来源迁移）
 *
 * 用法：
 *   const db = await EMCDB.open();
 *   await EMCDB.saveScan(db, result);
 *   const latest = await EMCDB.latestScan(db);
 *
 * 注意：file:// 等不支持 IndexedDB 的环境会抛出，调用方应回退 localStorage。
 */
(function (root) {
  'use strict';

  var DB_NAME = 'emc_viz';
  var DB_VERSION = 1;          // 每次结构变更 +1，并在 migrate() 里写迁移
  var MAX_SCANS = 20;          // 只保留最近 N 次扫描，避免无限膨胀

  function migrate(db, oldVersion) {
    // v1：首次创建
    if (oldVersion < 1) {
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'k' });
      }
      if (!db.objectStoreNames.contains('scans')) {
        db.createObjectStore('scans', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('towns')) {
        db.createObjectStore('towns', { keyPath: 'uuid' });
      }
    }
    // v2 及以后：
    // if (oldVersion < 2) { ... 新增 store / 补充字段 ... }
  }

  function open() {
    return new Promise(function (resolve, reject) {
      var req;
      try {
        if (typeof indexedDB === 'undefined') throw new Error('IndexedDB unavailable');
        req = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (e) {
        reject(e);
        return;
      }
      req.onupgradeneeded = function (ev) {
        migrate(req.result, ev.oldVersion || 0);
      };
      req.onsuccess = function () {
        var db = req.result;
        db.onversionchange = function () { db.close(); };
        resolve(db);
      };
      req.onerror = function () { reject(req.error || new Error('open failed')); };
      req.onblocked = function () { reject(new Error('blocked')); };
    });
  }

  function run(db, stores, mode, fn) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(stores, mode);
      var out;
      try {
        out = fn(tx);
      } catch (e) {
        reject(e);
        return;
      }
      tx.oncomplete = function () { resolve(out); };
      tx.onerror = function () { reject(tx.error); };
      tx.onabort = function () { reject(tx.error || new Error('aborted')); };
    });
  }

  function reqPromise(request) {
    return new Promise(function (resolve, reject) {
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error); };
    });
  }

  function summarize(result) {
    return {
      id: result.now,
      at: result.now,
      days: result.days,
      total_towns: result.total_towns,
      candidates: result.candidates,
      near: result.near,
      count: (result.rows || []).length,
      saved_at: Date.now()
    };
  }

  /** 保存一次扫描（结果 + 城镇快照 + meta 指针），并清理旧记录 */
  async function saveScan(db, result) {
    var id = Number(result.now) || Date.now();
    var record = {
      id: id,
      at: id,
      days: result.days,
      total_towns: result.total_towns,
      candidates: result.candidates,
      near: result.near,
      saved_at: Date.now(),
      rows: result.rows || [],
      details: result.details || {}
    };

    await run(db, ['scans', 'towns', 'meta'], 'readwrite', function (tx) {
      tx.objectStore('scans').put(record);

      var townStore = tx.objectStore('towns');
      Object.keys(record.details).forEach(function (uuid) {
        var d = record.details[uuid];
        townStore.put(Object.assign({}, d, {
          uuid: uuid,
          last_scan_id: id,
          updated_at: record.saved_at
        }));
      });

      tx.objectStore('meta').put({ k: 'lastScan', id: id, at: id, saved_at: record.saved_at });
      tx.objectStore('meta').put({ k: 'schema', version: DB_VERSION });
      return null;
    });

    await prune(db);
    return record;
  }

  /** 只保留最近 MAX_SCANS 次 */
  async function prune(db) {
    var all = await run(db, ['scans'], 'readonly', function (tx) {
      return reqPromise(tx.objectStore('scans').getAll());
    });
    if (!Array.isArray(all) || all.length <= MAX_SCANS) return;
    all.sort(function (a, b) { return b.id - a.id; });
    var drop = all.slice(MAX_SCANS).map(function (r) { return r.id; });
    await run(db, ['scans'], 'readwrite', function (tx) {
      var store = tx.objectStore('scans');
      drop.forEach(function (id) { store.delete(id); });
      return null;
    });
  }

  async function latestScan(db) {
    var meta = await run(db, ['meta'], 'readonly', function (tx) {
      return reqPromise(tx.objectStore('meta').get('lastScan'));
    });
    if (meta && meta.id) {
      var hit = await run(db, ['scans'], 'readonly', function (tx) {
        return reqPromise(tx.objectStore('scans').get(meta.id));
      });
      if (hit) return hit;
    }
    var all = await run(db, ['scans'], 'readonly', function (tx) {
      return reqPromise(tx.objectStore('scans').getAll());
    });
    if (!Array.isArray(all) || !all.length) return null;
    all.sort(function (a, b) { return b.id - a.id; });
    return all[0];
  }

  async function listScans(db) {
    var all = await run(db, ['scans'], 'readonly', function (tx) {
      return reqPromise(tx.objectStore('scans').getAll());
    });
    if (!Array.isArray(all)) return [];
    return all.map(summarizeRecord).sort(function (a, b) { return b.id - a.id; });
  }

  function summarizeRecord(r) {
    return {
      id: r.id, at: r.at, days: r.days, total_towns: r.total_towns,
      candidates: r.candidates, near: r.near, count: (r.rows || []).length,
      saved_at: r.saved_at
    };
  }

  async function getTown(db, uuid) {
    return run(db, ['towns'], 'readonly', function (tx) {
      return reqPromise(tx.objectStore('towns').get(uuid));
    });
  }

  async function exportAll(db) {
    var scans = await run(db, ['scans'], 'readonly', function (tx) {
      return reqPromise(tx.objectStore('scans').getAll());
    });
    var towns = await run(db, ['towns'], 'readonly', function (tx) {
      return reqPromise(tx.objectStore('towns').getAll());
    });
    var meta = await run(db, ['meta'], 'readonly', function (tx) {
      return reqPromise(tx.objectStore('meta').getAll());
    });
    return {
      app: 'earthmc_viz',
      schemaVersion: DB_VERSION,
      exportedAt: Date.now(),
      scans: scans || [],
      towns: towns || [],
      meta: meta || []
    };
  }

  /** 导入备份：按 id / uuid 合并，不删除现有数据 */
  async function importAll(db, payload) {
    if (!payload || payload.app !== 'earthmc_viz') throw new Error('不是有效的备份文件');
    if (Number(payload.schemaVersion) > DB_VERSION) {
      throw new Error('备份来自更高版本（schema v' + payload.schemaVersion + '），请升级 App');
    }
    var counts = { scans: 0, towns: 0 };
    await run(db, ['scans', 'towns', 'meta'], 'readwrite', function (tx) {
      (payload.scans || []).forEach(function (s) {
        if (s && s.id != null) { tx.objectStore('scans').put(s); counts.scans++; }
      });
      (payload.towns || []).forEach(function (t) {
        if (t && t.uuid) { tx.objectStore('towns').put(t); counts.towns++; }
      });
      (payload.meta || []).forEach(function (m) {
        if (m && m.k) tx.objectStore('meta').put(m);
      });
      return null;
    });
    return counts;
  }

  async function clearAll(db) {
    await run(db, ['scans', 'towns', 'meta'], 'readwrite', function (tx) {
      tx.objectStore('scans').clear();
      tx.objectStore('towns').clear();
      tx.objectStore('meta').clear();
      return null;
    });
  }

  var EMCDB = {
    DB_NAME: DB_NAME,
    DB_VERSION: DB_VERSION,
    MAX_SCANS: MAX_SCANS,
    open: open,
    saveScan: saveScan,
    latestScan: latestScan,
    listScans: listScans,
    getTown: getTown,
    exportAll: exportAll,
    importAll: importAll,
    clearAll: clearAll
  };

  root.EMCDB = EMCDB;
  if (typeof module !== 'undefined' && module.exports) module.exports = EMCDB;
})(typeof globalThis !== 'undefined' ? globalThis : this);
