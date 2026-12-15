// ABOUTME: Kaspa address <-> output script, so the browser can check where a pot pays without a wallet library.

import { concat, fromHex, toHex } from './bytes.ts'

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
const VERSION_SCHNORR = 0
const VERSION_ECDSA = 1
const VERSION_P2SH = 8

function polymod(values: number[]): bigint {
  const generators = [0x98f2bc8e61n, 0x79b76d99e2n, 0xf33e5fb3c4n, 0xae2eabe2a8n, 0x1e4f43e470n]
  let c = 1n
  for (const d of values) {
    const top = c >> 35n
    c = ((c & 0x07ffffffffn) << 5n) ^ BigInt(d)
    generators.forEach((g, i) => {
      if ((top >> BigInt(i)) & 1n) c ^= g
    })
  }
  return c ^ 1n
}

function regroup(data: ArrayLike<number>, from: number, to: number, pad: boolean): number[] {
  let acc = 0
  let bits = 0
  const out: number[] = []
  for (let i = 0; i < data.length; i++) {
    acc = ((acc << from) | data[i]) & 0xffff
    bits += from
    while (bits >= to) {
      bits -= to
      out.push((acc >> bits) & ((1 << to) - 1))
    }
  }
  if (pad) {
    if (bits > 0) out.push((acc << (to - bits)) & ((1 << to) - 1))
  } else if (bits >= from || ((acc << (to - bits)) & ((1 << to) - 1)) !== 0) {
    throw new Error('invalid address padding')
  }
  return out
}

const prefixValues = (prefix: string) => [...prefix].map((c) => c.charCodeAt(0) & 0x1f)

export function addressPrefix(network: string): string {
  return network === 'mainnet' ? 'kaspa' : 'kaspatest'
}

/** Script bytes (hex, version 0) that an address is paid with. Throws on any malformed address. */
export function scriptFromAddress(address: string): string {
  const [prefix, body, extra] = address.split(':')
  if (!prefix || !body || extra !== undefined) throw new Error('invalid address')
  const values = [...body].map((c) => CHARSET.indexOf(c))
  if (values.length < 9 || values.includes(-1)) throw new Error('invalid address')
  if (polymod([...prefixValues(prefix), 0, ...values]) !== 0n) throw new Error('invalid address checksum')
  const [version, ...payload] = regroup(values.slice(0, -8), 5, 8, false)
  const key = toHex(Uint8Array.from(payload))
  if (version === VERSION_SCHNORR && payload.length === 32) return `20${key}ac`
  if (version === VERSION_ECDSA && payload.length === 33) return `21${key}ab`
  if (version === VERSION_P2SH && payload.length === 32) return `aa20${key}87`
  throw new Error('unsupported address type')
}

/** Address for a P2SH script (`aa20<hash>87`). */
export function addressFromP2sh(scriptHex: string, network: string): string {
  const match = /^aa20([0-9a-f]{64})87$/.exec(scriptHex)
  if (!match) throw new Error('not a P2SH script')
  const prefix = addressPrefix(network)
  const payload = regroup(concat(Uint8Array.of(VERSION_P2SH), fromHex(match[1])), 8, 5, true)
  const checksum = polymod([...prefixValues(prefix), 0, ...payload, 0, 0, 0, 0, 0, 0, 0, 0])
  const tail = Array.from({ length: 8 }, (_, i) => Number((checksum >> BigInt(5 * (7 - i))) & 31n))
  return `${prefix}:${[...payload, ...tail].map((v) => CHARSET[v]).join('')}`
}
