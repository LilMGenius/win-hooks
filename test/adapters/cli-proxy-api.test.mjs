import assert from "node:assert/strict"
import path from "node:path"
import os from "node:os"
import { spawnSync } from "node:child_process"
import { test } from "node:test"
import { adapter, assetName, classifyPort, configPort, launcherText, parseChecksums, parseListener, resolveInputs, systemManager } from "../../adapters/cli-proxy-api/adapter.mjs"
import { isOwnHome, realHome } from "../../src/platform/own-user.mjs"
import { planOperation } from "../../src/lifecycle.mjs"

const root = path.resolve("/agenv-owned/cli-proxy-api")
test("unknown homes and sandbox task actions cannot write per-user state", async () => {
  assert.equal(isOwnHome(undefined), false)
  assert.equal(isOwnHome(realHome()), true)
  for (const ctx of [
    { platform: "win32", installRoot: root },
    { platform: "win32", home: path.join(os.tmpdir(), "foreign-home"), installRoot: root },
    { platform: "win32", home: realHome(), installRoot: path.join(os.tmpdir(), "task-action") },
  ]) await assert.rejects(systemManager(ctx).register(), /refusing to register/)
})
test("Windows task registration rejects foreign homes and temporary actions before executing a command", () => {
  const code = `
    import { mock } from 'node:test';
    import assert from 'node:assert/strict';
    import path from 'node:path';
    import os from 'node:os';
    const life = await import('./src/lifecycle.mjs');
    mock.module('./src/lifecycle.mjs', { namedExports: { ...life, runArgv: async () => { throw new Error('registration command invoked'); } } });
    const { systemManager } = await import('./adapters/cli-proxy-api/adapter.mjs');
    const { realHome } = await import('./src/platform/own-user.mjs');
    for (const ctx of [
      { platform: 'win32', installRoot: path.resolve('/agenv-test') },
      { platform: 'win32', home: path.join(os.tmpdir(), 'foreign-home'), installRoot: path.resolve('/agenv-test') },
      { platform: 'win32', home: realHome(), installRoot: path.join(os.tmpdir(), 'task-action') }
    ]) await assert.rejects(systemManager(ctx).register(), /refusing to register/);
  `
  const result = spawnSync(process.execPath, ["--experimental-test-module-mocks", "--input-type=module", "-e", code], { cwd: path.resolve(import.meta.dirname, "../.."), encoding: "utf8", windowsHide: true })
  assert.equal(result.status, 0, result.stderr)
})
const release = { version: "8.0.53", download: { url: "https://github.com/router-for-me/CLIProxyAPI/releases/download/v8.0.53/CLIProxyAPI_8.0.53_linux_amd64.tar.gz", sha256: "96bdc1ec195adc23baae6eb0413a9dce2fdccf03c0d3fd290e91aa8812e2a70d", file: "CLIProxyAPI_8.0.53_linux_amd64.tar.gz" }, config: path.resolve("/srv/agenv-test/.cli-proxy-api/config.yaml") }

test("release asset names follow the published checksums.txt names on every OS and arch", () => {
  const sums = parseChecksums("556e01f46b134498e9a541872ea36d40af4bdcec2ddd323a47a250eff6238734  CLIProxyAPI_8.0.53_windows_amd64.zip\nb68ecfef89a0ce576332742ae5435353fb64dc28d93f9d1ca93d50385a942989  CLIProxyAPI_8.0.53_linux_aarch64.tar.gz\n24a9116a9be459e9d1df5a9792eca17f04c0bb8505584d40c5b255565d07186f  CLIProxyAPI_8.0.53_darwin_aarch64.tar.gz\n")
  for (const [p, a] of [["win32", "x64"], ["linux", "arm64"], ["darwin", "arm64"]]) assert.ok(sums[assetName("8.0.53", p, a)], p + " " + a)
  assert.equal(assetName("8.0.53", "linux", "ia32"), null)
})

