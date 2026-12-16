/*
 * 用无头 Edge + CDP 验证 app/db.js 与页面启动流程
 * 运行：node test/e2e.db.js
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const EDGE = process.env.EDGE ||
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 9333;
const PROFILE = 'C:/Users/1/AppData/Local/Temp/emc_e2e_profile';
const PAGE = 'file:///D:/MyProject/earthmc_viz/app/index.html';

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitForPort() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + PORT + '/json/version');
      if (r.ok) return;
    } catch (e) { /* not up yet */ }
    await sleep(200);
  }
  throw new Error('Edge 调试端口未就绪');
}

function evaluate(ws, expression) {
  return new Promise((resolve, reject) => {
    const id = Math.floor(Math.random() * 1e9);
    function onMessage(e) {
      let m;
      try { m = JSON.parse(e.data); } catch (err) { return; }
      if (m.id !== id) return;
      ws.removeEventListener('message', onMessage);
      if (m.error) return reject(new Error(JSON.stringify(m.error)));
      if (m.result && m.result.exceptionDetails) {
        return reject(new Error(m.result.exceptionDetails.text + ' ' +
          JSON.stringify(m.result.exceptionDetails.exception || {})));
      }
      resolve(m.result && m.result.result ? m.result.result.value : undefined);
    }
    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify({
      id: id,
      method: 'Runtime.evaluate',
      params: { expression: expression, awaitPromise: true, returnByValue: true }
    }));
  });
}

