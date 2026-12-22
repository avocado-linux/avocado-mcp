import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  RepoClient,
  rankMatches,
  type FeedPackage,
} from "../lib/repo-client.js";
import { classifyName, editDistance } from "../lib/name-match.js";
import type { FeedContext } from "../lib/feed-config.js";
import { feedFetchLabel } from "../lib/feed-config.js";
import {
  feedArgsShape,
  feedContextFrom,
  feedFailures,
  feedSummarySchema,
  notCheckedSchema,
  renderFeedFailures,
  renderNotChecked,
  streamLabel,
} from "./feed-args.js";
import { resolveTarget } from "../lib/target-resolver.js";
import { sameTarget, supportedTargets } from "../lib/hardware-support.js";
import { URI as FEEDS_AND_LOCKFILE_URI } from "../resources/feeds-and-lockfile.js";

/**
 * Appended to a result that reports a package as not in the remote feed, so a
 * missing package reads as "build it locally", never as a dead end.
 */
export const LOCAL_PACKAGE_POINTER = `A package the remote feed lacks can still be built and used from a local feed: see the section "Using a locally built package" in \`${FEEDS_AND_LOCKFILE_URI}\`.`;

/**
 * Validate target names against the manifest of the feed the caller will
 * query. Targets differ per feed (e.g. NVIDIA Thor exists in 2026 but not
 * 2024), so validation must use the same feed — otherwise a legitimate
 * 2026-only target gets rejected against the 2024 manifest.
 */
async function validateTargets(
  repoClient: RepoClient,
  targets: string[],
  feed: FeedContext,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const stream = streamLabel(feed);
  const config = await repoClient.getTargetsConfig(feed.base);
  if (!config) {
    return {
      ok: false,
      message: `Could not fetch targets.json from ${feedFetchLabel(feed.base)} to validate target names. Check the configured feed (release/channel/repo URL) and network, then try again.\n\n${feed.describe()}`,
    };
  }
  const all = Object.keys(config);
  const unknown = targets.filter((t) => !config[t]);
  if (unknown.length === 0) return { ok: true };
  // Validation is against the full feed above (a real feed slug is never
  // blocked), but suggestions come from the selectable set (the support matrix)
  // so we never propose an arch/tune pseudo-target. Fall back to the full feed
  // if the matrix can't be fetched.
  const { targets: suggestFrom, fromMatrix: selectable } =
    await supportedTargets(all);
  const lines: string[] = [];
  for (const u of unknown) {
    const fuzzy = resolveTarget(u, suggestFrom).slice(0, 3);
    if (fuzzy.length > 0) {
      lines.push(
        `- \`${u}\` is not available in \`${stream}\`. Did you mean: ${fuzzy.map((t) => `\`${t}\``).join(", ")}?`,
      );
    } else {
      lines.push(`- \`${u}\` is not available in \`${stream}\`.`);
    }
  }
  return {
    ok: false,
    message: [
      `❌ Unsupported target(s) for feed \`${stream}\`:`,
      ``,
      ...lines,
      ``,
      `**${selectable ? "Selectable targets" : "Targets"} in \`${stream}\` (${suggestFrom.length}):** ${suggestFrom
        .sort()
        .map((t) => `\`${t}\``)
        .join(", ")}`,
      ``,
      `Only these are valid for this stream. A target missing here may exist in another release. Some hardware ships only on newer releases (e.g. NVIDIA Thor on 2026, not 2024). Use \`list-targets({ query: "...", release, channel })\` to check other streams, or \`get-target-info\` for the stream status per LTS release.`,
      ``,
      feed.describe(),
    ].join("\n"),
  };
}

