#Requires -Version 5.1
<#
.SYNOPSIS
    Relanza WhatsApp Desktop con el puerto CDP habilitado.
.DESCRIPTION
    Lee la ruta del ejecutable desde wa.config.json (generado por setup.ps1)
    o la detecta automáticamente con Get-AppxPackage si el archivo no existe.
.PARAMETER Port
    Puerto CDP. Por defecto: el definido en wa.config.json o 9222.
#>
param([int]$Port = 0)

$Root = $PSScriptRoot

# ── Cargar configuración ───────────────────────────────────────────────────────
$configFile = Join-Path $Root "wa.config.json"
$config     = $null

if (Test-Path $configFile) {
    $config = Get-Content $configFile -Raw | ConvertFrom-Json
} else {
    Write-Host "wa.config.json no encontrado. Detectando WhatsApp..." -ForegroundColor Yellow
    $pkg = Get-AppxPackage -Name '*WhatsApp*' -ErrorAction SilentlyContinue |
           Where-Object { -not $_.IsFramework } | Select-Object -First 1
    if (-not $pkg) { Write-Error "WhatsApp no encontrado. Ejecuta setup.ps1 primero."; exit 1 }
    $config = [PSCustomObject]@{
        exePath = Join-Path $pkg.InstallLocation "WhatsApp.Root.exe"
        cdpPort = 9222
    }
}

$exe  = $config.exePath
$port = if ($Port -gt 0) { $Port } else { $config.cdpPort ?? 9222 }

if (-not (Test-Path $exe)) {
    Write-Error "Ejecutable no encontrado: $exe`nEjecuta setup.ps1 para actualizar la configuración."
    exit 1
}

# ── Cerrar instancias actuales ────────────────────────────────────────────────
Write-Host "Cerrando WhatsApp..." -ForegroundColor Yellow
Get-Process -Name "WhatsApp.Root"  -ErrorAction SilentlyContinue | Stop-Process -Force
Get-Process -Name "msedgewebview2" -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowTitle -like "*WhatsApp*" } | Stop-Process -Force
Start-Sleep -Seconds 2

# ── Lanzar con CDP ────────────────────────────────────────────────────────────
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$port"
Write-Host "Lanzando con CDP en puerto $port..." -ForegroundColor Green
Start-Process -FilePath $exe

# ── Esperar a que el puerto esté disponible ───────────────────────────────────
Write-Host "Esperando que WhatsApp cargue" -NoNewline
$ready = $false
for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 1
    Write-Host "." -NoNewline
    try {
        $targets = Invoke-RestMethod "http://localhost:$port/json" -ErrorAction Stop
        if ($targets) { $ready = $true; break }
    } catch {}
}
Write-Host ""

if (-not $ready) {
    Write-Warning "El puerto CDP no respondió. Prueba el método de registro:"
    Write-Warning '  $key = "HKCU:\SOFTWARE\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments"'
    Write-Warning "  New-Item `$key -Force | Out-Null"
    Write-Warning "  Set-ItemProperty `$key -Name `"$($config.packageFamilyName)`" -Value `"--remote-debugging-port=$port`""
    exit 1
}

Write-Host "Puerto CDP $port activo." -ForegroundColor Green
Write-Host ""
Write-Host "Targets:"
(Invoke-RestMethod "http://localhost:$port/json") | ForEach-Object {
    Write-Host "  [$($_.type)] $($_.title)" -ForegroundColor White
    Write-Host "       $($_.url)" -ForegroundColor DarkGray
}
Write-Host ""
Write-Host "Listo. Usa:" -ForegroundColor Green
Write-Host "  node wa-send.js --list"
Write-Host "  node wa-bot.js"
