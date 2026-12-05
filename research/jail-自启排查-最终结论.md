# jail 内开机自启排查 — 最终结论（2026-11-23）

设备：LG OLED55G6PCA，webOS ≈3.9/3.10，固件 43.21.98。身份：prisoner（uid=5472），jail。
连接：`ares-novacom --device lg --run "<sh>"`；jail 只有 `luna-send-pub`（fire-and-forget，只发不收/不稳定收），无 `luna-send`（需 root）、无 `logread`、读不到活动存储。

> 背景：服务 `com.woltv.wakepc.service` 冷开机时"从未被拉起"（run-js-service=0、探针文件不存在）——A 类入口未触发。本次彻底排查 jail 内所有可用的开机自启机制。

---

## 一句话结论

**在本固件 + jail 权限下，没有可靠路径让服务在"真冷开机（关机→开机/拔电源后开机）"时自动启动。**
- 待机/快速启动+ → 按遥控器开机：**已可用**（route D / 架构路径 B 已部署，tvpower 订阅生效）。
- 真冷开机：唯一完全可靠的是 route A（root `setSystemConfig`），需电视 root——jail 做不了。

---

## 两条 jail 通道的实测边界

### 1) applicationmanager / launch（public）
```
luna-send-pub -n 1 luna://com.webos.applicationManager/launch '{"id":"com.woltv.wakepc"}' < /dev/null
→ {"returnValue": true}            ← jail 能调，但只拉起 App UI，不是服务自启
```
- `registerApp` / `getAppLoadStatus` 也是 public（只注册/只读，不自动开机）。
- **关键点：系统侧没有任何"开机时帮我们调 launch"的调用者**。它是"我们主动调"，不是"系统触发"。

### 2) LaunchPoint（addLaunchPoint）—— jail 根本建不出
```
luna-send-pub -n 1 luna://com.webos.applicationManager/addLaunchPoint '{"name":"__probe_lp","app_id":"com.woltv.wakepc"}' < /dev/null
→ {"errorCode":-1,...,"errorText":"Denied method call \"addLaunchPoint\" for category \"/\""}   ← sam 组，拒
```
- `launch()` 可用（public），但自定义 LaunchPoint 建不了 → 引用它的 `launch()` 必然 `-308`。
- **结论：LaunchPoint 作为 jail 开机触发源不可行。**

### 3) ActivityManager create persist（public ACL 过；**创建能成功，但 callback 不派发**）
```
luna-send-pub -n 1 luna://com.webos.service.activitymanager/create '{"name":"__probe_persistA","type":{"persist":true},"callback":{"uri":"luna://com.woltv.wakepc.service/wake"}}' < /dev/null
→ {"errorCode":22,...}   ← 不是 -1 Denied，ACL 过了
```
> **更正（2026-12-05）**：旧结论「luna-send-pub 在本机送不进请求体」**错误**。payload 完全送得进——
> 当时 errorCode 22 的真因是**缺少 `activity` 包裹层 / `description` / `start`**（正确写法见交接文档 §13）。
> 用正确 payload 创建**一律成功**并回 activityId。真正的问题是：**43.22.38 上 dev/jail 创建的活动 callback 从不派发**
> （创建后只发 `event:"start"`，callback 永不执行、从无 `complete`；连白名单 `applicationManager/launch` 也不派发）。
> 详见 `docs/冷启动-综合交接文档.md` §13.2。
- 即便创建成功：jail **不能验证**（`/list` 在 activities.manage 组，public 没有）、**不能删除**（非 creator 被拒）、看不到开机触发日志 → 创建了也是孤儿、不可控。
- `luna-send-pub -i -f ...create`（subscribe:true）能收到 `start` 事件，但**等不到 callback 执行/complete**。

### 4) tvpower registerPreparePowerOn（public，但服务得先活着）
```
luna-send-pub -n 1 luna://com.webos.service.tvpower/power/registerPreparePowerOn '{"clientName":"com.woltv.wakepc"}' < /dev/null
→ subscribed:true（可达，需 clientName）
```
- 订阅回调需要服务先存活 → **真冷关机后服务已死，开机前收不到**；仅 standby/快速启动+ → 开机（服务还活着时）有效。
- 该订阅为内存态、重启即消失，安全可逆。**这正是架构里"路径 B / route D"的原理，且已部署生效。**

### 5) 开机相关服务对 jail 全是私有的
- bootManager → `system`（私有）；systemservice → settings/time/alarm（命名组）；homelaunchpoints → hlp.internal；eventmonitor → private。
- grep compat.api.json：`onSystem`/`onBoot`/`systemReady` → **0 public 匹配**；本固件无 appstatus、无 `onSystemReady` 方法。
- `/etc/luna-service2/` 不存在 → jail 无可写 services.d，route E（注册 autoStart .service）需 root。

