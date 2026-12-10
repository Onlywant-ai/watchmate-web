#!/usr/bin/env bash
# 배포한 주소가 열리는지, 서버 규칙과 실제 흐름이 맞는지 본다.
# 사용법: bash dev/verify.sh https://<주소> [checks|yes|no|open]
cd "$(dirname "$0")/.."
BASE="${1:?주소를 주세요}"
WHAT="${2:-open}"
export PYTHONUTF8=1
export WM_BASE="$BASE"
if [ "$WHAT" = "open" ]; then
  for p in / /app.js /app.css /parse.js /p/abc /r/abc.def /api/plans/none; do
    echo "$p -> $(curl -s -o /dev/null -w '%{http_code} %{content_type} %{size_download}B' "$BASE$p")"
  done
  curl -s "$BASE/r/abc.def" | grep -oE '<meta property="og:(title|description)"[^>]*>' | head -2
else
  python dev/flow.py "$WHAT"
fi
