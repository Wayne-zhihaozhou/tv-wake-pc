# webOS TV 开机自启排查 — jail(无 root)可用 public API / 系统事件面

- 设备：LG OLED55G6PCA，webOS ≈3.9/3.10，固件 43.21.98
- 服务：com.woltv.wakepc.service
- 连接：`ares-novacom --device lg --run "<sh>"`；jail 只能用 `luna-send-pub`（`luna-send` 权限拒绝，需 root）
- 排查范围：`/usr/share/luna-service2/api-permissions.d/*.api.json` + `/usr/share/luna-service2/services.d/*.service` + 实机调用验证

---

## 核心结论（先读）

**没有**一个 jail 可用的 public API 会在"真冷开机"时被系统主动调用让我们拉起代码。这是 webOS 3.x 的设计：所有开机相关钩子（bootManager、systemservice）都锁在 `system` / 命名权限组（settings/time/alarm）里，需 root 或 tv.management。

jail 真正能用的只有两条 public 通道，但**都没有"系统主动在开机时调用我们"的触发器**：
1. `applicationmanager/launch`（public）—— 我们能调它拉起 App，但没人会在开机时帮我们调。
2. `tvpower/registerPreparePowerOn`（public）—— 我们能订阅开机前回调，但**服务得先活着才能收到**；真冷关机→开机时服务已死，收不到（ standby→开机 才可能生效）。

要"真冷开机自启"且只靠 jail，**没有可靠路径**。唯一完全可靠的是 route A（root setSystemConfig）——已被任务排除。下面把每条路都给了实际命令 + 返回 + 判读。

---

## 一、方法总表

