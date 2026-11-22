# verify/check-shared-cache-invalidation.ps1
#
# 静态断言包装器（只读，不修改 src）：
#   (a) src/core/session.ts 中同时存在 surfaceEntries 与 deriveMessages 定义
#   (b) 存在共享缓存标识符被二者或其所调函数引用
#
# 实际断言逻辑在 verify/check-shared-cache-invalidation.mjs（Node，纯只读 readFileSync + 正则）。
# 本文件只做主文件存在性 + 调用 + 退出码透传，方便只用 pwsh 的环境。
#
# 用法： pwsh -File verify/check-shared-cache-invalidation.ps1
# 退出码：0 通过；1 断言失败；2 运行环境问题（node 缺失 / 脚本缺失）

$ErrorActionPreference = 'Stop'

$root    = Split-Path -Parent $PSScriptRoot
$session = Join-Path $root 'src/core/session.ts'
$checker = Join-Path $PSScriptRoot 'check-shared-cache-invalidation.mjs'

Write-Host "[verify] shared-cache-invalidation (pwsh wrapper)"

if (-not (Test-Path -LiteralPath $session)) {
    Write-Host "[FAIL] 缺失文件：src/core/session.ts"
    exit 1
}
if (-not (Test-Path -LiteralPath $checker)) {
    Write-Host "[FAIL] 缺失检查脚本：$checker"
    exit 2
}

$node = Get-Command node -ErrorAction SilentlyContinue
if ($null -eq $node) {
    Write-Host "[ERROR] 未找到 node（package.json engines 要求 >=24）。无法执行断言逻辑。"
    exit 2
}

& node $checker
$code = $LASTEXITCODE
if ($code -ne 0) {
    Write-Host "[FAIL] 退出码 $code —— 见上方缺失项列表。"
    exit 1
}
exit 0
