#!/usr/bin/env bash
# Delete Cloudflare Workers, KV namespaces and R2 buckets whose names start with a prefix.
#
# Dry run by default: prints what it would delete. Pass --yes to actually delete.
#
# Usage:
#   export CLOUDFLARE_API_TOKEN=...   # needs Workers Scripts:Edit, Workers KV Storage:Edit, R2:Edit
#   export CLOUDFLARE_ACCOUNT_ID=...
#   scripts/cleanup-cloudflare-sites.sh [--prefix kount-poc-run-] [--keep REGEX] [--yes]
#
# Matching is case-insensitive and treats "-" and "_" alike, so the prefix
# "kount-poc-run-" matches Worker "kount-poc-run-112001", KV "KOUNT-POC-RUN-112001_KV"
# and R2 bucket "kount-poc-run-112001-assets". Anything matching --keep is never deleted.
# KV namespaces and R2 buckets bound to a Worker that is being kept are also never deleted.
set -euo pipefail

PREFIX="kount-poc-run-"
KEEP='^$'
APPLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) PREFIX="$2"; shift 2 ;;
    --keep)   KEEP="$2"; shift 2 ;;
    --yes)    APPLY=1; shift ;;
    -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

: "${CLOUDFLARE_API_TOKEN:?Set CLOUDFLARE_API_TOKEN}"
: "${CLOUDFLARE_ACCOUNT_ID:?Set CLOUDFLARE_ACCOUNT_ID}"
command -v python3 >/dev/null || { echo "python3 is required" >&2; exit 1; }

API="https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

cf() { # cf METHOD PATH -> JSON on stdout; exits on API failure
  local out="$TMP/resp.json"
  curl -sS -X "$1" -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" "${API}$2" > "$out"
  python3 -c 'import json,sys
d=json.load(open(sys.argv[1]))
if not d.get("success"): sys.exit("Cloudflare API error on "+sys.argv[2]+": "+json.dumps(d.get("errors")))' "$out" "$1 $2"
  cat "$out"
}

# Prints one name/id per line for resources matching PREFIX and not matching KEEP.
# $1 = kind (workers|kv|r2), $2 = JSON file
select_matches() {
  python3 - "$1" "$2" "$PREFIX" "$KEEP" <<'PY'
import json, re, sys
kind, path, prefix, keep = sys.argv[1:]
norm = lambda s: s.lower().replace("_", "-")
res = json.load(open(path))["result"]
if kind == "workers": items = [(w["id"], w["id"]) for w in res]
elif kind == "kv":    items = [(n["title"], n["id"]) for n in res]
else:                 items = [(b["name"], b["name"]) for b in res["buckets"]]
for name, ident in items:
    if norm(name).startswith(norm(prefix)) and not re.search(keep, name):
        print(f"{ident}\t{name}")
PY
}

cf GET "/workers/scripts" > "$TMP/workers.json"
cf GET "/storage/kv/namespaces?per_page=100" > "$TMP/kv.json"
cf GET "/r2/buckets" > "$TMP/r2.json"

WORKERS="$(select_matches workers "$TMP/workers.json")"
KVS="$(select_matches kv "$TMP/kv.json")"
BUCKETS="$(select_matches r2 "$TMP/r2.json")"

# Protect KV/R2 still bound to a Worker that is NOT being deleted.
: > "$TMP/protected"
for w in $(python3 -c 'import json,sys;[print(w["id"]) for w in json.load(open(sys.argv[1]))["result"]]' "$TMP/workers.json"); do
  printf '%s\n' "$WORKERS" | cut -f1 | grep -qxF "$w" && continue
  cf GET "/workers/scripts/$w/settings" | python3 -c 'import json,sys
for b in json.load(sys.stdin)["result"].get("bindings", []):
    v = b.get("namespace_id") or b.get("bucket_name")
    if v: print(v)' >> "$TMP/protected"
done
unprotect() { while IFS=$'\t' read -r id name; do [ -n "$id" ] && ! grep -qxF "$id" "$TMP/protected" && printf '%s\t%s\n' "$id" "$name"; done; true; }
KVS="$(printf '%s\n' "$KVS" | unprotect)"
BUCKETS="$(printf '%s\n' "$BUCKETS" | unprotect)"

show() { echo "$1:"; if [ -z "$2" ]; then echo "  (none)"; else printf '%s\n' "$2" | cut -f2 | sed 's/^/  /'; fi; }
echo "Prefix: $PREFIX   Keep: $KEEP"
show "Workers to delete" "$WORKERS"
show "KV namespaces to delete" "$KVS"
show "R2 buckets to delete (emptied first)" "$BUCKETS"

if [ "$APPLY" -ne 1 ]; then
  echo; echo "Dry run. Re-run with --yes to delete the above."; exit 0
fi

echo
printf '%s\n' "$WORKERS" | while IFS=$'\t' read -r id name; do
  [ -z "$id" ] && continue
  cf DELETE "/workers/scripts/$id?force=true" >/dev/null && echo "Deleted Worker $name"
done
printf '%s\n' "$KVS" | while IFS=$'\t' read -r id name; do
  [ -z "$id" ] && continue
  cf DELETE "/storage/kv/namespaces/$id" >/dev/null && echo "Deleted KV $name"
done
printf '%s\n' "$BUCKETS" | while IFS=$'\t' read -r id name; do
  [ -z "$id" ] && continue
  n=0
  while :; do
    keys="$(cf GET "/r2/buckets/$id/objects?per_page=1000" | python3 -c 'import json,sys;[print(o["key"]) for o in json.load(sys.stdin).get("result") or []]')"
    [ -z "$keys" ] && break
    while IFS= read -r k; do
      ek="$(python3 -c 'import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1],safe=""))' "$k")"
      cf DELETE "/r2/buckets/$id/objects/$ek" >/dev/null; n=$((n+1))
    done <<< "$keys"
  done
  cf DELETE "/r2/buckets/$id" >/dev/null && echo "Deleted R2 bucket $name ($n objects removed)"
done
echo "Done."
