@echo off
setlocal EnableExtensions
cd /d "%~dp0"
call :find_python
if not defined PYTHON_EXE (
  echo ERROR: Python 3 was not found.
  pause
  exit /b 1
)
if not exist models\league\psro\psro_meta.json (
  echo ERROR: PSRO snapshot not found.
  echo Run RUN_PSRO_ARENA.bat first.
  pause
  exit /b 1
)
set "GAMES=1000"
echo.
echo ============================================================
echo PSRO BEST-RESPONSE CHALLENGER TRAINING
echo ============================================================
echo This writes a separate challenger. It will NOT replace the live model.
echo.
set /p GAMES=Training games [1000]:
if not defined GAMES set "GAMES=1000"
"%PYTHON_EXE%" research\psro_policy\train_psro_response.py --meta models\league\psro\psro_meta.json --init models\gravity_ntuple.bin --out models\league\psro\response_candidate.bin --games %GAMES%
if errorlevel 1 goto failed
echo.
echo Candidate saved separately. Re-run RUN_PSRO_ARENA.bat; the default population will include it.
pause
exit /b 0
:failed
echo PSRO response training failed.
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
