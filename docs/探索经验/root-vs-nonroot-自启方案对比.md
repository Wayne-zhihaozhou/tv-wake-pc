# 开机自启方案对比：非根路径 vs Root 路径

> 编写时间：2026-11-22 ｜ 电视：LG OLED55G6PCA（G6，webOS 3.x，固件 Software Version `43.21.98` ≈ webOS 3.9/3.10）
> 配套：根路径细节见 `电视SSH调试指南.md` / `冷启动-综合交接文档.md` §9。

---

## 0. 一句话结论

你的核心故障已实坐实：**冷开机时服务从未被拉起（A 类「入口未触发」），不是"起来后被杀"**（证据见冷启动文档 §9.5）。所以两个方向解决的是同一件事——**"起不起"**。

- **Root 路径（route A：`setSystemConfig` 注册 `launchService/autoStart`）** 是 webOS 让 JS 服务开机自启的**标准做法，能根治"起不起"**，但前提是你得先有电视 root。
- **非根路径（route B / C）** 是 jail 内现实可行、且**你已经写好 route B** 的路径。但最新确认：**residentApp 在 webOS 3.x 真冷启动（关机→开机）时并不可靠**——它只在"返回桌面 / 待机恢复"时可靠拉起，真冷启动多数固件不会自启。所以 route B 实际只能保证 **"打开 App 即生效"**，不是"开机即生效"。

**建议：** 若你只需要"打开电视 App 就能唤醒"，route B 零风险、先留着当退路即可；**若你需要"纯冷开机就自动唤醒（不手动开 App）"，dejavuln → root → route A 才是唯一可信路径——且最新证据显示它在你的 3.9/3.10 上很可能未被补丁**（见 §3.2），值得尝试。

---

## 1. 问题定位回顾（为什么是这两个方向）

| 项 | 结论 |
|---|---|
| 根因 | 冷开机 `com.woltv.wakepc.service` **从未被启动**（日志零匹配、`run-js-service` 没拉起它、`wol_coldstart_probe.log` 文件不存在）——A 类入口未触发 |
| 死循环点 | persist「看门狗」由 `ensurePersistActivity()` 在**服务启动之后**才创建，无法在开机时把自己 bootstrap 起来：服务没起 → 没有 persist 活动 → 开机无触发源 |
| 需要的 | 一个**开机即存在**的触发入口（系统级），且该入口在当前 jail 权限下能建立或被系统自动拉起 |

---

## 2. 四条路线总览（来源：冷启动文档 §9.7）

| 路线 | 机制 | 权限 | 官方文档覆盖 | 解决 | 状态 |
|---|---|---|---|---|---|
| **A** | `systemService` `setSystemConfig` 注册 `launchService/autoStart` | **需 root**（`luna-send`） | ❌ 无 | "起不起"（根治） | 命令已备好，jail 挡死，等 root |
| **B** | `residentApp:true` + App JS 加载时调服务（Luna 触发 JS 服务自启） | jail 可用 | ⚠️ 仅隐式提及 | "起不起"（不确定） | **已实现，待实机验证** |
| **C** | LaunchPoint（持久/常驻启动点），`launch()` 传 launchPoint | jail 可用？ | ❌ 仅错误码暴露 | "起不起"（待探索） | 待探索 + 实机 |
| **D** | tvpower `registerPreparePowerOn/Resume` 订阅 | jail 可用 | ⚠️ 有 | 保活/事件层，**不负责开机拉起** | 已部署（救不了冷启动入口） |

> 判定口诀：**A 解决"起不起"但要 root；B/C 是 jail 内现实路径，靠实机验证；D 是保活/事件层，不负责开机拉起。**
> 「起不起」和「死不死」是两件事：route A/B 解决起不起，persist/resident 保活解决死不死（见 §7）。

---

## 3. 方案 A：`setSystemConfig` + root（根治"起不起"，需电视有 root）

### 3.1 机制与命令（已备好）

webOS 的系统服务配置 `/system/service` 里有个 `launchService` 列表，把服务写进去并设 `autoStart:true`，系统开机就会拉起它。这是**唯一**能在 jail 外、系统级声明"开机自启 JS 服务"的官方机制。

```sh
# ① 先读现有条目（备份，避免覆盖其他服务）
/usr/bin/luna-send -n 1 luna://com.webos.service.systemservice/systemService \
  '{"command":"getSystemConfig","category":"/system/service"}'

# ② 注册（把已有条目一起写回，autoStart 开机自启）
/usr/bin/luna-send -n 1 luna://com.webos.service.systemservice/systemService \
  '{"command":"setSystemConfig","category":"/system/service",
    "config":{"launchService":[{"serviceName":"com.woltv.wakepc.service","autoStart":true}]}}'
```

