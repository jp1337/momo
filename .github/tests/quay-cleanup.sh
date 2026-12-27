#!/usr/bin/env bash
# Offline regression test: run the workflow step itself, with no registry access.
set -euo pipefail
cd "$(dirname "$0")/../.."
step=$(awk '/- name: .*Quay.io$/ {quay=1} quay && /run: \|/ {body=1; next}
  body && /^        [^ ]/ {exit} body {sub(/^          /, ""); print}' \
  .github/workflows/cleanup-images.yml)
[[ $step == *'skopeo delete'* ]]
export QUAY_USERNAME=test QUAY_TOKEN=test
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export work
curl() {
  case "$*" in
    *'&page=1&'*) cat "$work/first" ;;
    *'&page=2&'*)
      if [[ -f $work/change && -f $work/seen ]]; then
        cat "$work/change"
      else
        touch "$work/seen"
        cat "$work/second"
      fi
      ;;
    *) return 1 ;;
  esac
}
skopeo() { echo "$1 ${!#}" >> "$work/deletes"; }
export -f curl skopeo

# Old sha-e48bb9e on page one, release aliases only visible on page two.
jq -n '
  def tag($i): {name: ("sha-" + ("0000000" + ($i|tostring))[-7:]), start_ts: $i,
    is_manifest_list: true, manifest_digest: ("sha256:" + ("a" * 62) + ("0" + ($i|tostring))[-2:])};
  {has_additional:true, tags: ([range(12;2;-1) | tag(.)] + [tag(2) + {name:"sha-e48bb9e"}])}
' > "$work/first"
jq '.tags[-1] as $old | {has_additional:false, tags:[ $old + {name:"0.11.2"}, $old + {name:"0.11"} ]}' \
  "$work/first" > "$work/second"
bash -c "$step"
[[ ! -s $work/deletes ]] || { cat "$work/deletes"; exit 1; }

# Any non-SHA alias, retained SHA, or non-index protects the digest.
for alias in latest staging; do
  jq --arg name "$alias" '.tags[-1].name = $name | .tags = [.tags[-1]] | .has_additional = false' \
    "$work/first" > "$work/second"
  bash -c "$step"
  [[ ! -s $work/deletes ]]
done
jq '.tags = [.tags[0] + {name:"sha-aaaaaaa", start_ts:1},
             .tags[-1] + {name:"sha-bbbbbbb", is_manifest_list:false}] | .has_additional = false' \
  "$work/first" > "$work/second"
bash -c "$step"
[[ ! -s $work/deletes ]]

# Two old aliases are deleted once by digest. A new alias at recheck vetoes it.
jq '.tags = [.tags[-1] + {name:"sha-aaaaaaa", start_ts:1}] | .has_additional = false' \
  "$work/first" > "$work/second"
digest=$(jq -r '.tags[-1].manifest_digest' "$work/first")
bash -c "$step"
[[ $(cat "$work/deletes") == "delete docker://quay.io/jp1337/momo@$digest" ]]
rm "$work/deletes" "$work/seen"
jq '.tags[0].name = "latest"' "$work/second" > "$work/change"
bash -c "$step"
[[ ! -s $work/deletes ]]
rm "$work/change"

# Bad or incomplete inventory must fail the step BEFORE any deletion.
for filter in 'empty' 'del(.has_additional)' 'del(.tags[0].manifest_digest)' '.tags[0].name = "sha-e48bb9e"'; do
  mv "$work/second" "$work/good"
  jq "$filter" "$work/good" > "$work/second"
  if bash -c "$step" 2>"$work/error"; then echo "Accepted bad page: $filter"; exit 1; fi
  [[ ! -s $work/deletes ]]
  mv "$work/good" "$work/second"
done
echo 'Quay cleanup regression tests passed.'
