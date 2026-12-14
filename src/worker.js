/**
 * 号码保号管家 - Cloudflare Worker + D1
 * 单文件部署：既可用 wrangler 部署，也可直接粘贴到 Cloudflare 控制台的 Worker 编辑器中。
 *
 * 绑定 / 环境变量：
 *   DB            (必需) D1 数据库绑定
 *   PASSWORD      (建议) 网页访问密码
 *   TIMEZONE      (可选) 默认 Asia/Shanghai
 *   REMIND_DAYS   (可选) 剩余天数 <= 该值时提醒，默认 15
 *   TG_BOT_TOKEN  (可选) Telegram 机器人 Token
 *   TG_CHAT_ID    (可选) Telegram 接收者 Chat ID
 */

const SCHEMA = `CREATE TABLE IF NOT EXISTS numbers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL,
  carrier TEXT,
  expire_date TEXT NOT NULL,
  cycle_days INTEGER NOT NULL DEFAULT 180,
  last_renew TEXT,
  note TEXT,
  created_at TEXT,
  updated_at TEXT
)`;

let schemaReady = false;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path === "/" || path === "/index.html") {
        return new Response(HTML, {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" },
        });
      }
      if (path === "/favicon.ico") return new Response(null, { status: 204 });
      if (!path.startsWith("/api/")) return new Response("Not Found", { status: 404 });

      if (!env.DB) {
        return json({ error: "未绑定 D1 数据库：请在 Worker 设置 → 绑定 中添加变量名为 DB 的 D1 数据库" }, 500);
      }
      if (!checkAuth(request, env)) return json({ error: "密码错误或未登录" }, 401);

      await ensureSchema(env);
      return await handleApi(request, env, path);
    } catch (e) {
      return json({ error: e.message || String(e) }, e.status || 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runReminder(env, false));
  },
};

/* ------------------------------ API ------------------------------ */

async function handleApi(request, env, path) {
  const method = request.method;
  const db = env.DB;

  if (path === "/api/auth") {
    return json({
      ok: true,
      protected: !!env.PASSWORD,
      notify: !!(env.TG_BOT_TOKEN && env.TG_CHAT_ID),
      remindDays: remindDays(env),
    });
  }

  if (path === "/api/numbers") {
    if (method === "GET") {
      const { results } = await db.prepare("SELECT * FROM numbers ORDER BY expire_date ASC, id ASC").all();
      return json({ data: results });
    }
    if (method === "POST") {
      const v = validate(await readJson(request));
      const now = new Date().toISOString();
      const r = await db
        .prepare(
          "INSERT INTO numbers (phone, carrier, expire_date, cycle_days, last_renew, note, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)"
        )
        .bind(v.phone, v.carrier, v.expire_date, v.cycle_days, v.last_renew, v.note, now, now)
        .run();
      return json({ ok: true, id: r.meta.last_row_id });
    }
  }

  const m = path.match(/^\/api\/numbers\/(\d+)(\/renew)?$/);
  if (m) {
    const id = Number(m[1]);
    const row = await db.prepare("SELECT * FROM numbers WHERE id = ?").bind(id).first();
    if (!row) return json({ error: "记录不存在" }, 404);

    // 标记已保号：到期日 = 保号日期 + 周期天数
    if (m[2] && method === "POST") {
      const body = await readJson(request);
      const date = isDate(body.date) ? body.date : todayStr(env);
      const expire = addDays(date, row.cycle_days);
      await db
        .prepare("UPDATE numbers SET last_renew = ?, expire_date = ?, updated_at = ? WHERE id = ?")
        .bind(date, expire, new Date().toISOString(), id)
        .run();
      return json({ ok: true, last_renew: date, expire_date: expire });
    }
    if (!m[2] && method === "PUT") {
      const v = validate(await readJson(request));
      await db
        .prepare(
          "UPDATE numbers SET phone=?, carrier=?, expire_date=?, cycle_days=?, last_renew=?, note=?, updated_at=? WHERE id=?"
        )
        .bind(v.phone, v.carrier, v.expire_date, v.cycle_days, v.last_renew, v.note, new Date().toISOString(), id)
        .run();
      return json({ ok: true });
    }
    if (!m[2] && method === "DELETE") {
      await db.prepare("DELETE FROM numbers WHERE id = ?").bind(id).run();
      return json({ ok: true });
    }
  }

  if (path === "/api/export" && method === "GET") {
    const { results } = await db.prepare("SELECT * FROM numbers ORDER BY id ASC").all();
    return json({ version: 1, exported_at: new Date().toISOString(), data: results });
  }

  if (path === "/api/import" && method === "POST") {
    const body = await readJson(request);
    const list = Array.isArray(body) ? body : body.data;
    if (!Array.isArray(list) || !list.length) throw httpError("导入数据为空或格式错误", 400);
    const now = new Date().toISOString();
    const stmt = db.prepare(
      "INSERT INTO numbers (phone, carrier, expire_date, cycle_days, last_renew, note, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)"
    );
    const batch = list.map((item) => {
      const v = validate(item);
      return stmt.bind(v.phone, v.carrier, v.expire_date, v.cycle_days, v.last_renew, v.note, now, now);
    });
    await db.batch(batch);
    return json({ ok: true, count: batch.length });
  }

  if (path === "/api/notify-test" && method === "POST") {
    return json(await runReminder(env, true));
  }

  return json({ error: "Not Found" }, 404);
}