test("install plans a verified download extracted into its own version directory and never writes the config", () => {
  const plan = planOperation(adapter, "install", { platform: "linux", installRoot: root }, release)
  assert.equal(plan.status, "planned")
  assert.equal(plan.steps[0].fetch.sha256, release.download.sha256)
  assert.deepEqual(plan.steps.find((s) => s.run).run.slice(0, 2), ["tar", "-xf"])
  const writes = plan.steps.filter((s) => s.write).map((s) => s.write.path)
  assert.ok(writes.every((w) => w.startsWith(root)), writes.join(","))
  assert.ok(!writes.includes(release.config))
  assert.match(plan.steps.find((s) => s.write?.path.endsWith("app")).write.text, /^"\$\(dirname "\$0"\)\/cli-proxy-api" -config '.*config\.yaml'$/m)
})

test("a profile that pins only a version resolves the asset and digest from that release's checksums.txt", async () => {
  const sums = "96bdc1ec195adc23baae6eb0413a9dce2fdccf03c0d3fd290e91aa8812e2a70d  CLIProxyAPI_8.0.53_linux_amd64.tar.gz\n"
  const fetchImpl = async (url) => ({ ok: url.endsWith("/v8.0.53/checksums.txt"), status: url.endsWith("/v8.0.53/checksums.txt") ? 200 : 404, text: async () => sums })
  const ctx = { platform: "linux", arch: "x64", home: path.resolve("/srv/agenv-test"), env: { CLI_PROXY_API_HOME: path.resolve("/srv/agenv-test/cpa") }, fetchImpl }
  const full = await resolveInputs(ctx, { version: "8.0.53" })
  assert.equal(full.download.sha256, release.download.sha256)
  assert.equal(full.config, path.join(path.resolve("/srv/agenv-test/cpa"), "config.yaml"))
  await assert.rejects(resolveInputs(ctx, { version: "8.0.52" }), /checksums\.txt answered 404/)
  // A version alone plans no steps: the release must be read before anything is written.
  assert.deepEqual(planOperation(adapter, "install", { platform: "linux", home: ctx.home }, { version: "8.0.53" }).steps, [])
})

test("a write planned outside the owned root is refused before anything runs", () => {
  assert.throws(() => planOperation(adapter, "install", { platform: "linux", installRoot: root }, { ...release, download: { ...release.download, sha256: undefined } }), /digest/)
})

test("authentication, configuration and the macOS startup entry are explicit, not guessed", () => {
  assert.equal(planOperation(adapter, "auth", { platform: "win32" }).status, "needs-auth")
  assert.equal(planOperation(adapter, "configure", { platform: "linux" }).status, "not-applicable")
  assert.match(planOperation(adapter, "service", { platform: "darwin", installRoot: root }).reason, /launchd/)
})

test("a launcher refuses a config path that would break its quoting", () => {
  assert.throws(() => launcherText("linux", "/tmp/it's.yaml"), /quote/)
  assert.throws(() => launcherText("win32", 'C:\\a"b.yaml'), /quote/)
  assert.match(launcherText("win32", "D:\\agenv-test\\config.yaml"), /"%~dp0cli-proxy-api\.exe" -config "D:\\agenv-test\\config\.yaml"/)
})

test("the listening port is read from the v8 server block or the legacy top level", () => {
  assert.equal(configPort("config-version: 8\nserver:\n  host: \"\"\n  port: 9100\n"), 9100)
  assert.equal(configPort("port: 8400\nauth-dir: x\n"), 8400)
  assert.equal(configPort("host: x\n"), 8317)
})

test("a port held by another process is reported with its pid, an owned listener is already running", () => {
  const ss = 'LISTEN 0 4096 127.0.0.1:8317 0.0.0.0:* users:(("cli-proxy-api",pid=4242,fd=7))'
  assert.deepEqual(parseListener("linux", ss), { listening: true, pids: [4242] })
  assert.deepEqual(parseListener("win32", "5124\r\n"), { listening: true, pids: [5124] })
  assert.deepEqual(parseListener("linux", ""), { listening: false, pids: [] })
  const procs = [{ pid: 4242, ppid: 1, args: "nginx: master" }]
  assert.deepEqual(classifyPort({ listening: true, pids: [4242] }, procs, []), { state: "foreign", holders: [{ pid: 4242, args: "nginx: master" }] })
  assert.equal(classifyPort({ listening: true, pids: [4242] }, procs, [4242]).state, "owned")
  assert.equal(classifyPort({ listening: true, pids: [] }, procs, []).state, "foreign")
  // A listener newer than the process list is unknown, never blamed on another owner.
  assert.equal(classifyPort({ listening: true, pids: [9001] }, procs, []).state, "unknown")
})
