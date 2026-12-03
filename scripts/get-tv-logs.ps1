# get-tv-logs.ps1 —— 一键拉取 com.woltv.wakepc 的电视日志并做初判
# 用 ares-novacam（deploy 同款），别碰 .ssh\lg_webos 密钥口令。
$device = 'lg'
function Run($cmd) {
    # 返回全部行：luna-send-pub 的 JSON 是多行美化输出，只取末行会解析失败。
    # 电视 sshd 对密集连接偶发节流，失败时短暂退避重试。
    $txt = ''
    for ($try = 1; $try -le 3; $try++) {
        $out = (& ares-novacom --device $device --run $cmd 2>$null | Out-String)
        $lines = ($out -split "`r?`n" | Where-Object { $_.Trim() -ne '' -and $_ -notmatch 'Set target device' })
        $txt = ($lines -join "`n")
        if ($txt -and $txt -notmatch 'ERR!') { return $txt }
        Start-Sleep -Milliseconds 800
    }
    return $txt
}

Write-Host "=== [1/7] 连接验证 ==="
$a = & ares-device -i --device $device 2>&1 | Out-String
if ($a -match 'modelName') { Write-Host ("OK: " + (($a -split "`n") | Where-Object { $_ -match 'modelName' } | Select-Object -First 1).Trim()) }
else { Write-Host ("FAIL: " + $a.Trim()); exit 1 }

Write-Host "`n=== [2/7] 冷启动探针文件 ==="
# 固件 43.22.38 起 /var/log 只读，探针自动降级到服务目录（两处都查）
$p = Run "cat /var/log/wol_coldstart_probe.log"
if (-not $p) { $p = Run "cat /media/developer/apps/usr/palm/services/com.woltv.wakepc.service/wol_coldstart_probe.log" }
if (-not $p) { Write-Host "两处均不存在 -> A类：服务从未启动过" } else { Write-Host (($p -split "`n" | Select-Object -Last 20) -join "`n") }

Write-Host "`n=== [3/7] run-js-service 拉起次数 ==="
# 实机格式 FULL_SERVICE_NAME 后是双空格，用 .* 宽松匹配避免失配
$n = Run "grep -c 'run-js-service.*com.woltv.wakepc.service' /var/log/legacy-log"
if ($n -and $n.Trim() -match '^\d+$') { Write-Host ("拉起次数: " + $n.Trim()) } else { Write-Host ("无法解析") }

Write-Host "`n=== [4/7] 服务当前状态 ==="
$s = Run "/usr/bin/luna-send-pub -n 1 -f luna://com.woltv.wakepc.service/getStatus '{}'"
if ($s -match 'uptimeSec') {
    try {
        # 用 JSON 解析取字段：正则会先匹配到 lastSend.ok 而非 resident.ok
        $sj = $s | ConvertFrom-Json
        Write-Host ("uptimeSec: " + $sj.uptimeSec)
        Write-Host ("resident.ok: " + $sj.resident.ok)
        Write-Host ("power.eventCount: " + $sj.power.eventCount)
        if ($sj.lastSend -and $sj.lastSend.at) { Write-Host ("lastSend: ok=" + $sj.lastSend.ok + " reason=" + $sj.lastSend.reason) }
    } catch { Write-Host ("getStatus 解析失败: " + $_.Exception.Message) }
} else { Write-Host ("getStatus 无有效返回（服务当前未响应）") }

Write-Host "`n=== [5/7] 服务内存日志环（getLogs，最近 15 条） ==="
$g = Run "/usr/bin/luna-send-pub -n 1 -f luna://com.woltv.wakepc.service/getLogs '{}'"
if ($g -match '"returnValue":\s*true') {
    try {
        $j = $g | ConvertFrom-Json
        Write-Host ("内存日志条数: " + $j.count)
        $j.logs | Select-Object -Last 15 | ForEach-Object {
            $x = ''
            if ($_.extra) { $x = ' ' + ($_.extra | ConvertTo-Json -Compress -Depth 4) }
            # PS7.7 的 ConvertFrom-Json 会把 ISO 时间串转成 DateTime，
            # DateTime + 字符串会抛 TimeSpan 转换异常，必须用 -f 格式化
            Write-Host ('{0} [{1}] {2}{3}' -f $_.t, $_.level, $_.msg, $x)
        }
    } catch { Write-Host $g }
} else { Write-Host "getLogs 无有效返回（旧版服务无此接口，或服务未响应）" }

Write-Host "`n=== [6/7] App 侧日志（wakepc-app，最近 15 条） ==="
$ap = Run "grep -i wakepc-app /var/log/legacy-log | tail -n 15"
if ($ap) { Write-Host $ap } else { Write-Host "(无 App 侧日志：App 可能从未打开过)" }

Write-Host "`n=== [7/7] 最近系统日志 ==="
$t = Run "tail -n 20 /var/log/legacy-log"
if ($t) { Write-Host $t } else { Write-Host "(空)" }

Write-Host "`n--- 初判 ---"
if (-not $p) { Write-Host "A类：开机入口没触发（服务从没被拉起）。见 docs/日志排查与获取指南.md 第6节。" }
elseif ($n -and $n.Trim() -match '^\d+$' -and [int]$n.Trim() -le 1) { Write-Host "A类：重启未自启，仅 deploy 时手动起过。见文档第6节。" }
else { Write-Host "服务已被多次拉起；结合 uptime/resident 进一步看 B类保活。" }
