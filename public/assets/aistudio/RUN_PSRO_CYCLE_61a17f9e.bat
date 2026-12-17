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
set "ROUNDS=2"
set "GAMES_PAIR=20"
set "RESPONSE_GAMES=1000"
echo.
echo ============================================================
echo ITERATIVE PSRO POLICY-SPACE RESPONSE ORACLE
echo ============================================================
echo Each round: tournament -> restricted-game mix -> train response ->
echo add separate challenger to next round's population.
echo No candidate is promoted to the live model.
echo.
set /p ROUNDS=PSRO rounds [2]:
if not defined ROUNDS set "ROUNDS=2"
set /p GAMES_PAIR=Games per policy pair [20]:
if not defined GAMES_PAIR set "GAMES_PAIR=20"
set /p RESPONSE_GAMES=Training games per response [1000]:
if not defined RESPONSE_GAMES set "RESPONSE_GAMES=1000"
"%PYTHON_EXE%" research\psro_policy\psro_cycle.py --rounds %ROUNDS% --games-per-pair %GAMES_PAIR% --response-games %RESPONSE_GAMES% --output-dir models\league\psro
if errorlevel 1 goto failed
echo.
echo Cycle complete. See models\league\psro\cycle_summary.json
echo All candidates remain separate from models\gravity_ntuple.bin.
pause
exit /b 0
:failed
echo PSRO cycle failed. Inspect the last report in models\league\psro.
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
