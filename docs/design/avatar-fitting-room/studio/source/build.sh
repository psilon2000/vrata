#!/usr/bin/env bash
set -euo pipefail

source_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
blender="${BLENDER_BIN:-blender}"
if [[ $# -ne 2 || ! "$1" =~ ^(author|export|review)$ ]]; then
    printf 'Usage: bash %s {author|export|review} OUTPUT_DIRECTORY\n' "$0" >&2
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
mkdir -p -- "$output"
args=(-b --factory-startup -t 1)
if [[ "$1" != author ]]; then
    args+=("$(blender_path "$source_dir/studio.blend")")
fi
"$blender" "${args[@]}" --python-exit-code 1 --python "$(blender_path "$source_dir/studio.py")" \
    -- "$1" "$(blender_path "$output")"
