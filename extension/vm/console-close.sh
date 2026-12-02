# Closes console forwards by id (the device names only forwards it found in `construct expose --list`).
rc=0
for id in {{forwardIds}}; do
  construct expose --close "$id" >/dev/null || rc=1
done
exit "$rc"
