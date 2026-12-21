// Long options printed by `avocado install --help` and `avocado sdk install
// --help` of avocado-cli 1.3.0. Read from the --help output of a binary built
// from tag 1.3.0 (`avocado --version` printed `avocado 1.3.0`), not from the
// clap definitions and not from the 1.2.0 host binary. Refresh this file from
// the help of the CLI version the avocado-cli-execution resource cites.

export const CLI_VERSION = "1.3.0";

export const INSTALL_OPTIONS = [
  "--extension",
  "--config",
  "--verbose",
  "--force",
  "--runtime",
  "--sdk",
  "--no-save",
  "--target",
  "--target-board",
  "--container-arg",
  "--dnf-arg",
  "--output",
  "--runs-on",
  "--nfs-port",
  "--sdk-arch",
  "--no-tui",
  "--no-vm-auto-start",
  "--offline",
  "--help",
] as const;

export const SDK_INSTALL_OPTIONS = [
  "--config",
  "--verbose",
  "--target",
  "--target-board",
  "--container-arg",
  "--dnf-arg",
  "--runs-on",
  "--nfs-port",
  "--sdk-arch",
  "--no-tui",
  "--no-vm-auto-start",
  "--offline",
  "--help",
] as const;

export const OPTIONS: readonly string[] = [
  ...new Set<string>([...INSTALL_OPTIONS, ...SDK_INSTALL_OPTIONS]),
];
