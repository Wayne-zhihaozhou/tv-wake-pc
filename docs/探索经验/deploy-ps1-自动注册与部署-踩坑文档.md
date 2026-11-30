# deploy.ps1 自动注册与部署：探索过程与踩坑文档

> 目标：让 `deploy.ps1` 在**没有预先手动注册 `lg` 设备**的情况下，能从零自动完成「注册 → 连接 → 打包 → 安装」全流程。
> 起点报错：`ares 配置里没有名为 'lg' 的设备（现有: emulator, emulator, emulator, emulator）`。
> 本文按时间顺序记录每一个真实踩过的坑、根因排查方式与修复。所有结论均经实测 + 反编译 webos-tools 3.2.6 源码验证。

---

## 0. 一句话总结（先看这里）

最终能跑通，靠的是同时修好两类问题：

1. **脚本自身 bug**：`$Host` 只读变量冲突、`Read-Host`/`finally` 暂停不可靠、UTF-8 无 BOM 被 5.1 误解析、`null.Trim()`、`@($List)` 迭代报错。
2. **webos-tools 3.2.6 的内部机制**（不是 bug，是行为）：
   - `ares-novacom --getkey` 按 **tv profile 的默认设备**去连，默认是 emulator(127.0.0.1)，必须让 `lg` 成为 tv 默认或用 `--device lg`。
   - getkey 从电视 Key Server `http://<host>:9991/webos_rsa` **下载一个加密的 RSA 私钥**，存为 `<设备名>_webos`。
   - ares 登录必须用设备项里的 **`passphrase` 字段**解密该密钥，否则 `no passphrase given`。
   - 真电视 SSH 用户名是 **`prisoner`**（emulator 才用 `developer`）。
   - 设备条目必须带 **`profile="tv"`**，否则 getkey 按 name+profile 找不到。

---

## 1. 双击闪退（第一次）—— `$Host` 只读变量冲突

- **现象**：注册阶段直接崩，报 `Cannot overwrite variable Host because it is read-only or constant.`
- **根因**：我新增的 `Add-AresDeviceEntry` / `Register-AresTvDevice` 把参数命名为 `$Host`，而 `Host` 是 PowerShell 内置只读自动变量。
- **排查**：`Select-String deploy.ps1 -Pattern '\$Host'` 定位到两处参数名。
- **修复**：参数改名 `$HostName`（与既有 `Set-AresEndpoint` 一致）。

## 2. 双击还闪退 —— 结尾暂停靠 `PowerShell.Exiting` 事件不可靠

- **现象**：崩溃修好后，走失败路径仍秒关窗。
- **根因**：结尾「按回车键关闭窗口」依赖 `Register-EngineEvent PowerShell.Exiting` 里的 `Read-Host`。双击（`powershell.exe -File`）时该事件经常不触发或事件块内 `Read-Host` 不阻塞 → 窗口直接关。我在终端里跑能看到提示，是因为没走那条非交互路径，误导了我。
- **排查**：`Select-String '按回车|Read-Host'` 找到 26–31 行；确认这是唯一的暂停点。
- **修复**：把「结果汇总 + 提示 + `Read-Host`」整体移进始终会执行的 `finally` 块，删掉引擎事件暂停。`finally` 在成功/各 `exit 1` / 未捕获异常路径都会执行。

## 3. 双击仍闪退 —— UTF-8 无 BOM 被 Windows PowerShell 5.1 误解析（关键）

- **现象**：改完暂停仍闪退，且这次是**根本没跑起来**。
- **根因**：双击实际调用 `powershell.exe`（Windows PowerShell 5.1），文件是 UTF-8 无 BOM。5.1 的 `-File` 无 BOM 时按系统 ANSI 码表逐字节解读，多字节中文被拆散、误判字符串终止符 → 解析错误 `TerminateExpectedAtEndOfString`，脚本未运行即退出。pwsh（7）能正确读 UTF-8 无 BOM，掩盖了问题。
- **排查**：用 `powershell.exe -File` 后台启动、输出写文件，STDERR 出现 `deploy.ps1:528 字符:20 ... 字符串缺少终止符`，而 pwsh 语法校验通过 → 判定为编码/解释器差异。
- **修复**：给 `deploy.ps1` 加 UTF-8 BOM 头（EF BB BF）。5.1 靠 BOM 识别编码。**注意**：这与「文件统一 UTF-8 无 BOM」的常规约定冲突，但对会被双击的 `.ps1`，BOM 是必需项。

## 4. 自动注册崩 —— `Get-Passphrase` 对 `null` 调 `.Trim()`

