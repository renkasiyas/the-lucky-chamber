// ABOUTME: Hex, SHA-256 and BLAKE2b-256 with no dependencies, so server and browser run identical code.
// ABOUTME: Checked against Node's crypto and the Rust contract vectors in backend/src/covenant/pot.test.ts.

export function toHex(bytes: Uint8Array): string {
  let out = ''
  for (const b of bytes) out += b.toString(16).padStart(2, '0')
  return out
}

export function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) throw new Error('invalid hex')
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

export function isHex(value: unknown, byteLength: number): value is string {
  return typeof value === 'string' && value.length === byteLength * 2 && /^[0-9a-f]*$/.test(value)
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

// Fractional parts of the square/cube roots of the first primes, as FIPS 180-4 defines them.
const PRIMES: number[] = []
for (let n = 2; PRIMES.length < 64; n++) if (PRIMES.every((p) => n % p !== 0)) PRIMES.push(n)

function rootFraction(prime: number, degree: 2n | 3n): number {
  // floor(prime^(1/degree) * 2^32) mod 2^32, by integer bisection
  const target = BigInt(prime) << (32n * degree)
  let lo = 0n
  let hi = 1n << 40n
  while (hi - lo > 1n) {
    const mid = (lo + hi) >> 1n
    if (mid ** degree <= target) lo = mid
    else hi = mid
  }
  return Number(lo & 0xffffffffn)
}

const SHA_K = PRIMES.map((p) => rootFraction(p, 3n))
const SHA_IV = PRIMES.slice(0, 8).map((p) => rootFraction(p, 2n))

export function sha256(data: Uint8Array): Uint8Array {
  const padded = new Uint8Array(((data.length + 8) >> 6 << 6) + 64)
  padded.set(data)
  padded[data.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 8, Math.floor(data.length / 0x20000000))
  view.setUint32(padded.length - 4, (data.length << 3) >>> 0)
  const h = SHA_IV.slice()
  const w = new Array<number>(64)
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n))
  for (let at = 0; at < padded.length; at += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(at + i * 4)
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }
    let [a, b, c, d, e, f, g, hh] = h
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const t1 = (hh + s1 + ((e & f) ^ (~e & g)) + SHA_K[i] + w[i]) >>> 0
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) >>> 0
      hh = g
      g = f
      f = e
      e = (d + t1) >>> 0
      d = c
      c = b
      b = a
      a = (t1 + t2) >>> 0
    }
    ;[a, b, c, d, e, f, g, hh].forEach((v, i) => (h[i] = (h[i] + v) >>> 0))
  }
  const out = new Uint8Array(32)
  const outView = new DataView(out.buffer)
  h.forEach((v, i) => outView.setUint32(i * 4, v))
  return out
}

const U64 = (1n << 64n) - 1n
const BLAKE_IV = [
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
]
const BLAKE_SIGMA = [
  '0123456789abcdef', 'ea489fd61c02b753', 'b8c052fdae367194', '7931dcbe265a40f8', '905724afe1bc683d',
  '2c6a0b834d75fe19', 'c51fed4a0763928b', 'db7ec13950f4862a', '6fe9b308c2d714a5', 'a2847615fb9e3cd0',
].map((row) => [...row].map((c) => parseInt(c, 16)))

export function blake2b256(data: Uint8Array): Uint8Array {
  const h = BLAKE_IV.slice()
  h[0] ^= 0x01010020n
  const blocks = Math.max(1, Math.ceil(data.length / 128))
  const padded = new Uint8Array(blocks * 128)
  padded.set(data)
  const view = new DataView(padded.buffer)
  const rotr = (x: bigint, n: bigint) => ((x >> n) | (x << (64n - n))) & U64
  for (let b = 0; b < blocks; b++) {
    const last = b === blocks - 1
    const m = Array.from({ length: 16 }, (_, i) => view.getBigUint64(b * 128 + i * 8, true))
    const v = [...h, ...BLAKE_IV]
    v[12] ^= BigInt(last ? data.length : (b + 1) * 128)
    if (last) v[14] ^= U64
    const g = (a: number, bb: number, c: number, d: number, x: bigint, y: bigint) => {
      v[a] = (v[a] + v[bb] + x) & U64
      v[d] = rotr(v[d] ^ v[a], 32n)
      v[c] = (v[c] + v[d]) & U64
      v[bb] = rotr(v[bb] ^ v[c], 24n)
      v[a] = (v[a] + v[bb] + y) & U64
      v[d] = rotr(v[d] ^ v[a], 16n)
      v[c] = (v[c] + v[d]) & U64
      v[bb] = rotr(v[bb] ^ v[c], 63n)
    }
    for (let r = 0; r < 12; r++) {
      const s = BLAKE_SIGMA[r % 10]
      g(0, 4, 8, 12, m[s[0]], m[s[1]])
      g(1, 5, 9, 13, m[s[2]], m[s[3]])
      g(2, 6, 10, 14, m[s[4]], m[s[5]])
      g(3, 7, 11, 15, m[s[6]], m[s[7]])
      g(0, 5, 10, 15, m[s[8]], m[s[9]])
      g(1, 6, 11, 12, m[s[10]], m[s[11]])
      g(2, 7, 8, 13, m[s[12]], m[s[13]])
      g(3, 4, 9, 14, m[s[14]], m[s[15]])
    }
    for (let i = 0; i < 8; i++) h[i] ^= v[i] ^ v[i + 8]
  }
  const out = new Uint8Array(32)
  const outView = new DataView(out.buffer)
  for (let i = 0; i < 4; i++) outView.setBigUint64(i * 8, h[i], true)
  return out
}
