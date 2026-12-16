// ABOUTME: Live TN10 acceptance for covenant pots: starts the built server with a throwaway wallet and plays real
// ABOUTME: games (payouts, server kill, missed shot, false report, call-off, refund without the server) by the browser's rules.
// Run from backend/: npm run build && npx tsx ../scripts/covenant-live.ts <work-dir> <funder-env-file> [scenario... | sweep]
// LIVE_REMOTE=https://host plays against a deployed TN10 site instead of starting a server.

import { spawn, type ChildProcess } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'
import { buildPot, deathRound, missedSpend, shooterSeat } from '../shared/covenant/pot.ts'
import { seatInput } from '../shared/covenant/amounts.ts'
import {
  joinTransaction, nextAction, potIsFunded, rejectTerms, restTransaction, stepIn, watchedAddresses,
  type ChainCoin, type CovenantState, type PlayerRecord,
} from '../shared/covenant/protocol.ts'

const require = createRequire(path.resolve('package.json'))
const wasm = require('kaspa-wasm')
const WebSocket = require('ws')

const [workDir, funderEnv, ...only] = process.argv.slice(2)
const NETWORK = 'testnet-10'
const PORT = 14201
const STAKE_KAS = 25
const REMOTE = process.env.LIVE_REMOTE
const API = REMOTE ? `${REMOTE}/api` : `http://127.0.0.1:${PORT}/api`
const WS = REMOTE ? REMOTE.replace(/^http/, 'ws') : `ws://127.0.0.1:${PORT + 1}`
const KASPA_API = 'https://api-tn10.kaspa.org'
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
async function utxosOf(addresses: string[]): Promise<any[]> {
  for (let tries = 0; ; tries++) {
    try {
      return (await rpc.getUtxosByAddresses({ addresses })).entries
    } catch (err) {
      if (tries === 5) throw err
      await sleep(2000)
      await rpc.connect().catch(() => undefined) // public nodes drop idle connections
    }
  }
}
const utxos = (address: string) => utxosOf([address])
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
  if (REMOTE) return
  fs.cpSync('config', 'dist/backend/config', { recursive: true })
  const out = fs.openSync(path.join(workDir, 'server.log'), 'a')
  server = spawn('node', ['dist/backend/src/index.js'], {
    stdio: ['ignore', out, out],
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test', NETWORK, PORT: String(PORT), WALLET_MNEMONIC: mnemonic,
      TREASURY_ADDRESS: TREASURY, DB_PATH: path.join(workDir, 'game.db'), BOTS_ENABLED: 'true', COVENANT_ENABLED: 'true',
      COVENANT_REFUND_DELAY_DAA: '12300', COVENANT_OPENING_WINDOW_SECONDS: '60',
    },
  })
  await waitFor('server health', 60_000, () => fetch(`${API}/health`).then((r) => r.ok, () => false))
}

