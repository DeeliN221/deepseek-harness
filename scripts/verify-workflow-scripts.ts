/**
 * Fail when a GitHub workflow invokes an npm script the target manifest lacks.
 *
 * A workflow that says `pnpm run release:pack:selfcontained` turns into
 * `ERR_PNPM_NO_SCRIPT` only after the push; this gate catches the missing alias
 * while the change is still local. `pnpm --dir <path> run <script>` resolves the
 * script against `<path>/package.json`, everything else against the root one.
 * Both `pnpm run` and `npm run` are checked.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

interface Manifest { scripts?: Record<string, string> }
const manifests = new Map<string, Set<string>>()
function scriptsOf(directory: string): Set<string> | undefined {
  const cached = manifests.get(directory)
  if (cached !== undefined) return cached
  try {
    const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as Manifest
    const scripts = new Set(Object.keys(manifest.scripts ?? {}))
    manifests.set(directory, scripts)
    return scripts
  } catch {
    return undefined
  }
}
const pattern = /(?:pnpm|npm)\s+(?:--dir\s+(\S+)\s+)?run\s+([A-Za-z0-9:_-]+)/gu
const workflowDir = '.github/workflows'
const missing: string[] = []
let checked = 0
for (const file of readdirSync(workflowDir).filter(name => /\.ya?ml$/u.test(name)).sort()) {
  const text = readFileSync(join(workflowDir, file), 'utf8')
  for (const match of text.matchAll(pattern)) {
    const directory = match[1] ?? '.'
    const script = match[2]
    if (script === undefined) continue
    checked++
    const scripts = scriptsOf(directory)
    if (scripts === undefined) missing.push(`${file}: ${directory}/package.json is unreadable for ${script}`)
    else if (!scripts.has(script)) missing.push(`${file}: ${directory}/package.json has no script ${script}`)
  }
}
for (const entry of missing) console.error(`verify-workflow-scripts: ${entry}`)
if (missing.length > 0) {
  console.error(`verify-workflow-scripts: ${String(missing.length)} workflow script reference(s) unresolved`)
  process.exit(1)
}
console.log(`verify-workflow-scripts: ${String(checked)} reference(s) across workflows are all defined`)