/* ------------------------------ 提醒 ------------------------------ */

async function runReminder(env, force) {
  if (!env.TG_BOT_TOKEN || !env.TG_CHAT_ID) {
    return { ok: false, error: "未配置 TG_BOT_TOKEN / TG_CHAT_ID 环境变量" };
  }
  if (!env.DB) return { ok: false, error: "未绑定 D1 数据库" };
  await ensureSchema(env);

  const today = todayStr(env);
  const limit = remindDays(env);
  const { results } = await env.DB.prepare("SELECT * FROM numbers ORDER BY expire_date ASC").all();
  const items = results
    .map((r) => ({ ...r, left: diffDays(today, r.expire_date) }))
    .filter((r) => r.left <= limit);

  if (!items.length && !force) return { ok: true, sent: false };

  let text;
  if (items.length) {
    text =
      `📱 保号提醒（${today}）\n以下号码 ${limit} 天内到期：\n\n` +
      items
        .map((r) => {
          const icon = r.left < 0 ? "❌" : r.left <= 7 ? "🔴" : "🟠";
          const state = r.left < 0 ? `已过期 ${-r.left} 天` : r.left === 0 ? "今天到期！" : `剩余 ${r.left} 天`;
          return `${icon} ${r.phone}（${r.carrier || "未分类"}）\n    到期 ${r.expire_date}，${state}`;
        })
        .join("\n");
  } else {
    text = `✅ 测试消息：当前没有 ${limit} 天内到期的号码，共 ${results.length} 个号码。`;
  }

  const resp = await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: env.TG_CHAT_ID, text }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.ok) return { ok: false, error: "Telegram 发送失败：" + (data.description || resp.status) };
  return { ok: true, sent: true, count: items.length };
}

/* ------------------------------ 工具函数 ------------------------------ */

async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.prepare(SCHEMA).run();
  schemaReady = true;
}

function checkAuth(request, env) {
  if (!env.PASSWORD) return true;
  const h = request.headers.get("Authorization") || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  return safeEqual(token, String(env.PASSWORD));
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function validate(b) {
  b = b || {};
  const phone = String(b.phone || "").trim();
  if (!phone || phone.length > 40) throw httpError("号码不能为空，且不超过 40 个字符", 400);
  const expire = String(b.expire_date || "").trim();
  if (!isDate(expire)) throw httpError("到期日期格式错误，应为 YYYY-MM-DD", 400);
  let cycle = parseInt(b.cycle_days, 10);
  if (!(cycle >= 1 && cycle <= 3650)) cycle = 180;
  return {
    phone,
    carrier: String(b.carrier || "").trim().slice(0, 40) || null,
    expire_date: expire,
    cycle_days: cycle,
    last_renew: isDate(b.last_renew) ? b.last_renew : null,
    note: String(b.note || "").trim().slice(0, 500) || null,
  };
}

function isDate(s) {
  return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + "T00:00:00Z"));
}

