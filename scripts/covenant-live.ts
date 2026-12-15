// ABOUTME: Live TN10 acceptance for covenant pots: starts the built server with a throwaway wallet and plays real
// ABOUTME: rounds (payout at 2, 4, 5 and 6 seats, stall and burn, refund, server kill) using the browser's rules.
// Run from backend/: npm run build && npx tsx ../scripts/covenant-live.ts <work-dir> <funder-env-file> [scenario...]

import { spawn, type ChildProcess } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'
import { buildPot, deathRound, shardHashes, shooterSeat } from '../shared/covenant/pot.ts'
import { seatInput } from '../shared/covenant/amounts.ts'
import { joinTransaction, nextAction, potIsFunded, rejectTerms, releaseIsDue, type CovenantState, type PlayerRecord } from '../shared/covenant/protocol.ts'

const require = createRequire(path.resolve('package.json'))
const wasm = require('kaspa-wasm')
const WebSocket = require('ws')

const [workDir, funderEnv, ...only] = process.argv.slice(2)
const NETWORK = 'testnet-10'
const PORT = 14201
const STAKE_KAS = 25
const API = `http://127.0.0.1:${PORT}/api`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a)

fs.mkdirSync(workDir, { recursive: true, mode: 0o700 })
const walletFile = path.join(workDir, 'mnemonic')
if (!fs.existsSync(walletFile)) fs.writeFileSync(walletFile, wasm.Mnemonic.random(24).phrase, { mode: 0o600 })
const mnemonic = fs.readFileSync(walletFile, 'utf8')
const root = new wasm.XPrv(new wasm.Mnemonic(mnemonic).toSeed())
const keyAt = (p: string) => root.derivePath(p).toPrivateKey()
const addressOf = (key: any) => key.toAddress(NETWORK).toString()
const botKey = (id: string) => keyAt(`m/44'/111111'/0'/0/${crypto.createHash('sha256').update(id).digest().readUInt32BE(0) % 0x80000000}`)
const TREASURY = addressOf(keyAt(`m/44'/111111'/9'/0/0`))

const rpc = new wasm.RpcClient({ resolver: new wasm.Resolver(), networkId: NETWORK })
const utxos = async (address: string) => (await rpc.getUtxosByAddresses({ addresses: [address] })).entries as any[]
const balance = async (address: string) => (await utxos(address)).reduce((n, e) => n + BigInt(e.amount), 0n)

async function send(key: any, outputs: Array<{ address: string; amount: bigint }>): Promise<string> {
  const from = addressOf(key)
  const { transactions } = await wasm.createTransactions({
    entries: await utxos(from), outputs, changeAddress: from, priorityFee: 1_000_000n, networkId: NETWORK,
  })
  let id = ''
  for (const tx of transactions) {
    tx.sign([key])
    id = await tx.submit(rpc)
  }
  return id
}

async function waitFor<T>(what: string, ms: number, probe: () => Promise<T | null | undefined | false> | T | null | undefined | false): Promise<T> {
  const until = Date.now() + ms
  for (;;) {
    const got = await probe()
    if (got) return got
    if (Date.now() > until) throw new Error(`timed out: ${what}`)
    await sleep(1000)
  }
}

// ── server ───────────────────────────────────────────────────────────────────

let server: ChildProcess
async function startServer() {
  fs.cpSync('config', 'dist/backend/config', { recursive: true })
  const out = fs.openSync(path.join(workDir, 'server.log'), 'a')
  server = spawn('node', ['dist/backend/src/index.js'], {
    stdio: ['ignore', out, out],
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test', NETWORK, PORT: String(PORT), WALLET_MNEMONIC: mnemonic,
      TREASURY_ADDRESS: TREASURY, DB_PATH: path.join(workDir, 'game.db'), BOTS_ENABLED: 'true', COVENANT_ENABLED: 'true',
      COVENANT_FORFEIT_DELAY_DAA: '3600', COVENANT_REFUND_DELAY_DAA: '6600',
    },
  })
  await waitFor('server health', 60_000, () => fetch(`${API}/health`).then((r) => r.ok, () => false))
}

// ── players ──────────────────────────────────────────────────────────────────

class Player {
  record: PlayerRecord | null = null
  address: string
  state: CovenantState | null = null
  ws: any
  private busy = false
  private sent = new Map<string, number>()
  private timer: NodeJS.Timeout | null = null
  constructor(private key: any, private silent = false) {
    this.address = addressOf(key)
  }

