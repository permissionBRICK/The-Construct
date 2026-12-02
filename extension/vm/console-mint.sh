# Mints a browser viewer link for {{target}}: its one line goes to stdout. The console forwards
# (`construct expose --list`, label "Guest console") are named on stderr before and after, so the
# device can tell a forward this run created from one it reused and close only its own on a failure.
set -u
console_forwards() { construct expose --list 2>/dev/null | awk '$5 == "Guest" && $6 == "console" { print $1, $NF }'; }
console_forwards | while read -r id url; do echo "CONSOLE_FORWARD_BEFORE=$id" >&2; done
construct vm console {{target}} --web
rc=$?
console_forwards | while read -r id url; do echo "CONSOLE_FORWARD=$id $url" >&2; done
exit "$rc"
