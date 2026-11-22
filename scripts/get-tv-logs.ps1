# get-tv-logs.ps1 —— 一键拉取 com.woltv.wakepc 的电视日志并做初判
# 用 ares-novacam（deploy 同款），别碰 .ssh\lg_webos 密钥口令。
$device = 'lg'
function Run($cmd) {
    $out = (& ares-novacom --device $device --run $cmd 2>$null | Out-String)
    $lines = ($out -split "`r?`n" | Where-Object { $_.Trim() -ne '' -and $_ -notmatch 'Set target device' })
    return ($lines | Select-Object -Last 1)
}

Write-Host "=== [1/5] 连接验证 ==="
$a = & ares-device -i --device $device 2>&1 | Out-String
if ($a -match 'modelName') { Write-Host ("OK: " + (($a -split "`n") | Where-Object { $_ -match 'modelName' } | Select-Object -First 1).Trim()) }
else { Write-Host ("FAIL: " + $a.Trim()); exit 1 }

Write-Host "`n=== [2/5] 冷启动探针文件 ==="
$p = Run "cat /var/log/wol_coldstart_probe.log"
if (-not $p) { Write-Host "不存在 -> A类：服务从未启动过" } else { Write-Host $p }

Write-Host "`n=== [3/5] run-js-service 拉起次数 ==="
$n = Run "grep -c 'run-js-service] FULL_SERVICE_NAME com.woltv.wakepc.service' /var/log/legacy-log"
if ($n -and $n.Trim() -match '^\d+$') { Write-Host ("拉起次数: " + $n.Trim()) } else { Write-Host ("无法解析") }

Write-Host "`n=== [4/5] 服务当前状态 ==="
$s = Run "/usr/bin/luna-send-pub -n 1 -f luna://com.woltv.wakepc.service/getStatus '{}'"
if ($s -match 'uptimeSec') {
    if ($s -match '"uptimeSec":\s*(\d+)')   { Write-Host ("uptimeSec: " + $Matches[1]) }
    if ($s -match '"ok":\s*(true|false)')    { Write-Host ("resident.ok: " + $Matches[1]) }
    if ($s -match '"eventCount":\s*(\d+)')   { Write-Host ("power.eventCount: " + $Matches[1]) }
} else { Write-Host ("getStatus 无有效返回（服务当前未响应）") }

Write-Host "`n=== [5/5] 最近日志 ==="
$t = Run "tail -n 20 /var/log/legacy-log"
if ($t) { Write-Host $t } else { Write-Host "(空)" }

Write-Host "`n--- 初判 ---"
if (-not $p) { Write-Host "A类：开机入口没触发（服务从没被拉起）。见 docs/日志排查与获取指南.md 第6节。" }
elseif ($n -and $n.Trim() -match '^\d+$' -and [int]$n.Trim() -le 1) { Write-Host "A类：重启未自启，仅 deploy 时手动起过。见文档第6节。" }
else { Write-Host "服务已被多次拉起；结合 uptime/resident 进一步看 B类保活。" }
