#!/usr/bin/env bash
# Cloudflare 로그인 상태를 본다. 이메일과 계정 ID는 가리고 찍는다.
cd "$(dirname "$0")/.."
npx wrangler whoami 2>&1 \
  | sed -E 's/\x1b\[[0-9;]*m//g; s/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/[이메일 가림]/g; s/[0-9a-f]{32}/[계정 ID 가림]/g' \
  | grep -vE '^\s*$' | head -14
