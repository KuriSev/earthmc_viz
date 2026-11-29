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
      rows: document.querySelectorAll('#t tbody tr').length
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
          rows: [{ id: 'u1', town: 'T', transfer_at: now + 86400000, days_left: 1 }],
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
      sub: (document.querySelector('#sub')||{}).textContent || ''
    })`);
    console.log('重载后:', afterReload);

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
        mk('Good', 'u1', { residents: [{ name: 'M_Good' }, { name: 'O_Good' }] }),
        mk('Ruined', 'u2', { status: { isOpen: true, isRuined: true } }),
        mk('Far', 'u6', { residents: [{ name: 'M_Far' }, { name: 'O_Far' }] })
      ];
      const by = {}; towns.forEach(t => { by[t.uuid] = t; });
      const players = {
        m_good: { name: 'M_Good', timestamps: { lastOnline: now - INACTIVE + 2 * DAY }, status: {} },
        o_good: { name: 'O_Good', timestamps: { lastOnline: now - DAY }, status: {} },
        m_far: { name: 'M_Far', timestamps: { lastOnline: now - INACTIVE + 20 * DAY }, status: {} },
        o_far: { name: 'O_Far', timestamps: { lastOnline: now - DAY }, status: {} }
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
      document.querySelector('#t tbody tr[data-id]').click();
      const modalOpen = !document.querySelector('#ov').hidden;
      return JSON.stringify({
        sub: document.querySelector('#sub').textContent,
        foot: document.querySelector('#foot').textContent,
        rows: document.querySelectorAll('#t tbody tr[data-id]').length,
        modalOpen: modalOpen
      });
    })()`);
    console.log('UI 扫描:', uiScan);
  } finally {
    if (ws) try { ws.close(); } catch (e) {}
    proc.kill();
  }
}

main().catch(e => { console.error('✗', e); process.exit(1); });
