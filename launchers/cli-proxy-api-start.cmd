@echo off
title cli-proxy-api-start
echo Starting the cli-proxy-api scheduled task...
schtasks /Run /TN "\agenv-cli-proxy-api"
if errorlevel 1 (
    echo Failed to start the scheduled task.
    set "status=1"
) else (
    echo Start request sent.
    set "status=0"
)
echo.
pause
exit /b %status%
