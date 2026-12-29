#!/usr/bin/env bash
# Local end-to-end test: create -> open -> status -> complete -> status -> download
set -euo pipefail
cd "$(dirname "$0")"
PORT="${PORT:-8799}"
DATA_FILE="$(mktemp -d)/forms.json" PORT=$PORT node server.js > /tmp/pdf-sign-server.log 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null || true' EXIT
sleep 1
B="http://localhost:$PORT"
echo "== health =="; curl -s "$B/health"; echo
PACK='{"pack":{"app":"vrk-pdf","version":2,"name":"טופס בדיקה","pdfBase64":"JVBERi0xLjQK","fields":[{"id":"f1","signer":1,"value":"משה"},{"id":"f2","signer":2,"value":""}],"confirmed":[1],"meta":{}},"toPhone":"0500000000","title":"טופס בדיקה"}'
echo "== create (שלח לצד השני) =="
CREATE=$(curl -s -X POST "$B/api/forms" -H 'Content-Type: application/json' -d "$PACK")
echo "$CREATE"
ID=$(echo "$CREATE" | python3 -c 'import sys,json;print(json.load(sys.stdin)["id"])')
TOKEN=$(echo "$CREATE" | python3 -c 'import sys,json;print(json.load(sys.stdin)["ownerToken"])')
echo "== status before open (צד אחד מלא, השני בטיפול) =="
curl -s "$B/api/forms/$ID/status" -H "X-Owner-Token: $TOKEN"; echo
echo "== other side opens link (GET pack) =="
curl -s "$B/api/forms/$ID" | head -c 200; echo
echo "== status after open =="
curl -s "$B/api/forms/$ID/status" -H "X-Owner-Token: $TOKEN"; echo
echo "== other side completes =="
curl -s -X POST "$B/api/forms/$ID/complete" -H 'Content-Type: application/json' \
  -d '{"pack":{"app":"vrk-pdf","version":2,"name":"טופס בדיקה","pdfBase64":"JVBERi0xLjQK","fields":[{"id":"f1","signer":1,"value":"משה"},{"id":"f2","signer":2,"value":"חתום"}],"confirmed":[1,2]},"signedPdfBase64":"JVBERi0xLjQK"}'; echo
echo "== status after complete (ירוק) =="
curl -s "$B/api/forms/$ID/status" -H "X-Owner-Token: $TOKEN"; echo
echo "== download signed pdf =="
curl -s -o /tmp/signed.pdf -w 'HTTP %{http_code} %{size_download} bytes\n' "$B/api/forms/$ID/download" -H "X-Owner-Token: $TOKEN"
head -c 8 /tmp/signed.pdf; echo
echo "== status without token (403 expected) =="
curl -s -o /dev/null -w 'HTTP %{http_code}\n' "$B/api/forms/$ID/status"

echo "== mode many: one link for many people =="
MANY=$(curl -s -X POST "$B/api/forms" -H 'Content-Type: application/json' \
  -d '{"mode":"many","pack":{"app":"vrk-pdf","version":2,"name":"תבנית","pdfBase64":"JVBERi0xLjQK","fields":[],"confirmed":[1]},"title":"תבנית"}')
TID=$(echo "$MANY" | python3 -c 'import sys,json;d=json.load(sys.stdin);assert d["mode"]=="many";print(d["id"])')
TTOKEN=$(echo "$MANY" | python3 -c 'import sys,json;print(json.load(sys.stdin)["ownerToken"])')
OPEN1=$(curl -s "$B/api/forms/$TID"); OPEN2=$(curl -s "$B/api/forms/$TID")
C1=$(echo "$OPEN1" | python3 -c 'import sys,json;d=json.load(sys.stdin);assert d["status"]=="opened" and d["templateId"];print(d["id"])')
C2=$(echo "$OPEN2" | python3 -c 'import sys,json;print(json.load(sys.stdin)["id"])')
[ "$C1" != "$C2" ] && [ "$C1" != "$TID" ] && [ "$C2" != "$TID" ] || { echo "FAIL: child ids not distinct"; exit 1; }
echo "children distinct: $C1 / $C2"
curl -s -X POST "$B/api/forms/$C1/complete" -H 'Content-Type: application/json' \
  -d '{"pack":{"app":"vrk-pdf","pdfBase64":"JVBERi0xLjQK","fields":[],"confirmed":[1,2]},"signedPdfBase64":"JVBERi0xLjQK"}' > /dev/null
echo "== template status: 1 completed + 1 opened =="
curl -s "$B/api/forms/$TID/status" -H "X-Owner-Token: $TTOKEN" | python3 -c '
import sys, json
d = json.load(sys.stdin)
assert d["mode"] == "many", d
assert d["summary"] == {"total": 2, "opened": 1, "completed": 1}, d["summary"]
by = {c["id"]: c for c in d["children"]}
assert by["'"$C1"'"]["status"] == "completed" and by["'"$C1"'"]["can_download"] and by["'"$C1"'"]["completed_at"]
assert by["'"$C2"'"]["status"] == "opened" and not by["'"$C2"'"]["can_download"]
print(json.dumps(d["summary"], ensure_ascii=False))'
echo "== download completed child with template token =="
curl -s -o /tmp/child.pdf -w 'HTTP %{http_code} %{size_download} bytes\n' "$B/api/forms/$C1/download" -H "X-Owner-Token: $TTOKEN"
head -c 4 /tmp/child.pdf; echo
echo "ALL OK"
