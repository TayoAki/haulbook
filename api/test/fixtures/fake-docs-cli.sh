#!/usr/bin/env bash
# Fake HaulBook Docs CLI for the API tests (DOCS_CLI_PATH in ./dev.sh api). Understands only
# `run --script <job.json>`: copies fake-merged.pdf to out.pdf beside the job, and appends one JSON line
# {"args":[...],"job":{...}} to /tmp/haulbook-fake-docs-cli.jsonl so tests can see what the API asked for.
# A record value containing FAKE_FAIL makes it exit 2; FAKE_SLOW makes it sleep 20 s (timeout test).
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ "$1" = "run" ] && [ "$2" = "--script" ] && [ -f "$3" ] || { echo "fake-docs-cli: usage: run --script job.json" >&2; exit 64; }
job="$(cat "$3")"
args=""; for a in "$@"; do args="$args${args:+,}\"$a\""; done
printf '{"args":[%s],"job":%s,"env":"%s"}\n' "$args" "$job" "$(env | cut -d= -f1 | tr '\n' ' ')" >> /tmp/haulbook-fake-docs-cli.jsonl
case "$job" in *FAKE_FAIL*) echo "fake failure" >&2; exit 2;; esac
case "$job" in *FAKE_SLOW*) sleep 20;; esac
cp "$here/fake-merged.pdf" "$(dirname "$3")/out.pdf"
echo "wrote out.pdf"
