@echo off
setlocal
cd /d "%~dp0"
title Tone Workshop

where py >nul 2>nul
if not errorlevel 1 (
  py -3 app.py %*
  goto :finished
)

where python >nul 2>nul
if not errorlevel 1 (
  python app.py %*
  goto :finished
)

echo.
echo Python 3 was not found.
echo Install Python 3.10 or newer from https://www.python.org/downloads/
echo and enable "Add Python to PATH", then run this file again.
echo.
pause
exit /b 1

:finished
if errorlevel 1 (
  echo.
  echo Tone Workshop exited or failed to start. See the messages above.
  pause
)
endlocal
