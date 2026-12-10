#!/usr/bin/env bash
# 배포한 주소에 요청 하나를 보내 상태와 응답 앞부분을 본다. 에이전트는 부르지 않는 요청만 쓴다.
# 사용법: bash dev/probe.sh https://<주소>
BASE="${1:?주소를 주세요}"
echo "--- curl 로 글 없이 만들기 요청(400 이 정상)"
curl -s -X POST "$BASE/api/plans" -H "content-type: application/json" -H "authorization: Bearer probe-owner-0000000000" \
  -d '{"id":"probe00000000000","text":""}' -w '\n상태 %{http_code} %{content_type}\n' | cut -c1-400
echo "--- 파이썬 기본 요청기로 같은 요청"
python - "$BASE" <<'EOF'
import json, sys, urllib.request, urllib.error
base = sys.argv[1]
req = urllib.request.Request(base + "/api/plans", data=json.dumps({"id": "probe00000000000", "text": ""}).encode(), method="POST",
                             headers={"content-type": "application/json", "authorization": "Bearer probe-owner-0000000000"})
try:
    with urllib.request.urlopen(req, timeout=30) as r:
        print(r.status, r.read().decode()[:300])
except urllib.error.HTTPError as e:
    print(e.code, e.headers.get("content-type"), e.read().decode("utf-8", "replace")[:300])
EOF
