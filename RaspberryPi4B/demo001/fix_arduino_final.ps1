# 修复 Arduino IDE 平台包目录：C 盘 Arduino15 异常 → 指向 D:\AppDataMoved\Arduino15
# 用法：在 Arduino IDE 完全关闭后运行

$base = 'C:\Users\Administrator\AppData\Local\Arduino15'
$src  = 'D:\AppDataMoved\Arduino15'
$bak  = 'C:\Users\Administrator\AppData\Local\Arduino15_bak_fix'

# 1) 确认 D 盘源完整
if (-not (Test-Path "$src\packages\Heltec-esp32\hardware\esp32\3.3.8\boards.txt")) {
    Write-Host "ERROR: D 盘源不完整，中止"
    exit 1
}
Write-Host "SOURCE OK: $src"

# 2) 确认 IDE 已关闭
$procs = Get-Process | Where-Object { $_.ProcessName -match 'arduino' }
if ($procs) {
    Write-Host "ERROR: Arduino 进程仍在运行，请先关闭："
    $procs | Select-Object ProcessName, Id | Format-Table
    exit 1
}
Write-Host "Arduino IDE closed."

# 3) 备份 C 盘异常目录（改名，不删）
if (Test-Path $bak) {
    Write-Host "备份目录已存在，先删除旧备份: $bak"
    Remove-Item -LiteralPath $bak -Recurse -Force
}
Rename-Item -LiteralPath $base -NewName 'Arduino15_bak_fix' -Force
Write-Host "RENAMED: $base -> $bak"

# 4) 建 junction：C 盘 Arduino15 -> D 盘 Arduino15
$out = cmd /c "mklink /J `"$base`" `"$src`"" 2>&1
Write-Host $out

# 5) 验证
if (Test-Path "$base\packages\Heltec-esp32\hardware\esp32\3.3.8\boards.txt") {
    Write-Host "SUCCESS: junction 建立，Heltec ESP32 3.3.8 可见"
} else {
    Write-Host "FAIL: 验证未通过"
}