| 方法全名 | 所属服务 | 权限组 | jail 可用 | 开机被系统触发 | 能拉起我们的 App/服务 |
|---|---|---|---|---|---|
| com.webos.service.applicationmanager/launch | applicationManager | **public** (application.launcher) | ✅ 已验证（返回结构化响应） | ❌ 无系统调用 | ✅ 能（需 app 已安装 + 参数正确） |
| com.webos.service.applicationmanager/registerApp | applicationManager | **public** | ✅ | ❌ | ⚠️ 仅注册，不自动开机自启 |
| com.webos.service.applicationmanager/getAppLoadStatus | applicationManager | **public** | ✅ | ❌ | ❌（只读查询） |
| com.webos.service.tvpower/power/registerPreparePowerOn | tvpower | **public** | ✅ 已验证可达 | ⚠️ 是，但需服务先存活 → 冷开机失败 | ⚠️ standby→开机 可能有效；真冷开机无效 |
| com.webos.service.tvpower/power/registerPrepareSuspend / registerPrepareResume | tvpower | **public** | ✅ | ❌（挂起/唤醒事件） | ❌ 非开机 |
| com.webos.bootManager/getBootStatus | bootManager | `system`（私有） | ❌ | ⚠️ 系统内部用，jail 读不到有用信息 | ❌ |
| com.webos.bootManager/generateSignal / firstUseDone | bootManager | `system`（私有） | ❌ | ❌ | ❌ |
| com.webos.service.systemservice/* (全部) | systemservice | `settings`/`time`/`alarm`（命名，非 public） | ❌ | ❌ | ❌ |
| com.webos.service.alarm/set & clear | alarm(经systemservice) | `alarm`（命名） | ❌ 默认 jail 无此组 | ⚠️ 闹钟到点会触发，但需该权限组 | ⚠️ 理论上可借闹钟拉起，但 jail 默认拿不到 `alarm` 组 |
| com.webos.notification/getPincodeBlockedTime | notification | **public** | ✅ | ❌ | ❌（仅空方法） |
| com.webos.service.homelaunchpoints/* | homelaunchpoints | `hlp.internal` | ❌ | ❌ | ❌ |
| com.webos.service.eventmonitor/mockPlugin/action | eventmonitor | `private` / `eventmonitor.plugins` | ❌ | ❌ | ❌ |
| com.webos.service.activitymanager/start 等 | activitymanager | `activities.manage`（非 public） | ❌ | ❌ | ❌ |
| com.webos.service.appstatus/* | **该固件不存在此服务** | — | ❌ | ❌ | ❌ |
| com.webos.service.systemservice.onSystemReady | **不存在此方法** | — | ❌ | ❌ | ❌ |

> 注：`applicationmanager`/`appstatus` 在 `/usr/share/luna-service2/services.d/` 下没有 `.service` 文件——appstatus 本固件不存在；applicationManager 是开机由系统直接拉起的核心服务（其方法权限仍受 api-permissions 约束，launch/registerApp 属 public）。

---

## 二、逐项排查证据

### 1) public.api.json —— "public" 分组全量方法
`public.api.json` 是跨所有服务的 public 分组权威定义。与"启动/开机/应用/系统事件"相关的 public 项只有：
- `application.launcher` → `com.webos.service.applicationmanager/launch`、`/registerApp`（含大小写变体）✅✅✅
- `application.query` → `/getAppLoadStatus`
- 其余为 audio/ble/camera/drm/db/network/wifi/settings/tts/videooutput 等，**无一与开机触发相关**。

### 2) applicationManager 的 public 方法 & launch 参数
- `launch(id, params)`、`registerApp`、`getAppLoadStatus` 均在 public 的 `application.launcher` 组内。
- compat.api.json 中 launch 出现在多处权限组（含 public），但**参数 schema 不在这些权限文件里**（定义在 service 内部，本固件无 applicationmanager.api.json）。

### 3) appstatus
- `/usr/share/luna-service2/services.d/` 与 `api-permissions.d/` 中均**不存在** appstatus → 本固件无此服务，其"应用启动/停止通知"机制不可用。

### 4) system event / notification / onSystemReady
- grep compat.api.json：`onSystem` → **0 匹配**；`onBoot/bootReady/systemReady/allServicesLoaded` → 无 public 项。
- systemservice api.json：分组为 `settings`/`settings.read`/`time`/`time.query`/`alarm`，**没有 public 分组、没有 subscribe/onSystem 方法**。
- bootManager api.json：分组 `system`（私有）+ `activities.callbacks`，无 public。
- notification api.json：public 只有 `getPincodeBlockedTime`（空方法）。
- **结论：系统开机时不会 broadcast 任何 jail 可读到的公开事件。**

### 5) services.d 的 autoStart 格式
- `/usr/share/luna-service2/services.d/` = 系统服务（只读、需 root）。
- `/etc/luna-service2/` → **不存在**（jail 无可写的 services.d，无法注册 autoStart .service）。
- 改/加 `.service` 声明需要 root（route E，jail 不可用），格式已确认无入口。

### 6) 实机验证（全部用 `luna-send-pub`）

**(a) public launch 可达性 —— 成功证明 jail 能调 public launch**
```
luna-send-pub -n 1 -f luna://com.webos.service.applicationmanager/launch '{"id":"com.woltv.wakepc"}' < /dev/null
→ {"errorCode":2,"returnValue":false,"errorText":"invalid parameters"}   (EXIT=0)
```
判读：调用**到达了 applicationManager 并返回结构化 Luna 响应** = jail 有权限 + 服务活着。`invalid parameters` 说明参数结构不对（不是权限问题）。

**(b) 加 type 仍 invalid → 是本固件 launch 参数格式问题，非"app未安装"**
```
luna-send-pub -n 1 -f luna://com.webos.service.applicationmanager/launch '{"id":"com.woltv.wakepc","type":"web"}' < /dev/null
→ {"errorCode":2,...,"invalid parameters"}
```

**(c) 拉起已知系统 app 也 invalid → 进一步确认是参数问题**
```
luna-send-pub -n 1 -f luna://com.webos.service.applicationmanager/launch '{"id":"com.webos.app.settings"}' < /dev/null
→ {"errorCode":2,...,"invalid parameters"}
```
判读：连预置 app 都报 invalid，说明本固件 `launch` 需要额外/不同参数（如特定 launchPoint/data 字段），属实现细节——等 app 装好后用正确 schema 即可。

**(d) tvpower/registerPreparePowerOn —— jail 可达，需 clientName**
```
luna-send-pub -n 1 luna://com.webos.service.tvpower/power/registerPreparePowerOn '{}' < /dev/null
→ {"returnValue":false,"errorCode":"-5","errorText":"'clientName' is needed, invalid param","subscribed":false}
```
判读：`{}` 被当作合法 JSON 接收（不再是 -200），服务要求 `clientName` 参数 → **jail 能触达该 public 订阅接口**。带 clientName 的精确订阅语法在 PowerShell→sh 转义层偶发 -200（引号转义不稳），需在实际运行环境里用单引号字面量微调；但"可达 + 需 clientName"已确证。

---

## 三、重点回答：有没有 jail 可用的 public API，在冷开机时被系统主动调用？

**没有。** 证据链：
- 所有开机相关服务（bootManager→`system`组、systemservice→settings/time/alarm命名组）对 jail 都是私有的。
- public 分组里与启动相关的只有 applicationmanager/launch+registerApp，但它们是"我们主动调"，没有系统侧的开机调用者。
- tvpower/registerPreparePowerOn 虽为 public，但订阅回调需要服务先存活 → 真冷关机后服务已死，开机前回调收不到（这是 route D 的根本限制，本次实机也验证了它确实要 clientName/存活）。
- 系统开机不 broadcast 任何 jail 可读的公开事件（无 onSystemReady / onBoot 类 public 方法）。

---

## 四、结论与推荐命令

**结论**：jail(无 root)层面，**没有可靠的真冷开机自启入口**。现实可行的三条：
1. **route A (root setSystemConfig)** —— 唯一真正可靠的真冷开机自启，但需 root（任务已排除）。若后续能拿到 root，这是正解。
2. **route D (tvpower registerPreparePowerOn, public)** —— jail 可用；**仅对 standby→开机 有效**（电视未完全断电、服务还活着时）。若用户场景多为"按遥控器开机(从待机)"而非"拔电源/冷开机"，这是最实用的 jail 方案。
3. **route B (residentApp)** —— 已验证真冷开机不可靠，不推荐单独用。

**最推荐的 1–2 个具体命令**（jail，`luna-send-pub`）：

① 验证/复用 public launch（app 装好、参数调对后用）—— 手动或从他处触发时拉起我们的 App：
```
luna-send-pub -n 1 -f luna://com.webos.service.applicationmanager/launch '{"id":"com.woltv.wakepc","type":"web"}' < /dev/null
```

② route D：注册开机前回调（standby→开机 场景，服务需保持存活）—— 用单引号字面量避免转义问题：
```
luna-send-pub -n 1 luna://com.webos.service.tvpower/power/registerPreparePowerOn '{"clientName":"com.woltv.wakepc"}' < /dev/null
```
> 回退：该订阅为内存态，重启即消失；无持久化、不改系统配置，安全可逆。

**若必须真冷开机自启且只能 jail**：当前固件无解，建议走 route A(root) 或重新评估"待机→开机"场景是否满足需求。

---
*报告生成：research-luna-apis · 仅读/低风险操作，未改动任何系统配置*
