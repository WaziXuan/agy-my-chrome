@echo off
setlocal
if defined AGY_PYTHON_EXE if exist "%AGY_PYTHON_EXE%" (
  "%AGY_PYTHON_EXE%" -B "%~dp0readonly_hook.py"
  exit /b %ERRORLEVEL%
)
set "_AGY_PY="
for /d %%D in ("D:\Program Files\Python3*" "%ProgramFiles%\Python3*" "%LOCALAPPDATA%\Programs\Python\Python3*") do (
  if exist "%%~D\python.exe" set "_AGY_PY=%%~D\python.exe"
)
if defined _AGY_PY (
  "%_AGY_PY%" -B "%~dp0readonly_hook.py"
  exit /b %ERRORLEVEL%
)
where py >nul 2>nul
if %ERRORLEVEL% EQU 0 (
  py -3 -B "%~dp0readonly_hook.py"
  exit /b %ERRORLEVEL%
)
python -B "%~dp0readonly_hook.py"
exit /b %ERRORLEVEL%
