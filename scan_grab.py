#!/usr/bin/env python3
"""EarthMC 可抢城镇扫描器（独立工具，不依赖 AstrBot）。

规则：开放加入（isOpen）= 是、非废墟（isRuined）= 否、无议员（Councillor 榜单为空）、
且市长将在 N 天内失活并触发继任。

官方继任规则（earthmc.net/docs/town）：市长 42 天未登录即失活，结算时自动继任——
有议员由资历最长的议员接任，无议员由「最活跃的居民」接任；Premium 市长永久保留职位。
因此「无议员 + 开放 + 非废墟」时，卡在结算前加入并保持活跃的人可以接手城镇。

时间口径：失活时刻 = 市长 lastOnline + 42 天；继任发生在其后第一个每日结算点
（UTC 11:00 = UTC+8 19:00）。只统计失活时刻落在「现在 -1 天 ~ 现在 +N 天」的城镇：
刚过结算点的保留 1 天宽限，更早仍挂在原市长名下的通常是 Premium 市长，不算可抢。

用法：
    EARTHMC_API_KEY=xxxx python3 scan_grab.py --days 7 --out out
    python3 scan_grab.py --key-file ~/key.txt --days 7 --out out --dry-run
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

BASE = "https://api.earthmc.net/v4"
BATCH = 50
WORKERS = 6
RATE_PER_SEC = 2.4          # 官方上限 180 请求/分钟，留余量
INACTIVE_MS = 42 * 86400 * 1000
# 每日结算点：当前为冬令时值 UTC 11:00 = UTC+8 19:00（11 月夏令时结束后由 18:00 推后 1 小时）。
# 次年夏令时开始若恢复 18:00，改回 10，并同步 app/scanner.js / 测试 / 文档。
BOUNDARY_HOUR_UTC = 11
DAY_MS = 86400 * 1000
TRANSIENT_401 = "no api key specified"


class RateLimiter:
    """全局匀速放行，避免触发 180 次/分钟的限制。"""

    def __init__(self, per_sec: float):
        self.interval = 1.0 / per_sec
        self.next_at = 0.0
        self.lock = threading.Lock()

    def wait(self):
        with self.lock:
            now = time.time()
            if self.next_at < now:
                self.next_at = now
            delay = self.next_at - now
            self.next_at += self.interval
        if delay > 0:
            time.sleep(delay)


# ════════════════════════════════════════
# HTTP
# ════════════════════════════════════════
class Api:
    def __init__(self, key: str):
        self.key = key
        self.calls = 0
        self.limiter = RateLimiter(RATE_PER_SEC)

    def _once(self, method: str, path: str, body: dict | None):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(
            BASE + path, data=data, method=method,
            headers={"Content-Type": "application/json",
                     "Authorization": "Bearer " + self.key,
                     "User-Agent": "earthmc-viz/0.1"},
        )
        with urllib.request.urlopen(req, timeout=90) as resp:
            return resp.status, resp.read()

    def request(self, method: str, path: str, body: dict | None = None):
        last = None
        for attempt in range(4):
            try:
                self.limiter.wait()
                self.calls += 1
                status, raw = self._once(method, path, body)
                if status >= 400:
                    raise RuntimeError(f"HTTP {status}: {raw[:160]!r}")
                return json.loads(raw)
            except urllib.error.HTTPError as e:
                text = e.read()[:200].decode("utf-8", "replace")
                last = f"HTTP {e.code}: {text}"
                if e.code == 429 and attempt < 3:
                    print("  触发限流，等待 60 秒…", file=sys.stderr)
                    time.sleep(60)
                    continue
                if e.code == 401 and TRANSIENT_401 in text.lower() and attempt < 3:
                    time.sleep(0.4 * (attempt + 1))
                    continue
                raise RuntimeError(last) from None
            except Exception as e:  # 网络抖动
                last = f"{type(e).__name__}: {e}"
                if attempt < 3:
                    time.sleep(0.6 * (attempt + 1))
                    continue
                raise RuntimeError(last) from None
        raise RuntimeError(last)


def chunked(seq, n):
    for i in range(0, len(seq), n):
        yield seq[i:i + n]


def run_batches(api: Api, path: str, items: list, label: str, batch: int = BATCH) -> list:
    """把 items 切批 POST，多线程并发，返回所有结果（保持无序）。"""
    batches = list(chunked(items, batch))
    out: list = []
    done = 0
    t0 = time.time()
    with ThreadPoolExecutor(max_workers=WORKERS) as pool:
        futures = [pool.submit(api.request, "POST", path, {"query": b}) for b in batches]
        for fut in futures:
            data = fut.result()
            if isinstance(data, list):
                out.extend(x for x in data if isinstance(x, dict))
            done += 1
            if done % 10 == 0 or done == len(batches):
                rate = done / max(time.time() - t0, 0.001)
                print(f"  {label}: {done}/{len(batches)} 批  {rate:.1f} 批/秒", file=sys.stderr)
    return out


# ════════════════════════════════════════
# 时间口径（与插件一致）
# ════════════════════════════════════════
def next_day_boundary(ts_ms: int) -> int:
    dt = datetime.fromtimestamp(ts_ms / 1000, tz=timezone.utc)
    boundary = dt.replace(hour=BOUNDARY_HOUR_UTC, minute=0, second=0, microsecond=0)
    if dt > boundary:
        boundary += timedelta(days=1)
    return int(boundary.timestamp() * 1000)


def fmt_cn(ms: int | None) -> str:
    if not ms:
        return "?"
    dt = datetime.fromtimestamp(ms / 1000, tz=timezone.utc) + timedelta(hours=8)
    return dt.strftime("%Y-%m-%d %H:%M")


# ════════════════════════════════════════
# 扫描
# ════════════════════════════════════════
def councillors_of(town: dict) -> list:
    ranks = town.get("ranks") or {}
    return [r for r in (ranks.get("Councillor") or []) if isinstance(r, dict)]


def scan(api: Api, days: int, dry_run: bool = False) -> dict:
    now = int(time.time() * 1000)
    window_ms = days * DAY_MS

    print("[1/4] 拉取全服城镇索引…", file=sys.stderr)
    index = api.request("GET", "/towns")
    ids = [t["uuid"] for t in index if t.get("uuid")]
    print(f"  城镇 {len(ids)} 个", file=sys.stderr)

    print(f"[2/4] 拉取城镇详情（{len(ids)} 个，100/批，{WORKERS} 并发）…", file=sys.stderr)
    towns = run_batches(api, "/towns", ids, "towns", batch=100)
    print(f"  详情 {len(towns)} 个", file=sys.stderr)

    # 规则 1-3
    cand = []
    for t in towns:
        st = t.get("status") or {}
        if not st.get("isOpen"):
            continue
        if st.get("isRuined"):
            continue
        if councillors_of(t):
            continue
        cand.append(t)
    print(f"  通过「开放 / 非废墟 / 无议员」：{len(cand)} 个", file=sys.stderr)

    if dry_run:
        return {"now": now, "total_towns": len(towns), "candidates": len(cand),
                "stage": "rule-1-3", "rows": []}

    # 规则 4 前置：只看市长 42 天期限落在窗口内的
    mayor_names = sorted({(t.get("mayor") or {}).get("name") for t in cand
                          if (t.get("mayor") or {}).get("name")}, key=str.lower)
    print(f"[3/4] 拉取市长数据（{len(mayor_names)} 人）…", file=sys.stderr)
    mayor_players = run_batches(api, "/players", mayor_names, "mayors")
    p_by_name = {(p.get("name") or "").lower(): p for p in mayor_players}

    # 官方规则：市长 42 天未登录即失活，结算时自动继任；无议员时由「最活跃的居民」接任。
    # 只看「失活时刻」落在窗口内（含刚过结算点、尚未处理的 1 天宽限），
    # 早已过期的通常是 Premium 市长（永久保留职位），不算可抢。
    near = []
    for t in cand:
        mayor = t.get("mayor") or {}
        p = p_by_name.get((mayor.get("name") or "").lower())
        lo = ((p or {}).get("timestamps") or {}).get("lastOnline")
        if not lo:
            continue
        expiry = int(lo) + INACTIVE_MS
        if expiry > now + window_ms or expiry < now - DAY_MS:
            continue
        transfer = next_day_boundary(max(expiry, now))
        near.append((t, int(lo), expiry, transfer))
    print(f"  市长将在 {days} 天内失活：{len(near)} 个", file=sys.stderr)

    # 规则 4 判定：窗口内的镇都列出；市长是最后活跃居民时，加入后仍可接任
    resident_names = sorted({(r.get("name") or "") for t, _, _, _ in near
                             for r in (t.get("residents") or []) if r.get("name")},
                            key=str.lower)
    print(f"[4/4] 拉取相关居民数据（{len(resident_names)} 人）…", file=sys.stderr)
    res_players = run_batches(api, "/players", resident_names, "residents")
    r_by_name = {(p.get("name") or "").lower(): p for p in res_players}

    rows = []
    details: dict[str, dict] = {}
    for t, m_lo, expiry, transfer in near:
        mayor_name = (t.get("mayor") or {}).get("name") or "?"
        last_online = {}
        res_list = []
        for r in t.get("residents") or []:
            name = r.get("name") or ""
            p = r_by_name.get(name.lower()) or {}
            ts = p.get("timestamps") or {}
            lo = ts.get("lastOnline")
            lo = int(lo) if lo else None
            jt = ts.get("joinedTownAt")
            jt = int(jt) if jt else None
            if lo:
                last_online[name.lower()] = lo
            res_list.append({
                "name": name,
                "is_mayor": name.lower() == mayor_name.lower(),
                "online": bool((p.get("status") or {}).get("isOnline")),
                "joined_town_at": jt,
                "joined_town_cn": fmt_cn(jt) if jt else "无数据",
                "last_online": lo,
                "last_online_cn": fmt_cn(lo) if lo else "无数据",
            })
        if not last_online:
            continue          # residents 为空或居民数据缺失：算不出活跃居民，暂不列出
        # 不排除市长是最后活跃居民（含只有市长一人）的镇：加入并保持活跃后可在结算时接任
        res_list.sort(key=lambda x: (x["last_online"] or 0), reverse=True)

        status = t.get("status") or {}
        spawn = (t.get("coordinates") or {}).get("spawn") or None
        ranks = {k: [x.get("name") for x in v if x.get("name")]
                 for k, v in (t.get("ranks") or {}).items() if v}
        days_left = max(0, (transfer - now) // DAY_MS)
        uuid = t.get("uuid") or t.get("name")

        rows.append({
            "id": uuid,
            "town": t.get("name"),
            "nation": (t.get("nation") or {}).get("name") or "无",
            "mayor": mayor_name,
            "active_residents": len(t.get("residents") or []),
            "other_active": sum(1 for n in last_online if n != mayor_name.lower()),
            "mayor_last_online": fmt_cn(m_lo),
            "mayor_last_online_at": m_lo,
            "bank_balance": (t.get("stats") or {}).get("balance"),
            "councillors": [x.get("name") for x
                            in ((t.get("ranks") or {}).get("Councillor") or [])
                            if x.get("name")],
            "mayor_expire_cn": fmt_cn(expiry),
            "transfer_at": transfer,
            "transfer_cn": fmt_cn(transfer),
            "days_left": days_left,
        })
        details[uuid] = {
            "town": t.get("name"),
            "nation": (t.get("nation") or {}).get("name") or "无",
            "mayor": mayor_name,
            "founded_cn": fmt_cn((t.get("timestamps") or {}).get("registered")),
            "status": {k: bool(v) for k, v in status.items()},
            "stats": t.get("stats") or {},
            "spawn": ({k: spawn.get(k) for k in ("world", "x", "y", "z")}
                      if spawn else None),
            "board": t.get("board"),
            "wiki": t.get("wiki"),
            "discord": t.get("discord"),
            "ranks": ranks,
            "residents": res_list,
            "mayor_last_online_cn": fmt_cn(m_lo),
            "mayor_last_online_at": m_lo,
            "mayor_expire_cn": fmt_cn(expiry),
            "transfer_cn": fmt_cn(transfer),
            "days_left": days_left,
        }
    rows.sort(key=lambda r: (r["transfer_at"], r["town"].lower()))
    print(f"  命中可抢城镇：{len(rows)} 个", file=sys.stderr)
    return {"now": now, "total_towns": len(towns), "candidates": len(cand),
            "near": len(near), "rows": rows, "details": details,
            "api_calls": api.calls}


# ════════════════════════════════════════
# 输出
# ════════════════════════════════════════
def write_outputs(result: dict, out_dir: str, days: int):
    os.makedirs(out_dir, exist_ok=True)
    with open(os.path.join(out_dir, "grab_candidates.json"), "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    with open(os.path.join(out_dir, "index.html"), "w", encoding="utf-8") as f:
        f.write(render_html(result, days))
    print(f"输出：{out_dir}/grab_candidates.json, {out_dir}/index.html", file=sys.stderr)


HTML_TEMPLATE = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0a0e15">
<title>可抢城镇 · EarthMC</title>
<style>__APP_CSS__</style></head><body>
<div class="wrap">
  <header class="top">
    <div>
      <p class="eyebrow">EarthMC · 城镇扫描</p>
      <h1>可抢城镇</h1>
      <p class="sub">__STATS__ · 窗口 __DAYS__ 天 · 生成于 __NOW__（UTC+8）</p>
    </div>
  </header>

  <div class="layout no-side" id="layout">
    <aside class="side" id="filters" aria-label="筛选" hidden>
      <div class="side-head">
        <span class="side-title">筛选</span>
        <button type="button" class="side-x" id="sideclose" aria-label="关闭筛选">×</button>
      </div>
      <div class="filter-options">
        <div class="fsec">
          <h3>时间</h3>
          <div id="timeopts" role="radiogroup" aria-label="时间范围"></div>
        </div>
        <div class="fsec">
          <h3>标签</h3>
          <div id="tagopts"></div>
        </div>
      </div>
      <div class="side-foot">
        <span class="side-count" id="sidecount"></span>
        <button type="button" class="side-clear" id="clearall">清除全部</button>
        <button type="button" class="btn primary side-apply" id="applyfilter">查看结果</button>
      </div>
    </aside>

    <main class="main">
      <div class="mainbar" id="mainbar" hidden>
        <div class="searchrow">
          <div class="searchbox">
            <input id="q" type="search" placeholder="搜索城镇、国家或市长"
                   autocomplete="off" spellcheck="false" aria-label="搜索城镇、国家或市长">
            <button type="button" class="qclear" id="qclear" aria-label="清除搜索" hidden>×</button>
          </div>
          <button type="button" class="btn ghost filterbtn" id="filterbtn"
                  aria-expanded="false" aria-controls="filters">筛选<span class="fcount" id="fcount" hidden>0</span></button>
        </div>
        <span class="count" id="count" aria-live="polite"></span>
        <label class="sort"><span>排序</span>
          <select id="sortsel" aria-label="排序方式">
            <option value="transfer_at">剩余时间</option>
            <option value="mayor_last_online_at">市长最后在线</option>
            <option value="nation">国家</option>
            <option value="town">城镇名</option>
          </select>
        </label>
      </div>
      <div class="list" id="list"></div>
      <div id="empty" hidden></div>
    </main>
  </div>

  <div class="fov" id="fov" hidden></div>
  <div class="foot">
    <span>静态快照 · 由 scan_grab.py 生成</span>
    <span>页面不含 API Key</span>
  </div>
</div>

<div class="ov" id="ov" hidden>
  <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="mtitle">
    <button class="sheet-x" id="close" aria-label="关闭">×</button>
    <div id="md"></div>
  </div>
</div>

<script>__TAGS_JS__</script>
<script>
const rows = __ROWS__;
const details = __DETAILS__;
const state = { filter: 'all', sort: 'transfer_at', tags: EMC_TAGS.DEFAULT_IDS.slice(), q: '' };
const $ = s => document.querySelector(s);
const listEl = $('#list');
const MQ_WIDE = window.matchMedia('(min-width: 900px)');

function esc(s) {
  const d = document.createElement('div');
  d.textContent = s == null ? '' : String(s);
  return d.innerHTML;
}
function escAttr(s) { return esc(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }
function cls(d) { return d <= 1 ? 'd0' : d <= 3 ? 'd1' : 'd2'; }
function shortCN(s) { return s && s.length >= 16 ? s.slice(5) : (s || '?'); }

function parseCN(s) {
  if (!s || s.length < 16) return 0;
  const y = +s.slice(0, 4), mo = +s.slice(5, 7), d = +s.slice(8, 10);
  const h = +s.slice(11, 13), mi = +s.slice(14, 16);
  return Date.UTC(y, mo - 1, d, h, mi) - 8 * 3600000;
}
function mloMs(r) {
  return (r && r.mayor_last_online_at) ||
    parseCN((r && (r.mayor_last_online_cn || r.mayor_last_online)) || '');
}
function fmtGold(v) {
  if (v == null) return '—';
  const n = Number(v);
  if (!isFinite(n)) return '—';
  return n.toLocaleString('en-US', { maximumFractionDigits: 2 }) + ' G';
}
function bankOf(r) {
  let v = r.bank_balance;
  if (v == null && details[r.id] && details[r.id].stats) v = details[r.id].stats.balance;
  return fmtGold(v);
}
function councillorsOf(r) {
  let v = r.councillors;
  if (!v && details[r.id]) v = (details[r.id].ranks || {}).Councillor;
  return v || [];
}

function card(r, i) {
  const left = Math.max(0, r.days_left || 0);
  const c = cls(left);
  const cr = councillorsOf(r);
  const crText = cr.length ? esc(cr.join('、')) : '<span class="none">无</span>';
  const badgeHtml = EMC_TAGS.badges(r, details).map(t =>
    '<span class="tag ' + (t.tone || '') + '">' + esc(t.badge) + '</span>').join('');
  const stats = (details[r.id] || {}).stats || {};
  const territory = (stats.numTownBlocks ?? '?') + '/' + (stats.maxTownBlocks ?? '?');
  const label = r.town + '，' + (r.nation || '无国家') + '，剩余 ' + left + ' 天，领地大小 ' + territory;
  return '<button type="button" class="town ' + c + '" data-id="' + escAttr(r.id) + '"' +
      ' style="--i:' + Math.min(i, 9) + '" aria-label="' + escAttr(label) + '">' +
    '<span class="town-head">' +
      '<span class="town-id">' +
        '<span class="town-name">' + esc(r.town) + '</span>' +
        '<span class="town-meta"><span class="n">' + esc(r.nation) + '</span>' +
          '<span class="sep">·</span>市长 ' + esc(r.mayor) +
          '<span class="sep">·</span>议员 ' + crText +
          '<span class="sep">·</span>其他活跃 ' + (r.other_active || 0) + '</span>' +
      '</span>' +
      '<span class="days ' + c + '"><span class="lbl">剩余</span>' +
        '<b>' + left + '</b><span class="u">天</span></span>' +
    '</span>' +
    (badgeHtml ? '<span class="badges">' + badgeHtml + '</span>' : '') +
    '<span class="facts">' +
      '<span class="fact"><span class="k">最后在线</span>' +
        '<span class="v">' + esc(shortCN(r.mayor_last_online)) + '</span></span>' +
      '<span class="fact"><span class="k">继任</span>' +
        '<span class="v">' + esc(shortCN(r.transfer_cn)) + '</span></span>' +
      '<span class="fact bank"><span class="k">银行</span>' +
        '<span class="v">' + esc(bankOf(r)) + '</span></span>' +
      '<span class="fact"><span class="k">领地大小</span>' +
        '<span class="v">' + esc(territory) + '</span></span>' +
    '</span>' +
  '</button>';
}

function sortRows(list) {
  return list.slice().sort((a, b) => {
    const x = state.sort === 'mayor_last_online_at' ? mloMs(a) : a[state.sort];
    const y = state.sort === 'mayor_last_online_at' ? mloMs(b) : b[state.sort];
    if (state.sort === 'town' || state.sort === 'nation') {
      return String(x || '').toLowerCase().localeCompare(String(y || '').toLowerCase()) ||
        String(a.town).toLowerCase().localeCompare(String(b.town).toLowerCase());
    }
    return (x > y ? 1 : x < y ? -1 : 0) ||
      String(a.town).toLowerCase().localeCompare(String(b.town).toLowerCase());
  });
}

function bucket(r) {
  const d = Math.max(0, r.days_left || 0);
  return d <= 1 ? 'now' : d <= 3 ? 'soon' : 'later';
}

function timeMatch(r) { return state.filter === 'all' || bucket(r) === state.filter; }
function queryMatch(r) { return EMC_TAGS.queryMatch(r, state.q); }
function tagMatch(r) { return EMC_TAGS.matchAll(r, state.tags, details); }
function tagsDirty() { return state.tags.join(',') !== EMC_TAGS.DEFAULT_IDS.join(','); }
function filtersDirty() { return !!state.q.trim() || state.filter !== 'all' || tagsDirty(); }
function activeCount() {
  return (state.q.trim() ? 1 : 0) + (state.filter !== 'all' ? 1 : 0) + (tagsDirty() ? 1 : 0);
}

function counts() {
  const qRows = rows.filter(queryMatch);
  const timeRows = qRows.filter(timeMatch);
  const tagged = qRows.filter(tagMatch);
  const time = { all: 0, now: 0, soon: 0, later: 0 };
  tagged.forEach(r => { time.all++; time[bucket(r)]++; });
  const tags = {};
  EMC_TAGS.TAGS.forEach(t => {
    tags[t.id] = EMC_TAGS.countFor(timeRows, state.tags, t.id, details);
  });
  return { time: time, tags: tags };
}

function drawFilters(c) {
  const defs = [['all', '全部'], ['now', '1 天内'], ['soon', '3 天内'], ['later', '更远']];
  $('#timeopts').innerHTML = defs.map(x => {
    const n = c.time[x[0]];
    const on = state.filter === x[0];
    return '<button type="button" class="frow time" role="radio" aria-checked="' + on +
      '" data-time="' + x[0] + '"' + (n === 0 && !on ? ' disabled' : '') + '>' +
      '<span class="ind"></span><span>' + x[1] + '</span>' +
      '<span class="fnum">' + n + '</span></button>';
  }).join('');

  $('#tagopts').innerHTML = EMC_TAGS.TAGS.map(t => {
    const n = c.tags[t.id];
    const on = state.tags.indexOf(t.id) >= 0;
    return '<button type="button" class="frow tag" aria-pressed="' + on +
      '" data-tag="' + t.id + '"' + (n === 0 && !on ? ' disabled' : '') + '>' +
      '<span class="ind">' + (on ? '✓' : '') + '</span>' +
      '<span>' + esc(t.label) + '</span>' +
      '<span class="fnum">' + n + '</span></button>';
  }).join('');
}

function updateEmpty(list) {
  if (!rows.length) return;
  if (list.length) { $('#empty').hidden = true; return; }
  const msg = state.q
    ? '没有匹配「' + esc(state.q) + '」的城镇'
    : '没有同时满足这些筛选的城镇';
  $('#empty').hidden = false;
  $('#empty').innerHTML =
    '<div class="empty"><h2>' + msg + '</h2>' +
    '<p>换个关键词，或者把时间、标签放宽一点。</p>' +
    '<button class="btn" id="clearfilter">清除全部筛选</button></div>';
}

function paint() {
  if (!rows.length) return;
  const c = counts();
  let list = rows.filter(r => timeMatch(r) && queryMatch(r) && tagMatch(r));
  list = sortRows(list);
  listEl.innerHTML = list.map(card).join('');
  drawFilters(c);

  const tail = filtersDirty() ? ' / ' + rows.length : '';
  const text = list.length + tail + ' 个结果';
  $('#count').textContent = text;
  $('#sidecount').textContent = text;
  $('#clearall').disabled = !filtersDirty();
  $('#applyfilter').textContent = '查看 ' + list.length + ' 个结果';
  const n = activeCount();
  $('#fcount').hidden = n === 0;
  $('#fcount').textContent = n;
  updateEmpty(list);
}

function resetFilters() {
  state.q = '';
  state.filter = 'all';
  state.tags = EMC_TAGS.DEFAULT_IDS.slice();
  $('#q').value = '';
  $('#qclear').hidden = true;
}

function openDrawer() {
  if (MQ_WIDE.matches) return;
  $('#filters').classList.add('open');
  $('#fov').hidden = false;
  document.body.style.overflow = 'hidden';
  $('#filterbtn').setAttribute('aria-expanded', 'true');
  $('#sideclose').focus();
}
function closeDrawer() {
  const f = $('#filters');
  if (!f.classList.contains('open')) return;
  f.classList.remove('open');
  $('#fov').hidden = true;
  document.body.style.overflow = '';
  $('#filterbtn').setAttribute('aria-expanded', 'false');
  if (f.contains(document.activeElement)) $('#filterbtn').focus();
}
function onWide(e) { if (e.matches) closeDrawer(); }
if (MQ_WIDE.addEventListener) MQ_WIDE.addEventListener('change', onWide);
else if (MQ_WIDE.addListener) MQ_WIDE.addListener(onWide);

const ov = $('#ov'), md = $('#md');

function openModal(id) {
  const d = details[id];
  if (!d) return;
  const st = d.status || {}, s = d.stats || {};
  const tags = [];
  tags.push(st.isOpen ? '<span class="tag ok">开放加入</span>' : '<span class="tag off">封闭</span>');
  if (st.isPublic === true) tags.push('<span class="tag">公开</span>');
  else if (st.isPublic === false) tags.push('<span class="tag off">非公开</span>');
  if (st.isCapital) tags.push('<span class="tag">首都</span>');
  if (st.isOverClaimed) tags.push('<span class="tag warn">超额圈地</span>');
  if (st.isForSale) tags.push('<span class="tag warn">出售中</span>');
  if (st.hasFriendlyFire) tags.push('<span class="tag">友伤开</span>');

  const sp = d.spawn;
  const map = (sp && Number.isFinite(sp.x))
    ? '<a class="link" target="_blank" rel="noopener" href="https://earthmc.net/map?world=minecraft_overworld&x=' +
      Math.floor(sp.x) + '&z=' + Math.floor(sp.z) + '&zoom=3">地图 (' +
      Math.floor(sp.x) + ', ' + Math.floor(sp.z) + ')</a>' : '';
  const wiki = d.wiki ? '<a class="link" target="_blank" rel="noopener" href="' + escAttr(d.wiki) + '">Wiki</a>' : '';
  const disc = d.discord ? '<span class="off2">Discord: ' + esc(d.discord) + '</span>' : '';

  const res = (d.residents || []).map(r =>
    '<tr><td><div>' + esc(r.name) + (r.is_mayor ? '<span class="mini">市长</span>' : '') + '</div>' +
    '<div class="joined">加入城镇 ' + esc(r.joined_town_cn || '无数据') + '</div></td>' +
    '<td class="mono">' + esc(r.last_online_cn) + '</td>' +
    '<td>' + (r.online ? '<span class="on">● 在线</span>' : '<span class="off2">离线</span>') + '</td></tr>'
  ).join('');

  const rank = d.ranks || {};
  const cr = rank.Councillor || [];
  const others = Object.keys(rank).filter(k => k !== 'Councillor');
  const rankRows =
    '<div class="rrow"><span class="rk">市长</span><span class="rv">' + esc(d.mayor) + '</span></div>' +
    '<div class="rrow"><span class="rk">议员</span><span class="rv' +
      (cr.length ? '' : ' muted') + '">' +
      (cr.length ? esc(cr.join('、')) : '无') + '</span></div>' +
    others.map(k =>
      '<div class="rrow"><span class="rk">' + esc(k) + '</span><span class="rv">' +
      esc(rank[k].join('、')) + '</span></div>').join('');

  const board = (d.board && d.board.trim() && !d.board.startsWith('/town set board'))
    ? '<div class="sec">城镇公告板</div><div class="board">' + esc(d.board) + '</div>' : '';

  md.innerHTML =
    '<h2 id="mtitle">' + esc(d.town) + '</h2>' +
    '<p class="nation">' + esc(d.nation) + ' · 市长 ' + esc(d.mayor) + '</p>' +
    '<div class="tags">' + tags.join('') + '</div>' +
    '<div class="grid">' +
      '<div class="cell"><div class="k">建立时间</div><div class="v">' + esc(d.founded_cn) + '</div></div>' +
      '<div class="cell"><div class="k">地块</div><div class="v">' + (s.numTownBlocks != null ? s.numTownBlocks : '?') + ' / ' + (s.maxTownBlocks != null ? s.maxTownBlocks : '?') + '</div></div>' +
      '<div class="cell"><div class="k">银行余额</div><div class="v">' + esc(fmtGold(s.balance)) + '</div></div>' +
      '<div class="cell"><div class="k">活跃居民</div><div class="v">' + (d.residents || []).length + '</div></div>' +
      '<div class="cell"><div class="k">受托 / 通缉</div><div class="v">' + (s.numTrusted || 0) + ' / ' + (s.numOutlaws || 0) + '</div></div>' +
      '<div class="cell"><div class="k">剩余</div><div class="v">' + d.days_left + ' 天</div></div>' +
    '</div>' +
    '<div class="sec">继任时间线</div>' +
    '<div class="tl">' +
      '<div class="tl-row"><span>市长最后在线</span><b>' + esc(d.mayor_last_online_cn) + '</b></div>' +
      '<div class="tl-row"><span>市长失活</span><b>' + esc(d.mayor_expire_cn) + '</b></div>' +
      '<div class="tl-row"><span>预计继任</span><b>' + esc(d.transfer_cn) + '</b></div>' +
    '</div>' +
    '<div class="sec">职位</div>' +
    '<div class="rankbox">' + rankRows + '</div>' +
    '<div class="sec">居民（活跃，' + (d.residents || []).length + ' 人）</div>' +
    '<table class="res"><tbody>' + res + '</tbody></table>' +
    board +
    '<div class="links">' + map + wiki + disc + '</div>';
  ov.hidden = false;
  document.body.style.overflow = 'hidden';
}
function closeModal() {
  ov.hidden = true;
  md.innerHTML = '';
  document.body.style.overflow = '';
}

listEl.addEventListener('click', e => {
  const b = e.target.closest('.town[data-id]');
  if (b) openModal(b.dataset.id);
});
$('#timeopts').addEventListener('click', e => {
  const b = e.target.closest('.frow[data-time]');
  if (!b || b.disabled) return;
  state.filter = b.dataset.time;
  paint();
});
$('#tagopts').addEventListener('click', e => {
  const b = e.target.closest('.frow[data-tag]');
  if (!b || b.disabled) return;
  const at = state.tags.indexOf(b.dataset.tag);
  if (at >= 0) state.tags.splice(at, 1);
  else state.tags.push(b.dataset.tag);
  paint();
});
$('#q').addEventListener('input', function () {
  state.q = this.value;
  $('#qclear').hidden = !this.value;
  paint();
});
$('#qclear').onclick = function () {
  $('#q').value = '';
  state.q = '';
  this.hidden = true;
  $('#q').focus();
  paint();
};
$('#clearall').onclick = function () { resetFilters(); paint(); };
$('#sortsel').onchange = function () { state.sort = this.value; paint(); };
$('#filterbtn').onclick = openDrawer;
$('#sideclose').onclick = closeDrawer;
$('#fov').onclick = closeDrawer;
$('#applyfilter').onclick = closeDrawer;
$('#close').onclick = closeModal;
ov.onclick = e => { if (e.target === ov) closeModal(); };
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (!ov.hidden) { closeModal(); return; }
  closeDrawer();
});
$('#empty').addEventListener('click', e => {
  if (e.target.id === 'clearfilter') { resetFilters(); paint(); }
});

(function boot() {
  const has = rows.length > 0;
  $('#filters').hidden = !has;
  $('#mainbar').hidden = !has;
  $('#layout').classList.toggle('no-side', !has);
  if (has) {
    paint();
  } else {
    $('#empty').hidden = false;
    $('#empty').innerHTML = '<div class="empty"><h2>没有符合条件的城镇</h2>' +
      '<p>试试用 --days 14 放宽窗口后重新生成。</p></div>';
  }
})();
</script></body></html>"""


