# webOS 日志机制：我们应用里哪些操作会被电视记进日志

> 用途：说清楚 com.woltv.wakepc 这个服务（wol_service.js）的哪些动作会出现在电视的系统日志里、以什么形式、记在哪，以及怎么拿这份"可观测性"去做调试——尤其是冷启动唤醒排查。
> 依据：在真实设备 lg（LG webOSTV，aarch64）上用 ares-novacom --run 实机核实过的日志记录，非推测。
> **只想快速查日志？** 直接看 [日志排查与获取指南](./日志排查与获取指南.md) §0.1「六位置全景速查」与第 10 节「维护 SOP」；本文讲机制原理。

---

## 0. 一句话结论

应用里的操作只有走两条路径之一才会进系统日志：

1. 自己 console.log() 打出来的 —— 被 webOS 当成进程 stdout 抓下来；
2. 触发了 webOS 的系统级操作（建活动、注册订阅、服务启停、安装卸载）——电视系统自己记。

没被打出来、也没触发系统操作的内部逻辑，日志里完全看不到。

---

## 1. 日志从哪来：webOS 日志流水线

应用 console.log()  -> 进程 stdout  ->  (branch)
系统操作(activity/luna/安装)  ->  webOS 各守护进程  ->  (branch)
两个 branch 汇合 -> webOS logsvc / syslog  ->  /var/log/legacy-log

- wol_service.js 跑在 uid 1964（webos-service）下，由 [run-js-service] 拉起。
- 它的 console.log() 输出会被 webOS 日志系统捕获，打上 source 标签（我们的是 .wakepc.service），再追加进 /var/log/legacy-log。
- legacy-log 是一份全系统 syslog：kernel、sshd、aiservice、livemenu 等约 10 个来源都写这里，我们的服务只是其中之一。

日志行格式（已实机确认）：

2026-11-22T02:18:15.801313Z [3086.742147340] user.info .wakepc.service [] legacy-log  wake feature enabled
标注: wall时间戳    开机秒数(epoch)   级别    source        目标文件     消息内容

---

## 2. 路径 A：我们自己打出来的日志（靠 stdout 捕获）

wol_service.js 里任何 console.log(...) / console.error(...)，都会进日志。这是我们唯一能主动控制的记录方式。

**2026-12 起统一走分级日志函数 `LOG(level, msg, extra)`**（level = info / warn / error）：

- 所有级别都进内存日志环（见第 5 节）并经 console 输出，行首统一带 `[wakepc][级别]` 前缀，方便 grep；
- **warn / error 额外直写探针文件（路径 B）**——即使 stdout 捕获断了，失败也留痕；
- 冷启动关键路径仍用 `P()`（`[probe]` / `[coldstart]` 标记，兼容既有文档与脚本）。

| 代码里的调用 | 日志里出现的文字 |
| --- | --- |
| LOG('info', 'wake feature enabled') | [wakepc][info] wake feature enabled |
| LOG('info', 'magic packet sent OK', {...}) | [wakepc][info] magic packet sent OK {"host":...,"port":9} |
| LOG('info', 'wol burst done', {...}) | [wakepc][info] wol burst done {"burst":3,"ok":true,...} |
| LOG('info', 'power trigger: ' + reason, {...}) | [wakepc][info] power trigger: powerOn {"detail":{...}} |
| LOG('error', 'resident activity failed', {...}) | [wakepc][error] resident activity failed {"error":...}（同时进探针文件） |
| LOG('warn', 'luna timeout', {...}) | [wakepc][warn] luna timeout {"uri":...,"method":...}（同时进探针文件） |

关键: 只有被日志函数说出口的操作才留痕. 变量怎么变、逻辑跑没跑到 - 不打字就不可见.

### 2.1 已覆盖的关键路径（查漏补缺清单）

- Luna 调用超时 / 异常 / 错误返回（lunaCall，此前完全静默）；
- 配置读取失败（loadConfig db find 失败，此前与"无配置"不可区分）；
- 配置保存失败与 ensureKind 重试结果（此前重试失败也误记 "saveConfig ok"，已修复）；
- 魔术包发送：burst 调度开始、每一轮 burst 的成败与错误、socket 错误、非法 MAC；
- 扫描开始 / 超时 / 失败 / 结果数量；
- 电源订阅注册失败、订阅被取消、重订阅调度；
- wake / setConfig 被拒绝的原因（功能关闭、缺 MAC）；
- 进程级崩溃取证（见第 5 节）。

