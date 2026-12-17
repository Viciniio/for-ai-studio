@echo off
setlocal EnableExtensions
cd /d "%~dp0"
call :find_python
if not defined PYTHON_EXE (
  echo ERROR: Python 3 was not found.
  pause
  exit /b 1
)
set "GAMES=4"
set /p GAMES=Games per opponent style [4]:
if not defined GAMES set "GAMES=4"
set "BUDGET=1.0"
set /p BUDGET=Thinking seconds per move [1.0; use 5.5 for full budget]:
if not defined BUDGET set "BUDGET=1.0"
"%PYTHON_EXE%" arena.py --games %GAMES% --budget %BUDGET% --model models\gravity_ntuple.bin
if errorlevel 1 (
  echo Arena evaluation failed.
  pause
  exit /b 1
)
echo.
echo Results saved to models\league\arena_results.csv
pause
exit /b 0
:find_python
set "PYTHON_EXE="
for %%P in (python.exe python3.exe) do (
  for /f "delims=" %%Q in ('where %%P 2^>nul') do if not defined PYTHON_EXE set "PYTHON_EXE=%%Q"
)
for %%D in ("%LocalAppData%\Python\pythoncore-3.15-64" "%LocalAppData%\Programs\Python\Python315" "%LocalAppData%\Programs\Python\Python314" "%LocalAppData%\Programs\Python\Python313" "%LocalAppData%\Programs\Python\Python312" "%LocalAppData%\Programs\Python\Python311" "%ProgramFiles%\Python315" "%ProgramFiles%\Python314" "%ProgramFiles%\Python313" "%ProgramFiles%\Python312" "%ProgramFiles%\Python311") do (
  if not defined PYTHON_EXE if exist "%%~D\python.exe" set "PYTHON_EXE=%%~D\python.exe"
)
goto :eof
