$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent $PSScriptRoot)

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw 'Для сборки нужен Node.js 22 или новее.'
}
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
  throw 'Не найден npm (он входит в установщик Node.js).'
}

Write-Host 'Устанавливаю зависимости сборки…'
npm ci
if ($LASTEXITCODE -ne 0) { throw 'npm ci завершился с ошибкой.' }

Write-Host 'Собираю автономный сервер для Windows x64…'
node scripts/build-sea.js
if ($LASTEXITCODE -ne 0) { throw 'Сборка SlashMate-Server.exe завершилась с ошибкой.' }

Write-Host 'Готово: release/SlashMate-Server.exe'
