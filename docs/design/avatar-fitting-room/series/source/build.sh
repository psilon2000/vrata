#!/usr/bin/env bash
set -euo pipefail

source_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
blender="${BLENDER_BIN:-blender}"

if [[ $# -ne 3 || ! "$1" =~ ^(sculpt|export)$ || ! "$2" =~ ^(orbit|beacon|canvas|signal|harbor|pulse|studio|summit|current)$ ]]; then
    printf 'Usage: bash %s {sculpt|export} {orbit|beacon|canvas|signal|harbor|pulse|studio|summit|current} OUTPUT\n' "$0" >&2
    exit 2
fi

blender_path() {
    if [[ "$blender" == *.exe ]]; then
        wslpath -w "$1"
    else
        printf '%s\n' "$1"
    fi
}

output="$(realpath -m "$3")"
mkdir -p -- "$(dirname -- "$output")"
if [[ "$1" == sculpt ]]; then
    "$blender" -b -t 1 --python-exit-code 1 --python "$(blender_path "$source_dir/sculpt_series.py")" -- "$2" "$(blender_path "$output")"
else
    "$blender" -b "$(blender_path "$source_dir/$2.blend")" -t 1 --python-exit-code 1 \
        --python "$(blender_path "$source_dir/../../north/source/export.py")" -- "$(blender_path "$output")"
fi
