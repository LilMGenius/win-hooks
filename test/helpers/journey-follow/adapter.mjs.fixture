// Fixture adapter the follow-conflict journey stages at adapters/settingtool/adapter.mjs in a copy
// of the package (its imports resolve from there): always installed, settings in ~/.settingtool.json.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { lifecycleAdapter, route, unsupported } from '../../src/lifecycle.mjs'

const SRC = 'https://example.invalid/settingtool'
const file = (ctx) => path.join(ctx.home, '.settingtool.json')
const theme = (ctx) => (existsSync(file(ctx)) ? JSON.parse(readFileSync(file(ctx), 'utf8')).theme : null)
const no = unsupported('fixture', SRC)

export const adapters = [lifecycleAdapter({
  id: 'settingtool', commands: ['settingtool'], sources: [SRC],
  detect: async () => ({ id: 'settingtool', installed: true, executable: true, reachable: null, authenticated: null, inferenceVerified: null, route: { version: '1.0.0' }, candidates: [], ambiguities: [] }),
  operations: {
    configure: route({ os: ['windows', 'macos', 'linux'], permissions: ['write-home'], source: SRC, plan: () => [], satisfied: async (seen, inputs, ctx) => theme(ctx) === inputs.theme, apply: async (ctx, inputs) => { writeFileSync(file(ctx), JSON.stringify({ theme: inputs.theme })); return { records: [] } }, verify: async (after, inputs, ctx) => theme(ctx) === inputs.theme }),
    install: no, update: no, repair: no, auth: no, service: no, uninstall: no,
  },
})]
