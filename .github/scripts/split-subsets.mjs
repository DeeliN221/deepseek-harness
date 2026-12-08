/**
 * Split a self-contained release into per-target install subsets.
 *
 * The full artifact carries every declared target plus the npm publish copies
 * (about 1.9 GB); one machine needs only the payloads its own target graph
 * reaches (about 480-540 MB). The offline installer validates exactly the bytes
 * it installs, so a trimmed subset installs identically as long as the closure,
 * the installer, the startup observer and the source lock travel with it.
 *
 * Usage: node .github/scripts/split-subsets.mjs <artifactDir> <outDir> <target,target,...>
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'

const [, , artifactArg, outArg, targetsArg] = process.argv
if (artifactArg === undefined || outArg === undefined || targetsArg === undefined) {
  throw new Error('usage: split-subsets.mjs <artifactDir> <outDir> <target,target,...>')
}
const artifact = resolve(artifactArg)
const out = resolve(outArg)
const plan = JSON.parse(readFileSync(join(artifact, 'product-closure.json'), 'utf8'))
const shared = ['product-closure.json', 'offline-install.mjs', 'startup-observer.mjs', 'release-manifest.json', 'SHA256SUMS']

/** Copy one target's graph payloads and the files every install verifies. */
function subset(targetId) {
  const target = plan.targets.find(row => row.id === targetId)
  if (target === undefined) throw new Error(`Release does not declare target ${targetId}`)
  const nodes = new Map(plan.nodes.map(node => [node.id, node]))
  const dir = join(out, targetId)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(join(dir, 'sources'), { recursive: true })
  let payloads = 0
  for (const id of Object.keys(target.packages ?? {})) {
    const node = nodes.get(id)
    const source = join(artifact, node.artifact)
    const destination = join(dir, node.artifact)
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(source, destination)
    payloads += 1
  }
  copyFileSync(join(artifact, 'sources/pnpm-lock.yaml'), join(dir, 'sources/pnpm-lock.yaml'))
  for (const name of shared) if (existsSync(join(artifact, name))) copyFileSync(join(artifact, name), join(dir, name))
  execFileSync('tar', ['-czf', join(out, `${targetId}-subset.tar.gz`), '-C', dir, '.'])
  rmSync(dir, { recursive: true, force: true })
  return payloads
}

mkdirSync(out, { recursive: true })
const summary = targetsArg.split(',').map(targetId => ({ targetId, payloads: subset(targetId.trim()) }))
writeFileSync(join(out, 'subsets.json'), JSON.stringify({ version: plan.version, sourceCommit: plan.sourceCommit, subsets: summary }, null, 2) + '\n')
console.log(JSON.stringify(summary))
