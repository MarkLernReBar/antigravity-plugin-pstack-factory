#!/usr/bin/env sh
# Git pre-push hook enforcing: "merge queue is the only way into main (no direct pushes)".
# Install: cp pre-push-no-direct-main.sh .git/hooks/pre-push && chmod +x .git/hooks/pre-push
set -eu

protected_ref="refs/heads/main"

while read -r local_ref local_sha remote_ref remote_sha; do
  if [ "$remote_ref" = "$protected_ref" ]; then
    ticket="${PSTACK_FACTORY_QUEUE_TICKET:-}"
    if [ -z "$ticket" ] || [ ! -f "$ticket" ]; then
      echo "BLOCKED: direct push to main is disabled. Land commits through pstack-factory merge-queue." >&2
      exit 1
    fi
    if ! node -e '
      const fs = require("node:fs");
      const receipt = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const expectedSha = process.argv[2];
      const platforms = ["linux", "macos", "windows"];
      const ok = receipt.status === "LANDED"
        && receipt.landingSha === expectedSha
        && platforms.every((p) => receipt.osResults?.[p]?.status === "PASS" && receipt.osResults?.[p]?.sha === expectedSha);
      if (!ok) {
        console.error("BLOCKED: merge queue receipt invalid or SHA mismatch for", expectedSha);
        process.exit(1);
      }
    ' "$ticket" "$local_sha"; then
      exit 1
    fi
  fi
done

exit 0
