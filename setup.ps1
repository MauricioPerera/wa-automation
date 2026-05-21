#Requires -Version 5.1
param()

$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot

function Write-Step { param([string]$msg) Write-Host "" ; Write-Host "  $msg" -ForegroundColor Cyan }
function Write-OK   { param([string]$msg) Write-Host "  [OK] $msg" -ForegroundColor Green }
function Write-Fail { param([string]$msg) Write-Host "  [!!] $msg" -ForegroundColor Red }
function Write-Warn { param([string]$msg) Write-Host "  [~~] $msg" -ForegroundColor Yellow }

Write-Host ''
Write-Host '  wa-automation - Setup' -ForegroundColor White
Write-Host '  -----------------------------------------' -ForegroundColor DarkGray

# -- 1. Sistema operativo -------------------------------------------------------
Write-Step 'Verificando sistema operativo...'
$os = [System.Environment]::OSVersion
if ($os.Platform -ne 'Win32NT' -or $os.Version.Major -lt 10) {
    Write-Fail 'Requiere Windows 10 o superior.'
    exit 1
}
Write-OK "Windows $($os.Version)"

# -- 2. Node.js -----------------------------------------------------------------
Write-Step 'Verificando Node.js...'
try {
    $nodeVersion = (node --version 2>$null).Trim()
    $nodeMajor   = [int]($nodeVersion -replace 'v(\d+)\..*', '$1')
    if ($nodeMajor -lt 21) {
        Write-Fail "Se requiere Node.js 21+. Version actual: $nodeVersion"
        Write-Host '    Descarga: https://nodejs.org/' -ForegroundColor DarkGray
        exit 1
    }
    Write-OK "Node.js $nodeVersion"
} catch {
    Write-Fail 'Node.js no encontrado. Instalalo desde https://nodejs.org/'
    exit 1
}

# -- 3. WhatsApp Desktop --------------------------------------------------------
Write-Step 'Detectando WhatsApp Desktop...'
$pkg = Get-AppxPackage -Name '*WhatsApp*' -ErrorAction SilentlyContinue |
       Where-Object { $_.Name -like '*WhatsApp*' -and $_.IsFramework -eq $false } |
       Select-Object -First 1

if (-not $pkg) {
    Write-Fail 'WhatsApp Desktop no encontrado. Instalalo desde la Microsoft Store.'
    exit 1
}

$exePath  = Join-Path $pkg.InstallLocation 'WhatsApp.Root.exe'
$dataPath = Join-Path $env:LOCALAPPDATA "Packages\$($pkg.PackageFamilyName)"

if (-not (Test-Path $exePath)) {
    Write-Fail "WhatsApp.Root.exe no encontrado en: $exePath"
    exit 1
}

Write-OK "$($pkg.Name) v$($pkg.Version)"
Write-Host "    Exe : $exePath" -ForegroundColor DarkGray
Write-Host "    Data: $dataPath" -ForegroundColor DarkGray

# -- 4. Escribir wa.config.json -------------------------------------------------
Write-Step 'Escribiendo wa.config.json...'
$config = [ordered]@{
    version           = $pkg.Version.ToString()
    packageFamilyName = $pkg.PackageFamilyName
    exePath           = $exePath
    dataPath          = $dataPath
    cdpPort           = 9222
    generatedAt       = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
    generatedBy       = $env:COMPUTERNAME
}
$config | ConvertTo-Json | Set-Content (Join-Path $Root 'wa.config.json') -Encoding UTF8
Write-OK 'wa.config.json guardado.'

# -- 5. Copiar .env.example -> .env ---------------------------------------------
$envFile    = Join-Path $Root '.env'
$envExample = Join-Path $Root '.env.example'
if (-not (Test-Path $envFile)) {
    if (Test-Path $envExample) {
        Copy-Item $envExample $envFile
        Write-OK '.env creado desde .env.example'
        Write-Warn 'Edita .env para configurar WA_MODE, ANTHROPIC_API_KEY, etc.'
    }
} else {
    Write-OK '.env ya existe (no se sobreescribe)'
}

# -- 6. Verificar acceso WinRT a notificaciones ---------------------------------
Write-Step 'Verificando acceso a notificaciones WinRT...'
try {
    $t = [Type]::GetType('Windows.UI.Notifications.Management.UserNotificationListener, Windows.UI.Notifications.Management, ContentType=WindowsRuntime')
    $status = $t::Current.GetAccessStatus().ToString()
    if ($status -eq 'Allowed') { Write-OK "Acceso a notificaciones: $status" }
    else {
        Write-Warn "Acceso a notificaciones: $status"
        Write-Host '    Ejecuta wa-listener.ps1 una vez para solicitarlo.' -ForegroundColor DarkGray
    }
} catch {
    Write-Warn 'No se pudo verificar (normal en algunos contextos).'
    Write-Host '    Ejecuta wa-listener.ps1 para verificar el acceso.' -ForegroundColor DarkGray
}

# -- Resumen --------------------------------------------------------------------
Write-Host ''
Write-Host '  -----------------------------------------' -ForegroundColor DarkGray
Write-Host '  Setup completado. Proximos pasos:' -ForegroundColor White
Write-Host ''
Write-Host '  1. Habilitar CDP (reinicia WhatsApp una vez):' -ForegroundColor Gray
Write-Host '     powershell -ExecutionPolicy Bypass -File start-cdp.ps1' -ForegroundColor White
Write-Host ''
Write-Host '  2. Enviar un mensaje:' -ForegroundColor Gray
Write-Host '     node wa-send.js --list' -ForegroundColor White
Write-Host '     node wa-send.js "Nombre" "Hola!"' -ForegroundColor White
Write-Host ''
Write-Host '  3. Iniciar el bot:' -ForegroundColor Gray
Write-Host '     node wa-bot.js' -ForegroundColor White
Write-Host ''