**本环境实证（都失败，见冷启动文档 §9.5.4）：**

| 通道 | 结果 | 原因 |
|---|---|---|
| `luna-send`（特权） | `sh: luna-send: Permission denied`（exit 126） | jail 没有这个二进制 |
| `luna-send-pub`（public） | `returnValue=false, errorText=Unknown method systemService for category /` | public 通道路路由不到 systemService |

→ **必须电视有 root**（直接在电视上以 root 跑，或建 root 通道）。执行后需**再重启一次**验证开机日志是否出现 `run-js-service … com.woltv.wakepc.service`。

### 3.2 怎么拿到 root（你的 G6）

| 工具 | 适用 webOS | 你的机器 (≈3.9/3.10) |
|---|---|---|
| faultmanager-autoroot | 4.0–10.0 | ❌ 不适用（你从未上过 4.x） |
| RootMyTV v1/v2 | ≤3.9，自 3.9.2 打补丁 | ❌ 几乎肯定已补丁 |
| **dejavuln-autoroot** | 3.5+ | ✅ **唯一希望，且证据显示 3.x（含 3.9/3.10）很可能未被补丁** |

> ⚠️ **关键澄清：** RootMyTV 的"自 3.9.2 打补丁"是**另一漏洞**（RootMyTV 链），**不等于 DejaVuln**。DejaVuln 的补丁集中在 **4.x / 5+ OLED**，README 明确说 "webOS 3.5 几乎永不被补丁"——**没有任何 3.x（含 3.9/3.10）被补丁的证据**。所以在你这台机器上 DejaVuln 很可能仍可用。

