/** Static contracts for the standalone, dependency-free Release installer. */
import type { ProductClosure, ProductGraph, ProductNode } from './product-closure.ts'

export function payloadDigest(bytes: Uint8Array): string
export function validateProductArchive(bytes: Uint8Array, prefix?: string): void
export function verifyProduct(artifactRoot: string, plan: ProductClosure, targetId: string): {
  target: ProductGraph
  checked: Map<string, { node: ProductNode; archive: string; edges: { dependencies: Record<string, string> } }>
}
export function installProduct(artifactRoot: string, destination: string, targetId: string, plan?: ProductClosure): {
  packages: number
  target: string
}
