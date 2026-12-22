import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { RepoClient } from "../../src/lib/repo-client.js";
import { registerPackageTools } from "../../src/tools/packages.js";
import { registerProjectTools } from "../../src/tools/project.js";
import { clearHardwareDataCache } from "../../src/lib/hardware-data.js";
import { clearSelectableCache } from "../../src/lib/hardware-support.js";
import { TARGETS, DEVICES } from "../lib/hardware-fixture.js";
import * as feedsAndLockfile from "../../src/resources/feeds-and-lockfile.js";

const pkg = (name: string) => ({
  name,
  summary: "",
  description: "",
  version: "1",
  release: "r0",
  arch: "armv8a",
  repo: "target/armv8a",
  href: "",
  feed: "avocado",
});

class CoverageRepo extends RepoClient {
  override async getTargetsConfig() {
    return { qemuarm64: ["target/armv8a"] };
  }
  override async fetchTargetPackages() {
    return { packages: [pkg("curl"), pkg("jq")], errors: [], notChecked: [] };
  }
}

async function connect(repo: RepoClient) {
  const server = new McpServer({ name: "avocado-os", version: "test" });
  registerPackageTools(server, repo);
  registerProjectTools(server, repo);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(c), server.connect(s)]);
  return client;
}

// Serves the docs hardware fixture and records every other URL, so a test can
// assert it reached no network.
async function offline<T>(
  run: (unexpected: string[]) => Promise<T>,
): Promise<T> {
  const realFetch = globalThis.fetch;
  const unexpected: string[] = [];
  clearHardwareDataCache();
  clearSelectableCache();
  globalThis.fetch = (async (url: RequestInfo | URL) => {
    const u = String(url);
    if (u.endsWith("targets.json")) {
      return new Response(JSON.stringify(TARGETS), { status: 200 });
    }
    if (u.endsWith("devices.json")) {
      return new Response(JSON.stringify({ devices: DEVICES }), {
        status: 200,
      });
    }
    unexpected.push(u);
    throw new Error(`unexpected network call: ${u}`);
  }) as typeof fetch;
  try {
    return await run(unexpected);
  } finally {
    globalThis.fetch = realFetch;
    clearHardwareDataCache();
    clearSelectableCache();
  }
}

async function coverage(names: string[], listForm = false) {
  const client = await connect(new CoverageRepo());
  const res = await client.callTool({
    name: "check-package-coverage",
    arguments: {
      ...(listForm ? { targets: ["qemuarm64"] } : { target: "qemuarm64" }),
      release: "2026",
      channel: "edge",
      dependencies: names.map((name) => ({ name, queries: [name] })),
    },
  });
  return {
    res,
    text: (res.content as { text: string }[])[0].text,
    sc: res.structuredContent as {
      summary: unknown;
      results: unknown[];
      localPackagePointer?: string;
    },
  };
}

const SECTION = "Using a locally built package";
const POINTER = new RegExp(
  `"${SECTION}"[^\\n]*\`${feedsAndLockfile.URI.replace(/[/.]/g, "\\$&")}\``,
);
const CANNOT_USE = /cannot be used|can't be used|not usable|unusable/i;

// Captured from check-package-coverage and add-package-to-extension before the
// pointer was added (same stubs, same arguments).
const PRE_ABSENT_SUMMARY = {
  total: 1,
  present: 0,
  missing: 1,
  notChecked: 0,
  coveragePercent: 0,
  exact: 0,
  strong: 0,
  fuzzy: 0,
  candidates: 1,
};
const PRE_ABSENT_RESULTS = [
  {
    name: "curlx",
    // The in-memory transport keeps the undefined key the JSON probe dropped.
    ecosystem: undefined,
    status: "missing",
    confidence: null,
    match: null,
    matchedQuery: null,
    alternatives: ["curl"],
    nearMatches: ["curl"],
    candidates: [],
  },
];
const PRE_PRESENT_TEXT =
  "# check-package-coverage\n\n**Target:** `qemuarm64`\n**Feed:** `https://repo.avocadolinux.org/2026/edge` \u2014 release `2026` (tool argument `release`), channel `edge` (tool argument `channel`)\n**Repo URL:** `https://repo.avocadolinux.org` (default, not overridden)\n**Coverage:** 100% confirmed (1/1 present)\n**Missing:** 0\n\n| Dependency | Ecosystem | Status | Feed package | Version | Confidence | Near matches and candidates |\n|---|---|---|---|---|---|---|\n| curl | \u2014 | \u2705 | `curl` | 1 | exact | \u2014 |\n\n_Coverage counts exact package names only. Near matches and candidates are leads for a maintainer to check; they are not coverage. Missing rows need upstream research (see the `/package-coverage` flow)._";
