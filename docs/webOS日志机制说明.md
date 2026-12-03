# webOS 日志机制：我们应用里哪些操作会被电视记进日志

> 用途：说清楚 com.woltv.wakepc 这个服务（wol_service.js）的哪些动作会出现在电视的系统日志里、以什么形式、记在哪，以及怎么拿这份"可观测性"去做调试——尤其是冷启动唤醒排查。
> 依据：在真实设备 lg（LG webOSTV，aarch64）上用 ares-novacom --run 实机核实过的日志记录，非推测。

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

## 2. 路径 A：我们自己 console.log() 打出来的（靠 stdout 捕获）

wol_service.js 里任何 console.log(...) / console.error(...)，都会进日志。这是我们唯一能主动控制的记录方式。

| 代码里的调用 | 日志里出现的文字 |
| --- | --- |
| console.log('wake feature enabled') | wake feature enabled |
| console.log('magic packet sent OK') | magic packet sent OK |
| console.log('power trigger: ' + reason, ...) | power trigger: powerOn detail={...} |
| console.log('incoming ' + hook.method, ...) | incoming registerPreparePowerOn: {...} |
| console.log('resident activity failed: ' + ...) | resident activity failed: <err> |

关键: 只有被 console.log 说出口的操作才留痕. 变量怎么变、逻辑跑没跑到 - 不打字就不可见.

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
| 进程早期就崩 | 若 stdout 在 logsvc 接住前就挂，一条都没有（当前这次 10:18 实例就是零条） |
| /data、/mnt 私有文件 | jail 隔离，syslog 读不到；我们自己的事件日志写 /data/log/wol_events.log，prisoner 也读不了 |
| 内核级细节 | dmesg 对 jail 用户权限拒绝（无 CAP_SYSLOG） |
| persist / 启动的系统动作 | initctl.log、bootd.log 完全不记我们服务（已实机核实） |

第 5 条正是冷启动排查的痛点: 最能说明"开机时 persist 有没有触发"的证据，被挡在可读日志范围之外.

---

## 5. 怎么用这份文档做调试

### 5.1 想让某个操作被记录 -> 在它那里加一行 console.log
这是 jail 权限下唯一可靠的主动取证手段。例如在冷启动关键路径上加：
console.log('[coldstart] service pid=' + process.pid + ' parent chain start');

### 5.2 想确认"系统级操作有没有发生" -> 读 legacy-log 的 B 类记录
- 服务起没起：找 [run-js-service] ... com.woltv.wakepc.service。
- resident/persist 活动建没建：找 resident activity created / creating activity。
- tvpower 订阅成没成：找 registered for registerPreparePowerOn。

### 5.3 读日志的姿势（在开发机上，prisoner 身份）
通过 ares-novacom 在电视上 grep（别用嵌套引号/)，会被 novacom shell 吃掉）：
ares-novacom --run "grep 'wakepc' /var/log/legacy-log" -d lg

### 5.4 冷启动排查的现有限制（务必记住）
- legacy-log 能记录服务起来之后的事；但开机那段窗口、且服务没起来时，它记不到。
- initctl.log / bootd.log 不记我们服务 -> 不能靠它们确认 persist 触发。
- 要抓"服务没起来时"的开机窗口，得靠一个独立于本服务的探针（见项目冷启动综合文档）。

---

## 6. 附录：日志文件位置与可读性

| 路径 | 内容 | prisoner 可读？ | 记我们服务？ |
| --- | --- | --- | --- |
| /var/log/legacy-log | 全系统 syslog（主） | ✅ | ✅（source .wakepc.service） |
| /var/log/messages* | syslog 轮转 | ✅ | 偶尔 |
| /var/log/initctl.log | 服务/应用启动记录 | ✅ | ❌ 不记我们 |
| /var/log/bootd.log | boot daemon | ✅ | ❌ 不记我们 |
| /data/log/wol_events.log | 我们自己的事件日志 | ❌ jail 隔离 | — |
| /var/log/wol_coldstart_probe.log | 冷启动探针文件（P() 直写） | ✅ | ✅ |

探针文件大小保护：`wol_service.js` 的 P() 在每次追加前检查文件大小，超过 256KB 自动清空重写，
因此探针文件永远不会无限增长（正常速率约每分钟 1 行，256KB 约够记 2 天，滚动覆盖）。

权限前提: 开发机通过 deploy.ps1（6 位 Passphrase -> SSH 密钥）登录电视，身份是 jail 用户 prisoner，无 root、无 luna-send、无 dmesg. 本文所有结论都在此权限下实机核实。

---

*依据设备：lg (LG webOSTV aarch64) · 记录机制经 ares-novacom --run 实机验证 · 最后更新：2026-11*