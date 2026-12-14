#!/bin/bash
OUT=/tmp/dsh-im-zzl-logo-verify.txt
{
  echo "== $(date -Is) =="
  rm -f /tmp/zzl-vj.cj /tmp/zzl-vj.html
  curl -sL -m 25 -c /tmp/zzl-vj.cj -b /tmp/zzl-vj.cj http://192.168.2.247:3086/ -o /tmp/zzl-vj.html -w "page http %{http_code} bytes %{size_download}\n"
  python3 /home/xbugs/dsh/users/zzl/svc/check-im-bundle.py http://192.168.2.247:3086
} >> "$OUT" 2>&1
