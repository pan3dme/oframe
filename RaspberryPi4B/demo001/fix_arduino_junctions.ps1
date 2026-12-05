$base = 'C:\Users\Administrator\AppData\Local\Arduino15'
$oldPrefix = 'C:\AppDataMoved\Arduino15'
$newPrefix = 'D:\AppDataMoved\Arduino15'

Write-Host "=== BEFORE ==="
cmd /c "dir /AL `"$base`"" 2>&1

# 逐个处理：用 .NET 读取 reparse point 目标，删除旧 junction，重建到 D 盘
$items = Get-ChildItem -LiteralPath $base -Force
foreach ($it in $items) {
    $target = $null
    try {
        $target = $it.Target
    } catch {}
    if (-not $target) { continue }
    if ($target -is [array]) { $target = $target[0] }
    if (-not $target.StartsWith($oldPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        Write-Host "SKIP (not old prefix): $($it.Name) -> $target"
        continue
    }
    $newTarget = $newPrefix + $target.Substring($oldPrefix.Length)
    if (-not (Test-Path -LiteralPath $newTarget)) {
        Write-Host "WARN target missing: $newTarget (skip $($it.Name))"
        continue
    }
    Write-Host "FIX: $($it.Name) : $target -> $newTarget"
    # 删除 junction 本身（不会删目标内容）
    cmd /c "rmdir `"$($it.FullName)`"" 2>&1 | Out-Null
    # 重建 junction
    cmd /c "mklink /J `"$($it.FullName)`" `"$newTarget`"" 2>&1
}

Write-Host "=== AFTER ==="
cmd /c "dir /AL `"$base`"" 2>&1
