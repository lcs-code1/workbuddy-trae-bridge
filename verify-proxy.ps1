# verify-proxy.ps1 — 本地代理配置后验证脚本
# 用法：.\verify-proxy.ps1 [-ChatModel "glm-5.3-flash"]

param(
    [string]$ChatModel = "glm-5.3-flash",
    [string]$BaseUrl = "http://127.0.0.1:8787"
)

$fail = 0
function Step($name, $ok, $detail) {
    $tag = if ($ok) { "[PASS]" } else { $fail++; "[FAIL]" }
    Write-Host "$tag $name" -ForegroundColor ($(if ($ok) {"Green"} else {"Red"}))
    if ($detail) { Write-Host "      $detail" -ForegroundColor Gray }
}

# 1. 端口是否有进程监听（有 = 代理已启动，无论谁拉起的）
$conn = Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($conn) {
    $p = Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue
    Step "8787 端口监听" $true "进程: $($p.ProcessName) (PID $($p.Id))"
    $parent = (Get-CimInstance Win32_Process -Filter "ProcessId=$($p.Id)").ParentProcessId
    $pp = Get-Process -Id $parent -ErrorAction SilentlyContinue
    Write-Host "      父进程: $($pp.ProcessName) (PID $parent)  <- 若为 Trae 相关进程即符合预期" -ForegroundColor Gray
} else {
    Step "8787 端口监听" $false "无进程监听 —— 代理未被拉起，检查 MCP 入口是否已改为 proxy-server.js"
}

# 2. 健康检查
try {
    $h = Invoke-RestMethod "$BaseUrl/healthz" -TimeoutSec 5
    Step "/healthz" ($h.ok -eq $true) ($h | ConvertTo-Json -Compress)
} catch { Step "/healthz" $false $_.Exception.Message }

# 3. 模型列表（Trae 拉起后此接口即模型选择区的数据来源）
try {
    $m = Invoke-RestMethod "$BaseUrl/v1/models" -TimeoutSec 10
    $ids = $m.data.id -join ", "
    Step "/v1/models" ($m.data.Count -gt 0) "共 $($m.data.Count) 个: $ids"
} catch { Step "/v1/models" $false $_.Exception.Message }

# 4. 实际对话（非流式，验证完整链路：鉴权 -> 上游 -> 响应）
try {
    $body = @{
        model = $ChatModel
        messages = @(@{ role = "user"; content = "只回复两个字：成功" })
        stream = $false
    } | ConvertTo-Json -Depth 5
    $r = Invoke-RestMethod "$BaseUrl/v1/chat/completions" -Method Post -Body $body `
         -ContentType "application/json" -TimeoutSec 60
    $content = $r.choices[0].message.content
    Step "chat/completions ($ChatModel)" ($null -ne $content -and $content.Trim().Length -gt 0) "回复: $($content.Trim())"
} catch {
    $msg = $_.Exception.Message
    try { $msg = $_.ErrorDetails.Message } catch {}
    Step "chat/completions ($ChatModel)" $false $msg
}

Write-Host ""
if ($fail -eq 0) {
    Write-Host "全部通过。最后一步：在 Trae 模型选择区选中 WorkBuddy 模型发一条消息，确认主对话走此代理。" -ForegroundColor Green
} else {
    Write-Host "有 $fail 项失败。常见排查：" -ForegroundColor Yellow
    Write-Host "  1. MCP 入口是否已改为 proxy-server.js（lib 目录下）"
    Write-Host "  2. 是否有残留旧实例占用 8787（Get-NetTCPConnection -LocalPort 8787 查 PID 后杀掉）"
    Write-Host "  3. 自定义模型地址是否为 http://127.0.0.1:8787/v1"
    Write-Host "  4. 凭据解密失败时，确认本机 WorkBuddy 桌面端已登录"
}
