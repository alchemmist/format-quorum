#!/bin/sh
set -eu
python /app/seed_volume.py
exec uvicorn main:app --host 0.0.0.0 --port "${PORT:-3000}"
