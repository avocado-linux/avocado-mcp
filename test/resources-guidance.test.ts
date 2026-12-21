import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readFileSync } from "fs";
import { parse } from "yaml";

import { registerSkillResources } from "../src/tools/resources.js";
import { registerPrompts } from "../src/tools/prompts.js";
import {
  CLI_VERSION,
  OPTIONS as CLI_OPTIONS,
} from "./fixtures/avocado-cli-1.3.0-options.js";

// Reads a skill resource's text through an in-memory server, the way a model
// client does. Later guidance tests append to this file and reuse the helper.
async function readResource(uri: string): Promise<string> {
  const server = new McpServer({ name: "avocado-os", version: "test" });
  registerSkillResources(server);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(c), server.connect(s)]);
  try {
    const { contents } = await client.readResource({ uri });
    return contents
      .map((item) => ("text" in item ? String(item.text) : ""))
      .join("\n");
  } finally {
    await client.close();
  }
}

test("upstream sources does not mark kernel configuration as requiring Yocto", async () => {
  const text = await readResource("avocado://skills/upstream-sources");
  const row = text
    .split("\n")
    .find((line) => line.startsWith("| Kernel configuration"));
  assert.ok(row, "kernel configuration row is present");
  assert.doesNotMatch(row, /\*\*Yes\*\*/);
  assert.match(row, /\| No \|/);
  assert.match(text, /kernel\.compile/);
  assert.doesNotMatch(text, /jetson-orin-nano-devkit/);
  assert.doesNotMatch(text, /It does not produce them/);
  assert.doesNotMatch(text, /kernel configuration change needs Yocto/);
});

test("package coverage names the SDK route before a recipe ticket", async () => {
  const text = await readResource("avocado://skills/package-coverage");
  const compile = text.indexOf("sdk compile");
  const pkg = text.indexOf("sdk package");
  const ext = text.indexOf("ext package");
  assert.ok(compile >= 0, "names sdk compile");
  assert.ok(pkg >= 0, "names sdk package");
  assert.ok(ext >= 0, "names avocado ext package");
  const recipe = text.search(
    /OpenEmbedded|Yocto recipe|feed request|feed-request/,
  );
  assert.ok(recipe >= 0, "still mentions the recipe or feed request route");
  const step = text.indexOf("Packaging signal");
  assert.ok(step >= 0, "has the packaging signal step");
  const stepText = text.slice(step);
  const firstRecipe = stepText.search(/OpenEmbedded|Yocto recipe|feed request/);
  for (const command of ["sdk compile", "sdk package", "ext package"]) {
    const at = stepText.indexOf(command);
    assert.ok(at >= 0, `the packaging step names ${command}`);
    assert.ok(at < firstRecipe, `${command} comes before the recipe route`);
  }
  assert.doesNotMatch(text, /jetson-orin-nano-devkit/);
  assert.match(text, /2024\/edge/);
});

test("package coverage describes candidates and near matches and no optimistic count", async () => {
  const text = await readResource("avocado://skills/package-coverage");
  assert.match(text, /nearMatches/);
  assert.match(text, /candidates/);
  assert.match(text, /not the requested package/);
  assert.doesNotMatch(text, /optimistic/i);
  assert.doesNotMatch(text, /\b(fuzzy|strong)\b/i);
});

test("application development names the SDK route before vendoring", async () => {
  const text = await readResource("avocado://skills/app-development");
  const vendor = text.search(/vendor/i);
  assert.ok(vendor >= 0, "still mentions vendoring");
  assert.ok(
    text.indexOf("sdk compile") >= 0 && text.indexOf("sdk compile") < vendor,
  );
  assert.ok(
    text.indexOf("sdk package") >= 0 && text.indexOf("sdk package") < vendor,
  );
  assert.ok(
    text.indexOf("ext package") >= 0 && text.indexOf("ext package") < vendor,
  );
});

