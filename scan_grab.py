#!/usr/bin/env python3
"""EarthMC 可抢城镇扫描器（独立工具，不依赖 AstrBot）。

规则：开放加入（isOpen）= 是、非废墟（isRuined）= 否、无议员（Councillor 榜单为空）、
且市长将在 N 天内失活并触发继任。

官方继任规则（earthmc.net/docs/town）：市长 42 天未登录即失活，结算时自动继任——
有议员由资历最长的议员接任，无议员由「最活跃的居民」接任；Premium 市长永久保留职位。
因此「无议员 + 开放 + 非废墟」时，卡在结算前加入并保持活跃的人可以接手城镇。

时间口径：失活时刻 = 市长 lastOnline + 42 天；继任发生在其后第一个每日结算点
（UTC 10:00 = UTC+8 18:00）。只统计失活时刻落在「现在 -1 天 ~ 现在 +N 天」的城镇：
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
BOUNDARY_HOUR_UTC = 10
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

    # 规则 4 判定：市长必须是「非最后一名活跃居民」才会转移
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
            lo = ((p.get("timestamps") or {}).get("lastOnline"))
            lo = int(lo) if lo else None
            if lo:
                last_online[name.lower()] = lo
            res_list.append({
                "name": name,
                "is_mayor": name.lower() == mayor_name.lower(),
                "online": bool((p.get("status") or {}).get("isOnline")),
                "last_online": lo,
                "last_online_cn": fmt_cn(lo) if lo else "无数据",
            })
        if not last_online:
            continue
        if max(last_online.values()) == m_lo:
            continue          # 市长就是最后一人 → 变废墟，不是转移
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
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>可抢城镇 · EarthMC</title>
<style>
 :root{--bg:#0f1115;--fg:#e6e8ee;--dim:#8b93a7;--line:#252a35;--red:#ff5d5d;--amber:#ffb020;
   --green:#3ddc97;--card:#171a21;--blue:#4aa8ff}
 @media(prefers-color-scheme:light){:root{--bg:#f6f7fa;--fg:#1a1d24;--dim:#5b6376;--line:#e2e5ec;--card:#fff}}
 *{box-sizing:border-box}
 body{margin:0;padding:24px 16px;background:var(--bg);color:var(--fg);
   font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
 h1{font-size:20px;margin:0 0 4px}
 .sub{color:var(--dim);margin-bottom:16px}
 .sub .hint{color:var(--dim);opacity:.8}
 .wrap{overflow-x:auto;border-radius:10px}
 table{width:100%;border-collapse:collapse;background:var(--card);border-radius:10px;overflow:hidden}
 th,td{padding:10px 12px;text-align:left;border-bottom:1px solid var(--line);white-space:nowrap}
 th{color:var(--dim);font-weight:600;font-size:12px;cursor:pointer;user-select:none}
 tr:last-child td{border-bottom:none}
 tbody tr{cursor:pointer}
 tbody tr:hover td{background:rgba(127,127,127,.07)}
 .d{font-variant-numeric:tabular-nums;font-weight:600}
 .d0{color:var(--red)} .d1{color:var(--amber)} .d2{color:var(--green)}
 .empty{padding:40px;text-align:center;color:var(--dim)}
 .ov{position:fixed;inset:0;background:rgba(0,0,0,.55);display:flex;align-items:center;
   justify-content:center;padding:20px;z-index:10}
 .ov[hidden]{display:none}
 .card{background:var(--card);color:var(--fg);border:1px solid var(--line);border-radius:14px;
   width:100%;max-width:760px;min-width:0;flex:0 1 auto;max-height:86vh;overflow:auto;
   padding:22px 22px 18px;position:relative}
 .x{position:absolute;top:8px;right:12px;border:0;background:none;color:var(--dim);
   font-size:24px;cursor:pointer;line-height:1}
 .x:hover{color:var(--fg)}
 h2{margin:0 0 2px;font-size:18px}
 .nation{color:var(--dim);margin-bottom:10px}
 .tags{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px}
 .tag{font-size:12px;padding:2px 8px;border-radius:999px;border:1px solid var(--line);color:var(--dim)}
 .tag.ok{color:var(--green);border-color:var(--green)}
 .tag.warn{color:var(--amber);border-color:var(--amber)}
 .tag.off{color:var(--red);border-color:var(--red)}
 .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:6px}
 .cell{border:1px solid var(--line);border-radius:10px;padding:8px 10px}
 .cell .k{font-size:11px;color:var(--dim)}
 .cell .v{font-size:15px;font-weight:600;font-variant-numeric:tabular-nums}
 .sec{font-size:12px;color:var(--dim);margin:16px 0 6px;letter-spacing:.04em}
 table.res{width:100%;border-collapse:collapse;font-size:13px;background:none;border-radius:0}
 table.res td{padding:6px 8px;border-bottom:1px solid var(--line);white-space:nowrap}
 table.res tr:last-child td{border-bottom:none}
 .mini{font-size:11px;color:var(--amber);border:1px solid var(--amber);border-radius:4px;padding:0 4px}
 .on{color:var(--green)} .off2{color:var(--dim)}
 .kv{display:flex;gap:10px;padding:4px 0;border-bottom:1px solid var(--line)}
 .kv .k{min-width:90px;color:var(--dim)}
 .board{margin-top:2px;padding:10px;border:1px solid var(--line);border-radius:8px;
   white-space:pre-wrap;color:var(--dim);max-height:120px;overflow:auto}
 .links{display:flex;gap:14px;flex-wrap:wrap;margin-top:14px}
 .link{color:var(--blue);text-decoration:none}
 .link:hover{text-decoration:underline}
 @media(max-width:600px){th,td{padding:8px 8px;font-size:13px}}
</style></head><body>
<h1>可抢城镇</h1>
<div class="sub">__STATS__ · 窗口 __DAYS__ 天 · 生成于 __NOW__（UTC+8）<br>
<span class="hint">点击任意行查看城镇详情</span></div>
<div class="wrap"><table id="t"><thead><tr>
<th data-k="town">城镇</th><th data-k="nation">国家</th><th data-k="mayor">市长</th>
<th data-k="other_active">其他活跃居民</th><th data-k="mayor_last_online">市长最后在线</th>
<th data-k="transfer_at">预计继任</th><th data-k="days_left">剩余</th>
</tr></thead><tbody></tbody></table></div>

<div class="ov" id="ov" hidden>
  <div class="card" role="dialog" aria-modal="true">
    <button class="x" id="close" aria-label="关闭">×</button>
    <div id="md"></div>
  </div>
</div>

<script>
const rows = __ROWS__;
const details = __DETAILS__;
const tb = document.querySelector('#t tbody');

function esc(s) {
  const d = document.createElement('div');
  d.textContent = s == null ? '' : String(s);
  return d.innerHTML;
}
function cls(d) { return d <= 1 ? 'd0' : d <= 3 ? 'd1' : 'd2'; }

function draw(rs) {
  tb.innerHTML = rs.length ? rs.map(r => `<tr data-id="${esc(r.id)}">
    <td>${esc(r.town)}</td><td>${esc(r.nation)}</td><td>${esc(r.mayor)}</td>
    <td>${r.other_active}</td><td>${esc(r.mayor_last_online)}</td>
    <td>${esc(r.transfer_cn)}</td>
    <td class="d ${cls(r.days_left)}">${r.days_left} 天</td></tr>`).join('')
    : '<tr><td colspan="7" class="empty">没有符合条件的城镇</td></tr>';
}

const ov = document.getElementById('ov');
const md = document.getElementById('md');

function openModal(id) {
  const d = details[id];
  if (!d) return;
  const st = d.status || {}, s = d.stats || {};
  const tags = [];
  tags.push(st.isOpen ? '<span class="tag ok">开放加入</span>' : '<span class="tag off">封闭</span>');
  if (st.isPublic) tags.push('<span class="tag">公开</span>');
  if (st.isCapital) tags.push('<span class="tag">首都</span>');
  if (st.isOverClaimed) tags.push('<span class="tag warn">超额圈地</span>');
  if (st.isForSale) tags.push('<span class="tag warn">出售中</span>');
  if (st.hasFriendlyFire) tags.push('<span class="tag">友伤开</span>');

  const sp = d.spawn;
  const map = (sp && Number.isFinite(sp.x)) ? `<a class="link" target="_blank" rel="noopener"
      href="https://earthmc.net/map?world=minecraft_overworld&x=${Math.floor(sp.x)}&z=${Math.floor(sp.z)}&zoom=3">
      地图 (${Math.floor(sp.x)}, ${Math.floor(sp.z)})</a>` : '';
  const wiki = d.wiki ? `<a class="link" target="_blank" rel="noopener" href="${esc(d.wiki)}">Wiki</a>` : '';
  const disc = d.discord ? `<span class="off2">Discord: ${esc(d.discord)}</span>` : '';

  const res = (d.residents || []).map(r => `<tr>
      <td>${esc(r.name)}${r.is_mayor ? ' <span class="mini">市长</span>' : ''}</td>
      <td>${esc(r.last_online_cn)}</td>
      <td>${r.online ? '<span class="on">在线</span>' : '<span class="off2">离线</span>'}</td>
    </tr>`).join('');

  const ranks = Object.entries(d.ranks || {}).map(([k, v]) =>
    `<div class="kv"><span class="k">${esc(k)}</span><span>${v.map(esc).join('、')}</span></div>`).join('');

  const board = (d.board && d.board.trim() && !d.board.startsWith('/town set board'))
    ? `<div class="sec">城镇公告板</div><div class="board">${esc(d.board)}</div>` : '';

  md.innerHTML = `
    <h2>${esc(d.town)}</h2>
    <div class="nation">${esc(d.nation)} · 市长 ${esc(d.mayor)}</div>
    <div class="tags">${tags.join('')}</div>
    <div class="grid">
      <div class="cell"><div class="k">建立时间</div><div class="v">${esc(d.founded_cn)}</div></div>
      <div class="cell"><div class="k">地块</div><div class="v">${s.numTownBlocks ?? '?'} / ${s.maxTownBlocks ?? '?'}</div></div>
      <div class="cell"><div class="k">银行余额</div><div class="v">${s.balance ?? '?'} G</div></div>
      <div class="cell"><div class="k">活跃居民</div><div class="v">${(d.residents || []).length}</div></div>
      <div class="cell"><div class="k">受托 / 通缉</div><div class="v">${s.numTrusted ?? 0} / ${s.numOutlaws ?? 0}</div></div>
      <div class="cell"><div class="k">剩余</div><div class="v">${d.days_left} 天</div></div>
    </div>
    <div class="sec">继任时间线</div>
    <div class="grid">
      <div class="cell"><div class="k">市长最后在线</div><div class="v">${esc(d.mayor_last_online_cn)}</div></div>
      <div class="cell"><div class="k">市长失活</div><div class="v">${esc(d.mayor_expire_cn)}</div></div>
      <div class="cell"><div class="k">预计继任</div><div class="v">${esc(d.transfer_cn)}</div></div>
    </div>
    <div class="sec">居民（活跃，${(d.residents || []).length} 人）</div>
    <table class="res"><tbody>${res}</tbody></table>
    ${ranks ? '<div class="sec">其他职位</div>' + ranks : ''}
    ${board}
    <div class="links">${map}${wiki}${disc}</div>`;
  ov.hidden = false;
}
function closeModal() { ov.hidden = true; md.innerHTML = ''; }
document.getElementById('close').onclick = closeModal;
ov.onclick = e => { if (e.target === ov) closeModal(); };
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModal(); });
tb.addEventListener('click', e => {
  const tr = e.target.closest('tr[data-id]');
  if (tr) openModal(tr.dataset.id);
});

let sortK = 'transfer_at', asc = true;
document.querySelectorAll('th').forEach(th => th.onclick = () => {
  const k = th.dataset.k;
  if (!k) return;
  asc = (k === sortK) ? !asc : true;
  sortK = k;
  const rs = [...rows].sort((a, b) => {
    const x = a[k], y = b[k];
    return (x > y ? 1 : x < y ? -1 : 0) * (asc ? 1 : -1);
  });
  draw(rs);
});
draw(rows);
</script></body></html>"""


def render_html(result: dict, days: int) -> str:
    rows = result.get("rows") or []
    stats = (f"全服城镇 {result.get('total_towns', 0)} · 符合前三条件 {result.get('candidates', 0)}"
             f" · 命中 {len(rows)}")
    return (HTML_TEMPLATE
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
