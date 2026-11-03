# Installing the agenv engine

This file is the one place that says how to get `agenv`. Every skill, the README and the desktop window point here, and none of them carries its own install steps.

Check for the engine first: `agenv --help` exits 0 when it is installed. Each route below installs the same engine and the same release candidate. Pick the first one you have.

While the project is private there is no public download. Every route therefore starts from files you were given or from a repository you can already read, never from an anonymous clone, a raw file URL or a public release page.

1. **Native binary from a release candidate folder.** The folder holds `agenv` (`agenv.exe` on Windows), `SHA256SUMS` and `manifest.json`. Verify the folder with `node scripts/release-candidate.mjs verify --dir <folder>` from a checkout, or compare the binary's sha256 with its `SHA256SUMS` line. Then run the binary from that folder or put the folder on your PATH. It needs no Node, Git or PowerShell, and `agenv --native-info` names the runtime and commit it carries.
2. **npm tarball from a release candidate.** With Node 22 or newer, run one command at a time with `npx --yes --package <path>/show-me-the-env-0.0.0.tgz agenv <command>`; the package and its command have different names, so the command is named after --package, or install it with `npm install -g <path>/show-me-the-env-0.0.0.tgz`. The tarball is `npm pack` output and contains exactly what packaging/allowlist.json names. The package name is a local candidate and is not published to the npm registry.
3. **From a checkout you can read.** Run `gh repo clone LilMGenius/show-me-the-env`, then in the checkout run `npm ci --ignore-scripts` and use `node bin/agenv.mjs <command>`. This needs your own GitHub sign-in.

Whichever route you choose, `agenv doctor` then reports what the machine has, and `agenv init` lists the prerequisites a profile needs. Prerequisites such as Git, Node or PowerShell are installed by `agenv load` as planned actions only when a selected tool needs them, never by these install steps.
