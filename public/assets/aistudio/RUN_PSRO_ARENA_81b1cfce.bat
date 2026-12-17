@echo off
setlocal EnableExtensions
cd /d "%~dp0"
call :find_python
if not defined PYTHON_EXE (
  echo ERROR: Python 3 was not found.
  pause
  exit /b 1
)
if not exist models\league\psro mkdir models\league\psro
set "GAMES=20"
echo.
echo ============================================================
echo PSRO POLICY POPULATION TOURNAMENT
echo ============================================================
echo Each policy plays every other policy, with X/O seats alternated.
echo The output is an empirical restricted-game meta-strategy.
echo It does NOT certify full-game strength or human win rate.
echo.
set /p GAMES=Games per pair [20]:
if not defined GAMES set "GAMES=20"
"%PYTHON_EXE%" research\psro_policy\psro_tournament.py --games-per-pair %GAMES% --meta-iterations 100000 --out models\league\psro\psro_meta.json
if errorlevel 1 goto failed
echo.
echo PSRO snapshot saved at models\league\psro\psro_meta.json
echo Next step: run RUN_PSRO_RESPONSE.bat to train a separate challenger.
pause
exit /b 0
:failed
echo PSRO tournament failed.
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
