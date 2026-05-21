#Requires -Version 5.1
<#
.SYNOPSIS
    Captura notificaciones de WhatsApp Desktop en tiempo real.
.DESCRIPTION
    Usa UserNotificationListener (WinRT) para interceptar mensajes entrantes
    de WhatsApp y registrarlos en consola y en disco.
.PARAMETER LogPath
    Ruta del archivo de log. Por defecto: whatsapp_log.txt junto al script.
.PARAMETER PollingMs
    Intervalo de sondeo en milisegundos. Por defecto: 500.
.EXAMPLE
    .\wa-listener.ps1
    .\wa-listener.ps1 -LogPath "C:\logs\wa.txt" -PollingMs 250
#>
param(
    [string]$LogPath   = "$PSScriptRoot\whatsapp_log.txt",
    [int]   $PollingMs = 500
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# ── Helpers async WinRT ────────────────────────────────────────────────────────
function Invoke-Async {
    param($AsyncOp)
    try {
        return $AsyncOp.GetAwaiter().GetResult()
    } catch {
        # Fallback via AsTask para versiones donde GetAwaiter no esta disponible
        $null = [System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeSystemExtensions]
        $t = [System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeSystemExtensions]::AsTask($AsyncOp)
        $t.Wait()
        return $t.Result
    }
}

# ── Carga de tipos WinRT ───────────────────────────────────────────────────────
Write-Host "Cargando tipos WinRT..." -ForegroundColor DarkGray
try {
    $null = [Windows.UI.Notifications.Management.UserNotificationListener,
             Windows.UI.Notifications.Management, ContentType=WindowsRuntime]
    $null = [Windows.UI.Notifications.KnownNotificationBindings,
             Windows.UI.Notifications, ContentType=WindowsRuntime]
    $null = [Windows.UI.Notifications.NotificationKinds,
             Windows.UI.Notifications, ContentType=WindowsRuntime]
} catch {
    Write-Error "No se pudieron cargar los tipos WinRT. Requiere Windows 10 v1803+ / Windows 11."
    exit 1
}

# ── Solicitar acceso ───────────────────────────────────────────────────────────
$listener = [Windows.UI.Notifications.Management.UserNotificationListener]::Current

Write-Host "Solicitando acceso a notificaciones..." -ForegroundColor Yellow
$status = Invoke-Async $listener.RequestAccessAsync()

if ($status.ToString() -ne 'Allowed') {
    Write-Error @"

Acceso denegado: $status

Para habilitarlo:
  Inicio > Configuracion > Privacidad y seguridad > Notificaciones
  Activa: "Permitir que las aplicaciones accedan a las notificaciones"

"@
    exit 1
}
Write-Host "Acceso concedido." -ForegroundColor Green

# ── Utilidades ─────────────────────────────────────────────────────────────────
function Get-ToastTexts {
    param($Notif)
    try {
        $binding = $Notif.Notification.Visual.GetBinding(
            [Windows.UI.Notifications.KnownNotificationBindings]::ToastGeneric
        )
        if (-not $binding) { return $null }

        $elems = $binding.GetTextElements()
        return [PSCustomObject]@{
            Sender  = if ($elems.Count -gt 0) { $elems[0].Text } else { '(desconocido)' }
            Message = if ($elems.Count -gt 1) { $elems[1].Text } else { '(sin texto)' }
            Extra   = if ($elems.Count -gt 2) { $elems[2].Text } else { '' }
        }
    } catch { return $null }
}

function Write-Entry {
    param(
        [string]$Sender,
        [string]$Message,
        [string]$Extra
    )
    $ts   = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
    $body = if ($Extra) { "$Message  [$Extra]" } else { $Message }
    $line = "[$ts]  $Sender  >>  $body"

    Write-Host $line -ForegroundColor Cyan
    Add-Content -Path $LogPath -Value $line -Encoding UTF8
}

# ── Ignorar notificaciones ya existentes al arrancar ──────────────────────────
$seenIds = [System.Collections.Generic.HashSet[uint]]::new()

$initial = Invoke-Async ($listener.GetNotificationsAsync(
    [Windows.UI.Notifications.NotificationKinds]::Toast
))
foreach ($n in $initial) {
    if ($n.AppInfo.AppUserModelId -like '*WhatsApp*') {
        $null = $seenIds.Add($n.Id)
    }
}

# ── Cabecera ───────────────────────────────────────────────────────────────────
Write-Host ""
Write-Host "WhatsApp Notification Listener activo" -ForegroundColor Green
Write-Host "Log  : $LogPath"
Write-Host "Poll : ${PollingMs}ms"
Write-Host "Notificaciones previas omitidas: $($seenIds.Count)"
Write-Host ("-" * 60)
Write-Host "Esperando mensajes...  (Ctrl+C para detener)"
Write-Host ""

Add-Content -Path $LogPath -Value "# Sesion iniciada $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')" -Encoding UTF8

# ── Loop principal ─────────────────────────────────────────────────────────────
try {
    while ($true) {
        $current = Invoke-Async ($listener.GetNotificationsAsync(
            [Windows.UI.Notifications.NotificationKinds]::Toast
        ))

        foreach ($notif in $current) {
            if ($notif.AppInfo.AppUserModelId -notlike '*WhatsApp*') { continue }
            if ($seenIds.Contains($notif.Id))                        { continue }

            $null = $seenIds.Add($notif.Id)
            $texts = Get-ToastTexts -Notif $notif
            if ($texts) {
                Write-Entry -Sender $texts.Sender -Message $texts.Message -Extra $texts.Extra
            }
        }

        Start-Sleep -Milliseconds $PollingMs
    }
} finally {
    Write-Host ""
    Write-Host "Listener detenido.  Log guardado en: $LogPath" -ForegroundColor Yellow
}
