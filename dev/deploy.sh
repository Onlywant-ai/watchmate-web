#!/usr/bin/env bash
# 웹 화면을 Cloudflare 에 올린다. 먼저 사람이 `npx wrangler login` 을 끝내야 한다.
# 에이전트 키는 .dev.vars.real 에서 읽어 Cloudflare 비밀 값으로 넣고, 화면에는 찍지 않는다.
# 사용법: bash dev/deploy.sh
set -euo pipefail
cd "$(dirname "$0")/.."

if ! npx wrangler whoami 2>&1 | grep -q "You are logged in"; then
  echo "아직 로그인하지 않았습니다. 이 폴더에서 npx wrangler login 을 먼저 실행해 주세요."
  exit 1
fi

npm test >/dev/null && echo "화면 해석 테스트 통과"
npx wrangler deploy 2>&1 | sed -E 's/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/[이메일 가림]/g' | tee dev/deploy.log | grep -E "https://|Uploaded|Deployed|error|Error" || true
grep '^AGENT_KEY=' .dev.vars.real | cut -d= -f2- | tr -d '\r\n' | npx wrangler secret put AGENT_KEY >/dev/null 2>dev/secret.log \
  && echo "에이전트 키를 비밀 값으로 넣었습니다" || { echo "키를 넣지 못했습니다. dev/secret.log 를 확인하세요."; exit 1; }
echo "주소:"
grep -oE "https://[a-z0-9.-]+\.workers\.dev" dev/deploy.log | sort -u
