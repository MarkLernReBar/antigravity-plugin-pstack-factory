#!/usr/bin/env sh
# Git pre-push hook enforcing: "merge queue is the only way into main (no direct pushes)".
# Verifies that PSTACK_FACTORY_QUEUE_TICKET points to an HMAC-signed receipt inside
# .pstack-factory/queue/receipts/ whose landingSha and 3-OS exitCode=0 PASS verdicts match.
set -eu

repo_root="$(git rev-parse --show-toplevel)"

while read -r local_ref local_sha remote_ref remote_sha; do
  if ! node -e '
    const crypto = require("node:crypto");
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");

    const repoRoot = fs.realpathSync(process.argv[1]);
    const remoteRef = process.argv[2];
    const expectedSha = process.argv[3];
    const ticketEnv = process.env.PSTACK_FACTORY_QUEUE_TICKET || "";

    let mainBranch = "main";
    const statePath = path.join(repoRoot, ".pstack-factory", "queue", "state.json");
    if (fs.existsSync(statePath)) {
      try {
        const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
        if (st && typeof st.mainBranch === "string" && st.mainBranch.trim()) {
          mainBranch = st.mainBranch.trim();
        }
      } catch {}
    }

    if (remoteRef !== `refs/heads/${mainBranch}`) {
      process.exit(0);
    }

    if (!ticketEnv || !fs.existsSync(ticketEnv)) {
      console.error(`BLOCKED: direct push to ${mainBranch} is disabled. Land commits through pstack-factory merge-queue.`);
      process.exit(1);
    }

    const receiptsDir = path.join(repoRoot, ".pstack-factory", "queue", "receipts");
    if (!fs.existsSync(receiptsDir)) {
      console.error("BLOCKED: repository has no merge-queue receipts directory.");
      process.exit(1);
    }

    const realReceipts = fs.realpathSync(receiptsDir);
    const realTicket = fs.realpathSync(ticketEnv);
    const rel = path.relative(realReceipts, realTicket);
    if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      console.error("BLOCKED: PSTACK_FACTORY_QUEUE_TICKET must reside inside .pstack-factory/queue/receipts/.");
      process.exit(1);
    }

    const canonicalJson = (value) => {
      if (value === null || typeof value !== "object") return JSON.stringify(value);
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
      const keys = Object.keys(value).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
    };

    const keyPath = (process.env.PSTACK_FACTORY_SIGNING_KEY_FILE || "").trim()
      || path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "pstack-factory", "signing.key");
    if (!fs.existsSync(keyPath)) {
      console.error("BLOCKED: missing pstack-factory signing key.");
      process.exit(1);
    }
    const keyHex = fs.readFileSync(keyPath, "utf8").trim();

    const receipt = JSON.parse(fs.readFileSync(realTicket, "utf8"));
    const { digest, ...payload } = receipt;
    const expectedDigest = crypto
      .createHmac("sha256", Buffer.from(keyHex, "hex"))
      .update(canonicalJson(payload))
      .digest("hex");

    const digestOk =
      typeof digest === "string" &&
      digest.length === expectedDigest.length &&
      crypto.timingSafeEqual(Buffer.from(digest, "utf8"), Buffer.from(expectedDigest, "utf8"));

    const allowed = new Set(["linux", "macos", "windows"]);
    const rawPlatforms = Array.isArray(receipt.requiredPlatforms) && receipt.requiredPlatforms.length > 0
      ? receipt.requiredPlatforms
      : ["linux", "macos", "windows"];
    const platforms = Array.from(new Set(rawPlatforms.map((p) => String(p).toLowerCase())));
    const platformsValid = platforms.length > 0 && platforms.every((p) => allowed.has(p));
    const osOk = platformsValid && platforms.every((p) => {
      const entry = receipt.osResults?.[p];
      return entry && entry.status === "PASS" && entry.sha === expectedSha && Number(entry.exitCode) === 0;
    });

    if (receipt.version !== 2 || receipt.status !== "LANDED" || receipt.landingSha !== expectedSha || !digestOk || !osOk) {
      console.error("BLOCKED: merge queue receipt invalid, forged, or SHA/exitCode mismatch for", expectedSha);
      process.exit(1);
    }
  ' "$repo_root" "$remote_ref" "$local_sha"; then
    exit 1
  fi
done

exit 0
