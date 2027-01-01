#!/usr/bin/env bash
# Counts the lines in the tree that the owner did not write (#1225). Closet began from another
# project's code and could be relicensed MIT only once none of its expression was left: only a
# copyright holder can relicense. This script is the proof; `make upstream-check` runs it.
#
# Upstream, defined by ancestry (#1234): a line whose `git blame -w -M -C -C -C` commit is the fork
# point in scripts/ci/upstream_base or one of its ancestors. Never by author: a bot or contributor
# commit after the fork is not upstream, and counting it so would put the owner's own code in the
# rewrap corpus. -w ignores whitespace edits, -M
# follows lines moved within a file and -C -C -C lines copied from any file in any commit (one -C
# looks only at files the same commit changed), so reformatting, moving or copying an inherited
# line does not make it the owner's; only new expression does.
# Rewrapped lines: blame matches whole lines, so a line a formatter split or joined, text kept
# verbatim inside a new wrapper, or a line retyped from a deleted file is credited to the owner.
# scripts/upstream-rewraps.ts, the second pass, catches those by text: a post-fork line of 40 or
# more characters found anywhere in the blobs of the fork point and its ancestors, whitespace and line breaks
# ignored, or two or three adjacent post-fork lines that join into one whole upstream line, counts
# as upstream too (that file says why). No .git-blame-ignore-revs: the history is
# squash-merged, so no commit is format-only (every one that rewrapped also changed content), and
# an ignored commit's new lines would go to its parents. If a format-only commit ever lands (a
# formatter run over the tree, alone), list it in a .git-blame-ignore-revs and pass the file here
# with --ignore-revs-file.
# Substantive only: a line with no letter or digit (blank, a lone brace, `);`) carries no
# expression and cannot be re-authored, so it is not counted.
# Exempt: a line in scripts/ci/upstream_exempt.txt, which lists, per file, the inherited lines
# that are facts rather than expression (a syntax keyword, a dependency's name, a one-word label,
# a month's name) and so cannot be written another way; that file says why for each group. An
# entry that no longer matches an inherited line fails the run, so the list only shrinks. A path
# of `*` is any file (that file's header says when).
#
# Blames HEAD, so commit first. Text files only (grep -I skips binaries). Generated files are
# skipped, their source being blamed instead: the lockfile, and drizzle-kit's snapshots (written
# from src/db/schema.ts, never edited, immutable once shipped; -C -C -C finds the column names
# every later snapshot repeats from the first, which are the schema's, not anyone's expression).
# Post-fork lines by someone other than OWNER_EMAILS (a bot, a contributor) are the owner's
# responsibility: counted and listed as `post-fork\t<n>\t<file>`, never failing the run.
# Output: `<upstream>\t<total>\t<file>` per file with any, `rewrapped\t<file>:<n>\t<text>` per
# line the second pass finds, then the UPSTREAM summary; exit 1 while any remain or an exemption
# is stale. Minutes over the whole tree, so it is in no tier: the blames run in parallel, niced,
# UPSTREAM_JOBS at a time (default half the CPUs).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

# Space-separated; only classifies the post-fork other-author report. Both are the owner's GitHub account's
# no-reply addresses: the id-prefixed one GitHub stamps on squash merges, and the plain one a
# local checkout's commits may carry before the merge.
OWNER_EMAILS='8147664+kashhq@users.noreply.github.com kashhq@users.noreply.github.com'
EXEMPT=scripts/ci/upstream_exempt.txt
BASE_FILE=scripts/ci/upstream_base
jobs=${UPSTREAM_JOBS:-$((($(getconf _NPROCESSORS_ONLN) + 1) / 2))}