  connect(roomId: string | null, onOpen: () => void) {
    this.ws = new WebSocket(`ws://127.0.0.1:${PORT + 1}`)
    this.ws.on('error', () => undefined)
    this.ws.on('open', () => {
      this.sent.clear()
      this.emit('identify', { walletAddress: this.address })
      onOpen()
    })
    this.ws.on('message', (raw: Buffer) => {
      const { event, payload } = JSON.parse(raw.toString())
      if (event === 'room:assigned' || event === 'room:update') roomId ??= payload.roomId ?? payload.room?.id ?? payload.room
      if (event === 'covenant:state') void this.onState(payload)
      if (event === 'covenant:error' || event === 'error') log('server said:', payload.message)
      if (event === 'turn:start' && payload.walletAddress === this.address) this.emit('ready_for_turn', { roomId: payload.roomId, walletAddress: this.address })
      if (event === 'turn:timer_start') setTimeout(() => this.emit('pull_trigger', { roomId: payload.roomId, walletAddress: this.address }), 300)
      if (event === 'game:end') this.emit('confirm_results_shown', { roomId: payload.roomId, walletAddress: this.address })
    })
    this.ws.on('close', () => {
      if (this.timer) clearInterval(this.timer)
      if (!this.closed) setTimeout(() => this.connect(roomId, () => undefined), 1000)
    })
    this.timer = setInterval(() => roomId && this.emit('covenant:sync', { roomId }), 2000)
  }
  private closed = false
  close() {
    this.closed = true
    this.ws.close()
  }
  emit(event: string, payload: unknown) {
    if (this.ws.readyState === 1) this.ws.send(JSON.stringify({ event, payload }))
  }
  private once(event: string, key: string, payload: object) {
    if (Date.now() - (this.sent.get(key) ?? 0) < 15_000) return
    this.sent.set(key, Date.now())
    this.emit(event, payload)
  }

  private async onState(state: CovenantState) {
    this.state = state
    if (this.busy) return
    this.busy = true
    try {
      const { roomId } = state
      this.record ??= { secret: crypto.randomBytes(192).toString('hex'), agreed: { stake: String(STAKE_KAS * 1e8), houseBps: 500, seats: state.seats.length } }
      const action = nextAction(state, this.address, this.record, Date.now())
      if (action.kind === 'fund') {
        this.record.coinTxid = await send(this.key, [{ address: this.address, amount: BigInt(state.seatInput) }])
      } else if (action.kind === 'commit') this.once('covenant:commit', 'commit', { roomId, hashes: shardHashes(this.record!.secret) })
      else if (action.kind === 'sign') {
        const { virtualDaaScore } = await rpc.getServerInfo()
        const refusal = rejectTerms(state, this.record!, {
          address: this.address, network: NETWORK, daaScore: Number(virtualDaaScore),
        })
        if (refusal) throw new Error(refusal)
        const join = joinTransaction(buildPot(state.terms!), state.seats.map((s) => s.coin!), state.joinId!)
        const tx = wasm.Transaction.deserializeFromSafeJSON(JSON.stringify(join))
        const seat = state.seats.findIndex((s) => s.address === this.address)
        this.record!.terms = state.terms!
        this.record!.signedAt = Date.now()
        this.once('covenant:signed', 'sign', { roomId, signatureScript: wasm.createInputSignature(tx, seat, this.key, wasm.SighashType.AllAnyOneCanPay) })
      } else if (this.silent) return
      else if (action.kind === 'verify-pot') {
        // The same public API and response shape the browser uses.
        const pot = buildPot(this.record.terms!)
        const get = async (path: string) => (await fetch(`https://api-tn10.kaspa.org${path}`)).json() as Promise<any>
        const [coins, dag] = await Promise.all([get(`/addresses/${pot.address}/utxos`), get('/info/blockdag')])
        const seen = coins.map((c: any) => ({ amount: BigInt(c.utxoEntry.amount), blockDaaScore: Number(c.utxoEntry.blockDaaScore) }))
        if (potIsFunded(pot, seen, Number(dag.virtualDaaScore))) this.record.potVerified = true
      }
      else if (action.kind === 'reveal') this.once('covenant:reveal', `reveal${action.round}`, { roomId, round: action.round, shard: action.shard })
      else if (action.kind === 'release' && releaseIsDue(this.record.terms!, Number((await rpc.getServerInfo()).virtualDaaScore))) this.once('covenant:release', 'release', { roomId, secret: action.secret })
    } catch (err: any) {
      log('player error', this.address.slice(-6), err?.message ?? String(err))
    } finally {
      this.busy = false
    }
  }
}

let nextKey = 0
const player = (silent = false) => new Player(keyAt(`m/44'/111111'/1'/0/${nextKey++}`), silent)

async function seat(players: Player[]): Promise<string> {
  const res = await fetch(`${API}/rooms`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'REGULAR', seatPrice: STAKE_KAS, playerCount: players.length }),
  })
  const { room, error } = (await res.json()) as any
  if (!room) throw new Error(error)
  for (const p of players) {
    p.connect(room.id, () => p.emit('join_room', { roomId: room.id, walletAddress: p.address }))
    await sleep(500)
  }
  return room.id
}

const roomOf = async (id: string) => fetch(`${API}/rooms/${id}`).then(async (r) => ((await r.json()) as any).room, () => null)
const closedState = (p: Player, minutes = 5) =>
  waitFor('pot to close', minutes * 60_000, () => p.state?.stage === 'closed' && p.state.result?.txid && p.state)

