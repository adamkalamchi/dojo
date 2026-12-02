# Sourced by leave.sh and resize.sh (which set B, the hosted bucket): change customers.json with a jq filter, written
# only over the version read (S3 If-Match) and tried again when another writer (a claim, the join service's watch, the
# other script) came first, so no writer undoes another's change.
#   edit_customers [jq options] '<filter>'
edit_customers() {
  local t etag err
  t=$(mktemp -d)
  for _ in 1 2 3 4 5 6 7 8; do
    etag=$(aws s3api get-object --bucket "$B" --key customers.json "$t/now.json" --query ETag --output text)
    jq "$@" "$t/now.json" > "$t/next.json"
    if err=$(aws s3api put-object --bucket "$B" --key customers.json --body "$t/next.json" \
      --content-type application/json --if-match "$etag" 2>&1 > /dev/null); then
      rm -r "$t" && return 0
    fi
    [[ $err == *PreconditionFailed* || $err == *ConditionalRequestConflict* ]] || { echo "$err" >&2; return 1; }
    sleep $((RANDOM % 5 + 1)) # another writer came first: read theirs, change it again
  done
  echo "customers.json kept changing; not edited" >&2 && return 1
}
