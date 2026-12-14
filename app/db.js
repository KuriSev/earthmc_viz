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
  var DB_VERSION = 2;          // 每次结构变更 +1，并在 migrate() 里写迁移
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
    // v2：断点续扫的临时进度（不参与备份；完成/过期后清除）
    if (oldVersion < 2) {
      if (!db.objectStoreNames.contains('checkpoints')) {
        db.createObjectStore('checkpoints', { keyPath: 'k' });
      }
    }
    // v3 及以后：
    // if (oldVersion < 3) { ... 新增 store / 补充字段 ... }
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
      started_at: result.started_at || id,
      resumed_at: result.resumed_at || null,
      completed_at: result.completed_at || null,
      checkpoint_id: result.checkpoint_id || null,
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

  // ── 断点续扫（checkpoints）──────────────
  var CK_META_KEY = 'current';

  /** 保存扫描的元信息（now / days / ids / scanId 等） */
  function saveCheckpointMeta(db, meta) {
    return run(db, ['checkpoints'], 'readwrite', function (tx) {
      tx.objectStore('checkpoints').put(Object.assign({}, meta, { k: CK_META_KEY }));
      return null;
    });
  }

  /** 保存某一批抓取结果；按 scanId + stage + index 存，避免每次重写整个大数组 */
  function saveCheckpointBatch(db, scanId, stage, index, data) {
    return run(db, ['checkpoints'], 'readwrite', function (tx) {
      tx.objectStore('checkpoints').put({
        k: scanId + ':' + stage + ':' + index,
        scanId: scanId,
        stage: stage,
        index: index,
        data: data,
        saved_at: Date.now()
      });
      return null;
    });
  }

  /** 读取当前断点；batches 形如 {towns:{0:[...]}, mayors:{...}, residents:{...}} */
  async function loadCheckpoint(db) {
    var meta = await run(db, ['checkpoints'], 'readonly', function (tx) {
      return reqPromise(tx.objectStore('checkpoints').get(CK_META_KEY));
    });
    if (!meta || !meta.scanId) return null;
    var all = await run(db, ['checkpoints'], 'readonly', function (tx) {
      return reqPromise(tx.objectStore('checkpoints').getAll());
    });
    var batches = {}, updatedAt = meta.updated_at || 0, count = 0;
    (all || []).forEach(function (r) {
      if (!r || r.k === CK_META_KEY || r.scanId !== meta.scanId) return;
      if (!r.stage || r.index == null || !Array.isArray(r.data)) return;
      (batches[r.stage] = batches[r.stage] || {})[r.index] = r.data;
      if (r.saved_at && r.saved_at > updatedAt) updatedAt = r.saved_at;
      count++;
    });
    var out = Object.assign({}, meta);
    delete out.k;
    out.batches = batches;
    out.batch_count = count;
    out.updated_at = updatedAt;
    return out;
  }

  /** 清除断点；不传 scanId 时清掉所有 checkpoints */
  async function clearCheckpoint(db, scanId) {
    var all = await run(db, ['checkpoints'], 'readonly', function (tx) {
      return reqPromise(tx.objectStore('checkpoints').getAll());
    });
    var keys = [];
    (all || []).forEach(function (r) {
      if (!r) return;
      if (r.k === CK_META_KEY) {
        if (!scanId || r.scanId === scanId) keys.push(r.k);
      } else if (!scanId || r.scanId === scanId) {
        keys.push(r.k);
      }
    });
    if (!keys.length) return;
    await run(db, ['checkpoints'], 'readwrite', function (tx) {
      keys.forEach(function (k) { tx.objectStore('checkpoints').delete(k); });
      return null;
    });
  }

  async function clearAll(db) {
    await run(db, ['scans', 'towns', 'meta', 'checkpoints'], 'readwrite', function (tx) {
      tx.objectStore('scans').clear();
      tx.objectStore('towns').clear();
      tx.objectStore('meta').clear();
      tx.objectStore('checkpoints').clear();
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
    clearAll: clearAll,
    saveCheckpointMeta: saveCheckpointMeta,
    saveCheckpointBatch: saveCheckpointBatch,
    loadCheckpoint: loadCheckpoint,
    clearCheckpoint: clearCheckpoint
  };

  root.EMCDB = EMCDB;
  if (typeof module !== 'undefined' && module.exports) module.exports = EMCDB;
})(typeof globalThis !== 'undefined' ? globalThis : this);
