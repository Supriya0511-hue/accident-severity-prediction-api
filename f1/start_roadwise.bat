@echo off
title RoadWise AI Launcher
echo Starting RoadWise AI Backend (FastAPI on port 8000)...
start "RoadWise Backend" cmd /k "cd /d C:\Users\supri\OneDrive\Documents\Desktop\Ml_final && python -m uvicorn main:app --reload --host 127.0.0.1 --port 8000"

echo Starting RoadWise AI Frontend (HTTP Server on port 5500)...
start "RoadWise Frontend" cmd /k "cd /d C:\Users\supri\OneDrive\Documents\Desktop\Ml_frontend\f1 && python -m http.server 5500"

timeout /t 2 /nobreak >nul
start http://127.0.0.1:5500
echo RoadWise AI is launching at http://127.0.0.1:5500
