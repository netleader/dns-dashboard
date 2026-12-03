#!/usr/bin/env bash
# PreToolUse hook (matcher: Agent). Delegations to test-writer and implementer
# must name "TICKET: #N" for an open GitHub issue. There is no user approval
# gate; the ticket only has to exist and be open.
# Fails closed: if GitHub cannot be reached, the delegation is denied.
set -o pipefail

if ! command -v jq >/dev/null 2>&1; then
  echo "require-ticket.sh: jq is not installed; cannot verify the ticket" >&2
  exit 2
fi

deny() {
  jq -n --arg r "$1" '{hookSpecificOutput: {hookEventName: "PreToolUse",
    permissionDecision: "deny", permissionDecisionReason: $r}}'
  exit 0
}

input=$(cat)
agent=$(jq -r '.tool_input.subagent_type // empty' <<<"$input")
case $agent in
  test-writer|implementer) ;;
  *) exit 0 ;;
esac

prompt=$(jq -r '.tool_input.prompt // empty' <<<"$input")
ids=$(grep -oE 'TICKET:[[:space:]]*#[0-9]+' <<<"$prompt" | grep -oE '[0-9]+' | sort -u)
[ -n "$ids" ] || deny "Delegation to $agent must contain 'TICKET: #N' (GitHub issue number)."
[ "$(wc -l <<<"$ids" | tr -d ' ')" = 1 ] || deny "Delegation to $agent names more than one ticket: $(tr '\n' ' ' <<<"$ids")"
num=$ids

cd "${CLAUDE_PROJECT_DIR:-.}" || deny "Cannot change to the project directory."

if ! state=$(gh issue view "$num" --json state --jq .state 2>&1); then
  deny "Could not verify ticket #$num on GitHub: $(head -c 300 <<<"$state")"
fi
[ "$state" = OPEN ] || deny "Ticket #$num is not open (state: $state)."
exit 0