# Both passes' reading of $EXEMPT, prefixed to their awk programs.
EXEMPT_AWK='
  function load_exempt(    line) {
    while ((getline line < exempt_file) > 0)
      if (line !~ /^#/ && index(line, "\t")) allowed[line] = 1
  }
  # The entry that exempts this text in this file, the file'\''s own before a `*` one; "" for none.
  function exemption(file, text) {
    if ((file "\t" text) in allowed) return file "\t" text
    if (("*\t" text) in allowed) return "*\t" text
    return ""
  }
'

# A 0 proves something only over the whole history: a shallow clone blames every line to its
# boundary commit, and a clone without the fork point has nothing to compare against.
if [ "$(git rev-parse --is-shallow-repository)" = true ]; then
  echo "upstream-check: shallow clone; run git fetch --unshallow first" >&2
  exit 2
fi
base=$(grep -v '^#' "$BASE_FILE" | tr -d '[:space:]')
if ! git cat-file -e "$base^{commit}" 2>/dev/null; then
  echo "upstream-check: fork point $base ($BASE_FILE) is not in this clone, so nothing to check against" >&2
  exit 2
fi
git merge-base --is-ancestor "$base" HEAD || {
  echo "upstream-check: fork point $base is not an ancestor of HEAD" >&2
  exit 2
}

ancestors=$(mktemp)
git rev-list "$base" > "$ancestors"
matched=$(mktemp)
files=$(mktemp)
blames=$(mktemp -d)
owned=$(mktemp)
rewrapped=$(mktemp)
counts=$(mktemp)
trap 'rm -rf "$ancestors" "$matched" "$files" "$blames" "$owned" "$rewrapped" "$counts"' EXIT

upstream_total=0
upstream_files=0
post_fork_total=0
exempt_total=0
while IFS= read -r -d '' file; do
  if [ ! -f "$file" ] || ! grep -Iq . "$file"; then continue; fi
  printf '%s\0' "$file"
done < <(git ls-files -z -- ':!package-lock.json' ':!drizzle/meta/*_snapshot.json') > "$files"

# Each blame goes to its own file, at the tracked file's path under $blames, never to a pipe: a
# failed blame must stop the run, never read as a clean file. A failing child makes xargs fail.
# shellcheck disable=SC2016 # $1 and $2 are the child shell's.
if ! nice xargs -0 -P "$jobs" -n1 bash -c '
  out=$1/$2
  mkdir -p "${out%/*}" && git blame --line-porcelain -w -M -C -C -C HEAD -- "$2" > "$out" && exit 0
  echo "upstream-check: git blame failed for $2" >&2
  exit 1
' blame "$blames" < "$files"; then
  echo "upstream-check: blaming the tree failed, so nothing was checked" >&2
  exit 2
fi

while IFS= read -r -d '' file; do
  read -r upstream exempt total other < <(awk \
    -v owners="$OWNER_EMAILS" -v ancestors="$ancestors" -v exempt_file="$EXEMPT" -v file="$file" -v matched="$matched" \
    -v owned="$owned" "$EXEMPT_AWK"'
    function trim(s) { sub(/^[[:space:]]+/, "", s); sub(/[[:space:]]+$/, "", s); return s }
    BEGIN {
      while ((getline sha < ancestors) > 0) inherited[sha] = 1
      n = split(owners, list, " "); for (i = 1; i <= n; i++) owner["<" list[i] ">"] = 1
      load_exempt()
    }
    !/^\t/ && length($1) == 40 && $1 ~ /^[0-9a-f]+$/ { commit = $1; next }
    /^author-mail / { mail = $2; next }
    /^\t/ {
      total++
      text = trim(substr($0, 2))
      if (text !~ /[[:alnum:]]/) next
      if (!(commit in inherited)) {
        if (!(mail in owner)) other++
        # A `*` entry of the exemption file is an inherited line behind punctuation the second pass
        # trims off (a path entry keeps its path), so that pass would report the entry itself.
        if (!(file == exempt_file && index(text, "*\t") == 1)) print file "\t" total "\t" text >> owned
        next
      }
      entry = exemption(file, text)
      if (entry != "") { exempt++; print entry >> matched } else upstream++
    }
    END { printf "%d %d %d %d\n", upstream, exempt, total, other }
  ' "$blames/$file")
  exempt_total=$((exempt_total + exempt))
  if [ "$other" -gt 0 ]; then
    printf 'post-fork\t%d\t%s\n' "$other" "$file"
    post_fork_total=$((post_fork_total + other))
  fi
  if [ "$upstream" -gt 0 ]; then
    printf '%d\t%d\t%s\n' "$upstream" "$total" "$file"
    upstream_total=$((upstream_total + upstream))
    upstream_files=$((upstream_files + 1))
  fi
done < "$files"

# The second pass over every owner line at once: its corpus is built once per run.
node -r ts-node/register/transpile-only scripts/upstream-rewraps.ts "$owned" "$base" > "$rewrapped"
# A rewrapped line answers to the same exemptions; each finding prints as `rewrapped\t<file>:<n>\t<text>`.
awk -v exempt_file="$EXEMPT" -v matched="$matched" -v counts="$counts" "$EXEMPT_AWK"'
  BEGIN { load_exempt() }
  {
    split($0, field, "\t")
    text = substr($0, length(field[1]) + length(field[2]) + 3)
    entry = exemption(field[1], text)
    if (entry != "") { exempt++; print entry >> matched; next }
    upstream++
    print "rewrapped\t" field[1] ":" field[2] "\t" text
  }
  END { printf "%d %d\n", upstream, exempt > counts }
' "$rewrapped"
read -r rewrap_upstream rewrap_exempt < "$counts"
upstream_total=$((upstream_total + rewrap_upstream))
exempt_total=$((exempt_total + rewrap_exempt))

stale=$(comm -23 <(grep -v '^#' "$EXEMPT" | grep $'\t' | sort -u) <(sort -u "$matched"))
if [ -n "$stale" ]; then
  echo "upstream-check: $EXEMPT has entries no inherited line matches any more; delete them:" >&2
  printf '%s\n' "$stale" >&2
fi

echo "UPSTREAM $upstream_total substantive line(s) ($rewrap_upstream rewrapped) in $upstream_files file(s) by blame; $exempt_total exempt ($EXEMPT); $post_fork_total post-fork other-author line(s), not counted"
[ "$upstream_total" -eq 0 ] && [ -z "$stale" ]
