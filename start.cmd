@echo off
setlocal
chcp 65001 >nul
title gcheck for Windows
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 goto NONODE

echo.
node "%~dp0server.mjs"
echo.
echo   服务已停止。
pause
exit /b 0

:NONODE
echo.
echo   没有找到 node.exe，请先安装 Node.js 18 或更新版本：https://nodejs.org/
echo.
pause
exit /b 1
