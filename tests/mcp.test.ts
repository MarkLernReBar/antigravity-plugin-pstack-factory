import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/mcp-server.js";

test("MCP App server exposes UI resource, aux_pane/global entrypoints, and runs live demo sandbox", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pstack-factory-mcp-"));
  const { server } = await createServer(dataDir);
  const client = new Client({ name: "mcp-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // 1. Verify UI resource serves bundled HTML with MCP App MIME type
    const res = await client.readResource({ uri: "ui://pstack-factory/app.html" });
    assert.equal(res.contents.length, 1);
    const first = res.contents[0] as { mimeType?: string; text?: string };
    assert.equal(first.mimeType, "text/html;profile=mcp-app");
    assert.ok((first.text ?? "").includes("<div id=\"root\"></div>"));
    assert.ok((first.text ?? "").length > 5000, "Expected bundled React app HTML");

    // 2. Verify tools + Antigravity entrypoints on factory_open
    const { tools } = await client.listTools();
    const openTool = tools.find((t) => t.name === "factory_open") as
      | { _meta?: Record<string, unknown> }
      | undefined;
    assert.ok(openTool, "factory_open tool must be registered");
    const agyMeta = openTool._meta?.["com.google.antigravity/ui"] as
      | { entrypoints?: Array<{ type: string; title?: string }> }
      | undefined;
    const types = (agyMeta?.entrypoints ?? []).map((e) => e.type);
    assert.ok(types.includes("aux_pane"), "factory_open must declare aux_pane entrypoint");
    assert.ok(types.includes("global"), "factory_open must declare global entrypoint");

    // 3. Call factory_open with empty args {} (required by Antigravity entrypoint launch)
    const openRes = await client.callTool({ name: "factory_open", arguments: {} });
    assert.notEqual(openRes.isError, true);
    const openSc = openRes.structuredContent as { pstackHealth?: { ok: boolean } };
    assert.equal(openSc.pstackHealth?.ok, true);

    // 4. Create live demo sandbox via app-only tool and verify full bisection + A/B state
    const demoRes = await client.callTool({ name: "app_create_demo", arguments: {} });
    assert.notEqual(demoRes.isError, true, JSON.stringify(demoRes.content));
    const demoSc = demoRes.structuredContent as {
      activeRepo?: {
        principles: unknown[];
        goals: unknown[];
        tasks: unknown[];
        counts: {
          landedCommits: number;
          evictedCommits: number;
          pendingQueue: number;
          shippedSkills: number;
          droppedSkills: number;
        };
      };
    };
    assert.ok(demoSc.activeRepo, "Demo sandbox should set activeRepo");
    assert.equal(demoSc.activeRepo.principles.length, 3);
    assert.equal(demoSc.activeRepo.goals.length, 3);
    assert.equal(demoSc.activeRepo.tasks.length, 4);
    assert.equal(demoSc.activeRepo.counts.landedCommits, 2);
    assert.equal(demoSc.activeRepo.counts.evictedCommits, 1);
    assert.equal(demoSc.activeRepo.counts.pendingQueue, 1);
    assert.equal(demoSc.activeRepo.counts.shippedSkills, 1);
    assert.equal(demoSc.activeRepo.counts.droppedSkills, 1);

    // 5. Verify seat validation and blinding leak scanner via app tools
    const badSeat = await client.callTool({
      name: "app_validate_seats",
      arguments: {
        builderA: "m1",
        builderB: "m2",
        reviewer1: "m1",
        reviewer2: "m4",
      },
    });
    assert.equal((badSeat.structuredContent as { ok: boolean }).ok, false);

    const leakCheck = await client.callTool({
      name: "app_check_blinding",
      arguments: { text: "Score this benchmark candidate" },
    });
    assert.equal((leakCheck.structuredContent as { ok: boolean }).ok, false);
  } finally {
    await client.close();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});