function todayStr(env) {
  const tz = env.TIMEZONE || "Asia/Shanghai";
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(
      new Date()
    );
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function addDays(dateStr, n) {
  const d = new Date(dateStr + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function diffDays(from, to) {
  return Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000);
}

function remindDays(env) {
  const n = parseInt(env.REMIND_DAYS, 10);
  return n >= 0 ? n : 15;
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

function httpError(msg, status) {
  const e = new Error(msg);
  e.status = status;
  return e;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/* ------------------------------ 前端页面 ------------------------------ */
/* 注意：此模板内不要使用反引号和美元符+花括号组合 */

const HTML = String.raw`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0f172a">
<title>号码保号管家</title>
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>📱</text></svg>">
<style>
:root{
  --bg:#0b1120;--panel:#111a2e;--panel2:#16213a;--line:#24314f;--text:#e5e9f2;--muted:#8a96b2;
  --green:#22c55e;--orange:#f59e0b;--red:#ef4444;--gray:#64748b;--blue:#3b82f6;--radius:14px;
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;min-height:100vh}
button,input,select,textarea{font:inherit;color:inherit}
button{cursor:pointer;border:1px solid var(--line);background:var(--panel2);border-radius:10px;padding:8px 14px;transition:.15s}
button:hover{border-color:#3a4a70;background:#1c2946}
button.primary{background:var(--blue);border-color:var(--blue);color:#fff;font-weight:600}
button.primary:hover{background:#2563eb}
button.danger:hover{border-color:var(--red);color:var(--red)}
button.sm{padding:6px 10px;font-size:13px}
input,select,textarea{width:100%;background:#0d1528;border:1px solid var(--line);border-radius:10px;padding:9px 12px;outline:none}
input:focus,select:focus,textarea:focus{border-color:var(--blue)}
input[type=date]{color-scheme:dark}
.wrap{max-width:1180px;margin:0 auto;padding:20px 16px 60px}
header{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:18px}
.brand{font-size:22px;font-weight:700;letter-spacing:.5px}
.brand small{display:block;font-size:12px;font-weight:400;color:var(--muted)}
.hd-actions{display:flex;gap:8px;flex-wrap:wrap}
.warn{background:#3b2a0b;border:1px solid #6b4b10;color:#fcd34d;padding:10px 14px;border-radius:10px;margin-bottom:14px;font-size:13px}
.stats{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:16px}
.stat{background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);padding:14px 16px;cursor:pointer;transition:.15s}
.stat:hover,.stat.on{border-color:#3a4a70;background:var(--panel2)}
.stat .n{font-size:26px;font-weight:700}
.stat .l{color:var(--muted);font-size:12px}
.stat.s-red .n{color:var(--red)}.stat.s-orange .n{color:var(--orange)}.stat.s-gray .n{color:var(--gray)}
.toolbar{display:flex;gap:10px;margin-bottom:16px;flex-wrap:wrap}
.toolbar input{flex:1;min-width:180px}
.toolbar select{width:auto}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:14px}
.card{background:var(--panel);border:1px solid var(--line);border-left:4px solid var(--green);border-radius:var(--radius);padding:16px;display:flex;flex-direction:column;gap:10px}
.card.st-orange{border-left-color:var(--orange)}
.card.st-red{border-left-color:var(--red)}
.card.st-gray{border-left-color:var(--gray);opacity:.85}
.card-top{display:flex;justify-content:space-between;align-items:flex-start;gap:8px}
.phone{font-size:19px;font-weight:700;font-family:ui-monospace,Consolas,monospace;letter-spacing:.5px;word-break:break-all}
.meta{color:var(--muted);font-size:12px;margin-top:2px}
.tag{display:inline-block;background:#1e2b4a;border:1px solid var(--line);border-radius:6px;padding:0 6px;margin-right:6px;color:#b9c4dd}
.badge{font-size:12px;padding:3px 9px;border-radius:999px;white-space:nowrap;font-weight:600;background:rgba(34,197,94,.15);color:var(--green)}
.st-orange .badge{background:rgba(245,158,11,.15);color:var(--orange)}
.st-red .badge{background:rgba(239,68,68,.15);color:var(--red)}
.st-gray .badge{background:rgba(100,116,139,.2);color:#94a3b8}
.remain{font-family:ui-monospace,Consolas,monospace;font-size:15px;color:#cbd5e1}
.remain b{font-size:30px;color:var(--green);margin-right:2px}
.st-orange .remain b{color:var(--orange)}.st-red .remain b{color:var(--red)}.st-gray .remain b{color:var(--gray)}
.bar{height:6px;background:#0d1528;border-radius:99px;overflow:hidden}
.bar i{display:block;height:100%;background:var(--green);border-radius:99px;transition:width .3s}
.st-orange .bar i{background:var(--orange)}.st-red .bar i{background:var(--red)}
.info{display:grid;grid-template-columns:1fr 1fr;gap:4px 10px;font-size:12px;color:var(--muted)}
.info b{color:var(--text);font-weight:500}
.note{font-size:12px;color:#b9c4dd;background:#0d1528;border-radius:8px;padding:6px 10px;white-space:pre-wrap;word-break:break-all}
.ops{display:flex;gap:6px;flex-wrap:wrap;margin-top:2px}
.ops button{flex:1;min-width:60px}
.ops .renew{background:rgba(34,197,94,.12);border-color:rgba(34,197,94,.4);color:#86efac}
.ops .renew:hover{background:rgba(34,197,94,.22)}
.empty{text-align:center;color:var(--muted);padding:60px 20px;border:1px dashed var(--line);border-radius:var(--radius)}
.mask{position:fixed;inset:0;background:rgba(2,6,23,.72);backdrop-filter:blur(4px);display:none;align-items:center;justify-content:center;padding:16px;z-index:50}
.mask.show{display:flex}
.modal{background:var(--panel);border:1px solid var(--line);border-radius:18px;width:100%;max-width:480px;padding:22px;max-height:92vh;overflow:auto}
.modal h3{margin:0 0 16px;font-size:18px}
.fld{margin-bottom:12px}
.fld label{display:block;font-size:12px;color:var(--muted);margin-bottom:5px}
.row{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.inline{display:flex;gap:6px}
.inline input{flex:1}
.quick{display:flex;gap:6px;flex-wrap:wrap;margin-top:6px}
.quick button{padding:3px 9px;font-size:12px;border-radius:7px}
.preview{background:#0d1528;border:1px solid var(--line);border-radius:10px;padding:10px 12px;font-size:13px;color:#cbd5e1;margin-bottom:14px}
.preview b{color:var(--green)}
.mfoot{display:flex;justify-content:flex-end;gap:8px}
.hint{font-size:11px;color:var(--muted);margin-top:4px}
#toast{position:fixed;left:50%;bottom:30px;transform:translateX(-50%) translateY(20px);background:#1e293b;border:1px solid var(--line);padding:10px 18px;border-radius:10px;opacity:0;transition:.25s;z-index:100;pointer-events:none;max-width:90vw}
#toast.show{opacity:1;transform:translateX(-50%) translateY(0)}
#toast.err{border-color:var(--red);color:#fca5a5}
@media (max-width:640px){
  .stats{grid-template-columns:repeat(2,1fr)}
  .grid{grid-template-columns:1fr}
  .brand{font-size:19px}
}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand">📱 号码保号管家<small>VOXI / giffgaff 等实体卡、eSIM 到期管理</small></div>
    <div class="hd-actions">
      <button class="primary" id="btnAdd">＋ 添加号码</button>
      <button id="btnExport" class="sm">导出</button>
      <button id="btnImport" class="sm">导入</button>
      <button id="btnNotify" class="sm" style="display:none">测试提醒</button>
      <button id="btnLogout" class="sm" style="display:none">退出</button>
    </div>
  </header>

  <div id="warn" class="warn" style="display:none">⚠️ 未设置访问密码（PASSWORD），任何知道网址的人都能查看和修改你的号码，请尽快在 Worker 环境变量中设置。</div>

  <section class="stats">
    <div class="stat" data-f="all"><div class="n" id="sAll">0</div><div class="l">全部号码</div></div>
    <div class="stat s-red" data-f="d7"><div class="n" id="s7">0</div><div class="l">7 天内到期</div></div>
    <div class="stat s-orange" data-f="d30"><div class="n" id="s30">0</div><div class="l">30 天内到期</div></div>
    <div class="stat s-gray" data-f="expired"><div class="n" id="sExp">0</div><div class="l">已过期</div></div>
  </section>

  <section class="toolbar">
    <input id="q" placeholder="🔍 搜索号码 / 运营商 / 备注">
    <select id="filter">
      <option value="all">全部状态</option>
      <option value="d7">7 天内到期</option>
      <option value="d30">30 天内到期</option>
      <option value="ok">正常</option>
      <option value="expired">已过期</option>
    </select>
    <select id="sort">
      <option value="remain">按剩余时间</option>
      <option value="carrier">按运营商</option>
      <option value="created">按添加时间</option>
    </select>
  </section>

  <section id="list" class="grid"></section>
  <div id="empty" class="empty" style="display:none">还没有号码，点击右上角「＋ 添加号码」开始记录吧</div>
</div>

<!-- 添加/编辑 -->
<div class="mask" id="mForm">
  <div class="modal">
    <h3 id="fTitle">添加号码</h3>
    <form id="form" autocomplete="off">
      <input type="hidden" id="fId">
      <div class="fld">
        <label>电话号码 *</label>
        <input id="fPhone" required maxlength="40" placeholder="+44 7xxx xxxxxx">
      </div>
      <div class="row">
        <div class="fld">
          <label>运营商</label>
          <input id="fCarrier" list="carriers" maxlength="40" placeholder="VOXI">
          <datalist id="carriers">
            <option value="VOXI"><option value="giffgaff"><option value="Lebara"><option value="Lyca"><option value="EE"><option value="Three"><option value="O2"><option value="Vodafone">
          </datalist>
        </div>
        <div class="fld">
          <label>保号周期（天）</label>
          <input id="fCycle" type="number" min="1" max="3650" value="180">
        </div>
      </div>
      <div class="fld">
        <label>上次保号日期（选填，填写后自动计算到期日）</label>
        <div class="inline">
          <input id="fLast" type="date">
          <button type="button" class="sm" id="btnToday">今天</button>
        </div>
      </div>
      <div class="fld">
        <label>到期日期 *</label>
        <input id="fExpire" type="date" required>
        <div class="quick">
          <span class="hint">从今天起：</span>
          <button type="button" data-add="30">+30天</button>
          <button type="button" data-add="90">+90天</button>
          <button type="button" data-add="120">+120天</button>
          <button type="button" data-add="180">+180天</button>
          <button type="button" data-add="365">+1年</button>
        </div>
      </div>
      <div class="fld">
        <label>备注</label>
        <textarea id="fNote" rows="2" maxlength="500" placeholder="保号方式：发短信 / 打电话 / 充值 / 流量……"></textarea>
      </div>
      <div class="preview" id="fPreview">请选择到期日期</div>
      <div class="mfoot">
        <button type="button" id="btnCancel">取消</button>
        <button type="submit" class="primary">保存</button>
      </div>
    </form>
  </div>
</div>

<!-- 登录 -->
<div class="mask" id="mLogin">
  <div class="modal" style="max-width:360px">
    <h3>🔒 请输入访问密码</h3>
    <form id="loginForm">
      <div class="fld"><input id="pwd" type="password" placeholder="访问密码" required autofocus></div>
      <div class="mfoot"><button type="submit" class="primary" style="width:100%">进入</button></div>
    </form>
  </div>
</div>

<input type="file" id="fileImport" accept=".json,application/json" style="display:none">
<div id="toast"></div>

<script>
var TOKEN = localStorage.getItem('bh_token') || '';
var DATA = [];
var DAY = 86400000;
var CYCLES = { 'voxi': 180, 'giffgaff': 180 };
var $ = function (id) { return document.getElementById(id); };

/* ---------- 日期工具 ---------- */
function pad(n) { return (n < 10 ? '0' : '') + n; }
function fmtDate(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
function today() { return fmtDate(new Date()); }
function parseLocal(s) { var p = s.split('-'); return new Date(+p[0], +p[1] - 1, +p[2]); }
function addDays(s, n) { var d = parseLocal(s); d.setDate(d.getDate() + n); return fmtDate(d); }
function daysLeft(s) { return Math.round((parseLocal(s) - parseLocal(today())) / DAY); }

function status(n) {
  var d = daysLeft(n.expire_date);
  if (d < 0) return { cls: 'st-gray', label: '已过期', key: 'expired', d: d };
  if (d <= 7) return { cls: 'st-red', label: d === 0 ? '今天到期' : '紧急', key: 'd7', d: d };
  if (d <= 30) return { cls: 'st-orange', label: '即将到期', key: 'd30', d: d };
  return { cls: '', label: '正常', key: 'ok', d: d };
}

function countdownHtml(expire) {
  var ms = parseLocal(expire) - Date.now();
  if (ms <= 0) {
    var past = Math.floor(-ms / DAY);
    return past === 0 ? '<b>已到期</b>' : '已过期 <b>' + past + '</b> 天';
  }
  var d = Math.floor(ms / DAY);
  var h = Math.floor(ms % DAY / 3600000);
  var m = Math.floor(ms % 3600000 / 60000);
  var s = Math.floor(ms % 60000 / 1000);
  return '<b>' + d + '</b> 天 ' + pad(h) + ':' + pad(m) + ':' + pad(s);
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

/* ---------- 通用 ---------- */
var toastTimer;
function toast(msg, err) {
  var t = $('toast');
  t.textContent = msg;
  t.className = 'show' + (err ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { t.className = ''; }, 2600);
}

async function api(method, path, body) {
  var opt = { method: method, headers: { 'Content-Type': 'application/json' } };
  if (TOKEN) opt.headers['Authorization'] = 'Bearer ' + TOKEN;
  if (body !== undefined) opt.body = JSON.stringify(body);
  var r = await fetch(path, opt);
  var j = {};
  try { j = await r.json(); } catch (e) {}
  if (r.status === 401) { showLogin(); throw new Error(j.error || '未授权'); }
  if (!r.ok) throw new Error(j.error || ('请求失败 HTTP ' + r.status));
  return j;
}

/* ---------- 渲染 ---------- */
function render() {
  var q = $('q').value.trim().toLowerCase();
  var f = $('filter').value;
  var sort = $('sort').value;
  var c = { all: DATA.length, d7: 0, d30: 0, expired: 0 };

  var list = DATA.map(function (n) { n._st = status(n); return n; });
  list.forEach(function (n) {
    var d = n._st.d;
    if (d < 0) c.expired++;
    else { if (d <= 7) c.d7++; if (d <= 30) c.d30++; }
  });
  $('sAll').textContent = c.all; $('s7').textContent = c.d7; $('s30').textContent = c.d30; $('sExp').textContent = c.expired;
  document.querySelectorAll('.stat').forEach(function (el) { el.classList.toggle('on', el.dataset.f === f); });

  list = list.filter(function (n) {
    if (q && (n.phone + ' ' + (n.carrier || '') + ' ' + (n.note || '')).toLowerCase().indexOf(q) < 0) return false;
    var d = n._st.d;
    if (f === 'd7') return d >= 0 && d <= 7;
    if (f === 'd30') return d >= 0 && d <= 30;
    if (f === 'ok') return d > 30;
    if (f === 'expired') return d < 0;
    return true;
  });

  list.sort(function (a, b) {
    if (sort === 'carrier') return (a.carrier || '~').localeCompare(b.carrier || '~') || a._st.d - b._st.d;
    if (sort === 'created') return b.id - a.id;
    return a._st.d - b._st.d || a.id - b.id;
  });

  $('list').innerHTML = list.map(card).join('');
  $('empty').style.display = list.length ? 'none' : 'block';
  $('empty').textContent = DATA.length ? '没有符合条件的号码' : '还没有号码，点击右上角「＋ 添加号码」开始记录吧';
}

function card(n) {
  var st = n._st;
  var cycle = n.cycle_days || 180;
  var pct = Math.max(0, Math.min(100, st.d / cycle * 100));
  return '<div class="card ' + st.cls + '" data-id="' + n.id + '">' +
    '<div class="card-top"><div>' +
      '<div class="phone">' + esc(n.phone) + '</div>' +
      '<div class="meta"><span class="tag">' + esc(n.carrier || '未分类') + '</span>周期 ' + cycle + ' 天</div>' +
    '</div><span class="badge">' + st.label + '</span></div>' +
    '<div class="remain" data-cd="' + esc(n.expire_date) + '">' + countdownHtml(n.expire_date) + '</div>' +
    '<div class="bar"><i style="width:' + pct.toFixed(1) + '%"></i></div>' +
    '<div class="info">' +
      '<div>到期日 <b>' + esc(n.expire_date) + '</b></div>' +
      '<div>上次保号 <b>' + esc(n.last_renew || '—') + '</b></div>' +
    '</div>' +
    (n.note ? '<div class="note">' + esc(n.note) + '</div>' : '') +
    '<div class="ops">' +
      '<button class="sm renew" data-act="renew" title="今天已完成保号，到期日顺延一个周期">✅ 已保号</button>' +
      '<button class="sm" data-act="copy">复制</button>' +
      '<button class="sm" data-act="edit">编辑</button>' +
      '<button class="sm danger" data-act="del">删除</button>' +
    '</div></div>';
}

function tick() {
  document.querySelectorAll('[data-cd]').forEach(function (el) {
    el.innerHTML = countdownHtml(el.getAttribute('data-cd'));
  });
}

async function load() {
  try {
    var j = await api('GET', '/api/numbers');
    DATA = j.data || [];
    render();
  } catch (e) { toast(e.message, true); }
}

/* ---------- 表单 ---------- */
function openForm(n) {
  $('fTitle').textContent = n ? '编辑号码' : '添加号码';
  $('fId').value = n ? n.id : '';
  $('fPhone').value = n ? n.phone : '';
  $('fCarrier').value = n ? (n.carrier || '') : '';
  $('fCycle').value = n ? n.cycle_days : 180;
  $('fLast').value = n ? (n.last_renew || '') : '';
  $('fExpire').value = n ? n.expire_date : '';
  $('fNote').value = n ? (n.note || '') : '';
  updatePreview();
  $('mForm').classList.add('show');
  setTimeout(function () { $('fPhone').focus(); }, 50);
}
function closeForm() { $('mForm').classList.remove('show'); }

function cycleVal() { var c = parseInt($('fCycle').value, 10); return c >= 1 ? c : 180; }
function recalcFromLast() {
  if ($('fLast').value) $('fExpire').value = addDays($('fLast').value, cycleVal());
  updatePreview();
}
function updatePreview() {
  var e = $('fExpire').value;
  var p = $('fPreview');
  if (!e) { p.innerHTML = '请选择到期日期，或填写上次保号日期自动计算'; return; }
  var d = daysLeft(e);
  p.innerHTML = d < 0
    ? '该号码已过期 <b style="color:var(--red)">' + (-d) + '</b> 天'
    : '距到期还剩 <b>' + d + '</b> 天（' + e + '），建议在到期前完成一次保号操作';
}

$('fCarrier').addEventListener('change', function () {
  var c = CYCLES[this.value.trim().toLowerCase()];
  if (c && !$('fId').value) { $('fCycle').value = c; recalcFromLast(); }
});
$('fCycle').addEventListener('input', recalcFromLast);
$('fLast').addEventListener('change', recalcFromLast);
$('fExpire').addEventListener('change', updatePreview);
$('btnToday').onclick = function () { $('fLast').value = today(); recalcFromLast(); };
document.querySelectorAll('[data-add]').forEach(function (b) {
  b.onclick = function () { $('fExpire').value = addDays(today(), +b.dataset.add); updatePreview(); };
});

$('form').addEventListener('submit', async function (ev) {
  ev.preventDefault();
  var id = $('fId').value;
  var body = {
    phone: $('fPhone').value.trim(),
    carrier: $('fCarrier').value.trim(),
    cycle_days: cycleVal(),
    last_renew: $('fLast').value || null,
    expire_date: $('fExpire').value,
    note: $('fNote').value.trim()
  };
  try {
    if (id) await api('PUT', '/api/numbers/' + id, body);
    else await api('POST', '/api/numbers', body);
    closeForm();
    toast(id ? '已更新' : '已添加');
    load();
  } catch (e) { toast(e.message, true); }
});

$('btnAdd').onclick = function () { openForm(null); };
$('btnCancel').onclick = closeForm;
$('mForm').addEventListener('click', function (e) { if (e.target === this) closeForm(); });
document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeForm(); });

/* ---------- 卡片操作 ---------- */
$('list').addEventListener('click', async function (e) {
  var btn = e.target.closest('button[data-act]');
  if (!btn) return;
  var id = +btn.closest('.card').dataset.id;
  var n = DATA.find(function (x) { return x.id === id; });
  if (!n) return;
  var act = btn.dataset.act;
  try {
    if (act === 'edit') openForm(n);
    else if (act === 'copy') {
      await navigator.clipboard.writeText(n.phone);
      toast('已复制 ' + n.phone);
    } else if (act === 'del') {
      if (!confirm('确定删除号码 ' + n.phone + ' 吗？')) return;
      await api('DELETE', '/api/numbers/' + id);
      toast('已删除'); load();
    } else if (act === 'renew') {
      var t = today();
      var next = addDays(t, n.cycle_days);
      if (!confirm('确认今天（' + t + '）已对 ' + n.phone + ' 完成保号操作？\n\n到期日将更新为：' + next + '（' + n.cycle_days + ' 天后）')) return;
      await api('POST', '/api/numbers/' + id + '/renew', { date: t });
      toast('保号成功，新到期日 ' + next); load();
    }
  } catch (err) { toast(err.message, true); }
});

/* ---------- 筛选 ---------- */
$('q').addEventListener('input', render);
$('filter').addEventListener('change', render);
$('sort').addEventListener('change', render);
document.querySelectorAll('.stat').forEach(function (el) {
  el.onclick = function () { $('filter').value = el.dataset.f; render(); };
});

/* ---------- 导入导出 ---------- */
$('btnExport').onclick = async function () {
  try {
    var j = await api('GET', '/api/export');
    var blob = new Blob([JSON.stringify(j, null, 2)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'baohao-' + today() + '.json';
    a.click();
    URL.revokeObjectURL(a.href);
  } catch (e) { toast(e.message, true); }
};
$('btnImport').onclick = function () { $('fileImport').click(); };
$('fileImport').onchange = async function () {
  var file = this.files[0];
  this.value = '';
  if (!file) return;
  try {
    var data = JSON.parse(await file.text());
    var list = Array.isArray(data) ? data : data.data;
    if (!Array.isArray(list)) throw new Error('文件格式不正确');
    if (!confirm('将导入 ' + list.length + ' 条记录（追加，不会覆盖现有数据），继续？')) return;
    var j = await api('POST', '/api/import', { data: list });
    toast('成功导入 ' + j.count + ' 条'); load();
  } catch (e) { toast('导入失败：' + e.message, true); }
};
$('btnNotify').onclick = async function () {
  try {
    var j = await api('POST', '/api/notify-test');
    if (j.ok) toast('已发送 Telegram 提醒'); else toast(j.error, true);
  } catch (e) { toast(e.message, true); }
};

/* ---------- 登录 ---------- */
function showLogin() { $('mLogin').classList.add('show'); setTimeout(function () { $('pwd').focus(); }, 50); }
$('loginForm').addEventListener('submit', async function (e) {
  e.preventDefault();
  TOKEN = $('pwd').value;
  try {
    await init();
    localStorage.setItem('bh_token', TOKEN);
    $('mLogin').classList.remove('show');
    $('pwd').value = '';
  } catch (err) { toast('密码错误', true); }
});
$('btnLogout').onclick = function () {
  localStorage.removeItem('bh_token'); TOKEN = ''; DATA = []; render(); showLogin();
};

async function init() {
  var a = await api('GET', '/api/auth');
  $('warn').style.display = a.protected ? 'none' : 'block';
  $('btnLogout').style.display = a.protected ? '' : 'none';
  $('btnNotify').style.display = a.notify ? '' : 'none';
  await load();
}

init().catch(function (e) { if (e.message.indexOf('未授权') < 0 && e.message.indexOf('密码') < 0) toast(e.message, true); });
setInterval(tick, 1000);
setInterval(function () { if (DATA.length) render(); }, 60000);
</script>
</body>
</html>`;