test("feeds resource has the distro feeds list form and the overlay recipe", async () => {
  const text = await readResource("avocado://skills/feeds-and-lockfile");
  assert.match(text, /distro\.feeds: \[/);
  assert.match(text, /Using a locally built package/);
  assert.match(text, /sdk package/);
  // The recipe keeps the caveat that a local RPM replacing a distro-feed
  // package is unconfirmed, carries no test-run log or bakar mention, and
  // tells the reader to unlock after the local feed changes.
  assert.match(
    text,
    /replacing a package the distro feed also carries is not\s+confirmed/,
  );
  assert.doesNotMatch(text, /Confirmed with a local `path:` feed/);
  assert.doesNotMatch(text, /bakar/i);
  assert.match(text, /avocado unlock/);
  assert.doesNotMatch(text, /not yet verified/i);
});

test("the package-coverage prompt matches the exact-only tool and names no old tiers", async () => {
  const server = new McpServer({ name: "avocado-os", version: "test" });
  registerPrompts(server);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(c), server.connect(s)]);
  try {
    const res = await client.getPrompt({
      name: "package-coverage",
      arguments: {},
    });
    const text = (res.messages[0].content as { text: string }).text;
    assert.match(text, /check-package-coverage/);
    assert.doesNotMatch(text, /\b(fuzzy|strong)\b/i);
  } finally {
    await client.close();
  }
});

test("config yaml guide shows the vendored CLI template", async () => {
  // The guide says its block is what `avocado init` writes. `npm run
  // sync-schema` updates only the vendored file, so this test fails when
  // a sync changes the template and the guide still shows the old values.
  const text = await readResource("avocado://skills/config-yaml-guide");
  const block = text.match(
    /## The default template\n[\s\S]*?```yaml\n([\s\S]*?)```/,
  );
  assert.ok(block, "the guide has a yaml block under The default template");
  const template = readFileSync(
    new URL("../src/lib/schema/default.yaml", import.meta.url),
    "utf8",
  );
  assert.deepEqual(
    parse(block[1].replaceAll("<target>", "{target}")),
    parse(template),
  );
});

test("ros2 routing resource is listed and readable", async () => {
  const server = new McpServer({ name: "avocado-os", version: "test" });
  registerSkillResources(server);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(c), server.connect(s)]);
  try {
    const { resources } = await client.listResources();
    const entry = resources.find(
      (r) => r.uri === "avocado://skills/ros2-on-avocado",
    );
    assert.ok(entry, "ros2-on-avocado is listed");
    assert.equal(entry.name, "ros2-on-avocado");
    assert.match(entry.description ?? "", /ROS 2/);
  } finally {
    await client.close();
  }
  const text = await readResource("avocado://skills/ros2-on-avocado");
  assert.match(text, /distro\.feeds/);
  assert.match(text, /ros2-jazzy/);
});

test("ros2 routing checks the add-on index before building or a feed request", async () => {
  const text = await readResource("avocado://skills/ros2-on-avocado");
  const check = text.indexOf("targets.json");
  const build = text.toLowerCase().indexOf("build");
  const request = text.toLowerCase().indexOf("feed request");
  assert.ok(check >= 0, "names the index");
  assert.ok(build >= 0, "mentions building");
  assert.ok(request >= 0, "mentions the feed request");
  assert.ok(check < build, "add-on check precedes any mention of building");
  assert.ok(check < request, "add-on check precedes the feed request");
  assert.match(
    text,
    /https:\/\/repo\.avocadolinux\.org\/<release>\/<channel>\/targets\.json/,
  );
  assert.match(text, /target\/<target>-ros2-jazzy/);
});

test("ros2 routing names the template route before the feed request", async () => {
  const text = await readResource("avocado://skills/ros2-on-avocado");
  const shared = text.indexOf("shared hosted feed");
  const template = text.indexOf("ROS 2 factory template");
  const request = text.toLowerCase().indexOf("feed request");
  assert.ok(shared >= 0, "names the shared hosted feed");
  assert.ok(template >= 0, "names the factory template");
  assert.ok(request >= 0, "names the feed request");
  assert.ok(shared < template, "shared feed precedes the template");
  assert.ok(template < request, "template route precedes the feed request");
  assert.match(text, /never[^.]*block/i);
  const sdkRun = text.indexOf("avocado sdk run");
  const sdkPackage = text.indexOf("avocado sdk package");
  assert.ok(
    sdkRun >= 0 && sdkRun < request,
    "names avocado sdk run before the feed request",
  );
  assert.ok(
    sdkPackage >= 0 && sdkPackage < request,
    "names avocado sdk package before the feed request",
  );
  assert.doesNotMatch(text, /https?:\/\/(?!repo\.avocadolinux\.org)/);
});