const PRE_ABSENT_TEXT_PREFIX =
  "**Coverage:** 0% confirmed (0/1 present); 1 missing has near matches or candidates to check\n**Missing:** 1\n";
const PRE_ADD_TEXT_TAIL =
  "No package named `curlx` found in this feed for any of [`qemuarm64`].\n\nDid you mean one of: `curl`?";

test("the pointer names a section the feeds-and-lockfile resource contains", () => {
  assert.match(feedsAndLockfile.CONTENT, new RegExp(`^### ${SECTION}$`, "m"));
});

test("coverage of an absent package points at the locally built route and keeps its verdict", async () => {
  await offline(async (unexpected) => {
    const { res, text, sc } = await coverage(["curlx"]);
    assert.notEqual(res.isError, true);
    assert.deepEqual(sc.summary, PRE_ABSENT_SUMMARY);
    assert.deepEqual(sc.results, PRE_ABSENT_RESULTS);
    assert.ok(text.includes(PRE_ABSENT_TEXT_PREFIX));
    assert.match(text, POINTER);
    assert.doesNotMatch(text, CANNOT_USE);
    assert.deepEqual(unexpected, []);
  });
});

// A client may show the model only structuredContent, so the pointer in the
// text alone is never read.
for (const listForm of [false, true]) {
  const form = listForm ? "targets list" : "single target";

  test(`coverage of an absent package carries the pointer in structuredContent (${form})`, async () => {
    await offline(async (unexpected) => {
      const { sc } = await coverage(["curl", "curlx"], listForm);
      assert.match(sc.localPackagePointer ?? "", POINTER);
      assert.deepEqual(unexpected, []);
    });
  });

  test(`coverage of a present package has no pointer in structuredContent (${form})`, async () => {
    await offline(async (unexpected) => {
      const { sc } = await coverage(["curl"], listForm);
      assert.ok(!("localPackagePointer" in sc));
      assert.deepEqual(unexpected, []);
    });
  });
}

test("coverage of a present package carries no pointer and is unchanged", async () => {
  await offline(async (unexpected) => {
    const { text } = await coverage(["curl"]);
    assert.equal(text, PRE_PRESENT_TEXT);
    assert.ok(!text.includes(SECTION));
    assert.deepEqual(unexpected, []);
  });
});

test("add-package-to-extension for an absent package points at the locally built route and still reports not found", async () => {
  class SearchRepo extends RepoClient {
    override async searchPackages() {
      return {
        totalMatches: 1,
        results: [{ ...pkg("curl"), score: 50 }],
        errors: [],
        notChecked: [],
      };
    }
  }
  await offline(async (unexpected) => {
    const client = await connect(new SearchRepo());
    const res = await client.callTool({
      name: "add-package-to-extension",
      arguments: {
        yaml: "extensions:\n  app:\n    types: [sysext]\n",
        extension: "app",
        packageName: "curlx",
        targets: ["qemuarm64"],
      },
    });
    const text = (res.content as { text: string }[])[0].text;
    assert.match(text, /^# add-package-to-extension failed\n/);
    assert.ok(text.includes(PRE_ADD_TEXT_TAIL));
    assert.match(text, POINTER);
    assert.doesNotMatch(text, CANNOT_USE);
    assert.deepEqual(unexpected, []);
  });
});
