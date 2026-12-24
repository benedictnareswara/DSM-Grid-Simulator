#!/usr/bin/env bash
# Builds and runs the firmware's pure logic on this computer. Needs only g++, no board.
set -euo pipefail
cd "$(dirname "$0")/.."

out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT

# C++11, because that is what the pinned Arduino core compiles with.
"${CXX:-g++}" -std=gnu++11 -Wall -Wextra -Werror -I shared -I gateway test/test_logic.cpp -o "$out/test_logic"
"$out/test_logic"