// The same public API calls the browser makes.
const post = (route: string, body: unknown) =>
  fetch(KASPA_API + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
async function coinsAt(addresses: string[]): Promise<ChainCoin[]> {
  const coins = (await (await post('/addresses/utxos', { addresses })).json()) as any[]
  return coins.map((c) => ({
    address: c.address, transactionId: c.outpoint.transactionId, index: c.outpoint.index ?? 0,
    amount: BigInt(c.utxoEntry.amount), blockDaaScore: Number(c.utxoEntry.blockDaaScore),
  }))
}
const publicDaa = async () => Number(((await (await fetch(`${KASPA_API}/info/blockdag`)).json()) as any).virtualDaaScore)

// ── players ──────────────────────────────────────────────────────────────────

class Player {
  record: PlayerRecord | null = null
  address: string
  state: CovenantState | null = null
  ws: any
  private busy = false
  private sent = new Map<string, number>()
  private timer: NodeJS.Timeout | null = null
  private readonly onlineAt = Date.now()
  private decidedSince: number | null = null
  private watcher = setInterval(() => void this.watch().catch((err) => log('watch failed', err?.message)), 10_000)
  /**
   * gone: leaves once the pot is signed. unheard: online, but their shots never reach the server.
   * liar: reports the first shot as missed once it has clicked.
   * absent: never opens their first number.
   */
  constructor(private key: any, private role: 'plays' | 'gone' | 'unheard' | 'absent' | 'liar' = 'plays') {
    this.address = addressOf(key)
  }

  private async watch() {
    const { record, state } = this
    if (this.role === 'gone' || this.role === 'absent' || this.role === 'liar' || !record?.terms || !(record.potTxid ?? record.joinId) || !state) return
    const pot = buildPot(record.terms)
    const [coins, daaScore] = await Promise.all([coinsAt(watchedAddresses(pot)), publicDaa()])
    if (deathRound(state.open) !== null) this.decidedSince ??= daaScore
    const seat = record.terms.payoutAddresses.indexOf(this.address)
    const clock = { daaScore, onlineSince: daaScore - Math.floor((Date.now() - this.onlineAt) / 100), decidedSince: this.decidedSince }
    const move = stepIn({ pot, joinId: (record.potTxid ?? record.joinId)!, secret: record.secret, seat, open: state.open }, coins, clock)
    if (!move) return
    const reply = (await (await post('/transactions', restTransaction(move.coin, move.spend))).json()) as any
    log('browser sent', move.spend.entry, reply.transactionId ?? reply.error ?? JSON.stringify(reply))
    if (reply.transactionId) this.stepped.push(`${move.spend.entry}:${reply.transactionId}`)
  }
  stepped: string[] = []
  lied = false

  connect(roomId: string | null, onOpen: () => void) {
    this.ws = new WebSocket(WS)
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
    clearInterval(this.watcher)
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
    if (this.role === 'liar' && !this.lied && state.open.house.length === 2 && state.open.shots.length === 1) {
      this.lied = true
      const pot = buildPot(state.terms!)
      const [coin] = await coinsAt([pot.pots[0].address])
      const reply = (await (await post('/transactions', restTransaction(coin, missedSpend(pot, { at: 'pot', answered: 0 }, coin.amount, 1, state.open)))).json()) as any
      log('false report sent', reply.transactionId ?? JSON.stringify(reply))
    }
    try {
      const { roomId } = state
      this.record ??= { secret: crypto.randomBytes(192).toString('hex'), agreed: { stake: String(STAKE_KAS * 1e8), houseBps: 500, seats: state.seats.length } }
      const action = nextAction(state, this.address, this.record)
      if (action.kind === 'fund') {
        this.record.coinTxid = await send(this.key, [{ address: this.address, amount: BigInt(state.seatInput) }])
      } else if (action.kind === 'commit') this.once('covenant:commit', 'commit', { roomId, hashes: action.hashes })
      else if (action.kind === 'sign') {
        const refusal = rejectTerms(state, this.record!, {
          address: this.address, network: NETWORK, daaScore: await publicDaa(),
        })
        if (refusal) throw new Error(refusal)
        const join = joinTransaction(buildPot(state.terms!), state.seats.map((s) => s.coin!), state.joinId!)
        const tx = wasm.Transaction.deserializeFromSafeJSON(JSON.stringify(join))
        const seat = state.seats.findIndex((s) => s.address === this.address)
        this.record!.terms = state.terms!
        this.record!.joinId = state.joinId!
        this.once('covenant:signed', 'sign', { roomId, signatureScript: wasm.createInputSignature(tx, seat, this.key, wasm.SighashType.AllAnyOneCanPay) })
      } else if (this.role === 'absent') return
      else if (action.kind === 'verify-pot') {
        const pot = buildPot(this.record.terms!)
        const [coins, daaScore] = await Promise.all([coinsAt([pot.pots[0].address]), publicDaa()])
        if (potIsFunded(pot, state.potTxid!, coins, daaScore)) this.record.potTxid = state.potTxid!
      } else if (action.kind === 'open') {
        this.once('covenant:open', 'open', { roomId, number: action.number })
        if (this.role === 'gone') setTimeout(() => this.close(), 1000)
      } else if (action.kind === 'shoot' && (this.role === 'plays' || this.role === 'liar')) {
        this.once('covenant:shot', `shot${action.round}`, { roomId, round: action.round, number: action.number })
      }
    } catch (err: any) {
      log('player error', this.address.slice(-6), err?.message ?? String(err))
    } finally {
      this.busy = false
    }
  }
}

let nextKey = 0
const player = (role?: ConstructorParameters<typeof Player>[1]) => new Player(playerKey(nextKey++), role)
const playerKey = (i: number) => keyAt(`m/44'/111111'/1'/0/${i}`)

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

/** Checks every seat's payout on chain, whoever sent the closing transaction. */
async function checkPaid(name: string, state: CovenantState, kind: string, close = state.result?.txid) {
  if (state.result && state.result.kind !== kind) throw new Error(`${name}: closed by ${state.result.kind}, expected ${kind}`)
  const pot = buildPot(state.terms!)
  const addresses = watchedAddresses(pot)
  await waitFor(`${name}: stakes spent`, 60_000, async () => (await utxosOf(addresses)).length === 0)
  const victim = kind === 'missed' ? shooterSeat(pot.seats, state.missed!) : kind === 'resolve' ? shooterSeat(pot.seats, deathRound(state.open)!) : -1
  const back = (pot.amount - BigInt(pot.terms.settleFee)) / BigInt(pot.seats)
  const expected = state.seats.map((_, i) => (victim < 0 ? back : i === victim ? 0n : pot.survivorAmount))
  const got = async (address: string) =>
    (await utxos(address)).filter((e) => e.outpoint.transactionId === close).reduce((n, e) => n + BigInt(e.amount), 0n)
  await waitFor(`${name}: payouts on chain`, 60_000, async () => (await Promise.all(state.seats.map((s) => got(s.address)))).every((v, i) => v === expected[i]))
  log(`PASS ${name}`, JSON.stringify({ seats: pot.seats, kind, victim, pot: pot.pots[0].address, join: state.potTxid, close, paid: expected.map(String) }))
}
async function checkRoom(name: string, state: CovenantState, expected: string) {
  const room = await waitFor(`${name}: room ${expected}`, 60_000, async () => {
    const r = await roomOf(state.roomId)
    return r?.state === expected && r
  })
  if (expected === 'SETTLED') log(`${name}: room settled, dead seats`, room.seats.filter((s: any) => !s.alive).map((s: any) => s.index), 'payout', room.payoutTxId)
}

// ── scenarios ────────────────────────────────────────────────────────────────

const scenarios: Record<string, [players: number, run: () => Promise<void>]> = {
  resolve2: [2, () => playOut('resolve2', [player(), player()])],
  resolve3: [3, () => playOut('resolve3', Array.from({ length: 3 }, () => player()))],
  resolve4: [4, () => playOut('resolve4', Array.from({ length: 4 }, () => player()))],
  bots6: [1, async () => {
    const p = player()
    p.connect(null, () => p.emit('join_queue', { mode: 'REGULAR', seatPrice: STAKE_KAS, walletAddress: p.address, wantsBots: true }))
    const started = Date.now()
    const bots: number[] = []
    p.ws.on('message', (raw: Buffer) => {
      const { event, payload } = JSON.parse(raw.toString())
      const at = Math.round((Date.now() - started) / 1000)
      if (event === 'queue:update' && payload.bots > bots.length) bots.push(at)
      if (event === 'room:assigned') log('bots6: bots sat down after', bots.join(', '), 's; room after', at, 's')
    })
    await finish('bots6', [p])
    const room = await roomOf(p.state!.roomId)
    if (room.seats.filter((s: any) => s.isBot).length !== 5) throw new Error('bot seats are not marked')
  }],
  restart5: [5, async () => {
    const players = Array.from({ length: 5 }, () => player())
    await seat(players)
    await waitFor('first shot', 180_000, () => (players[0].state?.open.house.length ?? 0) > 0)
    server.kill('SIGKILL')
    log('restart5: server killed in round', players[0].state!.open.house.length)
    await sleep(3000)
    await startServer()
    await finish('restart5', players)
  }],
  missed3: [3, async () => {
    const players = [player('gone'), player(), player()]
    await seat(players)
    await finish('missed3', players.slice(1), 'missed')
  }],
  framed2: [2, async () => {
    const players = [player('unheard'), player()]
    await seat(players)
    const state = await closedState(players[1], 10)
    if (!players[0].stepped.some((s) => s.startsWith('answer'))) throw new Error('the reported player never had to answer')
    await checkPaid('framed2', state, 'resolve')
    players.forEach((p) => p.close())
  }],
  // A player lies about a shot that was taken. No browser helps, so the server alone has to disprove it.
  liar2: [2, async () => {
    for (let tries = 0; tries < 4; tries++) {
      const players = [player('liar'), player('liar')]
      players[0].lied = true
      await seat(players)
      await finish('liar2', players)
      if (players[1].lied) return
      log('liar2: the first shot killed, so there was nothing to lie about; again')
      nextKey = 0
    }
  }],
  calledOff3: [3, async () => {
    const players = [player(), player(), player('absent')]
    await seat(players)
    const state = await closedState(players[0])
    await checkPaid('calledOff3', state, 'calledOff')
    await checkRoom('calledOff3', state, 'ABORTED')
    players.forEach((p) => p.close())
  }],
  // The server dies for good mid-game: the players' own browsers return the stakes.
  refund2: [2, async () => {
    const players = [player(), player()]
    await seat(players)
    await waitFor('first round', 180_000, () => (players[0].state?.open.house.length ?? 0) > 0)
    server.kill('SIGKILL')
    const sent = await waitFor('a browser to act', 30 * 60_000, () => players.flatMap((p) => p.stepped)[0])
    const [entry, txid] = sent.split(':')
    await checkPaid('refund2', players[0].state!, entry.startsWith('resolve') ? 'resolve' : entry, txid)
    players.forEach((p) => p.close())
    await startServer()
  }],
}
async function finish(name: string, players: Player[], kind = 'resolve') {
  const state = await closedState(players[0], 12)
  await checkPaid(name, state, kind)
  await checkRoom(name, state, 'SETTLED')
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

  const want = 2_700_000_000n
  const testKeys = [
    ...Array.from({ length: 17 }, (_, i) => playerKey(i)), ...Array.from({ length: 20 }, (_, i) => botKey(`bot${i + 1}`)), botKey('bot-bank'), keyAt(`m/44'/111111'/9'/0/0`),
  ]
  const sweep = async () => {
    for (const key of testKeys) {
      const from = addressOf(key)
      const entries = await utxos(from)
      if (!entries.length) continue
      const { transactions } = await wasm.createTransactions({ entries, outputs: [], changeAddress: addressOf(funder), priorityFee: 0n, networkId: NETWORK })
      for (const tx of transactions) {
        tx.sign([key])
        await tx.submit(rpc)
      }
    }
    await sleep(5000)
    log('swept; reserve holds', Number(await balance(addressOf(funder))) / 1e8, 'TKAS')
  }
  if (only[0] === 'sweep') return sweep().then(() => rpc.disconnect())
  const fund = async (keys: any[]) => {
    const short = []
    for (const key of keys) if ((await balance(addressOf(key))) < want) short.push({ address: addressOf(key), amount: want })
    if (!short.length) return
    log('funded', short.length, 'wallets in', await send(funder, short))
    await waitFor('funding', 60_000, async () => (await balance(short.at(-1)!.address)) >= want)
  }

  await startServer()
  const failed: string[] = []
  for (const [name, [seats, run]] of Object.entries(scenarios)) {
    if (only.length && !only.includes(name)) continue
    if (REMOTE && ['restart5', 'refund2', 'bots6'].includes(name)) { // these stop the server or fund its bots
      log('skip', name, '(needs a local server)')
      if (only.length) failed.push(name)
      continue
    }
    log('start', name)
    await sweep()
    nextKey = 0
    if (name === 'bots6') await send(funder, [{ address: addressOf(botKey('bot-bank')), amount: 15_000_000_000n }]) // the server spreads it over five bots
    await fund(testKeys.slice(0, seats))
    await run().catch((err) => {
      failed.push(name)
      log(`FAIL ${name}:`, err?.message ?? String(err))
    })
  }
  server?.kill('SIGTERM')
  await sweep()
  log(failed.length ? `FAILED: ${failed.join(', ')}` : 'ALL PASSED')
  process.exit(failed.length ? 1 : 0)
}
main().catch((err) => {
  console.error(err?.message ?? err)
  server?.kill()
  process.exit(1)
})
