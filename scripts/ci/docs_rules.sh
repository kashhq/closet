# shellcheck shell=bash
# closet's extra docs rules, sourced by devkit/bin/docs_check.sh after its standard checks (pair
# shape, size caps, decisions log, retired tools); contract in that script's header. Uses its
# $agents_files (every tracked AGENTS.md, root first-class) and docs_fail.
#
# The area index: the root AGENTS.md is loaded by every session, an area's AGENTS.md only when
# a file in its directory is read (#104), so the root's "### Area index" section is how an agent
# planning work finds an area's doc. Every area doc must be named there in backticks, and every
# `<path>/AGENTS.md` (or CLAUDE.md) the root names anywhere must exist: a stale pointer misleads
# wherever it is (#119). devkit/ is pinned tooling (untracked, so never in $agents_files), not an area.

closet_area_index() {
  awk '
    $0 == "### Area index" { inside = 1; next }
    inside && /^#/ { exit }
    inside { print }
  ' AGENTS.md
}

closet_index=$(closet_area_index)
if [ -z "$closet_index" ]; then
  docs_fail "AGENTS.md has no \"### Area index\" section"
else
  # shellcheck disable=SC2154  # agents_files is set by docs_check.sh, which sources this file
  for closet_doc in ${agents_files[@]+"${agents_files[@]}"}; do
    case "$closet_doc" in AGENTS.md|devkit/*) continue ;; esac
    case "$closet_index" in
      *"\`$closet_doc\`"*) ;;
      *) docs_fail "$closet_doc is not in AGENTS.md's area index" ;;
    esac
  done
fi

# shellcheck disable=SC2016  # the backticks are literal Markdown, not an expansion
while IFS= read -r closet_named; do
  [ -e "$closet_named" ] || docs_fail "AGENTS.md names $closet_named, which does not exist"
done < <(grep -oE '`[A-Za-z0-9_./-]+/(AGENTS|CLAUDE)\.md`' AGENTS.md | tr -d '`' | sort -u)

# The stack as /about and the llms files tell a stranger it (#641): upstream's claims (NestJS,
# hyperscript, client-side cutouts) went stale in the rebuild, and photos are processed on the
# server, which is a privacy fact.
# grep exits 1 for no match and 2 for an unreadable input: only 1 is a pass, so a moved lang.json
# or an emptied public/ cannot turn the guard into a silent no-op.
closet_stale_stack=$(grep -n -i -E 'nestjs|hyperscript|client-side' src/i18n/en/lang.json public/*.txt) && closet_stale_status=0 || closet_stale_status=$?
case "$closet_stale_status" in
  0)
    while IFS= read -r closet_hit; do
      docs_fail "stale stack claim (NestJS, hyperscript or client-side): $closet_hit"
    done <<<"$closet_stale_stack"
    ;;
  1) ;;
  *) docs_fail "stale-stack check could not read src/i18n/en/lang.json or public/*.txt (grep exit $closet_stale_status)" ;;
esac

# An area doc holds invariants, gotchas, who-owns-what and pointers (docs/conventions.md, "What an
# area doc holds", #723). A route table, a statement count and a log sentence are prose copies of
# what a spec pins and the code says; they went stale every PR, so each is refused here. The
# patterns are narrow on purpose: a table row naming an HTTP method and a path, a digit before
# "statements" / "queries" / "round trips" (or a statement-count heading), and a bullet that opens
# with a Logs / Logging lead. What must never be logged is a rule, not a format: it goes on a
# `**Never logged**` bullet, which no pattern here matches. Long reference belongs in a
# `reference.md` beside the doc.
# grep exits 1 for no match and 2 for an unreadable input: only 1 is a pass.
closet_prose_patterns=(
  '^[[:space:]]*\|.*\b(GET|POST|PUT|PATCH|DELETE)\b[^|]*/'
  '(^|[^A-Za-z0-9_`-])[0-9]+(\+[0-9]+)? (SQL )?(statements?|queries|round trips?)\b'
  '^#+ (Statements per run|Round trips)\b'
  '^ *- \*\*(Logs?|Logging|Op lines)\*\*'
)
closet_prose_reasons=(
  "a route table row (the route files and their specs are the source)"
  "a statement count (the recordQueries spec pins it)"
  "a statement-count section"
  "a log sentence (the logger call is the source)"
)
# shellcheck disable=SC2154  # agents_files is set by docs_check.sh, which sources this file
for closet_doc in ${agents_files[@]+"${agents_files[@]}"}; do
  case "$closet_doc" in devkit/*) continue ;; esac
  for closet_i in "${!closet_prose_patterns[@]}"; do
    closet_hits=$(grep -n -E -- "${closet_prose_patterns[$closet_i]}" "$closet_doc") && closet_status=0 || closet_status=$?
    case "$closet_status" in
      0)
        while IFS= read -r closet_hit; do
          docs_fail "$closet_doc:${closet_hit%%:*}: ${closet_prose_reasons[$closet_i]}; an area doc keeps invariants and gotchas (docs/conventions.md#what-an-area-doc-holds)"
        done <<<"$closet_hits"
        ;;
      1) ;;
      *) docs_fail "$closet_doc: the area-prose check could not read it (grep exit $closet_status)" ;;
    esac
  done
done

# The original project's name never comes back (#1225): Closet is MIT since 2026-11-25, every
# inherited line rewritten, and nothing in the tree names where it began, docs/decisions.md
# included (owner, 2026-11-25). The patterns are spelled so that this file does not match itself. git grep exits 1 for no match: only that is a pass.
closet_old_name=$(git grep -n -I -i -E 'libre[ ._-]?closet|lazz[t]ech' ) && closet_old_status=0 || closet_old_status=$?
case "$closet_old_status" in
  0)
    while IFS= read -r closet_hit; do
      docs_fail "names the original project (#1225, docs/conventions.md): ${closet_hit%%:*}"
    done <<<"$closet_old_name"
    ;;
  1) ;;
  *) docs_fail "the original-name check could not run git grep (exit $closet_old_status)" ;;
esac

# docs/stories.md (#1513): one row per user story, `| Story | Area | Spec | Test |`, each tied to
# the test that proves it, or `none` in both cells. A renamed or deleted test must not drop a
# story's proof silently, so each row is held to the tree: the spec file exists, one of its
# lines carries the title (the whole of it, or its first clause up to a `;`) as the string of a live test call (`it(` / `test(` / `.only`, or
# a quoted title alone on the line after a call ending in its open paren, as a long title is
# wrapped; `.skip` and `.fixme` prove nothing), and the area is an area index name. The doc's
# count line states the rows that name a proof and those that say none, so a new row updates it;
# a broken row fails on its own line, never through the count. Titles are matched as fixed
# strings (awk index, never a regex): a title holds no `|` or backtick, which the table cannot carry.
closet_stories=docs/stories.md
if [ ! -f "$closet_stories" ]; then
  docs_fail "$closet_stories is missing (README's Documentation section links it)"
else
  closet_area_names=$(printf '%s\n' "$closet_index" | awk -F'|' '
    /^\|/ { name = $2; gsub(/^ +| +$/, "", name); if (name != "Area" && name !~ /^-+$/) print name }
  ')
  closet_claimed=0
  closet_proven=0
  closet_untested=0
  # One record per table row, fields split by the unit separator (a tab would collapse an empty
  # cell): line, story, area, spec, test, backticks stripped; a row of another width has no area.
  while IFS=$'\x1f' read -r closet_line closet_story closet_area closet_spec closet_test; do
    closet_row="$closet_stories:$closet_line ($closet_story)"
    if [ -z "$closet_area" ]; then
      docs_fail "$closet_row: a row needs four cells: Story, Area, Spec, Test"
      continue
    fi
    # A here-string: under pipefail, grep -q's early exit can SIGPIPE a printf.
    grep -qxF -- "$closet_area" <<<"$closet_area_names" ||
      docs_fail "$closet_row: area \"$closet_area\" is not in AGENTS.md's area index"
    if [ "$closet_spec" = none ] && [ "$closet_test" = none ]; then
      closet_untested=$((closet_untested + 1))
      continue
    fi
    closet_claimed=$((closet_claimed + 1))
    case "$closet_spec" in
      test/*.spec.ts) ;;
      *) docs_fail "$closet_row: spec \"$closet_spec\" is not a test/**/*.spec.ts path, or none in both cells"; continue ;;
    esac
    if [ ! -f "$closet_spec" ]; then
      docs_fail "$closet_row: $closet_spec does not exist"
      continue
    fi
    if [ -z "$closet_test" ] || [ "$closet_test" = none ]; then
      docs_fail "$closet_row: names $closet_spec but no test title"
      continue
    fi
    if CLOSET_TITLE="$closet_test" awk '
      BEGIN { title = ENVIRON["CLOSET_TITLE"]; q = "[\"\047`]" }
      # The title, whole or up to the `;` that ends its first clause, opens the string that follows a live test call on this
      # line, or is the whole string alone on the line after a call that ends in its open paren.
      function whole(s) { return substr(s, 1, length(title)) == title && substr(s, length(title) + 1, 1) ~ "^(" q "|;)$" }
      {
        line = $0
        if (wrapped) { sub(/^[ \t]+/, "", line); if (line ~ "^" q && whole(substr(line, 2))) found = 1 }
        wrapped = 0
        if (line ~ /^[ \t]*(it|test)(\.only)?\([ \t]*/) {
          sub(/^[ \t]*(it|test)(\.only)?\([ \t]*/, "", line)
          if (line == "") wrapped = 1
          else if (line ~ "^" q && whole(substr(line, 2))) found = 1
        }
      }
      END { exit !found }
    ' "$closet_spec"; then
      closet_proven=$((closet_proven + 1))
    else
      docs_fail "$closet_row: $closet_spec has no live test titled \"$closet_test\" (whole or up to a \`;\`, in an it/test call; skip and fixme do not count)"
    fi
  done < <(awk '
    function cell(s) { gsub(/^ +| +$/, "", s); gsub(/^`|`$/, "", s); return s }
    /^\| / && $0 !~ /^\| Story \|/ && $0 !~ /^\| -/ {
      n = split($0, c, "|")
      if (n != 6) { printf "%d\037%s\n", NR, cell(c[2]); next }
      printf "%d\037%s\037%s\037%s\037%s\n", NR, cell(c[2]), cell(c[3]), cell(c[4]), cell(c[5])
    }
  ' "$closet_stories")
  closet_count_line="**Count: $((closet_claimed + closet_untested)) stories, $closet_claimed proven, $closet_untested with no test.**"
  grep -qxF -- "$closet_count_line" "$closet_stories" ||
    docs_fail "$closet_stories: its count line must read $closet_count_line"
  report stories "$closet_stories: $closet_proven proven, $closet_untested none"
  quiet || echo "docs-check: stories: $closet_proven proven, $closet_untested none ($closet_stories)"
fi