---

## 3. 路径 B：webOS 系统自动记的（我们触发了系统级操作）

有些操作不用我们自己打日志，电视系统自己会写进 legacy-log。从实机日志可直接看到这几类：

| 我们做的操作 | 对应代码 | 系统记成什么 |
| --- | --- | --- |
| 服务被启动 | （运行时） | [run-js-service] FULL_SERVICE_NAME com.woltv.wakepc.service |
| 建活动（常驻/接口） | service.activityManager.create(...) | creating activity -> Creating internal activity for X -> resident activity created: {...} |
| 注册 tvpower 订阅 | service.subscribe(TVPOWER_URI + '/' + method, ...) | registered for registerPreparePowerOn / registerPrepareResume |
| 订阅收到电源事件 | （tvpowerd 通知） | power event registerPreparePowerOn: {...,"state":"Active Standby"...} |
| 应用安装 / 卸载 | （ares 部署） | ApplicationInstallerUtility Install ... target: com.woltv.wakepc_0.0.9_all.ipk + opkg install ... |

这些是 webOS 的 ActivityManager / logsvc / 安装器记的，跟我们的 console.log 无关。

---

## 4. 什么不会被记录（调试时最容易踩的空档）

| 不会进日志的情况 | 说明 |
| --- | --- |
| 没 console.log 的内部逻辑 | 纯代码执行、变量变化，日志里不可见 |
| **Web App 的 console.log** | 实机核实（43.22.38）：WebAppMgr 不抓 App console 进 legacy-log；本项目已改用 appLog 转发到服务端（见 5.4） |
| 进程早期就崩 | 若 stdout 在 logsvc 接住前就挂，一条都没有（当前这次 10:18 实例就是零条）；现已有 uncaughtException/exit 钩子兜底（见 5.3） |
| /data、/mnt 私有文件 | jail 隔离，syslog 读不到；我们自己的事件日志写 /data/log/wol_events.log，prisoner 也读不了 |
| 内核级细节 | dmesg 对 jail 用户权限拒绝（无 CAP_SYSLOG） |
| persist / 启动的系统动作 | initctl.log、bootd.log 完全不记我们服务（已实机核实） |

第 5 条正是冷启动排查的痛点: 最能说明"开机时 persist 有没有触发"的证据，被挡在可读日志范围之外.

---

## 5. 内置排查增强（2026-12 日志系统完善）

### 5.1 内存日志环 + Luna getLogs（不用 SSH 也能看日志）

服务端维护最近 300 条日志的内存环（P() 与 LOG() 都会入环），并注册了 Luna 方法：

```sh
/usr/bin/luna-send-pub -n 1 -f luna://com.woltv.wakepc.service/getLogs '{}'
```

返回 `{ returnValue, count, logs: [{at, t, level, msg, extra}], probePath, uptimeSec }`，
默认最近 50 条，可传 `{"limit": N}`（上限 300）。服务活着就能取，不依赖 legacy-log 是否轮转。

### 5.2 发送历史 sendHistory

getStatus 除 lastSend 外新增 `sendHistory`（最近 10 次发送的 at/ok/error/reason），
用于判断"偶发失败"还是"持续失败"，无需翻日志。

### 5.3 进程崩溃取证

此前进程若抛未捕获异常会静默死掉、一条日志都没有。现在：

- `process.on('uncaughtException')`：消息 + 堆栈前 6 行写入探针文件、日志环与 syslog，然后继续运行（保活优先）；
- `process.on('unhandledRejection')`：记录被吞掉的 Promise 拒绝；
- `process.on('exit')`：退出码直写探针文件——即使被系统杀掉，也能在探针里看到"死于何时、何码"。

### 5.4 App 侧日志（js/app.js）

**实机核实（固件 43.22.38）：WebAppMgr 不会把 Web App 的 console.log 抓进 legacy-log**
（legacy-log 里 WebAppMgr 只有 DRM 噪音）。因此 App 端日志通过 Luna 方法 `appLog`
**转发给服务端**，由服务日志器重新打出（进 syslog + 内存环 + 探针文件），
legacy-log 中表现为 source `.wakepc.service`、内容含 `wakepc-app` 关键字。
转发是 fire-and-forget、失败静默（服务挂了不会递归刷日志）。
App 本地仍保留 console 输出与 `window.__wakepcLogs`（最近 150 条）供 DevTools 查看。覆盖：