- **现象**：`$Host` 修好后报 `You cannot call a method on a null-valued expression.`
- **根因**：非交互运行（无 stdin）时 `Read-Host` 返回 `$null`，紧接着 `$p.Trim()` 在 null 上调方法。
- **排查**：临时给顶层 `trap` 加 `$_.ScriptStackTrace`，栈指向 `Get-Passphrase line 318`。
- **修复**：`Read-Host` 后 `if (-not $p) { return $null }`。

## 5. getkey 连错设备（核心）—— `--getkey` 按 tv profile 默认设备连接

- **现象**：注册走到「正在自动注册」后 `[FAIL] 自动注册失败`，但密码 C30E73 其实是对的。
- **根因**：`ares-novacom --getkey`（不带 `--device`）会解析 tv profile 的**默认设备**。当时默认是 emulator(127.0.0.1:6622)，于是去连模拟器而非真电视 → `Failed to get ssh private key`。
- **排查（决定性）**：`ares-novacom --getkey --passphrase C30E73 -v`，verbose 输出：
  ```
  getDeviceBy() key: name, value: emulator
  Resolver#getSshPrvKey() targetDevice.host: 127.0.0.1
  ERR! Failed to get ssh private key
  ```
  确认连的是 127.0.0.1（emulator）。
- **验证机制**：把 `lg`(192.168.1.4) 设为 tv 默认后重跑 `-v` → `EXITCODE=0`、`targetDevice.host: 192.168.1.4`。确认根因。
- **修复**：先加 `lg` 条目（host=真电视），再用 `ares-novacom --getkey --device lg --passphrase <码>`，显式指定设备，避免默认值混乱。

## 6. `@($List)` 子表达式抛「Argument types do not match」

- **现象**：注册能走到取密钥，但崩在 `Add-AresDeviceEntry`，报 `Argument types do not match`。
- **根因**：对 `System.Collections.Generic.List[object]` 使用 `@($lst)` 子表达式迭代会抛此错；直接迭代 `$lst` 或 `@($json)` 都正常。
- **排查（决定性）**：隔离测试三种迭代写法：
  ```powershell
  foreach($d in @($lst))   # ERR: Argument types do not match
  foreach($d in $lst)      # OK, iter=4
  foreach($d in @($j))     # OK, iter=4
  ```
- **修复**：`foreach ($d in @($lst))` → `foreach ($d in $lst)`。

## 7. getkey 返回加密密钥 + 需要 `passphrase` 字段

- **现象**：取到密钥后 `[6/8] ares-device -i` 报 `Cannot parse privateKey: Encrypted OpenSSH private key detected, but no passphrase given`。
- **根因（查源码）**：`lib\base\novacom.js` 的 `getSshPrvKey()` 从 `http://<host>:9991/webos_rsa` **下载加密 RSA 私钥**，存为 `<keydir>/<设备名>_webos`。登录时 `passphrase: inDevice.passphrase` —— 密钥项必须带 `passphrase` 字段才能解密，否则 ssh2 解析失败。
- **验证**：给 `lg` 加 `passphrase:"C30E73"` 后，`no passphrase given` 消失（进入 auth 阶段）。openssl 实测该密钥**不是**用 C30E73 加密的 PEM（`openssl rsa -aes128 ... -passin pass:C30E73` exit 1），但 ssh2 走的是另一条解密路径，能到 auth 阶段。
- **修复**：设备条目增加 `passphrase` 字段，注册时把获取到的口令写回配置。

## 8. SSH 用户名必须是 `prisoner`，不是 `developer`

- **现象**：补了 `passphrase` 后从「no passphrase given」变成 `All configured authentication methods failed`。
- **根因**：`developer` 是 emulator 的用户名；真电视的 dev shell 用户是 `prisoner`。
- **验证（决定性）**：`ares-device -i --device lg`，`username="prisoner"` + `passphrase="C30E73"` → `EXITCODE=0`，读到真机信息：
  ```
  modelName : OLED55G6PCA.ACNQLJD
  sdkVersion : 11.2.0
  boardType : O26_DVB_CN
  ```
- **修复**：新增条目与更新路径都设 `username="prisoner"`。

## 9. 条目缺 `profile="tv"` → `No matched device`

- **现象**：加完 `lg` 后 `getkey --device lg` 报 `No matched device <name> : lg`。
- **根因**：getkey 按 **name + 当前 profile(tv)** 查找设备；条目没写 `profile="tv"`，tv profile 下匹配不到。隔离测试里成功是因为显式带了 `profile="tv"`。
- **修复**：新增/更新条目都设 `profile="tv"`。

---

## A. webos-tools 3.2.6 关键机制（反编译源码得出）