---

## 为什么 persist 死循环解不掉（根因复述）

persist「看门狗」由服务启动后 `ensurePersistActivity()` 才创建（交接 §9.5.3）。开机时没人先 bootstrap 它：
- jail 不能像 route A 那样用 root 注册 launchService；
- jail/服务**能**创建 persist（payload 送得进、创建成功），但 **43.22.38 上 dev 创建的活动 callback 从不派发**（§13.2 坐实）→ 建了也不触发；
- residentApp（route B）真冷启动落 HDMI 时不拉起（已实机确认）。

> **2026-12-05 更新**：真冷启动（快照被丢弃）时服务不被任何机制拉起是坐实的根因。v0.0.14 押注的「boot 时 persist 重水合派发」
> 已被用户拔电冷启动实测**证伪**（服务无任何启动记录）→ **非 root 路线正式穷尽，必须 root**。
> v0.0.15 兜底：打开 App 即自动发包（Quick Access 数字键一键唤醒）。

---

## 可行方案与推荐（按场景）

| 场景 | 方案 | 可靠性 | 权限 |
| --- | --- | --- | --- |
| **待机/快速启动+ → 按遥控器开机** | route D：tvpower `registerPreparePowerOn`（已部署，架构路径 B） | ✅ 实测打通 | jail 可用 |
| **真冷开机（关机/拔电源→开机）** | route A：root `setSystemConfig` 注册 launchService/autoStart | ✅ 系统级可靠 | **需 root** |
| 打开 App 即唤醒（退路） | route B：residentApp + App JS 调 getStatus | ⚠️ 真冷启动靠不住 | jail 可用（已部署） |

### 若坚持要"纯冷开机自动唤醒"——唯一根治是 route A（需 root）
1. 用固件号 `43.21.98` 查 https://cani.rootmy.tv/ （DejaVuln 在你 3.9/3.10 很可能未补丁）。
2. 可利用 → U 盘 root（github.com/throwaway96/dejavuln-autoroot）：FAT32/NTFS 单分区、解压到根目录、媒体播放器开特制 .mp3 → Homebrew Channel + root。
3. root 后在电视上以 root 跑 `luna-send`：
   ```sh
   # 先备份现有条目
   /usr/bin/luna-send -n 1 luna://com.webos.service.systemservice/systemService '{"command":"getSystemConfig","category":"/system/service"}'
   # 注册（把已有条目一起写回，autoStart 开机自启）
   /usr/bin/luna-send -n 1 luna://com.webos.service.systemservice/systemService '{"command":"setSystemConfig","category":"/system/service","config":{"launchService":[{"serviceName":"com.woltv.wakepc.service","autoStart":true}]}}'
   ```
4. 再重启一次，`grep run-js-service /var/log/legacy-log` → 应出现 `FULL_SERVICE_NAME com.woltv.wakepc.service`。

### 若用户多为"待机→按遥控器开机"——route D 已够用，无需 root
- 当前部署的 tvpower 订阅（架构路径 B）就是这个机制，且已实测打通。
- 注意：服务需保持常驻（keepResident resident 活动），才能跨待机存活到收到开机事件。若发现待机恢复也偶尔收不到，检查 `resident.ok` / uptimeSec 是否跨待机不重置。

---

## 下一步动作清单
- [x] 明确用户主场景：**真冷开机（快照丢弃）服务不被拉起**已坐实（§13）；待机/快速启动+ 走 tvpower 路径 B 可靠。
- [x] v0.0.14 已部署：双 persist（直发 wake + 白名单 launch）+ 服务 uptime<180s 自愈 + App bootWake 自动关窗。
- [x] **用户拔电冷启动实测（2026-12-05）：失败**。uptime=381s 真冷启动、服务无任何启动记录、home 无自动拉起 → **boot 时 persist 派发同样被门控，非 root 路线正式穷尽**（交接 §13.5）。
- [x] v0.0.15 兜底已部署：任何方式打开 App 自动发包；配合 Quick Access 数字键一键唤醒（交接 §13.7）。
- [ ] 全自动唯一出路：cani.rootmy.tv 查 43.22.38 兼容性 → 可 root 则 route A setSystemConfig；不可 root 则考虑常开设备（路由器/NAS/树莓派）检测电视上线代发包（交接 §13.8）。
- [ ] 更正：旧「payload 送不进」论断作废；真正问题是 dev 活动 callback 不派发（§13.2）。

---
*交叉参考：docs/冷启动-综合交接文档.md §9.5–9.7、docs/探索经验/root-vs-nonroot-自启方案对比.md、research/webos-luna-boot-api-report.md。两篇实机排查均为只读/低风险操作，未改动任何系统配置（探测用临时名 __probe_*，payload 未落库无残留）。*
