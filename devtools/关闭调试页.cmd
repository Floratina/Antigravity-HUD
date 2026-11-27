@echo off
chcp 65001 >nul
node "%~dp0studio-ctl.mjs" stop >nul 2>&1
exit /b 0