| 机制 | 来源 | 说明 |
| --- | --- | --- |
| getkey 取密钥地址 | `lib\base\novacom.js` `getSshPrvKey()` | `http://<host>:9991/webos_rsa`；文件名 `<设备名>_webos`；与条目 port 无关（端口写死 9991） |
| 登录口令来源 | `lib\base\novacom.js` | `passphrase: inDevice.passphrase` —— 用设备项字段解密取回的加密密钥 |
| 无口令报错 | `node_modules\ssh2\lib\protocol\keyParser.js` | `parseKey(key, passphrase)`，无 passphrase → `Encrypted ... no passphrase given` |
| 错误映射 | `lib\base\error-handler.js` | `Unable to parse private key` → `Wrong passphrase for ssh key. Please check passphrase again` |
| setup-device 支持口令 | `lib\base\setup-device.js` | DEVICE_INFO 含 `passphrase` 属性；提示「把 Dev Mode app 上显示的 passphrase 输入到 prompt」 |
| 默认设备解析 | `getSshPrvKey()` | 无 `--device` 时取 tv profile 默认设备；多个默认报 `SET_DEFAULT_MULTI_DEVICE`；无默认回退 `emulator` |

---

## B. 最终可用的设备条目（tv profile）

```json
{
  "name": "lg",
  "host": "192.168.1.4",
  "port": "9922",
  "default": true,
  "profile": "tv",
  "username": "prisoner",
  "passphrase": "<电视 Dev Mode 当前 6 位码>",
  "privateKey": { "openSsh": "lg_webos" }
}
```

脚本注册时会自动生成 `~\.ssh\lg_webos`（从电视下载/刷新），无需手工维护。

---

## C. 手动复现 / 验证命令

```powershell
# 1) 取密钥并看它连哪台（-v 暴露 targetDevice.host）
ares-novacom --getkey --device lg --passphrase <码> -v

# 2) 验证连接（能读到 modelName 即成功）
ares-device -i --device lg

# 3) 查看当前 tv profile 设备配置
Get-Content "$env:APPDATA\.webos\tv\novacom-devices.json"
```

---

## D. 密码如何保存（免重复输入）

`Get-Passphrase` 优先级：`-Passphrase` 参数 → 环境变量 `WEBOS_PASSPHRASE` → 项目目录 `passphrase.txt`（仅写 6 位码）→ 交互提示 → 已注册设备的 `passphrase` 字段。

⚠️ 电视 Dev Mode 的 6 位码会**定时轮换 / 过期**。失效时去电视重新打开 Dev Mode 应用拿新码，更新 `passphrase.txt` 即可。脚本清理阶段会还原设备配置（移除运行时新增的 `lg`），因此跨运行保存口令应靠 `passphrase.txt` / 环境变量 / 参数，而非依赖配置残留。

---

## E. 边界：deploy.ps1 能否「从 0」

**在本机 + 本仓库 + 电视已开 Dev Mode 前提下：能。** 一次运行自动完成 注册 → 取密钥 → 连接 → 打包 → 安装，中间无需插手（已实测全通）。

**字面「从零」（空文件夹 / 全新机器）：不能。** 它不制造以下前置依赖，只假设其存在：

1. **Node.js + ares CLI**：第 `[1/8]` 步只检查 `ares` 在不在，不安装。全新机器需先 `npm install -g @webos-tools/cli`。
2. **应用源码**：`appinfo.json`、`index.html`、`js/`、`css/`、图标、`services\com.woltv.wakepc.service\` 是打包输入，脚本只打包不生成。目前都在仓库里，「脚本 + 仓库」自足；但仅凭一个 `deploy.ps1` 放在空文件夹则无物可包。
3. **电视物理状态**：同一局域网、Dev Mode=ON、Key Server=ON、Developer Mode 应用前台且显示当前 6 位码。
4. **同网段本地网卡**：第 `[3/8]` 步检测，没有匹配的网卡会在该步失败。

即：deploy.ps1 是从「ares/设备注册」这一步开始的完整自动部署工具，不负责初始化 Node/ares、写应用、开 Dev Mode。若需更接近「真·从0」，可在第 `[1/8]` 步加『检测不到 ares 时自动 `npm install -g @webos-tools/cli`』的逻辑（需要机器有网络+npm）。

---

## F. 本次修复提交一览

| 提交 | 内容 |
| --- | --- |
| `4a6e894` | 结尾暂停改 `finally` 中直接 `Read-Host`，修复失败路径闪退 |
| `f7bcdfa` | 加 UTF-8 BOM，修复 Windows PowerShell 5.1 双击解析崩溃 |
| `894cd2d` | 自动注册修复：`$HostName`、`null.Trim`、`@($List)`、`profile`/`username=prisoner`/`passphrase`，端到端安装成功 |
