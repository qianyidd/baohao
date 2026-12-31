# 📱 号码保号管家

基于 **Cloudflare Workers + D1** 的电话号码保号管理网页，不用 VPS，免费额度就够用。适用于 VOXI、giffgaff 等需要定期使用才能保住号码的卡。

## 功能

- 添加号码、运营商、保号周期、到期日期、备注
- **自动计算剩余时间**：精确到秒的实时倒计时，并带进度条
- 填写「上次保号日期」后，自动按「上次保号日期 + 周期」算出到期日
- **一键「已保号」**：到期日自动改为「今天 + 周期天数」
- 按状态显示颜色：正常 / 30 天内（橙）/ 7 天内（红）/ 已过期（灰），支持统计、搜索、筛选、排序
- 访问密码保护
- JSON 导入 / 导出备份
- 可选：每天定时用 **Telegram** 推送即将到期的号码

> 运营商的保号规则（周期多久、哪些操作算有效使用）会变，请以官方条款为准。以 giffgaff 为例，官方按 **6 个月（日历月，非固定 180 天，注意月末边界）** 无有效使用判定停用；**单纯收短信不算有效使用**，停用后 **30 天内** 可联系官方 Agent 申请 PAC 携转至其他英国运营商。由于本工具按固定天数累加到期日（默认 `180` 天），建议将保号周期设为 `150` 天（约 5 个月）留出安全缓冲（参考：[giffgaff 官方条款](https://www.giffgaff.com/terms)；第三方中文规则整理：[getgiffgaff.com/guides/3-usage/](https://getgiffgaff.com/guides/3-usage/)）。

---

## 部署方式一：网页控制台（不用装任何工具）

1. 登录 [Cloudflare 控制台](https://dash.cloudflare.com) → **存储和数据库 → D1** → **创建数据库**，名称填 `baohao`。
2. **Workers 和 Pages** → **创建** → **创建 Worker** → 随便起个名字（如 `baohao`）→ **部署**。
3. 点 **编辑代码**，把 [`src/worker.js`](src/worker.js) 的全部内容粘贴进去，替换原来的代码 → **部署**。
4. 进入这个 Worker 的 **设置 → 绑定** → **添加** → **D1 数据库**：
   - 变量名称：`DB`（必须完全一致）
   - D1 数据库：选择 `baohao`
5. **设置 → 变量和机密** → 添加：
   - `PASSWORD`（类型选「密钥」）= 你的访问密码（**强烈建议设置**）
6. 打开 `https://baohao.<你的子域>.workers.dev` 就能用了。数据表会在第一次访问时**自动创建**。

**可选：Telegram 每日提醒**

- 再添加变量 `TG_BOT_TOKEN`（找 [@BotFather](https://t.me/BotFather) 创建机器人获取）和 `TG_CHAT_ID`（可找 [@userinfobot](https://t.me/userinfobot) 获取，记得先给你的机器人发一条消息）
- **设置 → 触发事件 → Cron 触发器** → 添加 `0 1 * * *`（每天北京时间 9:00）
- 可选变量 `REMIND_DAYS`（默认 `15`）：剩余天数小于等于这个值时提醒
- 配置后网页右上角会出现「测试提醒」按钮

**可选：绑定自己的域名**：设置 → 域和路由 → 添加自定义域。

---

## 部署方式二：Wrangler 命令行

```bash
npm install
npx wrangler login

# 创建 D1 数据库，把输出的 database_id 填入 wrangler.toml
npx wrangler d1 create baohao

# （可选，Worker 会自动建表）
npm run db:init

# 设置访问密码
npx wrangler secret put PASSWORD
# 可选：Telegram 提醒
npx wrangler secret put TG_BOT_TOKEN
npx wrangler secret put TG_CHAT_ID

npm run deploy
```

本地调试：`npm run dev`（使用本地 D1 模拟数据库）。

---

## 环境变量

| 名称 | 必需 | 说明 |
| --- | --- | --- |
| `DB` | ✅ | D1 数据库绑定 |
| `PASSWORD` | 建议 | 网页访问密码，不设置则任何人可访问 |
| `TIMEZONE` | | 服务端计算「今天」用的时区，默认 `Asia/Shanghai` |
| `REMIND_DAYS` | | 提醒阈值天数，默认 `15` |
| `TG_BOT_TOKEN` | | Telegram 机器人 Token |
| `TG_CHAT_ID` | | 接收提醒的 Chat ID |

## 说明

- 倒计时以到期日当天 0 点（浏览器本地时间）为终点，建议提前几天完成保号。
- 导入是**追加**，不会覆盖已有数据。