- 脚本加载、版本号、webOSLaunch / webOSRelaunch 开机触发（bootTrigger）；
- 所有 Luna 调用的失败 / 超时 / 异常（getStatus 轮询只记失败，避免刷屏）；
- 扫描 / 保存 / 唤醒 / 选设备 / 功能开关等用户操作及结果；
- 后台服务横幅重试与最终失败、恢复；
- `window.onerror` 与未处理 Promise 拒绝。

grep 关键字：`wakepc-app`。

---

## 6. 怎么用这份文档做调试

### 6.1 想让某个操作被记录 -> 在它那里加一行 LOG('info', ...)
这是 jail 权限下唯一可靠的主动取证手段。失败路径用 LOG('warn'/'error', ...)，会自动双写探针文件。
冷启动极早期（require 之前/之中）用 P()。

### 6.2 想确认"系统级操作有没有发生" -> 读 legacy-log 的 B 类记录
- 服务起没起：找 [run-js-service] ... com.woltv.wakepc.service。
- resident/persist 活动建没建：找 resident activity created / creating activity。
- tvpower 订阅成没成：找 registered for registerPreparePowerOn。

### 6.3 读日志的姿势（在开发机上，prisoner 身份）
通过 ares-novacom 在电视上 grep（别用嵌套引号/)，会被 novacom shell 吃掉）：
ares-novacom --run "grep 'wakepc' /var/log/legacy-log" -d lg
或直接跑一键脚本 scripts/get-tv-logs.ps1（含 getLogs 与 App 侧日志，共 7 步）。

### 6.4 冷启动排查的现有限制（务必记住）
- legacy-log 能记录服务起来之后的事；但开机那段窗口、且服务没起来时，它记不到。
- initctl.log / bootd.log 不记我们服务 -> 不能靠它们确认 persist 触发。
- 要抓"服务没起来时"的开机窗口，得靠一个独立于本服务的探针（见项目冷启动综合文档）。

---

## 7. 附录：日志文件位置与可读性

| 路径 | 内容 | prisoner 可读？ | 记我们服务？ |
| --- | --- | --- | --- |
| /var/log/legacy-log | 全系统 syslog（主） | ✅ | ✅（source .wakepc.service） |
| /var/log/messages* | syslog 轮转 | ✅ | 偶尔 |
| /var/log/initctl.log | 服务/应用启动记录 | ✅ | ❌ 不记我们 |
| /var/log/bootd.log | boot daemon | ✅ | ❌ 不记我们 |
| /data/log/wol_events.log | 我们自己的事件日志 | ❌ jail 隔离 | — |
| /var/log/wol_coldstart_probe.log | 探针首选路径（**固件 43.22.38 起 /tmp/var/log 只读 dr-xr-xr-x，此路径写入失败**） | ✅ | — |
| /media/developer/apps/usr/palm/services/com.woltv.wakepc.service/wol_coldstart_probe.log | **探针降级路径（当前实际生效）**：冷启动探针 + warn/error + 崩溃/退出记录 | ✅ | ✅ |

探针路径自动降级：probeAppend() 依次尝试首选路径与服务目录，首个可写者生效并缓存；
实际路径可通过 `getLogs` 返回的 `probePath` 字段确认。降级发生时会记一条
`probe fallback path in use` 警告。注意：服务目录内的探针文件在**重装/升级应用时会被清掉**，
跨版本排查请先取回旧文件。

探针文件大小保护：probeAppend() 在每次追加前检查文件大小，超过 256KB 自动清空重写，
因此探针文件永远不会无限增长（滚动覆盖）。2026-12 起 warn/error 与崩溃信息也写入该文件，
排查失败原因时优先看它（不依赖 stdout 捕获是否存活）。

权限前提: 开发机通过 ares-novacom（设备注册: 6 位 Passphrase -> 加密 SSH 密钥）登录电视，身份是 jail 用户 prisoner，无 root、无 luna-send（只有 luna-send-pub）、无 dmesg. 本文所有结论都在此权限下实机核实。

---

*依据设备：lg (LG webOSTV aarch64) · 记录机制经 ares-novacom --run 实机验证 · 最后更新：2026-12（日志系统完善：分级 LOG、getLogs、sendHistory、崩溃取证、App 侧日志）*