**动手前必做：** 把精确固件号 `43.21.98`（最好再配「webOS TV Version」字段）输入 [cani.rootmy.tv](https://cani.rootmy.tv/)。
- DejaVuln 标记可利用 → 走 U 盘方法（[github.com/throwaway96/dejavuln-autoroot](https://github.com/throwaway96/dejavuln-autoroot)）：U 盘单分区 FAT32/NTFS、解压到根目录、用媒体播放器打开播放特制 `.mp3` → 装 Homebrew Channel + root。
- 标记已修复 → 目前无已知漏洞，别升级固件。

> 置信度：**Moderate-High** DejaVuln 在你 3.9/3.10 上未被补丁（README 强旁证）；但仍需真机确认——动手前务必先跑 cani.rootmy.tv。

### 3.3 风险（root 路径独有）

变砖（低但非零，开机早期断电可能触发 Failsafe——开 Quick Start+ 缓解）、失保、固件锁定（打补丁就锁死、降级需已有 root）。dejavuln 在你版本上很可能未补丁（但仍需真机确认），这是它值得尝试的原因而非障碍。Netflix/YouTube/DRM 不受 Homebrew Channel 影响。

---

## 4. 方案 B / C：非根 jail 内路径（route B 已实现，待实机验证）

### 4.1 Route B —— `residentApp` + App JS 触发自启（**已落地**）

**原理：** webOS 对声明为常驻的 App 会在开机/返回时拉起；App JS 加载时调 `luna://com.woltv.wakepc.service/getStatus`，若 JS 服务未运行，Luna 会触发其自动启动——**无需 root**。

**已落库改动：**
| 文件 | 改动 |
|---|---|
| `appinfo.json` | 新增 `"residentApp": true`（此前长期缺失）；capabilities 加 `luna.publish`/`luna.subscribe`；version `0.0.9 → 0.0.10` |
| `js/app.js` | 末端新增 `bootTrigger()`：注册 `webOSLaunch`/`webOSRelaunch`，开机由系统拉起 App 时主动调 `getStatus` 把 JS 服务拉起来（有界重试应对开机窗口竞态） |

**可靠性（最新确认）：** residentApp 在 webOS 3.x **真冷启动（关机→开机）时并不可靠**——它仅在"从桌面返回 / 待机恢复"时可靠拉起常驻 App；多个固件报告真冷启动不会自启，需你之后导航到它才回来。这与你自己交接文档里 persist 活动冷启动不发的结论一致。**所以 route B 实际是"打开即生效"，不是"开机即生效"**——可作为零风险退路，别指望它解决冷启动唤醒。

（LaunchPoint / persist 活动同理：比"什么都没有"好，但真冷启动可靠性仍不稳定，需实机验证。）

即便未自启——只要之后打开过 App，其 `getStatus` 调用仍会拉起 JS 服务 → 这是 **"打开即生效"**。

**验证步骤（真机）：**
1. `powershell -NoProfile -ExecutionPolicy Bypass -File .\deploy.ps1`（重建安装 `com.woltv.wakepc_0.0.10_all.ipk`）。
2. 电视**完全关机后再开机**（冷启动，非快速启动+），进首页。
3. `ares-novacom --run "grep run-js-service /var/log/legacy-log" -d lg` → 应出现 `FULL_SERVICE_NAME com.woltv.wakepc.service`；否则常驻 App 冷启动未自启。
4. `ares-novacom --run "cat /var/log/wol_coldstart_probe.log" -d lg` → 应存在且有内容。
5. 打开 App → 开机触发状态：常驻应为"是"且能收到开机 power event。
6. 若仍无本服务 → 常驻 App 冷启动未自启，回退 route A（需 root）或排查 route C。

### 4.2 Route C —— LaunchPoint（jail 可用？，待探索）

LaunchPoint 是 Application Manager 的持久/常驻启动点概念，`launch()` 可传 launchPoint 参数触发。jail 内能否自建、冷启动可靠性如何，官方文档仅由错误码 `-308 "查找 LaunchPoint 失败"` 暗示，**未记录用法**。可作为 route B 不生效时的备选探索，但同样需要实机验证，优先级低于先跑通 route B。

---

## 5. 并排对比（非根 vs Root）

| 维度 | 非根路径（route B / C） | Root 路径（route A + dejavuln） |
|---|---|---|
| 解决的核心问题 | "起不起"（不确定，需验证） | "起不起"（根治） |
| 权限要求 | jail `prisoner` 即可 | **需电视 root** |
| 冷启动可靠性 | ⚠️ **真冷启动不可靠**（仅返回桌面/待机恢复时可靠；需实机验证） | ✅ 系统级声明，可靠（前提 root 成功） |
| 实现成本 | 低（route B 已写好，见 §4.1） | 中（先赌漏洞 root，再写 setSystemConfig） |
| 风险 | **零变砖风险** | 变砖/失保/固件锁定/dejavuln 可能已补丁 |
| 可回退 | 改 appinfo.json 即回退 | 恢复出厂清除 root；打补丁后难降级 |
| 是否需实机验证 | **是（决定性）** | 是（cani.rootmy.tv 判定 + 重启验证） |
| "死不死"（保活） | 仍需 route D/persist 兜底 | 仍需 route D/persist 兜底 |

> 关键洞察：**两条路都要额外处理 persist/resident 保活**（修"死不死"）。route A 保证"起得起"；route B 真冷启动靠不住、只能"打开即生效"——**若你要的是纯冷启唤醒，route B 基本帮不上，得走 route A**。

---

## 6. 决策建议（按优先级）

1. **先明确你要的是哪种"开机"**：
   - **"打开 App 就唤醒"**（能接受手动开一次 App）→ route B 零风险留着当退路即可，不必 root。
   - **"纯冷开机就自动唤醒、不手动开 App"** → route B 给不了（真冷启动不可靠），走下面。
2. **要纯冷启唤醒 → 走 dejavuln → root → route A**：用 `43.21.98` 查 [cani.rootmy.tv](https://cani.rootmy.tv/)，证据显示 DejaVuln 在你 3.9/3.10 上很可能未补丁 → U 盘 root → 写 route A 的 `setSystemConfig` → 重启验证（这是**唯一可信的冷启根治路径**）。
3. **无论哪条**：补上 persist/resident 保活（修"死不死"）——这是两条路都绕不开的第二步。

---

## 7. 下一步动作清单

- [ ] **Route B 实机验证**（冷启动，见 §4.1 步骤 1–6），记录 `run-js-service` / `wol_coldstart_probe.log` / App 常驻四项结果。
- [ ] 若 B 失败：读精确「webOS TV Version」+ 固件号 `43.21.98`，查 [cani.rootmy.tv](https://cani.rootmy.tv/)。
- [ ] 若 DejaVuln 可利用：走 U 盘 root（[dejavuln-autoroot](https://github.com/throwaway96/dejavuln-autoroot)）。
- [ ] root 成功后执行 §3.1 的 `setSystemConfig`（先 getSystemConfig 备份），重启验证开机日志。
- [ ] 两条路都补：persist/resident 保活，修"死不死"。

---

*交叉参考：`docs/探索经验/电视SSH调试指南.md`、`docs/冷启动-综合交接文档.md`（§9.5–9.7）、`scripts/get-tv-logs.ps1`。*
