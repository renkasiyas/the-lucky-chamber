// ABOUTME: Next.js configuration for Kaspa Russian Roulette frontend
// ABOUTME: Configures Turbopack for WASM and enables async WebAssembly

import path from 'path'
import type { NextConfig } from 'next'

// The frontend imports ../shared, so the build root is the repository, in containers too.
const root = path.join(__dirname, '..')

const nextConfig: NextConfig = {
  // Use Turbopack with async WebAssembly support
  turbopack: {
    root,
    resolveExtensions: ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.json', '.wasm'],
  },
  // Enable standalone output for Docker deployments
  output: 'standalone',
  outputFileTracingRoot: root,
}

export default nextConfig