export function registerPackageTools(
  server: McpServer,
  repoClient: RepoClient,
): void {
  server.registerTool(
    "describe-package",
    {
      title: "Describe one Avocado package",
      description:
        "Show detail for a single package by exact name across one or more targets: version, arch, summary, description, and which feed and repo provide it. Use this to confirm a package exists before referencing it in avocado.yaml, OR to answer 'does package X exist for target Y?' as a standalone question. Pass `projectDir` when working in a project so the lookup uses the project's configured feeds (release, channel, repo URL, snapshot pin, and `repos:` feeds enabled in `distro.feeds`). Private `org:` feeds are reported as not checked. Without it, the default repo.avocadolinux.org 2026/edge feed is used.",
      inputSchema: {
        targets: z
          .array(z.string())
          .min(1)
          .describe("Target names to look up the package in."),
        name: z.string().describe("Exact package name."),
        ...feedArgsShape,
      },
      outputSchema: {
        name: z.string(),
        found: z.boolean(),
        results: z.array(
          z.object({
            feed: z.string().optional(),
            repo: z.string(),
            version: z.string(),
            release: z.string().optional(),
            arch: z.string(),
            summary: z.string(),
            description: z.string().optional(),
          }),
        ),
        nearest: z
          .array(z.string())
          .optional()
          .describe("If no exact match, top-N near package names."),
        notChecked: notCheckedSchema.optional(),
        errors: z
          .array(z.object({ target: z.string(), message: z.string() }))
          .optional()
          .describe(
            "Feeds that failed to load. The package can be in one of these.",
          ),
        feed: feedSummarySchema.optional(),
      },
      annotations: {
        title: "Describe one Avocado package",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ targets, name, ...feedArgs }) => {
      const feed = feedContextFrom(feedArgs);
      const feedInfo = feed.structured(targets);
      const targetCheck = await validateTargets(repoClient, targets, feed);
      if (!targetCheck.ok) {
        return {
          content: [
            {
              type: "text",
              text: `# describe-package failed\n\n${targetCheck.message}`,
            },
          ],
          structuredContent: {
            name,
            found: false,
            results: [],
            feed: feedInfo,
          },
          isError: true,
        };
      }
      try {
        const { results, notChecked, errors } = await repoClient.searchPackages(
          targets,
          name,
          200,
          (t) => feed.forTarget(t),
        );
        const failed = feedFailures(errors);
        const unread =
          renderNotChecked(notChecked) + renderFeedFailures(failed);
        const exact = results.filter((r) => r.name === name);
        if (exact.length === 0) {
          const near = results.slice(0, 5);
          return {
            content: [
              {
                type: "text",
                text: `# describe-package\n\n${feed.describe(targets)}\nNo exact match for \`${name}\` in ${targets.map((t) => `\`${t}\``).join(", ")}${notChecked.length || failed.length ? " in the feeds checked" : ""}.${
                  near.length
                    ? `\n\nNearest matches: ${near.map((r) => `\`${r.name}\``).join(", ")}.`
                    : ""
                }\n${unread}`,
              },
            ],
            structuredContent: {
              name,
              found: false,
              results: [],
              nearest: near.map((r) => r.name),
              notChecked,
              errors: failed,
              feed: feedInfo,
            },
          };
        }
        let out = `# describe-package — \`${name}\`\n\n${feed.describe(targets)}\n`;
        for (const p of exact) {
          out += `## \`${p.repo}\`\n\n`;
          if (p.feed) out += `- **Feed:** \`${p.feed}\`\n`;
          out += `- **Version:** ${p.version}${p.release ? `-${p.release}` : ""}\n`;
          out += `- **Arch:** \`${p.arch}\`\n`;
          if (`${p.version}-${p.release}`.includes("gunknown")) {
            out += `- ⚠️ **Unversioned local build:** \`gunknown\` means the build could not read its layer's git metadata, so every rebuild has this same version and \`avocado update\`/\`install\` cannot pick it up in place. Fix the build's git access and rebuild. See \`avocado://skills/feeds-and-lockfile\`.\n`;
          }
          out += `- **Summary:** ${p.summary || "_(none)_"}\n`;
          if (p.description) {
            out += `\n${p.description}\n`;
          }
          out += `\n`;
        }
        out += unread;
        return {
          content: [{ type: "text", text: out }],
          structuredContent: {
            name,
            found: true,
            results: exact.map((p) => ({
              feed: p.feed,
              repo: p.repo,
              version: p.version,
              release: p.release,
              arch: p.arch,
              summary: p.summary,
              description: p.description,
            })),
            notChecked,
            errors: failed,
            feed: feedInfo,
          },
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `# describe-package failed\n\n❌ ${error}\n\n${feed.describe(targets)}`,
            },
          ],
          structuredContent: {
            name,
            found: false,
            results: [],
            feed: feedInfo,
          },
          isError: true,
        };
      }
    },
  );

  const packageResultSchema = z.object({
    name: z.string(),
    version: z.string(),
    release: z.string(),
    arch: z.string(),
    feed: z.string().optional().describe("Name of the feed that matched."),
    repo: z.string(),
    summary: z.string(),
  });

  server.registerTool(
    "search-packages",
    {
      title: "Search Avocado package feed",
      description:
        "Search the live Avocado OS package feed for one or more targets. **This is the first move when the user wants to add ANY library / dependency / system package.** Always check the feed before suggesting `pip install`, `npm install`, `cargo add`, `apt install`, or vendoring. Feed packages are version-tracked, dependency-resolved, security-updatable via OTA, and don't bloat the extension image. Matches package name and summary (case-insensitive), ranked by where the hit lands, the same default behaviour as `avocado sdk dnf search`. **Pass `projectDir` when working in a project.** The search then runs against every feed the project enables for the target, as `avocado install` resolves them: the distro feed (distro.release, distro.channel, distro.repo, AVOCADO_* env overrides, the avocado.lock snapshot pin) plus `repos:` feeds listed in `distro.feeds`. Each result names the feed that matched. Private `org:` feeds and feeds that refuse the credentials are listed under `notChecked`. No project required for standalone questions: without `projectDir` it searches the default repo.avocadolinux.org 2026/edge feed. Description matching is NOT included. Use `describe-package` for full-text details on a specific name. See `avocado://skills/app-development` for the feed-first workflow.",
      inputSchema: {
        targets: z
          .array(z.string())
          .min(1)
          .describe(
            "Target names (e.g. ['raspberrypi5', 'jetson-orin-nano']). Must match entries from list-targets. Pass one or more.",
          ),
        query: z
          .string()
          .min(1)
          .describe(
            "Free-text search. Matches packages whose name or summary contains this text (case-insensitive). Examples: 'openssh', 'kernel-module-gpio', 'gstreamer', 'python3'.",
          ),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Maximum results to return. Default 50."),
        ...feedArgsShape,
      },
      outputSchema: {
        query: z.string(),
        targets: z.array(z.string()),
        release: z.string(),
        channel: z.string(),
        feed: feedSummarySchema,
        totalMatches: z.number().int(),
        shown: z.number().int(),
        results: z.array(packageResultSchema),
        errors: z.array(
          z.object({
            target: z.string(),
            messages: z.array(z.string()),
          }),
        ),
        notChecked: notCheckedSchema,
      },
      annotations: {
        title: "Search Avocado package feed",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ targets, query, limit, ...feedArgs }) => {
      const feed = feedContextFrom(feedArgs);
      const feedInfo = feed.structured(targets);
      const rel = feed.base.release ?? "";
      const chan = feed.base.channel ?? "";
      const targetCheck = await validateTargets(repoClient, targets, feed);
      if (!targetCheck.ok) {
        return {
          content: [
            {
              type: "text",
              text: `# search-packages failed\n\n${targetCheck.message}`,
            },
          ],
          structuredContent: {
            query,
            targets,
            release: rel,
            channel: chan,
            feed: feedInfo,
            totalMatches: 0,
            shown: 0,
            results: [],
            errors: [],
            notChecked: [],
          },
          isError: true,
        };
      }
      try {
        const { totalMatches, results, errors, notChecked } =
          await repoClient.searchPackages(targets, query, limit ?? 50, (t) =>
            feed.forTarget(t),
          );
        const trimmed = results.map((r) => ({
          name: r.name,
          version: r.version,
          release: r.release,
          arch: r.arch,
          feed: r.feed,
          repo: r.repo,
          summary: r.summary,
        }));
        return {
          content: [
            {
              type: "text",
              text:
                renderHeader(
                  query,
                  targets,
                  totalMatches,
                  results.length,
                  errors,
                  feed.describe(targets),
                ) + renderNotChecked(notChecked),
            },
            {
              type: "text",
              text: `\n\`\`\`json\n${JSON.stringify(trimmed, null, 2)}\n\`\`\`\n\n_Per-result \`description\` is omitted to save context. Use \`describe-package\` for full details on a specific name._`,
            },
          ],
          structuredContent: {
            query,
            targets,
            release: rel,
            channel: chan,
            feed: feedInfo,
            totalMatches,
            shown: results.length,
            results: trimmed,
            errors,
            notChecked,
          },
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `# search-packages failed\n\n❌ ${error}\n\n${feed.describe(targets)}\n## Troubleshooting\n\n1. **Check the target name.** It must match an entry in ${feedFetchLabel(feed.base)}/targets.json (\`list-targets\` with the same \`projectDir\`).\n2. **Check connectivity.** The server must reach the configured feed host.\n3. **Try a simpler query.** The search is a plain substring match against name + summary.`,
            },
          ],
          structuredContent: {
            query,
            targets,
            release: rel,
            channel: chan,
            feed: feedInfo,
            totalMatches: 0,
            shown: 0,
            results: [],
            errors: [],
            notChecked: [],
          },
          isError: true,
        };
      }
    },
  );

  const coverageMatchSchema = z.object({
    name: z.string(),
    version: z.string(),
    release: z.string(),
    arch: z.string(),
    feed: z.string().optional(),
    repo: z.string(),
    summary: z.string(),
  });

  const coverageSection = z.object({
    target: z.string(),
    targetAvailable: z
      .boolean()
      .nullable()
      .describe(
        "true = target exists in this stream; false = target genuinely not in this stream (re-resolve to a release that supports it); null = the manifest couldn't be fetched (invalid stream / network) so availability is unknown. When false or null, `isError` is set.",
      ),
    summary: z.object({
      total: z.number().int(),
      present: z.number().int(),
      missing: z.number().int(),
      notChecked: z
        .number()
        .int()
        .describe(
          "No match in the feeds checked, but at least one enabled feed was not read. Counted in the `coveragePercent` denominator as not confirmed.",
        ),
      coveragePercent: z
        .number()
        .int()
        .describe(
          "present / total, as a percentage: the share of dependencies confirmed present. Read it with `notChecked`.",
        ),
      exact: z
        .number()
        .int()
        .describe(
          "Dependencies where a query equalled a package name exactly.",
        ),
      strong: z
        .number()
        .int()
        .describe(
          "Deprecated: always 0. Kept for one release so clients reading it do not see undefined; coverage is exact-only.",
        ),
      fuzzy: z
        .number()
        .int()
        .describe(
          "Deprecated: always 0. Kept for one release so clients reading it do not see undefined; coverage is exact-only.",
        ),
      candidates: z
        .number()
        .int()
        .describe(
          "Missing dependencies that have at least one near match or candidate to check.",
        ),
    }),
    results: z.array(
      z.object({
        name: z.string(),
        ecosystem: z.string().optional(),
        status: z.enum(["present", "missing", "not-checked"]),
        confidence: z
          .enum(["exact"])
          .nullable()
          .describe("`exact` for a covered row, null otherwise."),
        match: coverageMatchSchema.nullable(),
        matchedQuery: z.string().nullable(),
        alternatives: z
          .array(z.string())
          .describe(
            "Near matches then candidates, capped at `maxAlternatives`.",
          ),
        nearMatches: z
          .array(z.string())
          .describe(
            "Names within edit distance 2 of a query (1 for a query of up to 5 characters) or equal to it ignoring case. Not the requested package.",
          ),
        candidates: z
          .array(z.string())
          .describe(
            "Names containing a query or whose summary mentions it. Not the requested package.",
          ),
      }),
    ),
    feedErrors: z.array(z.string()),
    notChecked: notCheckedSchema,
  });

  server.registerTool(
    "check-package-coverage",
    {
      title: "Batch-check dependencies against the Avocado feed",
      description:
        'Check a WHOLE LIST of dependencies against one target\'s package feed in a SINGLE call. It is the batch engine behind the `/package-coverage` report. For each dependency you pass a display name plus one or more candidate feed search terms (`queries`); the tool warms the target\'s feed once and returns a present/missing/not-checked verdict per dependency (not-checked means no match in the feeds read while an enabled feed could not be read, such as a private `org:` feed or a feed that failed to load. The coverage percentage counts them as not present, and the summary reports them beside it) with the exact-name feed package that matched, and labelled near matches and candidates, plus an overall coverage summary. **Use this instead of calling `search-packages` once per dependency**. It collapses N round-trips into one and shares the exact `dnf search` scoring. YOU do the name normalization (Debian/Alpine/pip/npm → RPM/Yocto): put every plausible variant for a dependency in its `queries` array (e.g. for `libssl-dev`: `["openssl", "libssl", "ssl"]`). Coverage is by exact name: a dependency is present only when one of its `queries` equals a package name exactly (case-sensitive). Near matches (a typo or a letter-case difference) and candidates (a name containing the query, or a summary mentioning it) are listed with the labels "near match, not the requested package" and "candidate, not the requested package"; they are leads for a maintainer to check and never count as coverage. See `avocado://skills/package-coverage`.',
      inputSchema: {
        target: z
          .string()
          .optional()
          .describe(
            "Single Avocado target slug the coverage is evaluated against (e.g. 'jetson-orin-nano'). Must exist in the project's feed (or the given release/channel) — targets differ per stream. Pass exactly one of `target` or `targets`.",
          ),
        targets: z
          .array(z.string())
          .optional()
          .describe(
            "Several target slugs evaluated one after another against the same dependency list; one result section per target, in the order given. An unavailable target is reported in its own section and does not stop the others; entries that resolve to the same slug are evaluated once. Pass exactly one of `target` or `targets`; an empty list counts as not given.",
          ),
        dependencies: z
          .array(
            z.object({
              name: z
                .string()
                .describe(
                  "Display/source name of the dependency as it appears in the Dockerfile/SBOM (e.g. 'libssl-dev', 'paho-mqtt').",
                ),
              ecosystem: z
                .string()
                .optional()
                .describe(
                  "Where it came from: 'system-apt' | 'system-apk' | 'pip' | 'npm' | 'cargo' | 'rpm' | ... Carried through to the report unchanged.",
                ),
              queries: z
                .array(z.string().min(1))
                .min(1)
                .describe(
                  "Ordered candidate feed search terms to try for this dependency — YOUR normalized name variants. A dependency is covered when any one of them equals a package name exactly. A keyword like 'mqtt' can surface 'paho-mqtt' as a candidate.",
                ),
            }),
          )
          .min(1)
          .describe("The dependencies to check. One entry per library."),
        ...feedArgsShape,
        maxAlternatives: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            "How many near matches and candidates to list per dependency (near matches first, for maintainer review). Default 3.",
          ),
      },
      // Accepts both shapes: the flat single-target result, and
      // `{ release, channel, feed, targets: [...] }` for the list form.
      outputSchema: {
        target: z.string().optional(),
        release: z.string(),
        channel: z.string(),
        feed: feedSummarySchema,
        targetAvailable: coverageSection.shape.targetAvailable.optional(),
        summary: coverageSection.shape.summary.optional(),
        results: coverageSection.shape.results.optional(),
        feedErrors: coverageSection.shape.feedErrors.optional(),
        notChecked: coverageSection.shape.notChecked.optional(),
        targets: z
          .array(coverageSection)
          .optional()
          .describe(
            "List form only: one section per requested target, in the order given, each with the fields of the single-target result.",
          ),
        localPackagePointer: z
          .string()
          .optional()
          .describe(
            "Present only when a dependency is missing from the feed: where to read how to use a locally built package.",
          ),
      },
      annotations: {
        title: "Batch-check dependencies against the Avocado feed",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({
      target: requestedOne,
      targets: requestedMany,
      dependencies,
      maxAlternatives,
      ...feedArgs
    }) => {
      const listForm = requestedMany !== undefined && requestedMany.length > 0;
      if (
        (requestedOne === undefined) === !listForm ||
        (requestedOne !== undefined && listForm)
      ) {
        return {
          content: [
            {
              type: "text" as const,
              text: "# check-package-coverage failed\n\n❌ Invalid input: pass exactly one of target or targets (a single slug, or a non-empty list of slugs).",
            },
          ],
          isError: true,
        };
      }
      const feed = feedContextFrom(feedArgs);
      const rel = feed.base.release ?? "";
      const chan = feed.base.channel ?? "";
      const stream = streamLabel(feed);
      const maxAlt = maxAlternatives ?? 3;

      // All-zero: used only on early-return / error paths where nothing was
      // analyzed, so results is [] and the summary must agree (isError signals
      // the failure separately).
      const emptySummary = {
        total: 0,
        present: 0,
        missing: 0,
        notChecked: 0,
        coveragePercent: 0,
        exact: 0,
        strong: 0,
        fuzzy: 0,
        candidates: 0,
      };

      // One feed manifest read serves every target of the call.
      const manifest = await repoClient.getTargetsConfig(feed.base);

      // The docs and some callers write the `-devkit` slug for a board the
      // 2026 feed lists without the suffix; use the feed's key.
      const resolveSlug = (requested: string): string => {
        if (!manifest || manifest[requested]) return requested;
        return (
          Object.keys(manifest).find((k) => sameTarget(k, requested)) ??
          requested
        );
      };

      // Evaluates one target. `failed` is true when no coverage was produced
      // for it (unavailable, unreadable feed, or an exception).
      const evaluate = async (
        requested: string,
      ): Promise<{
        text: string;
        section: {
          target: string;
          targetAvailable: boolean | null;
          summary: typeof emptySummary;
          results: unknown[];
          feedErrors: string[];
          notChecked: { target: string; [k: string]: unknown }[];
        };
        failed: boolean;
      }> => {
        const target = resolveSlug(requested);
        const base = {
          target,
          summary: emptySummary,
          results: [] as unknown[],
          feedErrors: [] as string[],
          notChecked: [] as { target: string; [k: string]: unknown }[],
        };

        // Validate the target against THIS feed — the Thor-on-2024 case.
        if (!manifest) {
          return {
            text: `# check-package-coverage failed\n\nCould not fetch \`targets.json\` from ${feedFetchLabel(feed.base)}. Check the configured feed (release/channel/repo URL) and network.\n\n${feed.describe([target])}`,
            section: { ...base, targetAvailable: null },
            failed: true,
          };
        }
        if (!manifest[target]) {
          const { targets: suggestFrom } = await supportedTargets(
            Object.keys(manifest),
          );
          const fuzzy = resolveTarget(target, suggestFrom).slice(0, 3);
          return {
            text: [
              `# check-package-coverage — target not in \`${stream}\``,
              ``,
              `\`${target}\` is not available in the \`${stream}\` feed.${
                fuzzy.length
                  ? ` Did you mean: ${fuzzy.map((t) => `\`${t}\``).join(", ")}?`
                  : ""
              }`,
              ``,
              `Some hardware ships only on newer releases (e.g. NVIDIA Thor on 2026, not 2024). Check the stream status with \`get-target-info({ target: "${target}" })\` or \`list-targets({ query: "${target}", release, channel })\` against another stream, then re-run with the release/channel that supports this target.`,
              ``,
              feed.describe([target]),
            ].join("\n"),
            section: { ...base, targetAvailable: false },
            failed: true,
          };
        }

        try {
          // One feed warm-up per target; cached process-wide after this.
          const fetched = await repoClient.fetchTargetPackages(
            target,
            feed.forTarget(target),
          );
          const { packages, errors } = fetched;
          const notChecked = fetched.notChecked.map((n) => ({ target, ...n }));
          // With an unread feed enabled (private, refused, or failed to load),
          // "no match" is unknown, not missing.
          const noMatch: "missing" | "not-checked" =
            notChecked.length > 0 ||
            feedFailures([{ target, messages: errors }]).length > 0
              ? "not-checked"
              : "missing";

          // fetchTargetPackages does NOT throw when repos are unreachable — it
          // returns an empty package list plus per-repo errors. Reporting that as
          // a confident 0% coverage would tell a maintainer every dependency is a
          // genuine gap. Treat "no packages AND fetch errors" as unknown, not 0%.
          if (packages.length === 0 && errors.length > 0) {
            return {
              text: `# check-package-coverage — feed unavailable\n\nCouldn't read the package feed for \`${target}\` on \`${stream}\`, so coverage is unknown (not 0%). Retry shortly — this is often transient for a freshly-added target.\n\nErrors:\n${errors.map((e) => `- ${e}`).join("\n")}`,
              section: {
                ...base,
                targetAvailable: null,
                feedErrors: errors,
                notChecked,
              },
              failed: true,
            };
          }

          const names = Array.from(new Set(packages.map((p) => p.name)));
          const results = dependencies.map((dep) => {
            let best: FeedPackage | null = null;
            let matchedQuery: string | null = null;
            const near = new Map<string, number>();
            const cands = new Map<string, number>();
            const exactNames = new Set<string>();
            for (const rawQuery of dep.queries) {
              const q = rawQuery.trim();
              const { exact, near: nearNames } = classifyName(q, names);
              if (exact !== null) exactNames.add(exact);
              if (exact !== null && best === null) {
                best = packages.find((p) => p.name === exact) ?? null;
                matchedQuery = q;
              }
              const lowerQ = q.toLowerCase();
              for (const n of nearNames) {
                const d = editDistance(lowerQ, n.toLowerCase());
                near.set(n, Math.min(near.get(n) ?? d, d));
              }
              for (const r of rankMatches(packages, q)) {
                if (r.name === q) continue;
                cands.set(r.name, Math.max(cands.get(r.name) ?? 0, r.score));
              }
            }
            const taken = (n: string) => n === best?.name;
            const rankedCandidates = Array.from(cands)
              .filter(([n]) => !taken(n) && !near.has(n) && !exactNames.has(n))
              .sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))
              .map(([n]) => n);
            // Near matches come first, but a top candidate keeps one slot so
            // a crowd of near matches cannot hide every candidate.
            const reserved = rankedCandidates.length > 0 && maxAlt >= 2 ? 1 : 0;
            const nearMatches = Array.from(near)
              .filter(([n]) => !taken(n) && !exactNames.has(n))
              .sort((x, y) => x[1] - y[1] || (x[0] < y[0] ? -1 : 1))
              .map(([n]) => n)
              .slice(0, maxAlt - reserved);
            const candidates = rankedCandidates.slice(
              0,
              maxAlt - nearMatches.length,
            );
            return {
              name: dep.name,
              ecosystem: dep.ecosystem,
              status: best ? ("present" as const) : noMatch,
              confidence: best ? ("exact" as const) : null,
              match: best
                ? {
                    name: best.name,
                    version: best.version,
                    release: best.release,
                    arch: best.arch,
                    feed: best.feed,
                    repo: best.repo,
                    summary: best.summary,
                  }
                : null,
              matchedQuery,
              alternatives: [...nearMatches, ...candidates],
              nearMatches,
              candidates,
            };
          });

          const present = results.filter((r) => r.status === "present").length;
          const notCheckedCount = results.filter(
            (r) => r.status === "not-checked",
          ).length;
          const missing = results.length - notCheckedCount - present;
          // The percentage is what is confirmed present, over every dependency.
          // A not-checked row is unknown, so it is not confirmed.
          // Round, but never let rounding show a false 100% while something is
          // not present (199/200 → 99, not 100) or a false 0% while something is
          // present (1/200 → 1, not 0). The headline must not contradict counts.
          let coveragePercent = results.length
            ? Math.round((present / results.length) * 100)
            : 0;
          if (coveragePercent === 100 && present < results.length) {
            coveragePercent = 99;
          }
          if (coveragePercent === 0 && present > 0) coveragePercent = 1;
          const summary = {
            total: results.length,
            present,
            missing,
            notChecked: notCheckedCount,
            coveragePercent,
            exact: present,
            strong: 0,
            fuzzy: 0,
            candidates: results.filter(
              (r) => r.status === "missing" && r.alternatives.length > 0,
            ).length,
          };

          return {
            text:
              renderCoverage(
                target,
                feed.describe([target]),
                requested,
                summary,
                results,
                errors,
                notChecked.length +
                  feedFailures([{ target, messages: errors }]).length,
              ) + renderNotChecked(notChecked),
            section: {
              target,
              targetAvailable: true,
              summary,
              results,
              feedErrors: errors,
              notChecked,
            },
            failed: false,
          };
        } catch (error) {
          return {
            text: `# check-package-coverage failed\n\n❌ ${error instanceof Error ? error.message : String(error)}`,
            section: { ...base, targetAvailable: true },
            failed: true,
          };
        }
      };

      if (!listForm) {
        const one = await evaluate(requestedOne as string);
        return {
          content: [{ type: "text" as const, text: one.text }],
          structuredContent: {
            release: rel,
            channel: chan,
            feed: feed.structured([one.section.target]),
            ...one.section,
            ...pointerField([one.section]),
          },
          ...(one.failed ? { isError: true } : {}),
        };
      }

      // Entries that resolve to the same slug are evaluated once, in the
      // position of the first.
      const order: string[] = [];
      const firstGiven = new Map<string, string>();
      const merged: string[] = [];
      for (const given of requestedMany as string[]) {
        const slug = resolveSlug(given);
        if (firstGiven.has(slug)) {
          merged.push(`\`${given}\` into \`${slug}\``);
          continue;
        }
        firstGiven.set(slug, given);
        order.push(slug);
      }

      const evaluated: Awaited<ReturnType<typeof evaluate>>[] = [];
      for (const slug of order) {
        evaluated.push(await evaluate(firstGiven.get(slug) as string));
      }

      let text = `# check-package-coverage\n\n**Targets:** ${order.map((t) => `\`${t}\``).join(", ")}\n`;
      if (merged.length > 0) {
        text += `_Duplicate entries merged (evaluated once): ${merged.join(", ")}._\n`;
      }
      for (const e of evaluated) {
        text += `\n---\n\n${e.text.replace(
          /^# check-package-coverage/,
          `## Target \`${e.section.target}\``,
        )}\n`;
      }
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: {
          release: rel,
          channel: chan,
          feed: feed.structured(order),
          targets: evaluated.map((e) => e.section),
          ...pointerField(evaluated.map((e) => e.section)),
        },
        ...(evaluated.every((e) => e.failed) ? { isError: true } : {}),
      };
    },
  );
}

// The structured counterpart of the pointer in the text: a client may show the
// model only structuredContent.
function pointerField(sections: { summary: { missing: number } }[]) {
  return sections.some((s) => s.summary.missing > 0)
    ? { localPackagePointer: LOCAL_PACKAGE_POINTER }
    : {};
}

interface CoverageRow {
  name: string;
  ecosystem?: string;
  status: "present" | "missing" | "not-checked";
  confidence: "exact" | null;
  match: { name: string; version: string } | null;
  alternatives: string[];
  nearMatches: string[];
  candidates: string[];
}

function renderCoverage(
  target: string,
  feedDescription: string,
  requested: string,
  summary: {
    total: number;
    present: number;
    missing: number;
    notChecked: number;
    coveragePercent: number;
    exact: number;
    candidates: number;
  },
  results: CoverageRow[],
  errors: string[],
  unreadFeeds: number,
): string {
  let out = `# check-package-coverage\n\n`;
  out += `**Target:** \`${target}\`\n`;
  if (requested !== target) {
    out += `**Resolved from:** \`${requested}\` (given) to \`${target}\` (the feed's slug)\n`;
  }
  out += feedDescription;
  out += `**Coverage:** ${summary.coveragePercent}% confirmed (${summary.present}/${summary.total} present)`;
  if (summary.notChecked > 0) {
    out += `, ${summary.notChecked} not checked because ${unreadFeeds} ${unreadFeeds === 1 ? "feed was" : "feeds were"} not read`;
  }
  if (summary.candidates > 0) {
    out += `; ${summary.candidates} missing ${summary.candidates === 1 ? "has" : "have"} near matches or candidates to check`;
  }
  out += `\n**Missing:** ${summary.missing}\n`;

  if (errors.length > 0) {
    out += `\n> ⚠️ Some repos failed to fetch (results may be incomplete): ${errors.join("; ")}\n`;
  }

  // Dependency name / ecosystem are input-derived; escape pipes and collapse
  // newlines so a stray `|` or line break can't break the markdown table.
  const cell = (s: string): string =>
    s.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
  out += `\n| Dependency | Ecosystem | Status | Feed package | Version | Confidence | Near matches and candidates |\n`;
  out += `|---|---|---|---|---|---|---|\n`;
  for (const r of results) {
    const status =
      r.status === "present" ? "✅" : r.status === "missing" ? "❌" : "❔";
    const pkg = r.match ? `\`${r.match.name}\`` : "—";
    const ver = r.match ? r.match.version : "—";
    const conf = r.confidence ?? "—";
    const alts =
      [
        ...r.nearMatches.map(
          (a) => `\`${a}\` (near match, not the requested package)`,
        ),
        ...r.candidates.map(
          (a) => `\`${a}\` (candidate, not the requested package)`,
        ),
      ].join(", ") || "—";
    out += `| ${cell(r.name)} | ${r.ecosystem ? cell(r.ecosystem) : "—"} | ${status} | ${pkg} | ${ver} | ${conf} | ${alts} |\n`;
  }
  out += `\n_Coverage counts exact package names only. Near matches and candidates are leads for a maintainer to check; they are not coverage. Missing rows need upstream research (see the \`/package-coverage\` flow)._`;
  if (summary.missing > 0) out += `\n\n${LOCAL_PACKAGE_POINTER}`;
  return out;
}

function renderHeader(
  query: string,
  targets: string[],
  totalMatches: number,
  shown: number,
  errors: { target: string; messages: string[] }[],
  feedDescription: string,
): string {
  let out = `# search-packages\n\n`;
  out += `**Query:** \`${query}\`\n`;
  out += `**Targets:** ${targets.map((t) => `\`${t}\``).join(", ")}\n`;
  out += feedDescription;
  out += `**Total matches:** ${totalMatches}${shown < totalMatches ? ` (showing first ${shown})` : ""}\n`;

  if (errors.length > 0) {
    out += `\n## Repo errors (non-fatal)\n\n`;
    for (const e of errors) {
      out += `- **${e.target}**: ${e.messages.join("; ")}\n`;
    }
  }

  if (shown === 0) {
    out += `\nNo packages matched. Confirm the target name exists in this feed's targets.json and try a broader query. If the project is on a different release/channel than shown above, pass \`projectDir\`.\n`;
  }
  return out;
}
