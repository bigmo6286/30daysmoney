@echo off
rem Hourly checks for the Windows scheduled task. Output goes to data\*.log.
cd /d "%~dp0.."
if not exist data mkdir data
rem 1. Paper account (no orders, no key).
node --env-file-if-exists=.env --import tsx src/cli.ts paper --strategy donchian --start 1796251202538 >> data\paper-task.log 2>&1
rem 2. Bybit fake-money account: places orders. Skipped until .env holds a test key.
findstr /b /r "BYBIT_TEST_KEY=." .env >nul 2>&1 && node --env-file-if-exists=.env --import tsx src/cli.ts trade --send >> data\trade-task.log 2>&1
