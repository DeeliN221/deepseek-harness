/** Release gate observer: read the real settled Loader after the installed Host's startup policy. */
import { writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { relative, isAbsolute } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { auditStartupEntries } from '@deepseek-ai/dsh-app-boot'
export const inject = ['appReady', 'loader']
export function apply(ctx, config) {
  ctx.effect(() => ctx.appReady.onReady(() => {
    void (async () => {
      try {
        await auditStartupEntries(ctx, 'release startup gate')
        const entries = [...ctx.loader.entries()].map(entry => ({ id: entry.options.id, module: entry.options.name, disabled: entry.disabled, state: entry.fiber?.state ?? null }))
        const cache = ctx.loader.internal?.loadCache
        if (!cache) throw new Error('Installed Loader module-cache evidence is unavailable')
        const modules = [...new Set([...cache.keys(), ...Object.keys(createRequire(import.meta.url).cache).map(path => pathToFileURL(path).href)])].sort()
        const externalModules = modules.filter(url => {
          if (!url.startsWith('file:')) return false
          const path = relative(config.root, fileURLToPath(url))
          return path === '..' || path.startsWith('../') || isAbsolute(path)
        })
        if (externalModules.length) throw new Error(`Installed product loaded modules outside its installation: ${externalModules.join(', ')}`)
        writeFileSync(config.output, JSON.stringify({ appReady: true, requiredPolicyPassed: true, policy: 'installed auditStartupEntries', entries, modules, externalModules }, null, 2) + '\n')
      } catch (error) {
        writeFileSync(config.output, JSON.stringify({ appReady: true, requiredPolicyPassed: false, error: String(error?.stack ?? error) }) + '\n')
      }
    })()
  }))
}
