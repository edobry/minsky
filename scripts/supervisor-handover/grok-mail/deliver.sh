#!/bin/bash
# Deliver unread Grok supervisor mail for the calling conversation.
# Reads the hook payload from stdin and writes native Grok JSON on stdout.
set -euo pipefail
exec bun "$(cd "$(dirname "$0")" && pwd)/deliver-cli.ts"
