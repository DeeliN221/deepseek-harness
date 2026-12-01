/** Content digests that make a release set comparable across devices. @module @deepseek-ai/dsh-release-ledger/digest */

import { createHash } from 'node:crypto'

/**
 * Hash bytes the way `sha256sum` does.
 * @param data - text or raw bytes to hash.
 * @returns Lowercase hexadecimal digest.
 */
export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * Hash a profile snapshot so two devices can prove they carry the same profile.
 *
 * Paths are sorted before hashing, so the digest depends on the snapshot's
 * contents and not on the order a caller happened to read them in. Each entry
 * contributes its path and its own content digest rather than the content
 * itself, which keeps a large lockfile from doubling the bytes hashed.
 * @param files - snapshot-relative path mapped to its UTF-8 content.
 * @returns Lowercase hexadecimal digest over the ordered path and content pairs.
 */
export function profileDigest(files: Readonly<Record<string, string>>): string {
  const ordered = Object.keys(files).sort()
  const lines = ordered.map(path => `${path}\u0000${sha256Hex(files[path] as string)}\n`)
  return sha256Hex(lines.join(''))
}