async function checkPaid(name: string, state: CovenantState, kind: string) {
  if (state.result!.kind !== kind) throw new Error(`${name}: closed by ${state.result!.kind}, expected ${kind}`)
  const pot = buildPot(state.terms!)
  await waitFor(`${name}: pot spent`, 60_000, async () => (await utxos(pot.address)).length === 0)
  const txid = state.result!.txid!
  const death = deathRound(pot, state.open)
  const got = async (address: string) =>
    (await utxos(address)).filter((e) => e.outpoint.transactionId === txid).reduce((n, e) => n + BigInt(e.amount), 0n)
  const victim = death === null ? -1 : shooterSeat(pot.seats, death)
  const expected = pot.payoutScripts.map((_, i) => {
    if (kind === 'resolve') return i === victim ? 0n : pot.survivorAmount
    return kind === 'refund' || state.seats[i].address !== silentAddress ? pot.ownStakeAmount : 0n
  })
  await waitFor(`${name}: payouts on chain`, 60_000, async () => {
    const paid = await Promise.all(state.seats.map((s) => got(s.address)))
    return paid.every((v, i) => v === expected[i])
  })
  log(`PASS ${name}`, JSON.stringify({ seats: pot.seats, kind, death, pot: pot.address, join: state.potTxid, close: txid, paid: expected.map(String) }))
}
let silentAddress = ''

// ── scenarios ────────────────────────────────────────────────────────────────

const scenarios: Record<string, () => Promise<void>> = {
  async resolve2() { await playOut('resolve2', [player(), player()]) },
  async resolve4() { await playOut('resolve4', Array.from({ length: 4 }, () => player())) },
  async bots6() {
    const p = player()
    p.connect(null, () => p.emit('join_queue', { mode: 'REGULAR', seatPrice: STAKE_KAS, walletAddress: p.address, wantsBots: true }))
    await finish('bots6', [p])
  },
  async restart5() {
    const players = Array.from({ length: 5 }, () => player())
    const id = await seat(players)
    await waitFor('first shot', 180_000, async () => (await roomOf(id))?.state === 'PLAYING')
    server.kill('SIGKILL')
    log('restart5: server killed in round', (players[0].state?.open.server.length ?? 0) || 1)
    await sleep(3000)
    await startServer()
    await finish('restart5', players)
  },
  async forfeit3() {
    const players = [player(), player(), player(true)]
    silentAddress = players[2].address
    await seat(players)
    await checkPaid('forfeit3', await closedState(players[0], 20), 'forfeit')
    players.forEach((p) => p.close())
  },
  async refund2() {
    const players = [player(true), player(true)]
    silentAddress = ''
    await seat(players)
    await checkPaid('refund2', await closedState(players[0], 25), 'refund')
    players.forEach((p) => p.close())
  },
}
async function finish(name: string, players: Player[]) {
  await checkPaid(name, await closedState(players[0], 8), 'resolve')
  players.forEach((p) => p.close())
}
async function playOut(name: string, players: Player[]) {
  await seat(players)
  await finish(name, players)
}

async function main() {
  await rpc.connect()
  const phrase = /^WALLET_MNEMONIC=(.+)$/m.exec(fs.readFileSync(funderEnv, 'utf8'))![1].trim().replace(/^["']|["']$/g, '')
  const funder = new wasm.XPrv(new wasm.Mnemonic(phrase).toSeed()).derivePath(`m/44'/111111'/0'/0/0`).toPrivateKey()
  log('reserve', addressOf(funder), 'holds', Number(await balance(addressOf(funder))) / 1e8, 'TKAS')
  if (only[0] === 'balance') return rpc.disconnect()

  const playerKeys = Array.from({ length: 17 }, (_, i) => keyAt(`m/44'/111111'/1'/0/${i}`))
  const botKeys = Array.from({ length: 5 }, (_, i) => botKey(`bot${i + 1}`))
  const want = 2_700_000_000n
  if (want < seatInput(BigInt(STAKE_KAS * 1e8), 2)) throw new Error('funding too small')
  const short = []
  for (const key of [...playerKeys, ...botKeys]) if ((await balance(addressOf(key))) < want) short.push({ address: addressOf(key), amount: want })
  if (short.length) log('funded', short.length, 'wallets in', await send(funder, short))
  await waitFor('funding', 60_000, async () => !short.length || (await balance(short.at(-1)!.address)) >= want)

  await startServer()
  const failed: string[] = []
  for (const [name, run] of Object.entries(scenarios)) {
    if (only.length && !only.includes(name)) continue
    log('start', name)
    await run().catch((err) => {
      failed.push(name)
      log(`FAIL ${name}:`, err?.message ?? String(err))
    })
  }
  server.kill('SIGTERM')
  log(failed.length ? `FAILED: ${failed.join(', ')}` : 'ALL PASSED', 'house received', Number(await balance(TREASURY)) / 1e8)
  process.exit(failed.length ? 1 : 0)
}
main().catch((err) => {
  console.error(err?.message ?? err)
  server?.kill()
  process.exit(1)
})
