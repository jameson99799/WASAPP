# 本地开发：同时启动后端(8787)和前端(5173)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Start-Process powershell -ArgumentList "-NoExit", "-Command", "cd '$root\server'; npm.cmd run dev"
Start-Process powershell -ArgumentList "-NoExit", "-Command", "cd '$root\web'; npm.cmd run dev"
Write-Host "后端: http://localhost:8787"
Write-Host "前端: http://localhost:5173  (访问密钥 dev-key)"