test("ros2 routing records dated evidence and the CLI refusal, naming no pilot", async () => {
  const text = await readResource("avocado://skills/ros2-on-avocado");
  assert.match(text, /2026-12-02/);
  assert.match(text, /raspberrypi5/);
  assert.match(text, /is not an add-on feed published for/);
  assert.match(text, /re-check/i);
});

test("feeds resource explains add-on feeds, the refusal and the ROS 2 resource", async () => {
  const text = await readResource("avocado://skills/feeds-and-lockfile");
  assert.match(text, /add-on feed/i);
  assert.match(text, /targets\.json/);
  assert.match(text, /target\/<target>-<name>/);
  assert.match(text, /sdk\/<target>-<name>/);
  assert.match(text, /refuses an add-on/i);
  assert.doesNotMatch(text, /before[^.]*lock/i);
  assert.match(text, /avocado:\/\/skills\/ros2-on-avocado/);
});

test("hardware catalog address template carries a release and a channel, example 2026/edge", async () => {
  const text = await readResource("avocado://skills/hardware-catalog");
  assert.match(text, /\{repo_url\}\/\{release\}\/\{channel\}\/targets\.json/);
  assert.match(
    text,
    /https:\/\/repo\.avocadolinux\.org\/2026\/edge\/targets\.json/,
  );
  assert.doesNotMatch(text, /2024\/edge/);
  assert.doesNotMatch(text, /latest\/apollo\/edge/);
});

test("ros2 routing checks the add-on through list-targets, keeping the URL as fallback", async () => {
  const text = await readResource("avocado://skills/ros2-on-avocado");
  const tool = text.indexOf("list-targets");
  const url = text.indexOf("targets.json");
  assert.ok(tool >= 0, "names list-targets");
  assert.ok(tool < url, "list-targets comes before the raw URL");
  assert.match(text, /projectDir/);
  assert.match(text, /`repos`/);
  assert.match(text, /fallback/i);
});

test("ros2 routing installs the ROS packages through an extension, not just the feed", async () => {
  const text = await readResource("avocado://skills/ros2-on-avocado");
  assert.doesNotMatch(text, /and nothing else/);
  assert.match(text, /extensions:\n\s+ros2:\n\s+packages:/);
  assert.match(text, /demo-nodes-cpp/);
  assert.match(text, /rmw-fastrtps-cpp/);
  assert.match(text, /runtimes\.<runtime>\.extensions/);
  assert.match(text, /release: 2026/);
  assert.match(text, /channel: edge/);
});

test("ros2 routing says who receives the feed request", async () => {
  const text = await readResource("avocado://skills/ros2-on-avocado");
  assert.doesNotMatch(text, /named after the SDK route/);
  assert.match(
    text,
    /ask the Avocado team to\s+publish the add-on for the target/i,
  );
});

test("ros2 routing and the feeds resource explain the pinned-snapshot refusal", async () => {
  const ros2 = await readResource("avocado://skills/ros2-on-avocado");
  assert.match(ros2, /the pinned snapshot <pin> has no add-on feed/);
  assert.match(ros2, /avocado update/);
  assert.match(ros2, /Do not\s+go to step 4/);
  const feeds = await readResource("avocado://skills/feeds-and-lockfile");
  assert.match(feeds, /pinned snapshot/);
  assert.match(feeds, /no add-on feed/);
  assert.match(feeds, /`avocado update`,\s+then\s+`avocado install`/);
});

