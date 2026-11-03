// Publishes one revision of the follow-conflict journey's profile, staged at the root of a package
// copy (its imports resolve from there): node publish.mjs <catalog root> <theme>.
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { loadSupport } from './src/inventory.mjs'
import { indexEntry } from './src/profiles/catalog.mjs'
import { profileBytes } from './src/profiles/export.mjs'

const [root, theme] = process.argv.slice(2)
const os = { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform]
const p = { schemaVersion: 1, kind: 'public-profile', id: 'journey-setup', creator: 'sample', authorshipKind: 'original', license: 'MIT', intendedWorkflow: 'The follow-conflict journey.', platforms: [{ os, arch: 'x64' }], tools: [{ id: 'settingtool', version: '1.0.0' }], settings: { settingtool: { theme } }, permissions: ['network', 'write-home'], collectionWindow: { maxAgeDays: 30 } }
const bytes = Buffer.from(profileBytes(p))
mkdirSync(path.join(root, p.id), { recursive: true })
writeFileSync(path.join(root, p.id, 'profile.json'), bytes)
const entry = indexEntry({ profile: p, bytes, rel: p.id + '/profile.json', creatorApproved: true, support: loadSupport() })
writeFileSync(path.join(root, 'index.json'), JSON.stringify({ schemaVersion: 1, profiles: [entry] }))
console.log(JSON.stringify({ digest: entry.revision.digest }))
