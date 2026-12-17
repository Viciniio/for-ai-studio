@echo off
setlocal EnableExtensions
cd /d "%~dp0"
call :find_python
if not defined PYTHON_EXE (
  echo ERROR: Python 3 was not found.
  pause
  exit /b 1
)
set "QBF_DIR=%~dp0research\win_policy_forge"
cd /d "%QBF_DIR%"
if not exist artifacts mkdir artifacts

echo [1/4] Generating first-player 63-ply QBF formula...
"%PYTHON_EXE%" qbf_encoder.py --computer-seat first --plies 63 --out artifacts\root_first_63ply.qdimacs --stats artifacts\root_first_63ply.stats.json
if errorlevel 1 goto failed

echo [2/4] Auditing first-player formula...
"%PYTHON_EXE%" qdimacs_audit.py artifacts\root_first_63ply.qdimacs --json artifacts\root_first_63ply.audit.json
if errorlevel 1 goto failed

echo [3/4] Generating second-player 63-ply QBF formula...
"%PYTHON_EXE%" qbf_encoder.py --computer-seat second --plies 63 --out artifacts\root_second_63ply.qdimacs --stats artifacts\root_second_63ply.stats.json
if errorlevel 1 goto failed

echo [4/4] Auditing second-player formula...
"%PYTHON_EXE%" qdimacs_audit.py artifacts\root_second_63ply.qdimacs --json artifacts\root_second_63ply.audit.json
if errorlevel 1 goto failed

echo.
echo QBF formulas generated and structurally audited.
echo IMPORTANT: This is formula generation only. No QBF solver has been run.
echo See research\win_policy_forge\README_AR.md
pause
exit /b 0
:failed
echo.
echo QBF BUILD OR AUDIT FAILED.
pause
exit /b 1
:find_python
set "PYTHON_EXE="
for %%P in (python.exe python3.exe) do (
  for /f "delims=" %%Q in ('where %%P 2^>nul') do if not defined PYTHON_EXE set "PYTHON_EXE=%%Q"
)
for %%D in ("%LocalAppData%\Python\pythoncore-3.15-64" "%LocalAppData%\Programs\Python\Python315" "%LocalAppData%\Programs\Python\Python314" "%LocalAppData%\Programs\Python\Python313" "%LocalAppData%\Programs\Python\Python312" "%LocalAppData%\Programs\Python\Python311") do (
  if not defined PYTHON_EXE if exist "%%~D\python.exe" set "PYTHON_EXE=%%~D\python.exe"
)
goto :eof