HERE = os.path.dirname(os.path.abspath(__file__))


def _read_app_file(name: str) -> str:
    """静态页与前端共用样式/标签判定，生成时从 app/ 读取，避免两套漂移。"""
    path = os.path.join(HERE, "app", name)
    if not os.path.exists(path):
        raise FileNotFoundError(f"缺少 {path}；生成静态页需要仓库里的 app/ 目录")
    with open(path, encoding="utf-8") as f:
        return f.read()


def _app_css() -> str:
    html = _read_app_file("index.html")
    start = html.index("<style>") + len("<style>")
    end = html.index("</style>", start)
    return html[start:end]


def render_html(result: dict, days: int) -> str:
    rows = result.get("rows") or []
    stats = (f"全服城镇 {result.get('total_towns', 0)} · 符合前三条件 {result.get('candidates', 0)}"
             f" · 命中 {len(rows)}")
    return (HTML_TEMPLATE
            .replace("__APP_CSS__", _app_css())
            .replace("__TAGS_JS__", _read_app_file("tags.js"))
            .replace("__ROWS__", json.dumps(rows, ensure_ascii=False))
            .replace("__DETAILS__", json.dumps(result.get("details") or {}, ensure_ascii=False))
            .replace("__STATS__", stats)
            .replace("__DAYS__", str(days))
            .replace("__NOW__", fmt_cn(result.get("now"))))


def main():
    ap = argparse.ArgumentParser(description="EarthMC 可抢城镇扫描")
    ap.add_argument("--days", type=int, default=7, help="市长转移窗口（天），默认 7")
    ap.add_argument("--out", default="out", help="输出目录")
    ap.add_argument("--key", default=os.environ.get("EARTHMC_API_KEY", ""))
    ap.add_argument("--key-file", help="从文件读取 API key")
    ap.add_argument("--dry-run", action="store_true", help="只跑到规则 1-3，统计数量")
    args = ap.parse_args()

    key = args.key
    if args.key_file:
        with open(os.path.expanduser(args.key_file), encoding="utf-8") as f:
            key = f.read().strip()
    if not key:
        sys.exit("缺少 API key：设置 EARTHMC_API_KEY 或用 --key-file")

    t0 = time.time()
    result = scan(Api(key), args.days, args.dry_run)
    result["days"] = args.days
    result["elapsed_s"] = round(time.time() - t0, 1)
    write_outputs(result, args.out, args.days)
    print(f"完成：{result.get('rows') and len(result['rows']) or 0} 个候选，"
          f"用时 {result['elapsed_s']}s，API 调用 {result.get('api_calls', '-')}", file=sys.stderr)


if __name__ == "__main__":
    main()
