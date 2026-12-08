@echo off
rem One paper-trading check, for the Windows scheduled task. Output goes to data\paper-task.log.
cd /d "%~dp0.."
if not exist data mkdir data
node --env-file-if-exists=.env --import tsx src/cli.ts paper --strategy donchian --start 1796251202538 >> data\paper-task.log 2>&1