async function main() {
  fs.rmSync(PROFILE, { recursive: true, force: true });
  const proc = spawn(EDGE, [
    '--headless=new', '--disable-gpu',
    '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + PROFILE,
    '--no-first-run', '--no-default-browser-check',
    PAGE
  ], { stdio: 'ignore' });

  let ws;
  try {
    await waitForPort();
    let page = null;
    for (let i = 0; i < 30 && !page; i++) {
      const tabs = await (await fetch('http://127.0.0.1:' + PORT + '/json')).json();
      page = tabs.find(t => t.type === 'page' && t.url.indexOf('earthmc_viz') !== -1) ||
             tabs.find(t => t.type === 'page');
      if (!page) await sleep(200);
    }
    if (!page) throw new Error('找不到页面标签');

    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', rej, { once: true });
    });

    // 等页面脚本执行完
    await sleep(1500);

    const boot = await evaluate(ws, `JSON.stringify({
      emcdb: typeof EMCDB,
      emc: typeof EMC,
      foot: (document.querySelector('#foot')||{}).textContent || '',
      rows: document.querySelectorAll('#list .town').length
    })`);
    console.log('启动状态:', boot);

    const result = await evaluate(ws, `(async () => {
      const out = {};
      out.hasIDB = typeof indexedDB !== 'undefined';
      try {
        const db = await EMCDB.open();
        await EMCDB.clearAll(db);
        const now = Date.now();
        const sample = {
          now: now, days: 7, total_towns: 10, candidates: 3, near: 1,
          rows: [{ id: 'u1', town: 'T', mayor_last_online_at: now - 40 * 86400000, transfer_at: now + 86400000, days_left: 1 }],
          details: { u1: { town: 'T', residents: [{ name: 'a', last_online: now }] } }
        };
        const rec = await EMCDB.saveScan(db, sample);
        out.savedId = rec.id;
        const latest = await EMCDB.latestScan(db);
        out.latestOk = !!latest && latest.id === rec.id;
        const town = await EMCDB.getTown(db, 'u1');
        out.townOk = !!town && town.town === 'T';
        out.listLen = (await EMCDB.listScans(db)).length;
        const backup = await EMCDB.exportAll(db);
        out.backup = { scans: backup.scans.length, towns: backup.towns.length };

        // 断点存储：元信息 + 批次可读回，清除后为空
        await EMCDB.saveCheckpointMeta(db, {
          version: 1, scanId: 's1', now: now, days: 7, startedAt: now, ids: ['u1']
        });
        await EMCDB.saveCheckpointBatch(db, 's1', 'towns', 0, [{ uuid: 'u1' }]);
        const cp = await EMCDB.loadCheckpoint(db);
        out.checkpoint = cp ? {
          scanId: cp.scanId,
          batch: cp.batches.towns[0].length,
          count: cp.batch_count
        } : null;
        await EMCDB.clearCheckpoint(db, 's1');
        out.checkpointAfterClear = await EMCDB.loadCheckpoint(db);

        await EMCDB.clearAll(db);
        out.afterClear = (await EMCDB.listScans(db)).length;
        await EMCDB.importAll(db, backup);
        out.afterImport = (await EMCDB.listScans(db)).length;
        out.townAfterImport = !!(await EMCDB.getTown(db, 'u1'));
      } catch (e) {
        out.error = String(e);
      }
      return JSON.stringify(out);
    })()`);
    console.log('数据库测试:', result);

    // 页面重新加载后应能从库里恢复
    await evaluate(ws, `location.reload()`);
    await sleep(1800);
    const afterReload = await evaluate(ws, `JSON.stringify({
      foot: (document.querySelector('#foot')||{}).textContent || '',
      sub: (document.querySelector('#sub')||{}).textContent || '',
      card: (document.querySelector('#list .town')||{}).textContent || ''
    })`);
    console.log('重载后:', afterReload);
    const reloaded = JSON.parse(afterReload);
    if (reloaded.card.indexOf('19:00') < 0) {
      throw new Error('旧缓存渲染时应按新结算点重算为 19:00：' + reloaded.card);
    }

    // 模拟一次完整扫描（mock fetch），验证 UI → 扫描 → 存库 → 渲染
    const uiScan = await evaluate(ws, `(async () => {
      const now = Date.now(), DAY = 86400000, INACTIVE = 42 * DAY;
      const mk = (name, uuid, extra) => Object.assign({
        name: name, uuid: uuid,
        status: { isOpen: true, isRuined: false }, ranks: { Councillor: [] },
        mayor: { name: 'M_' + name }, nation: { name: 'N' },
        residents: [{ name: 'M_' + name }], stats: {},
        timestamps: { registered: now - 100 * DAY },
        coordinates: { spawn: { world: 'earth', x: 1, y: 64, z: 2 } }
      }, extra || {});
      const towns = [
        mk('Good', 'u1', {
          residents: [{ name: 'M_Good' }, { name: 'O_Good' }],
          status: { isOpen: true, isRuined: false, isPublic: true, isForSale: true },
          stats: { balance: 500, numTownBlocks: 120 }
        }),
        mk('Rich', 'u7', {
          residents: [{ name: 'M_Rich' }, { name: 'O_Rich' }],
          status: { isOpen: true, isRuined: false, isPublic: true },
          stats: { balance: 50, numTownBlocks: 60 }
        }),
        mk('Ruined', 'u2', { status: { isOpen: true, isRuined: true } }),
        mk('Far', 'u6', { residents: [{ name: 'M_Far' }, { name: 'O_Far' }] })
      ];
      const by = {}; towns.forEach(t => { by[t.uuid] = t; });
      const joinedGood = now - 20 * DAY;
      const players = {
        m_good: { name: 'M_Good', timestamps: { lastOnline: now - INACTIVE + 2 * DAY, joinedTownAt: joinedGood }, status: {} },
        o_good: { name: 'O_Good', timestamps: { lastOnline: now - DAY, joinedTownAt: now - 3 * DAY }, status: {} },
        m_rich: { name: 'M_Rich', timestamps: { lastOnline: now - INACTIVE + 3 * DAY, joinedTownAt: now - 40 * DAY }, status: {} },
        o_rich: { name: 'O_Rich', timestamps: { lastOnline: now - DAY, joinedTownAt: now - 5 * DAY }, status: {} },
        m_far: { name: 'M_Far', timestamps: { lastOnline: now - INACTIVE + 20 * DAY, joinedTownAt: now - 60 * DAY }, status: {} },
        o_far: { name: 'O_Far', timestamps: { lastOnline: now - DAY, joinedTownAt: now - 4 * DAY }, status: {} }
      };
      window.fetch = async (url, opts) => {
        const method = (opts && opts.method) || 'GET';
        const body = opts && opts.body ? JSON.parse(opts.body) : null;
        let data;
        if (method === 'GET' && url.endsWith('/towns')) data = towns.map(t => ({ name: t.name, uuid: t.uuid }));
        else if (url.endsWith('/towns')) data = body.query.map(id => by[id]).filter(Boolean);
        else if (url.endsWith('/players')) data = body.query.map(n => players[n.toLowerCase()]).filter(Boolean);
        else throw new Error('unexpected ' + url);
        return { ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) };
      };
      document.querySelector('#key').value = 'demo_key_123456';
      document.querySelector('#remember').checked = false;
      document.querySelector('#start').click();
      for (let i = 0; i < 120; i++) {
        await new Promise(r => setTimeout(r, 100));
        if (document.querySelector('#prog').hidden &&
            document.querySelector('#sub').textContent.indexOf('扫描于') >= 0) break;
      }
      const initialRows = document.querySelectorAll('#list .town[data-id]').length;
      document.querySelector('#list .town[data-id]').click();
      const modalOpen = !document.querySelector('#ov').hidden;
      const modalText = document.querySelector('#md').textContent;
      const modalJoined = modalText.indexOf('加入城镇 ' + EMC.fmtCN(joinedGood)) >= 0;
      const modalNoMayorTimelineRow = modalText.indexOf('市长加入城镇' + EMC.fmtCN(joinedGood)) < 0;
      const modalTransfer19 = modalText.indexOf('19:00') >= 0;
      document.querySelector('#close').click();

      const q = document.querySelector('#q');
      q.value = 'Good';
      q.dispatchEvent(new Event('input', { bubbles: true }));
      const searchRows = document.querySelectorAll('#list .town[data-id]').length;
      q.value = '';
      q.dispatchEvent(new Event('input', { bubbles: true }));

      document.querySelector('[data-tag="sale"]').click();
      const saleRows = document.querySelectorAll('#list .town[data-id]').length;
      const badge = (document.querySelector('#list .town .badges') || {}).textContent || '';
      const filterBadge = document.querySelector('#fcount').textContent;
      const filterBadgeHidden = document.querySelector('#fcount').hidden;
      document.querySelector('#clearall').click();
      const afterClear = document.querySelectorAll('#list .town[data-id]').length;

      // ── 断点续扫：让市长阶段失败，再点「继续上次扫描」 ──
      let failPlayers = true;
      window.fetch = async (url, opts) => {
        const method = (opts && opts.method) || 'GET';
        const body = opts && opts.body ? JSON.parse(opts.body) : null;
        if (method === 'POST' && url.endsWith('/players') && failPlayers) {
          return {
            ok: false, status: 500,
            json: async () => { throw new Error('mock fail'); },
            text: async () => 'mock fail'
          };
        }
        let data;
        if (method === 'GET' && url.endsWith('/towns')) data = towns.map(t => ({ name: t.name, uuid: t.uuid }));
        else if (url.endsWith('/towns')) data = body.query.map(id => by[id]).filter(Boolean);
        else if (url.endsWith('/players')) data = body.query.map(n => players[n.toLowerCase()]).filter(Boolean);
        else throw new Error('unexpected ' + url);
        return { ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) };
      };
      document.querySelector('#key').value = 'demo_key_123456';
      document.querySelector('#start').click();
      for (let i = 0; i < 120; i++) {
        await new Promise(r => setTimeout(r, 100));
        if (document.querySelector('#prog').hidden && !document.querySelector('#resume').hidden) break;
      }
      const resumeShown = !document.querySelector('#resume').hidden;
      const resumeText = document.querySelector('#resumetext').textContent;
      const failErr = document.querySelector('#err').textContent;

      failPlayers = false;
      document.querySelector('#resumeGo').click();
      for (let i = 0; i < 120; i++) {
        await new Promise(r => setTimeout(r, 100));
        if (document.querySelector('#prog').hidden && document.querySelector('#resume').hidden) break;
      }
      const resumedSub = document.querySelector('#sub').textContent;
      const resumedRows = document.querySelectorAll('#list .town[data-id]').length;
      const resumeHiddenAfter = document.querySelector('#resume').hidden;
      const db2 = await EMCDB.open();
      const cpAfter = await EMCDB.loadCheckpoint(db2);
      const cpAfterResume = cpAfter ? cpAfter.scanId : null;

      return JSON.stringify({
        sub: document.querySelector('#sub').textContent,
        foot: document.querySelector('#foot').textContent,
        rows: initialRows,
        searchRows: searchRows,
        saleRows: saleRows,
        badge: badge,
        filterBadge: filterBadge,
        filterBadgeHidden: filterBadgeHidden,
        afterClear: afterClear,
        modalOpen: modalOpen,
        modalJoined: modalJoined,
        modalNoMayorTimelineRow: modalNoMayorTimelineRow,
        modalTransfer19: modalTransfer19,
        resumeShown: resumeShown,
        resumeText: resumeText,
        failErr: failErr,
        resumedSub: resumedSub,
        resumedRows: resumedRows,
        resumeHiddenAfter: resumeHiddenAfter,
        cpAfterResume: cpAfterResume
      });
    })()`);
    console.log('UI 扫描:', uiScan);
    const ui = JSON.parse(uiScan);
    if (ui.rows !== 2) throw new Error('候选应有 2 个，实际 ' + ui.rows);
    if (ui.searchRows !== 1) throw new Error('搜索 Good 应剩 1 个，实际 ' + ui.searchRows);
    if (ui.saleRows !== 1) throw new Error('「出售」标签应剩 1 个，实际 ' + ui.saleRows);
    if (ui.badge.indexOf('出售') < 0) throw new Error('出售卡缺少徽章：' + ui.badge);
    if (ui.filterBadge !== '1' || ui.filterBadgeHidden) {
      throw new Error('移动端筛选角标应为 1，实际 ' + ui.filterBadge + ' hidden=' + ui.filterBadgeHidden);
    }
    if (ui.afterClear !== 2) throw new Error('清除后应恢复 2 个，实际 ' + ui.afterClear);
    if (!ui.resumeShown) throw new Error('扫描失败后应显示续扫提示');
    if (ui.resumeText.indexOf('上次扫描未完成') < 0) throw new Error('续扫提示文案不对：' + ui.resumeText);
    if (ui.failErr.indexOf('扫描失败') < 0) throw new Error('失败提示应为扫描失败：' + ui.failErr);
    if (ui.resumedSub.indexOf('中断续扫') < 0) throw new Error('续扫结果应标注中断续扫：' + ui.resumedSub);
    if (ui.resumedRows !== 2) throw new Error('续扫后应有 2 个结果，实际 ' + ui.resumedRows);
    if (!ui.resumeHiddenAfter) throw new Error('续扫成功后应隐藏续扫提示');
    if (ui.cpAfterResume) throw new Error('续扫成功后应清除断点，仍有：' + ui.cpAfterResume);
    if (!ui.modalOpen) throw new Error('点击卡片应打开详情');
    if (!ui.modalJoined) throw new Error('详情应显示玩家加入城镇时间');
    if (!ui.modalNoMayorTimelineRow) throw new Error('继任时间线不应再有「市长加入城镇」行');
    if (!ui.modalTransfer19) throw new Error('预计继任时间应为 19:00 结算点');
    console.log('筛选/搜索断言通过');
  } finally {
    if (ws) try { ws.close(); } catch (e) {}
    proc.kill();
  }
}

main().catch(e => { console.error('✗', e); process.exit(1); });
