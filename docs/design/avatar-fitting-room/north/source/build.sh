#!/usr/bin/env bash
set -euo pipefail

source_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
blender="${BLENDER_BIN:-blender}"

if [[ $# -ne 2 || ! "$1" =~ ^(sculpt|export)$ ]]; then
    printf 'Usage: bash %s {sculpt|export} OUTPUT\n' "$0" >&2
    exit 2
fi

blender_path() {
    if [[ "$blender" == *.exe ]]; then
        wslpath -w "$1"
    else
        printf '%s\n' "$1"
    fi
}

output="$(realpath -m "$2")"
mkdir -p -- "$(dirname -- "$output")"
if [[ "$1" == sculpt ]]; then
    "$blender" -b -t 1 --python-exit-code 1 --python "$(blender_path "$source_dir/create.py")" -- "$(blender_path "$output")"
else
    "$blender" -b "$(blender_path "$source_dir/north.blend")" -t 1 --python-exit-code 1 \
        --python "$(blender_path "$source_dir/export.py")" -- "$(blender_path "$output")"
fi
