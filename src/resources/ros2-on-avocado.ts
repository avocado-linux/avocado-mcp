export const URI = "avocado://skills/ros2-on-avocado";
export const NAME = "ros2-on-avocado";
export const DESCRIPTION =
  "How to put ROS 2 (jazzy) on an Avocado target. Read this for any request to put ROS 2 on a target, before writing any config: it routes between the published `ros2-jazzy` add-on feed, a team's shared hosted feed, and the ROS 2 factory template.";

export const CONTENT = `# ROS 2 on Avocado

Work through these steps in order. Do not skip ahead.

## 1. Check whether the target publishes ros2-jazzy

The add-on is published per target, release and channel. Call \`list-targets\`
with \`projectDir\` (or \`release\` and \`channel\`) and \`query: <target>\`. It
reads the project's configured feed, so a mirror or a local feed is checked
against its own index. Look in that row's \`repos\` for the entry
\`target/<target>-ros2-jazzy\`. If it is there, the target publishes the add-on
in that channel. If it is absent, it does not.

If the tool cannot reach a feed, the fallback is the index itself:

\`https://repo.avocadolinux.org/<release>/<channel>/targets.json\`

Results observed on 2026-12-02 (UTC), for release 2026:

| Channel | Target | Publishes ros2-jazzy |
|---|---|---|
| edge | raspberrypi5 | yes |
| edge | jetson-orin-nano, jetson-orin-nx, jetson-agx-orin, jetson-agx-thor | no |
| next | every target above | no |
| stable | every target above | no (the targets are not in the index) |

Treat that table as a dated snapshot. Re-check the index for the project's
release, channel and target every time; never assume the answer from this
table.

## 2. If it is published

Enabling the feed makes its repositories visible and installs nothing. The
ROS packages must be listed in an extension that a runtime includes. The
add-on is published only on release 2026, channel edge today:

\`\`\`yaml
distro:
  release: 2026
  channel: edge
  feeds:
    - ros2-jazzy

extensions:
  ros2:
    packages:
      demo-nodes-cpp: "*"
      rmw-fastrtps-cpp: "*"
\`\`\`

Add that extension to \`runtimes.<runtime>.extensions\`, next to the extensions
the runtime already lists. No \`repos:\` entry is needed, because the distro
publishes the feed. Do not build ROS: install the packages from the feed.

## 3. A CLI refusal of ros2-jazzy

If the CLI refuses \`ros2-jazzy\` as not published for the target, the target
does not have the add-on in that channel. It is not a typo. The CLI 1.2.0
refusal reads:

\`\`\`text
distro.feeds: 'ros2-jazzy' is not defined in repos: and is not an add-on feed published for jetson-orin-nano
  jetson-orin-nano has no add-on feeds
  'ros2-jazzy' is published for: raspberrypi5
\`\`\`

The last line lists the targets that do publish it. Go to step 4.

A project with a pinned \`avocado.lock\` has a second refusal:

\`\`\`text
distro.feeds: the pinned snapshot <pin> has no add-on feed 'ros2-jazzy' for <target>; \`avocado update\` moves the pin to the channel's current snapshot
\`\`\`

If the refusal says the pinned snapshot has no add-on feed, and step 1 found
the add-on in the index, run \`avocado update\`, then \`avocado install\`. Do not
go to step 4.

## 4. If it is not published

Take the first route that applies:

1. **The team's shared hosted feed.** If the team already has a shared hosted
   feed that carries ROS 2 for this target, define it under \`repos:\` with its
   \`url:\`, list it in \`distro.feeds:\`, and take any credentials from
   environment variable references. Never write a secret into the file.
2. **The ROS 2 factory template.** Otherwise build ROS 2 with the ROS 2
   factory template through the SDK. The SDK compiles on the host for the
   target (a cross-compile); it is never emulated. The template drives the SDK
   container with \`avocado sdk run\` and packages the result with
   \`avocado sdk package\`. The template is a private repository: tell the
   user to ask the Avocado team for access. Do not guess a URL.

Run a feed request in parallel as a long-term step: ask the Avocado team to
publish the add-on for the target. The feed request never blocks the work:
carry on with the route you chose while the request stays open.
`;