// The section of avocado-cli-execution that documents the feed preflight, the
// pin override and the feed options, cut at the next level-2 heading.
async function feedSection(): Promise<string> {
  const text = await readResource("avocado://skills/avocado-cli-execution");
  const start = text.indexOf(
    "## Feed preflight, pin override and feed options",
  );
  assert.ok(start >= 0, "the feed section is present");
  const rest = text.slice(start + 3);
  const end = rest.search(/\n## /);
  return end >= 0 ? rest.slice(0, end) : rest;
}

test("cli execution names every command that runs the feed preflight and what a failure means", async () => {
  const section = await feedSection();
  // `git grep -l preflight_feeds_once 1.3.0 -- src/commands` in avocado-cli.
  for (const command of [
    "avocado install",
    "avocado sdk install",
    "avocado ext install",
    "avocado ext fetch",
    "avocado fetch",
    "avocado rootfs install",
    "avocado runtime install",
    "avocado initramfs install",
  ]) {
    assert.ok(section.includes(`\`${command}\``), `names ${command}`);
  }
  assert.match(section, /CLI 1\.3\.0/);
  assert.match(section, /feed '<name>': cannot connect to <url>/);
  // `Probe::run` and the extension repository probe in `preflight_feeds`,
  // src/utils/feeds.rs at avocado-cli 1.3.0: the probe trusts the `ca` the
  // project configures, and builds the extension repository URL from the
  // releasever, so neither failure clears the project configuration.
  assert.doesNotMatch(section, /not the project configuration/);
  assert.doesNotMatch(section, /as dnf does/);
  assert.match(section, /`cannot connect to`[^\n]*certificate[^\n]*`ca`/);
  // A named feed's probe reads only its own `ca` (feeds.rs:1314); the add-ons
  // and the extension repository read `get_repo_ca`, env first (config.rs:5430).
  assert.match(
    section,
    /`AVOCADO_REPO_CA`[^\n]*only that feed's own `ca`[^\n]*fail here although dnf would accept it/,
  );
  assert.match(section, /`not found at`[^\n]*releasever/);
  assert.match(
    section,
    /<repo url>\/<releasever>\/target\/<target>-ext\/repodata\/repomd\.xml/,
  );
  // `get_repo_url` and `get_releasever` in config.rs: env before avocado.yaml.
  assert.match(
    section,
    /`AVOCADO_REPO_URL`, then the legacy `AVOCADO_SDK_REPO_URL`, then `distro\.repo\.url`/,
  );
  assert.match(
    section,
    /`AVOCADO_RELEASEVER`, then the legacy `AVOCADO_SDK_REPO_RELEASE`, then the lock file pin/,
  );
});

test("cli execution states the AVOCADO_RELEASEVER pin override and its notice", async () => {
  const section = await feedSection();
  assert.match(
    section,
    /`AVOCADO_RELEASEVER` overrides the locked snapshot pin/,
  );
  assert.ok(
    section.includes(
      "pin ignored: AVOCADO_RELEASEVER is set to <value>; the locked pin <pin> is not used",
    ),
    "quotes the CLI notice verbatim",
  );
  assert.match(section, /CLI 1\.2\.0 and later/);
  assert.match(section, /once per run/);
  assert.match(section, /[Uu]nset `AVOCADO_RELEASEVER`[^.]*restore/);
});

test("cli execution lists feed options from the cited CLI help only", async () => {
  const section = await feedSection();
  assert.match(
    section,
    new RegExp(`CLI ${CLI_VERSION.replaceAll(".", "\\.")}`),
  );
  assert.match(section, /`avocado install --help`/);
  assert.match(section, /`avocado sdk install --help`/);
  assert.ok(section.includes("`--offline`"), "names --offline");
  const named = [...section.matchAll(/(?<![\w-])--[a-z][a-z0-9-]*/g)].map(
    (m) => m[0],
  );
  assert.ok(named.length > 0, "the section names at least one option");
  for (const option of named) {
    assert.ok(
      CLI_OPTIONS.includes(option),
      `${option} is not printed by the CLI ${CLI_VERSION} help`,
    );
  }
});
