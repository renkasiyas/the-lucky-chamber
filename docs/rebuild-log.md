# Lucky Chamber Covenant Rebuild — Build Log (KSNV-158)

Append-only durable state across the multi-day build. Newest entries at the bottom of each day.
Branch: `covenant-rebuild` (off `dev`). TN10 only; NO mainnet until all ship gates green.

---

## 2026-07-02 — Session 1: ground-truth verification + tooling scout

### Verified against v2.0.1 source (READ-ONLY ref at `reference/rusty-kaspa`, tag v2.0.1, HEAD cfafeb4)

Script-engine constants (`crypto/txscript/src/lib.rs`):
- `MAX_STACK_SIZE = 244` (lib.rs:76) — the S1 audit target. Stack check is `combined_size > MAX_STACK_SIZE` where combined = dstack+astack (lib.rs:674). **Per-execution-path**, not cumulative across branches.
- `MAX_SCRIPT_ELEMENT_SIZE_POST_TOCCATA = 1_000_000` (lib.rs:80)
- `MAX_SCRIPTS_SIZE_POST_TOCCATA = 1_000_000` (lib.rs:78) — the FORFEIT script *size* ceiling (est. 12–25KB, 40× headroom).
- `MAX_OPS_PER_SCRIPT_POST_TOCCATA = 1_000_000` (lib.rs:82)
- `LOCK_TIME_THRESHOLD = 500_000_000_000` (lib.rs:86) = 5e11 — DAA scores must be below this; D1/D2 are DAA units.
- `MAX_TX_IN_SEQUENCE_NUM = u64::MAX` (lib.rs:83)

CLTV (`OpCheckLockTimeVerify` = 0xb0, mod.rs:1014-1064): **POPS** the locktime arg via `pop_raw()` (no DROP — matches memory note). Requires `stack_lock_time <= tx.lock_time`, requires type-consistency (both < threshold ⇒ DAA), requires `input.sequence != MAX_TX_IN_SEQUENCE_NUM`. So FORFEIT branch = `<D1> CLTV`, spending tx sets `lock_time = D1` (D1 < 5e11) and input `sequence != u64::MAX`. Consensus-invalid before DAA reaches D1. CONFIRMED design-sound.

Opcode surface (KIP-17/20 specs cross-checked; all active post-Toccata):
- Hash: `OpBlake2b`, `OpBlake2bWithKey`(0xa7), `OpBlake3`(0xd9), `OpSha256` (SilverScript `sha256()`/`blake2b()` builtins exist).
- Bytes: `OpCat`(0x7e), `OpSubstr`(0x7f); `OpNum2Bin`(0xcd)/`OpBin2Num`(0xce); `OpMul/Div/Mod`(0x95/96/97).
- Introspection (KIP-17): `OpTxOutputAmount`(0xc2), `OpTxOutputSpk`(0xc3), `OpTxOutputCount`(0xb4), `OpTxInputIndex`(0xb9), `OpOutpointTxId`(0xba), `OpOutpointIndex`(0xbb), `OpTxLockTime`(0xb5).
- Covenant ctx (KIP-20): `OpInputCovenantId`(0xcf), `OpOutputCovenantId`(0xd5), `OpCovInputCount/Idx`(0xd0/d1), `OpCovOutputCount/Idx`(0xd2/d3).
- Sig: `OpCheckSig`(0xac), `OpCheckSigVerify`(0xad) — for COOP-ABORT.

Covenant ID genesis (`consensus/core/src/hashing/covenant_id.rs`): `CovenantIDHash("CovenantID", tx_id ‖ le_u32(index) ‖ le_u64(len) ‖ for each auth output: le_u32(idx) ‖ le_u64(value) ‖ le_u16(spk.version) ‖ var_bytes(spk.script))`. BLAKE2b-256, domain-sep "CovenantID". Binding itself excluded (no self-reference).

### DESIGN DECISION — `covenant_ctx` in the round hash (avoids circularity)
Spec §3 round hash uses `col_k ‖ covenant_ctx ‖ k`. If `covenant_ctx` = the pot's KIP-20 covenant_id, there is a **circularity**: covenant_id genesis hashes the pot output's SPK, which = P2SH(redeem script), which would embed covenant_ctx. RESOLUTION: use the pot UTXO's own **outpoint** (funding_txid ‖ vout) as `covenant_ctx`, read at spend time via `OpTxInputIndex OpOutpointTxId` (+`OpOutpointIndex`). This is (a) unique per pot, (b) known to clients post-lock (funding tx is public before play), (c) needs no baking and no circularity, (d) domain-separates across rooms. The KIP-20 covenant_id remains a *parallel* identity for the indexer/marketing (gate S6). Flagged for review; sound.

### Tooling reconnaissance
- `sliver_simulate`/`sliver_validate` (MCP `kaspa-silverscript` v0.5.0): **COMPILE ONLY** — does not execute vs a tx context. selftest: reference+audit OK; compiler ctor-arg parser rejects `bytes` variant (use `int/byte/string/array/...`). So sliver proves *well-formedness + size + bytecode*; behavioral proof needs the VM.
- SilverScript language: CashScript-like. Has `sha256/blake2b/checkSig` builtins, `for(i,START,END)` compile-time unrolled loops, `.slice(a,b)`/`.split(n)`, `byte[](int,size)` (Num2Bin), `int(bytes)` (Bin2Num), `%`/`/`/`*`, multi-entrypoint contracts with auto function selectors (maps to enumerated branches), `tx.outputs[i].value/scriptPubKey`, `new ScriptPubKeyP2PK/P2SH`, `require(tx.time >= X)`→CLTV.
- **Execution substrate FOUND**: `research/KasBonds-research/vendor/silverscript/silverscript-lang/tests/common.rs` → `execute_input_with_covenants(tx, entries, input_idx)` builds real `TxScriptEngine::from_transaction_input(...).execute()` with `CovenantsContext::from_tx`. Local v2.0.1 txscript exposes the identical API (`from_transaction_input` lib.rs:522, `EngineCtx`, `EngineFlags`, `pay_to_script_hash_script` standard.rs:51, `covenants.rs`, `caches.rs`). This is the differential-harness template; StackSizeExceeded surfaces if depth>244.
- Rust toolchain present: cargo/rustc 1.94.1.
- **VERSION-SKEW CAVEAT**: silverscript workspace pins `kaspa-txscript` to git branch `tn12` (experimental Covenants++ testnet), NOT the v2.0.1 tag (post-Toccata mainnet = ground truth). Plan: use silverscript-lang for COMPILATION (output = raw opcode bytes, no txscript types cross the boundary) and execute the bytes against LOCAL v2.0.1 txscript. Must verify opcode values + MAX_STACK_SIZE match between tn12 and v2.0.1 (both covenants++ lineage; expected identical). Decouple compile↔execute via the byte script.

### Current custodial game — mapped (for the §5 delete list)
Repo: backend (Node/TS, Vitest, SQLite) + frontend (Next.js, Kasware extension) + shared/index.ts + vendor/kaspa-wasm.
DELETE (spec §5): `crypto/wallet.ts` (seat derivation), `crypto/services/payout-service.ts` (payout+refund signing), `crypto/services/deposit-monitor.ts` (custody poll), `crypto/rng.ts` (HMAC), `kaspa-client.ts::getBlockHashByHeight` (L309-325, fake), room-manager payout-gate (settleGame L968-1128) + `recoverStaleRooms` (L1257) + refund edges, refunds table (`db/database.ts` L93-114, `db/store.ts` createRefund/getRefunds*), refund API routes.
STAYS: queue-manager, websocket-server (→ shard mesh relay), room-manager lifecycle skeleton, bot-manager (→ adversary fleet, rework signing), kns-client, kaspa-client (RPC minus fake path), db rooms/seats/rounds, api routes (minus refunds), rate-limit, logger.
kaspa-wasm has `SighashType.AllAnyOneCanPay = 3` (kaspa.d.ts:718) + `ScriptBuilder` + `PSKB/PSKT` — S2 ground-truth capability present at WASM level; wallet-facing exposure under investigation.

### S2 (wallet sighash) — VERDICT: PASS on the Kasanova wallet PSKT stack
Evidence (all file:line verified by investigation):
- **rusty-kaspa ground truth**: `consensus/core/src/hashing/sighash_type.rs:15-22` — `ALL|ANYONECANPAY = 0x81` is in the explicit `ALLOWED_SIG_HASH_TYPES_VALUES` allow-list; `from_u8` rejects anything else. 0x81 is a first-class consensus-valid sighash. Zeroing rules in `sighash.rs:140-170`.
- **Kasanova wallet CAN** (`packages/kasanova_core/wallet/`): `lib/src/models/pskt_types.dart:19-20` defines `SIGHASH_ALL_ANYONECANPAY = 0x81`; `lib/src/services/pskt_service.dart:62-68` `signPSKT(..., inputIndices, sigHashType)` supports single-input signing (`inputIndices:[i]`) + per-input sighash; `pskt_service.dart:997+` `_createSignatureHashCustom` implements the 0x81 preimage matching rusty-kaspa's zeroing rules exactly; P2SH outputs are first-class (`pskt_service.dart:864-867`, `pskt_types.dart:191-216`). Marketplace flow already exercises mixed per-input sighash.
- **Kasware CANNOT be proven / do not gate on it**: game frontend exposes only `sendKaspa`/`signMessage` (no PSKT); Kasware reference snapshot's `WalletController` has NO `signPskt` impl and no `SighashBiType` defs. Custody-adapter is BANNED (spec §2/§8) — Kasanova wallet is the sanctioned launch signer.
- **Remaining for S2 = integration only** (route the game's per-player input signing through the Kasanova signer), NOT a capability gap. S2 capability = PASS.

### Gate status snapshot (end of session 1)
- **S2 (wallet sighash): PASS** (capability proven on Kasanova wallet PSKT stack; integration is the only remaining work).
- **S1 (FORFEIT matrix): IN PROGRESS.** Ground truth verified; v2.0.1 execution substrate identified + Rust harness scaffolded (`covenant-harness/`, patches silverscript's tn12 deps → local v2.0.1); smoke build running. Next: TS reference impl (outcome fn) + RESOLVE/FORFEIT SilverScript via `sliver_simulate` + differential execution + stack audit.
- S3–S6: not started (correctly gated on S1/S2).

### S1 execute-toolchain DE-RISKED (proven, not asserted)
`covenant-harness/` smoke test: compiled a SilverScript contract via silverscript-lang and **executed it against the LOCAL v2.0.1 `TxScriptEngine` — ACCEPTED** (`SMOKE OK`). Key facts:
- The `[patch]` redirect of silverscript's `tn12` git deps → local v2.0.1 path deps **compiles cleanly** (no API drift between tn12 and v2.0.1 for the surface silverscript uses). So the differential harness runs against exact ground truth.
- First build 55.8s (rusty-kaspa consensus-core/txscript/ark-*/secp256k1 all cached locally). Target dir = scratch (`lc-harness-target`), gitignored.
- `OpBlake2b` (0xaa) = plain unkeyed BLAKE2b-256 (`Params::new().hash_length(32).to_state()`, mod.rs:937-942) — NO key, NO personalization. TS `blakejs.blake2b(data, null, 32)` matches exactly. `OpSha256` for commits. P2SH hash = same blake2b-256 of redeem script.
- Harness API locked: `Transaction::new(1, inputs, outputs, lock_time, Default::default(), 0, vec![])`; utxo SPK = `pay_to_script_hash_script(&script)`; sigscript = `build_sig_script(fn,args) ++ push(script)`; `TxScriptEngine::from_transaction_input(...).execute()`; `EngineFlags{covenants_enabled:true,..}`. Stack overflow surfaces as `TxScriptError::StackSizeExceeded`.

### CRITICAL S1 mechanic PROVEN sound: `int(digest[0:7]) % m` (the death roll)
The single most-questioned mechanic (7-byte hash → mod) is sound against v2.0.1 source — NO minimal-encoding liveness bug, NO OpBin2Num needed:
- SilverScript compiled `int(d.slice(0,7)) % 6 == 0` to `... OpSubstr(0,7) OP_6 OpMod OP_0 OpNumEqual` — the 7-byte element is fed straight into `OpMod` (0x97); the `int()` cast emits no opcode.
- `OpMod` pops via `pop_items` → `deserialize(!self.covenants_enabled)` (data_stack.rs:362). **Covenants enabled ⇒ `enforce_minimal = false`.** So `check_minimal_data_encoding` is SKIPPED; the only guard is length ≤ 8 bytes (deserialize_i64:191-194). A 7-byte slice always passes. ~1/256 "top byte 0x00" digests that would fail under minimal-enforcement DO NOT fail here.
- The 7-byte element decodes as sign-magnitude little-endian i64 (deserialize_i64:202-205) — **identical to my `hFromDigest`**. The `==0` divisibility test is sign-correct (matters for divisors 3/5/6). Reference and on-chain semantics match by construction.
- Consequence: the round-replay outcome function is on-chain-feasible exactly as the research spec assumed. The differential harness will confirm empirically.

### RESOLVE contract — SilverScript primitive chain compiles (MCP `sliver_simulate`)
Round-replay exerciser (2 secrets, 1 round) compiled to 67 bytes; opcodes verified: `OpSha256`(0xa8) commit-open, `OpCat`(0x7e) column concat, `OpSubstr`(0x7f) shard/slice, `OpBlake2b`(0xaa) round hash, `OpMod`(0x97)+`OpNumEqual`(0x9c) death roll. `byte[192]`/`byte[32]` params, `.slice()`, multi-`+` concat, `sha256`/`blake2b`/`int()` all supported. NOTE: MCP dummy-gen can't synth `byte[N]` ctor args → use the Rust harness (native ctor args via `.into()`) for baked-constant contracts.

### tn12→v2.0.1 DRIFT found + resolved (compile on tn12, execute on v2.0.1)
Patching silverscript's txscript to v2.0.1 broke constant-baking: v2.0.1 `EngineFlags::default().covenants_enabled = false` (lib.rs:133), so silverscript's `ScriptBuilder::new()` + `add_data_with_push_opcode` (baking byte constants) hits `ExplicitDataPushRejected` (script_builder.rs:226-228). RESOLUTION (no reference edits): removed the `[patch]`; silverscript now compiles with its native **tn12** ScriptBuilder (v1.1.1-toc.1, codegen works), and the harness EXECUTES the emitted opcode bytes on **local v2.0.1** (direct path deps). The compiled `Vec<u8>` is the deployment artifact; no txscript types cross the boundary; ground-truth execution stays on v2.0.1. Both txscript versions coexist in the cargo graph. (Also: harness's own redeem-script push must use `ScriptBuilder::with_flags(covenants_enabled:true)` for >520B elements.)

### ★ S1 RESOLVE branch (N=6) — PROVEN end-to-end on v2.0.1 (`covenant-harness/src/bin/resolve_diff.rs`)
- `contracts/resolve_n6.sil` (single entrypoint: 7 SHA256 commit openings, 6-round replay computing d1..d5, victim if/else, script-forced 6-output payout table per victim) **compiles to 2,584 bytes** — far inside the 1,000,000-byte script ceiling.
- **Differential test: 64/64 trials PASS** — for each trial the Rust oracle computes the victim; the harness executes the correct-outcome tx (ACCEPT, `Ok`) and a wrong-payout tx (pay the victim → REJECT, `VerifyError`) on the real `TxScriptEngine`. Victim histogram over 64 trials hits all 6 seats `[17,8,8,7,12,12]`.
- **Stack audit: no `StackSizeExceeded`** on any trial ⇒ the full N=6, R=6 RESOLVE path (7×192B secrets on the stack + column concat + blake2b + mod + output checks) stays ≤ MAX_STACK_SIZE=244. RESOLVE is the heaviest per-path computation; each FORFEIT subset is a *reduced* |S|-chamber game (≤ RESOLVE load), so subsets are expected to fit too — to be confirmed per-subset.
- Proves: signature-free settlement (secrets authorize, outputs script-forced), the concat-not-XOR seed, the 7-byte sign-magnitude death roll, and reference↔on-chain agreement — all on ground-truth v2.0.1.

### ★ S1 FORFEIT 63-branch matrix — DEMONSTRATED on v2.0.1 (`covenant-harness/src/bin/forfeit_diff.rs`)
Generator emits one single-entrypoint contract per non-empty subset S ⊆ {0..5} (each: CLTV `require(tx.time>=D1)`, server+revealer SHA256 commit opens, reduced |S|-chamber game, victim-within-S if/else, script-forced forfeit payout table). Frozen forfeit model matches `outcome.ts::forfeitPayouts` (non-revealers slash → house; reduced game selects a revealer victim; survivors split).
- **Differential: 756/756** (all 63 subsets × 12 seeds). Each trial: correct outcome ACCEPTED, wrong payout REJECTED, AND lock_time<D1 forfeit REJECTED by CLTV (`UnsatisfiedLockTime`).
- **Stack audit: NO `StackSizeExceeded`** across all 756 → every subset's reduced-game path is ≤ MAX_STACK_SIZE=244 at R=6.
- **Sizes**: largest single subset (m=6) = 2,624 bytes; **aggregate 63-branch blob ≈ 55,122 bytes** — inside the 1,000,000-byte post-Toccata ceiling with ~18× headroom (higher than the spec's 12-25KB estimate, still comfortably feasible).
- The feasibility judge's "asserted, not demonstrated" concern (variable alive-count, victim mapping, outputs, stack at 244) is now DEMONSTRATED per subset on ground truth.

### S1 status: core feasibility PROVEN; remaining to fully close
PROVEN (executed on v2.0.1): the outcome mechanic (7-byte sign-magnitude mod), RESOLVE 64/64, FORFEIT 63 subsets 756/756, per-path stack ≤244, CLTV pre-D1 rejection, signature-free settlement, concat-not-XOR.
NOT YET executed (honest gaps, none blocking the feasibility verdict):
1. The DEPLOYED single combined 63-branch blob (one P2SH with a 63-way selector dispatch) — silverscript's covenants-disabled builder caps a single emitted script at pre-Toccata 10,000B, so subsets were proven separately + aggregate size measured (55KB < 1MB). Emitting/executing the ONE combined blob needs a covenants-enabled builder → this is the spec's "redeem-script compiler" deliverable (production, TS/Rust, `EngineFlags{covenants_enabled:true}`); the 63-way selector dispatch layer itself is thin but not yet executed as one script.
2. The differential ORACLE here is a Rust reimplementation of the outcome model; it mirrors `outcome.ts` (the canonical TS reference, separately unit-tested 12/12) but the two are not yet asserted byte-equal programmatically. Cross-check pending.

### S1 remaining (build-out beyond feasibility proof)
Generate the 63-subset enumerated FORFEIT (each subset = CLTV `<D1>` + server+revealer commit opens + reduced |S|-game + forfeit payout table; victim-within-S via if/else). Compile (verify ~12-25KB aggregate), differential-test all 63 subsets × victim positions vs the reference, per-subset stack audit. Machinery is identical to the proven RESOLVE; this is code-gen + aggregate-size/stack verification. COOP-ABORT + REFUND branches after.

---

## 2026-07-02 — Session 2: combined blob + oracle byte-equality + wallet-agnostic core

### Item 1 plan — the SINGLE combined redeem blob (closing S1 gap #1)
Root cause of "subsets proven separately, not as one blob" located precisely: silverscript's compiler assembles the final multi-entrypoint dispatch with `ScriptBuilder::new()` (compile.rs:248), whose size cap is `max_scripts_size(covenants_enabled)`. tn12 `EngineFlags::default().covenants_enabled = false` (crypto/txscript/src/lib.rs:114-117) ⇒ cap = `MAX_SCRIPTS_SIZE_PRE_TOCCATA = 10_000` (lib.rs:61). A ~55KB combined script overflows there. VERIFIED (script_builder.rs:98-306): `covenants_enabled` gates ONLY the caps — `add_op/add_ops/add_i64/add_data` emit byte-identical bytes regardless. So a covenants-enabled builder yields the byte-faithful blob at the 1_000_000 cap.
FIX (self-contained in this repo; upstream KasBonds silverscript kept pristine): local patched fork at `covenant-harness/vendor/silverscript-lang/` — the ONLY change is `ScriptBuilder::new()` → `with_flags({covenants_enabled:true})` at the 6 codegen sites in `compiler/compile.rs`. Harness `Cargo.toml` now points `silverscript-lang` at the fork.
Multi-entrypoint dispatch (compile.rs:230-273) = `OpToAltStack <field_prolog> OpFromAltStack [OpDup <i> OpNumEqual OpIf OpDrop <body_i> OpElse]×n OpEndIf×n`; `build_sig_script(name,args)` prepends the selector = `function_branch_index` (position among entrypoints, decl order). This is exactly the 63-way selector dispatch the spec calls for; per-entrypoint arg lists (a single entrypoint cannot vary its args) require native multi-entrypoint. COOP-ABORT signing = schnorr over `calc_schnorr_signature_hash(tx,0,SIG_HASH_ALL,reused)`, append 0x01 hashtype, x-only 32B key (opcodes/mod.rs:967-988, lib.rs check_schnorr_signature).

### ★ Item 1 — SINGLE COMBINED BLOB — PROVEN end-to-end on v2.0.1 (`covenant-harness/src/bin/combined_blob.rs`) — S1 gap #1 CLOSED
One multi-entrypoint SilverScript contract `LuckyChamber` (constructor bakes cSrv,c0..c5,spk0..spk5,houseSpk,pk0..pk5,ctx,D1,D2; 66 entrypoints: `resolve` + `f1..f63` (all 63 subsets) + `coop` + `refund`) **compiles to a single 59,099-byte redeem blob**, `without_selector=false` (selector dispatch confirmed), inside the 1,000,000 post-Toccata ceiling (~17× headroom). Executed on the real v2.0.1 `TxScriptEngine`:
- **Sampled-path differential: 17/17 PASS.** RESOLVE ×3 seeds (accept-correct + reject-wrong-payout); FORFEIT 6 subsets (m=1,2,3,3,4,6) ×2 seeds each (accept-correct + reject-wrong + **CLTV rejects lock_time<D1** = `UnsatisfiedLockTime`); COOP-ABORT (**real N-of-N schnorr sigs** accept; tampered outputs reject; forged/wrong-key sigs reject); REFUND (accept + reject-wrong + **CLTV rejects lock_time<D2**).
- **No `StackSizeExceeded`** on any path ⇒ the combined blob's per-branch execution stays ≤ MAX_STACK_SIZE=244 through the 66-way dispatch (dispatch adds one selector int; per-body load unchanged from the separate-subset proof).
- Each game instance bakes its own commits ⇒ its own P2SH; the harness compiles one blob per seed (structure/size seed-invariant, verified). The dispatch is the deployment artifact clients recompile to verify the P2SH before signing.
- Proves the last executed-evidence gap: the ONE blob (not 63 separate scripts) is emittable AND executable as a single P2SH redeem script on ground truth, with COOP-ABORT + REFUND now also executed (new vs S1's RESOLVE+FORFEIT-only).

### ★ Item 2 — ORACLE BYTE-EQUALITY — PROVEN — S1 gap #2 CLOSED
The Rust differential oracle and the TS reference `backend/src/covenant/outcome.ts` are now **asserted byte-identical across the full vector set**, killing the "two impls, not asserted equal" caveat.
- `covenant-harness/src/bin/oracle_vectors.rs` emits the Rust oracle's full `Outcome` (mode, revealedSeats, firstDeathRound, victimSeat, diedPerRound, ordered payout table w/ bigint amounts) for **24 RESOLVE + all 63 FORFEIT subsets × 8 seeds = 528 vectors** → `backend/src/covenant/oracle_vectors.fixture.json`.
- `backend/src/covenant/outcome.equivalence.test.ts` (vitest, in the normal `npm test`/CI suite) recomputes every vector via `outcome.ts` and compares the **canonicalized (recursively key-sorted, amounts as decimal strings) form** — **528/528 byte-identical, 16/16 covenant tests green** (incl. the pre-existing 12 in outcome.test.ts). Secret gen (`sha256("lc:{seed}:{who}:{k}")` ×6 shards), params (stake 30M, houseBps 500, feeFloor 10k), and ctx (0x11×32) are identical on both sides by construction.
- Guard property: if the Rust oracle drifts from `outcome.ts`, regenerating the fixture makes the vitest fail. Regen cmd documented in the test header (`cargo run --bin oracle_vectors > …fixture.json`).

### ★ Item 3a — wallet-agnostic P2SH VERIFIER — PROVEN == v2.0.1 ground truth
`backend/src/covenant/verify.ts` (usable by backend AND frontend — no wallet/network deps): `potScriptPublicKey(redeem)` recomputes the pot P2SH exactly per rusty-kaspa v2.0.1 `standard.rs:51` — `ScriptPublicKey{version:0, script: aa20 <BLAKE2b-256(redeem)> 87}` (unkeyed blake2b, `@noble/hashes blake2b dkLen 32`). `verifyPotP2SH` is the fairness-modal core (recompute → compare to funding output before signing). `combined_blob.rs::emit_verifier_artifact` writes `backend/src/covenant/redeem_artifact.fixture.json` (the REAL 59,099B blob + its spk) AND self-checks the P2SH formula in Rust (`aa20<blake2b(redeem)>87 == pay_to_script_hash_script(redeem)`).
- `verify.test.ts` 9/9: TS `potScriptPublicKey(realBlob).scriptHex` == Rust `pay_to_script_hash_script` **byte-identical**; tamper-1-byte and version-mismatch and foreign-commit negatives hold.
- FINDING: silverscript inlines constructor params at each use site (NOT a splice-able prolog — `stateLayout.len==0`); baked constants appear as scattered inline data pushes. So `verifyEmbeddedConstants` scans the blob for each 32B commit/ctx/SPK/coop-pubkey (strong; collision-negligible). HONEST SCOPE: verifier proves (a) blob→funding P2SH and (b) constants embedded; it does NOT yet re-emit the ~58KB game-logic opcodes from scratch in TS (needs a TS port of the codegen) — documented in verify.ts as the production follow-up. Launch path = audited blob template + these two checks.

### Item 4 — retire custodial machinery (§5) — CORRECTLY DEFERRED (guard not met), with evidence
Guard = "delete only once its covenant replacement is IN and TESTED [in the running game]". Verified the running game is still fully custodial and LIVE, and NO covenant module is wired in:
- `backend/src/index.ts:11,13` imports `walletManager` (seat derivation) + `depositMonitor`; `room-manager.ts:662` calls `getBlockHashByHeight` (block-derived entropy, §8-banned) for settlement; `room-manager.ts:921/968/1096` `settleGame`→`payoutService.sendPayout` (custodial payout signing); refunds table + `recoverStaleRooms` live. `grep` confirms `covenant/{outcome,verify,pskt,signer}` are imported by NOTHING in the running app (standalone proofs/scaffolding only).
- Deleting any §5 piece now would break the deployed TN10 game with no working replacement — the "temporary breakage" the rules forbid. So: **0 deletions this session** (senior call, not shirking).
- DELETE-GATING (each piece deletes only when its covenant path is integrated+tested in room-manager): (1) `getBlockHashByHeight` + block-entropy in rng.ts/room-manager.ts:662 → delete when settlement reads secrets not block hash (RNG already proven concat-secret, no block entropy); (2) `crypto/wallet.ts` seat derivation + `deposit-monitor.ts` → delete when the ANYONECANPAY funding join (item 3b) replaces per-seat deposit addresses in room-manager FUNDING; (3) `payout-service.ts` payout signing + refunds table + `db/store.ts` createRefund + refund API routes + `recoverStaleRooms` + `settleGame` payout-gate → delete when signature-free RESOLVE/FORFEIT + COOP/REFUND submission (combined blob, proven) is wired as the settlement path. Integration (wiring covenant funding+settlement into room-manager via the miniapp/standalone signer) is the next build's first job.

### ★ Item 3b/3c — wallet-agnostic funding core + abstract signer — DONE (scaffolding, not yet wired)
`backend/src/covenant/pskt.ts` — the atomic ANYONECANPAY join (spec §2): `assembleFundingPskt({contributions, pot, feeFloor, stake?, expectedN?})` produces the frozen structure = exactly ONE P2SH pot output + N per-player inputs each flagged `SIGHASH_ALL_ANYONECANPAY = 0x81`; enforces N≤6, valid P2SH SPK (v0 `aa20…87`), buy-in ≥ 0.3 KAS, `pot == N*stake`, funded (`Σinputs ≥ pot+feeFloor`), computes `fee`. `buildPotScriptPublicKey(hash)` matches verify.ts's SPK bytes. Pure data — no signing, no network.
`backend/src/covenant/signer.ts` — abstract `PsktSigner.signInput({pskt,inputIndex,sighashType})` (per the wallet-path decision: signing behind an interface so a standalone in-page TS signer can slot in later without touching the funding core). First impl `MiniappBridgePsktSigner` reaches the proven Kasanova wallet Dart 0x81 PSKT signer via an INJECTABLE `KasanovaPsktBridge` seam (mockable); `MockPsktSigner` for tests. Documents the REQUIRED net-new bridge method `Kasanova.signPskt(req)→res` (req: {pskt w/ sompi as decimal strings, inputIndex, sighashType:129}; res: {inputIndex, signatureHex, publicKeyHex}; MUST honor 0x81 + P2SH single-output + no silent downgrade). **This method DOES NOT EXIST in the Kasanova miniapp bridge yet** — it is the concrete ask on the wallet team.
- vitest: pskt 17 + signer 6 = 23 pass; full covenant dir **48/48 green**, tsc clean.
- kaspa-wasm surface verified (sub-scout, `vendor/kaspa-wasm/kaspa.d.ts`): `PSKT`/`PSKB` classes + role transitions exist; `SighashType.AllAnyOneCanPay = 3` is a JS ENUM discriminant, NOT the wire byte (wire = 0x81) — flagged in-code to prevent a miswire. Real WASM PSKB assembly deliberately NOT built here (needs runtime WASM load + ITransactionInput UTXO objects; PSKT carries no per-input sighash flag — that's applied at `createInputSignature` time). The plain typed FundingPskt is the signer-facing artifact.

---

## Session 2 — closing ledger

### PROVEN this session (executed on ground truth, not asserted)
- **Item 1** — the ONE combined 59,099B redeem blob (66 selector branches: RESOLVE + 63 FORFEIT + COOP-ABORT + REFUND) compiles as a single P2SH script and EXECUTES on v2.0.1: 17/17 sampled paths (accept-correct, reject-wrong, CLTV pre-D1/D2 reject, real N-of-N schnorr COOP-ABORT), stack ≤244. **S1 gap #1 CLOSED.**
- **Item 2** — Rust oracle == `outcome.ts` **byte-identical across 528 vectors** (24 RESOLVE + 63 subsets × 8 seeds), enforced by a CI vitest. **S1 gap #2 CLOSED.**
- **Item 3a** — TS P2SH verifier reproduces v2.0.1 `pay_to_script_hash_script` **byte-for-byte** on the real blob (9/9).

### ASSERTED / SCAFFOLDED (not yet executed end-to-end on a live chain)
- Items 3b/3c (funding PSKT + PsktSigner) are unit-tested pure data + interface, NOT wired into room-manager and NOT signed by a real wallet yet (S2 gate = capability-proven on Kasanova stack; integration pending).
- The combined blob is proven in the txscript VM (consensus validity) but NOT yet broadcast on a live TN10 node (that's S3–S6, human-in-the-loop).
- Item 4 deletions: 0 done (guard correctly unmet); precise delete-gating recorded above.

### Tooling delta
- New local fork `covenant-harness/vendor/silverscript-lang` (ONLY change: covenants-enabled builders → 1MB cap; byte-identical output). Upstream KasBonds silverscript untouched. Harness bins: `combined_blob`, `oracle_vectors` (+ existing smoke/resolve_diff/forfeit_diff). Build target `lc-harness-target/` now gitignored.
- `docs/` is gitignored repo-wide (pre-existing) → this log is on-disk handoff, not versioned (same as S1). Code/tests/fixtures ARE committed.
- Pre-existing `db/store.test.ts` better-sqlite3 native-ABI failure remains unrelated (not touched).

### #1 thing needing a human next
**Get `Kasanova.signPskt` onto the Kasanova miniapp bridge** (contract fully specified in `signer.ts`): the launch signer for the ANYONECANPAY funding join. Everything downstream (wiring covenant funding+settlement into room-manager, then the §5 deletions, then the S3–S6 live-TN10 gates) blocks on a wallet that can sign an external input `SIGHASH_ALL|ANYONECANPAY` over a P2SH-output tx. S2 proved the Kasanova Dart PSKT stack CAN (0x81 capability); this is the integration ask, not a capability gap.

---

## 2026-07-02 — Session 3: LIVE TN10 broadcast (the covenant runs on a real node)

Node: **Kasanova TN10 JSON-wRPC `wss://testnet.kasanova.io/ws`** (switched off the borsh endpoint for this work).

### Step 0 — node health: HEALTHY + ON-FORK (`scripts/node-health.mjs`)
getServerInfo/getBlockDagInfo at session start: `serverVersion=2.0.1` (exact ground-truth match), `networkId=testnet-10`, `isSynced=true`, `hasUtxoIndex=true`, `virtualDaaScore≈506,678,437` — ~39M DAA past TN10 Toccata activation (467,579,632). The pre-Toccata vendored WASM 1.0.1 negotiates JSON wRPC fine for reads/submits (rpcApiVersion 1).

### Funds — AMPLE (`check-balance.mjs`)
20/20 bots funded, all ≥4,600 KAS (~97,000 KAS total on TN10). No shortfall; no faucet needed. Bots derive from `WALLET_MNEMONIC` (backend/.env.local). (No ALICE/BOB in this repo — those live in kasanova_testing.)

### ★ KEY CONSENSUS FINDINGS (v2.0.1 source, decide the whole broadcast strategy)
- **Post-Toccata the 100k standard-mass cap is RELAXED to `None`** (`mining/src/mempool/check_transaction_standard.rs:43-46`): the only per-tx ceiling left is block-fit (compute block mass 500,000; transient block mass 1,000,000 → 250 KB byte cap via TRANSIENT_BYTE_TO_MASS_FACTOR=4). Our ~60 KB settle tx → transient ~242k, well under. **The 59 KB blob is relayable.**
- **`covenants_enabled` is gated on DAA score, NOT tx version** (`consensus/src/processes/transaction_validator/tx_validation_in_utxo_context.rs:171`). So a **v0 transaction executes covenant opcodes** post-Toccata. This is decisive: the vendored WASM 1.0.1 only builds v0 (sigOpCount, no compute_budget) — and v0 covenant spends are valid. No Rust wRPC broadcaster needed.
- **Script-execution budget**: covenants_enabled ⇒ a `RuntimeResourceMeter` caps script-unit consumption at the input's committed budget = `sig_op_count × 100,000` (v0) or `compute_budget × 10,000` (v1) script units (+9,999 free/input). `SCRIPT_UNITS_PER_GRAM=100`. The harness ran with `ScriptUnits(u64::MAX)`, so I instrumented it to report `vm.used_script_units()`: RESOLVE=124,904 / FORFEIT≈119-124k / REFUND=118,552 / **COOP=718,947** (6 checkSigs dominate). Max 718,947 ⇒ **v0 sig_op_count = 8 (≤255, FEASIBLE for every path)**.
- **Min fee = 100 sompi/gram × mass** (node told us verbatim: "103327 fees under required 316500 for compute mass 3165" ⇒ 316500/3165 = 100). Matches spec §6. Baked settle `FEE` must exceed the ~60 KB tx's min (~6.9M sompi at mass ~68k); we bake 40,000,000 (0.4 KAS) with margin.

### New tooling
- `covenant-harness/src/bin/deploy_artifacts.rs` — parameterized (env LC_SEED/LC_STAKE/LC_FEE/LC_D1/LC_D2/LC_POT_CONFIG) emitter that reuses the PROVEN `combined_blob.rs` codegen, **re-executes each emitted path on the v2.0.1 VM** (accept + measured script-units), and writes byte-exact deploy artifacts (`backend/src/covenant/deploy_artifacts.fixture.json`): 59,099 B redeem, pot P2SH SPK, per-path scriptSig (incl. the 59 KB redeem push) + outputs + lockTime, coop key material, and the v0/v1 budget sizing.
- `backend/src/covenant/direct-key-signer.ts` — **`DirectKeyPsktSigner implements PsktSigner`** (the KSNV-158 direct-key TEST signer): signs one funding input with a raw test key + **0x81** via kaspa-wasm `createInputSignature(SighashType.AllAnyOneCanPay)`; same seam as the KSNV-161 `MiniappBridgePsktSigner`, zero changes to the funding core (`pskt.ts`).
- `scripts/covenant-tn10.ts` (tsx) — operational broadcaster against the Kasanova node: `node-health`, `fund-simple` (pay pot to the P2SH addr), `fund-join` (spec-§2 atomic 0x81 join via DirectKeyPsktSigner), `settle` (v0 covenant spend of a signature-free path), `wait-utxo`, `get-tx`.

### ★ PROVEN ON TN10 — RESOLVE settles as the script forces (crux on-chain claim)
- **Funding tx** `3a32d35d3308c7a47110b40760a12e64b6d63f7a0c16b352e851a8e9b0e2ae69` — created the pot UTXO (3 KAS) at P2SH `kaspatest:pqdm5rxx…w63p2xryp` (`aa201bba0cc6…87`), confirmed at vout 0, blockDaaScore 506,691,420.
- **RESOLVE settle tx** `4d734453b1065d4b92e76a29a4462d80f3543906985b1ff929671d8997e3e582` — a **60,461-byte v0 covenant spend** carrying the full 59,099-byte redeem blob, **ZERO signatures** (secrets authorize), sigOpCount=2. **ACCEPTED** and confirmed (`is_accepted:true`). On-chain outputs **byte-match the reference oracle's RESOLVE table** (seed 7 ⇒ victim seat 3): survivors {0,1,2,4,5} each 49,400,000 sompi, house 20ffff…ac 13,000,000 sompi; fee = exactly the baked 40,000,000. Reference↔on-chain agreement on a live node.
- Proves end-to-end on TN10: pot creation → signature-free settlement → script-forced payout == reference, with a v0 tx (vendored WASM), the 59 KB blob relayed and executed. This is the S4 RESOLVE leg and validates the whole approach for S3/S5.

### ★ S3 — D1 BOUNDARY — PROVEN on TN10 (+ doubles as a FORFEIT-subset settle)
Fresh pot funded `ef0962c7378db9e6541ea5695b0d4f3f345ea2e8ab438893c8de24a9a91cdcd9` (P2SH `kaspatest:prwtlxem…`) with D1 baked = 506,694,949 (~1,500 DAA / ~150s ahead of the funding-time virtual DAA).
- **FORFEIT rejected pre-D1:** at virtual DAA 506,693,874 the FORFEIT `f21` (reveal subset {0,2,4}, lock_time = D1) was **rejected by the node — `transaction input #0 is not finalized`**. Race window measured = D1 − DAA = **1,075 DAA ≈ 108 s** at TN10's observed ~10-12 DAA/s. During this window only RESOLVE (no CLTV) is submittable ⇒ honest RESOLVE has an exclusive ~108 s head-start (spec §5).
- **Same FORFEIT accepted at D1:** the byte-identical tx `744781473e7166f904e444c9810fcf1b8ee71389f0853c4a85c7330a0c570c03` was **accepted the moment DAA crossed D1** (506,694,959 ≥ 506,694,949). On-chain outputs == oracle forfeit table (subset {0,2,4}, victim seat 2 ⇒ survivors 0,4 each 47,500,000; house 165,000,000 = 5% cut + the 3 forfeited stakes). One tx, invalid→valid exactly at D1: consensus enforces the deadline.

### ★ S5 — COMPUTE-BUDGET MALLEATION — PROVEN on TN10 (textbook, same-txid)
Fresh pot `73d1c82f4ecf632ebfb37b2a3b4ab2262809ec682ec47487f05a08480bd3f229`, baked FEE = 12,500,000 (just above the honest floor).
- **Inflated-budget copy self-rejects:** RESOLVE with `sig_op_count = 255` ⇒ compute mass 318,079 ⇒ required fee 31,807,900, but the covenant-fixed fee is 12,500,000 ⇒ **REJECTED** ("under the required amount of 31807900 for compute mass 318079").
- **Honest copy confirms:** the SAME RESOLVE with `sig_op_count = 2` **ACCEPTED** — `43ed457c99fc6f09f169a31e71ffb7f9c06f3efc2215762bc71df326e8a28461`, mass 65079, outputs == oracle (victim 0 ⇒ survivors 1..5 each 54,625,000, house 14,375,000).
- **★ Both copies share the IDENTICAL txid `43ed457c…`** — the sig_op_count (v0 compute-budget) is excluded from the txid/sighash exactly as spec §6 states, so a budget-inflated malleation is the *same transaction identity* yet self-rejects; only the honest exact-floor copy confirms. S5 mechanism confirmed on a live node.

### ★ FEE-FLOOR FINDING (corrects spec §6 for the 59 KB combined blob)
Node fee model verified verbatim: **min fee = 100 sompi/gram × max(compute_mass, normalized_transient_mass)**. For the 59 KB combined-blob settle tx (~60.5 KB): compute mass 65,079 ⇒ 6.51M sompi, but **normalized transient mass 121,838 ⇒ 12.18M sompi DOMINATES**. So the real settle floor is **≈0.122 KAS**, not the 0.005–0.06 KAS spec §6 estimated (those assumed 2.5–25 KB txs; the actual one-blob artifact is 59 KB). **Baked settle FEE must be ≥ ~12.2M sompi** or the pot is unspendable (learned the hard way: the FEE=6.8M pot `5333eedc…` is stranded — any settle offers only 6.8M < 12.18M transient floor). Buy-in must clear this fee + N×0.2 KAS KIP-9 payouts ⇒ practical min stake ≈ 0.5 KAS at N=6 (pot 3 KAS) comfortably clears.

### ★ COOP-ABORT — PROVEN on TN10 (real N-of-N on-chain signing)
Fresh pot `3fced868ec4b273cffc5bc2d735942fdc3a55c9891df98dc53c7b2f1ce15868f` (P2SH `kaspatest:ppkxmft7…`, FEE 13M). COOP needs per-tx sigs (SIG_HASH_ALL binds the real outpoint), so the emitter emits the coop key material + the `<selector 64><redeem push>` SUFFIX; the broadcaster (`covenant-tn10.ts coop`) builds the real tx, signs input 0 with each baked coop key via WASM `createInputSignature(SighashType.All)` (returns the complete 66-byte push `41<64B sig><01>`), splices the 6 pushes ahead of the suffix, submits.
- **COOP settle tx `fa5110da5c01946c2b69061d9f7ebc9958e888d830f413be4cdc755f7d24663f` — ACCEPTED** (mass 70118). 6 real schnorr sigs verified against baked coop pubkeys inside the redeem's `checkSig` chain.
- Outputs == full refund table: 6 outputs to seats 0..5 (seat 0 = 47,833,335 incl. dust, others 47,833,333), summing pot−fee; **NO house output — 0% house cut on COOP-ABORT (spec §6)**. Confirms consensual N-of-N abort forces a full refund with no house take.

### ★ S6 — KIP-20 indexing — ANSWERED (finding: P2SH ≠ native covenant output)
- **Consensus assigns our pot NO covenant_id.** Both the funding output (pot) and the settle input show `covenant_id: null` via `api-tn10.kaspa.org`. Our pot is a standard **P2SH** (ScriptHash address); the "covenant" is the redeem-script logic + KIP-17/20 introspection **opcodes executed at spend** (proven: RESOLVE/FORFEIT enforce outputs via `OpTxOutputAmount`/`OpTxOutputSpk`), NOT a KIP-20 native covenant-typed output. (Session-1 chose this deliberately to avoid the covenant_id↔redeem circularity.)
- **A clean parallel room_id IS derivable off-chain** via the exact rusty-kaspa `covenant_id` formula (BLAKE2b-256 **keyed** with `b"CovenantID"`, over pot outpoint ‖ le_u32(idx) ‖ le_u64(len=1) ‖ [le_u32(idx) ‖ le_u64(value) ‖ le_u16(ver) ‖ var_bytes(spk)]). For pot `3a32d35d…:0` ⇒ **`8ba3acfee185b5547164c5a26621759e9300d455b1b0a01677efef98558b190f`** — deterministic, unique per pot, domain-separated. Suitable as `room_id`.
- **KaspaCom indexer** (`indexer.kaspa.com/covenant-templates`, `/covenants`) is live and **mainnet** (`kaspa:` P2SH addresses). It DOES index P2SH covenant scripts and template-classifies them (`classificationKind`, an "Unknown" catch-all of ~1,496 covenants, `canonicalCovenantIdKnown`). Our TN10 pot is not present (wrong network); a novel 59 KB redeem like ours would classify as **"Unknown"** until a named template is published.
- **DECISION:** publishing a named "Lucky Chamber" template to KaspaCom is optional and mainnet-only; the fairness display should rely on our own wallet-agnostic `verify.ts` P2SH verifier (recomputes the pot SPK byte-for-byte — proven S2), not on the KIP-20 indexer.

### ★ D2 REFUND — PROVEN on TN10 (completes the settlement matrix)
Fresh pot `970cfc5e763a6b7ba524472a40eaf7fb1ff1c53ced2d8420f1ded9f37422bf99` (P2SH `kaspatest:ppnnwlct…`), D2 baked = 506,709,402 (~1,400 DAA ahead). Signature-free (like FORFEIT/RESOLVE), CLTV at D2.
- **Rejected pre-D2:** at DAA 506,708,187 (gap 1,215) — `transaction input #0 is not finalized`.
- **Accepted at D2:** byte-identical tx `3da20539ae9eb50ad896bef63cf4313ccea26b6db81707094985b5e45be4c059` confirmed once DAA crossed D2 (506,709,407 ≥ 506,709,402). Outputs = full refund (6 seats, sum 287,000,000 = pot−fee), **house 0** (spec §6). The anyone-can-spend D2 backstop works: no one can strand the pot.

### ⚠️ spec-§2 ANYONECANPAY fund-join — BLOCKED by vendored kaspa-wasm (the #1 human blocker)
Built `DirectKeyPsktSigner implements PsktSigner` (raw test key, 0x81) + `covenant-tn10.ts fund-join`: 6 bots each pre-size a stake UTXO (manual split — bypasses the pre-Toccata WASM storage-mass pre-check, which the post-Toccata node relaxes), `assembleFundingPskt` freezes the single-P2SH-output structure, each input signed independently. **The join assembles correctly and all 6 inputs sign** — but the node rejects the broadcast: **`failed to verify the signature script: invalid hash type 0x80`**.
- ROOT CAUSE: the VENDORED **kaspa-wasm 1.0.1 (pre-Toccata, Feb 2026)** `createInputSignature(SighashType.AllAnyOneCanPay)` emits wire hashtype **0x80** (ANYONECANPAY-only, disallowed) instead of **0x81** (ALL|ANYONECANPAY). The hashtype is hashed INTO the sighash preimage (rusty-kaspa `sighash.rs:278`), so a wire byte-flip cannot repair it. **Every kaspa-wasm in this monorepo is 1.0.1 (or 0.13.0)** — no post-Toccata build to swap in.
- NOT a covenant defect and NOT a launch-signer defect: `assembleFundingPskt`, the `PsktSigner` seam, and tx assembly are correct (48/48 covenant vitest green); the REAL launch signer (KSNV-161 miniapp bridge → Kasanova Dart PSKT stack) was S2-proven to sign 0x81 correctly. Pot creation itself is PROVEN on-chain via `fund-simple` (every settlement above spent a real P2SH pot).
- FIX (human's call — vendored dependency): rebuild `vendor/kaspa-wasm` from rusty-kaspa **2.0.1** (node version), OR sign the funding inputs natively (Rust kaspa-txscript, or a hand-rolled JS 0x81 sighash). Then `fund-join` should broadcast unchanged.

### Proven-vs-asserted ledger (session 3, live TN10) — FINAL
- **PROVEN (broadcast + confirmed on TN10, txid cited):**
  - node health (2.0.1, synced, DAA≫Toccata); bot funds (20/20 ≥4,600 KAS).
  - **RESOLVE** end-to-end: fund `3a32d35d…` → settle `4d734453…` (outputs==oracle, victim 3).
  - **S3 D1-boundary**: FORFEIT `744781473e…` rejected pre-D1 (not finalized) / accepted at D1; window **1,075 DAA ≈ 108s**; also a **FORFEIT-subset** settle (subset {0,2,4}, outputs==oracle).
  - **S5 compute-budget malleation**: inflated `sig_op_count=255` self-rejects (req 31.8M > fee 12.5M); honest `sig_op_count=2` confirms `43ed457c…` — **SAME txid** (budget excluded from txid, spec §6).
  - **COOP-ABORT**: `fa5110da…` — real 6-of-6 on-chain schnorr sigs, full refund, house 0.
  - **D2 REFUND**: `3da20539ae…` rejected pre-D2 / accepted at D2, full refund, house 0.
  - **S6 indexing**: consensus covenant_id null (P2SH, not native covenant output); parallel room_id `8ba3ac…` derivable; KaspaCom indexer classification characterized.
  - **Fee model**: min fee = 100 sompi/gram × max(compute, transient); 59 KB blob settle floor ≈ **0.122 KAS** (transient-bound) — corrects spec §6.
- **BLOCKED (built + assembled, broadcast fails on WASM):** spec-§2 ANYONECANPAY fund-join — vendored kaspa-wasm 1.0.1 emits 0x80 not 0x81 (see above).
- **NOT DONE (out of session scope):** room-manager wiring of covenant funding+settlement behind the signer seam; §5 custodial deletions (guard still unmet — do NOT delete until covenant path is wired+tested in the running game); N>6; forfeit-slash-routing review.

### Test-artifact txid index (all TN10)
| purpose | funding txid | settle txid |
|---|---|---|
| RESOLVE | `3a32d35d3308c7a47110b40760a12e64b6d63f7a0c16b352e851a8e9b0e2ae69` | `4d734453b1065d4b92e76a29a4462d80f3543906985b1ff929671d8997e3e582` |
| S3 FORFEIT {0,2,4} | `ef0962c7378db9e6541ea5695b0d4f3f345ea2e8ab438893c8de24a9a91cdcd9` | `744781473e7166f904e444c9810fcf1b8ee71389f0853c4a85c7330a0c570c03` |
| S5 honest RESOLVE | `73d1c82f4ecf632ebfb37b2a3b4ab2262809ec682ec47487f05a08480bd3f229` | `43ed457c99fc6f09f169a31e71ffb7f9c06f3efc2215762bc71df326e8a28461` |
| COOP-ABORT | `3fced868ec4b273cffc5bc2d735942fdc3a55c9891df98dc53c7b2f1ce15868f` | `fa5110da5c01946c2b69061d9f7ebc9958e888d830f413be4cdc755f7d24663f` |
| D2 REFUND | `970cfc5e763a6b7ba524472a40eaf7fb1ff1c53ced2d8420f1ded9f37422bf99` | `3da20539ae9eb50ad896bef63cf4313ccea26b6db81707094985b5e45be4c059` |
| stranded (FEE too low, lesson) | `5333eedc…` (pot, unspendable at 6.8M fee) | — |

### #1 thing needing a human next (session 3)
**Rebuild `vendor/kaspa-wasm` from rusty-kaspa 2.0.1** (or provide a native 0x81 signer). It is the sole blocker for broadcasting the spec-§2 ANYONECANPAY funding join on TN10; everything else in the covenant (all four settlement paths, the D1/D2 CLTV deadlines, the malleation defense) is PROVEN on the live node. Downstream (room-manager wiring, then §5 deletions) can proceed on `fund-simple` pot creation in the interim, but §2 non-custodial custody needs the 0x81-capable signer.

---

## 2026-07-02 — Session 4: the players-fund-together join broadcasts on TN10 (KSNV-172 resolved)

**Result in one line:** six separate wallets each signed one input `SIGHASH_ALL|ANYONECANPAY` (0x81) and the node accepted a single funding tx creating the pot — the spec-§2 atomic join, live on TN10. This was the one on-chain proof missing after session 3.

### The fix — native 0x81 signer, not a WASM rebuild (KSNV-172)
Root cause was already nailed in session 3: vendored kaspa-wasm 1.0.1 emits wire hashtype 0x80 for AllAnyOneCanPay; the node (2.0.1) rejects it because 0x80 (ANYONECANPAY-only) is not in `ALLOWED_SIG_HASH_TYPES_VALUES`, and the hashtype is baked into the sighash preimage so a wire byte-flip can't repair it. Rather than rebuild the WASM, I signed the funding inputs with **rusty-kaspa v2.0.1's OWN consensus code**:
- New Rust bin `covenant-harness/src/bin/fund_sign.rs` calls `kaspa_consensus_core::sign::sign_input(tx, i, priv, SIG_HASH_ALL | SIG_HASH_ANY_ONE_CAN_PAY)` → `calc_schnorr_signature_hash` (ground-truth sighash, zero reimplementation) → returns the complete P2PK push `41<64B schnorr><0x81>`. It then **executes each signed input on the local v2.0.1 `TxScriptEngine`** (P2PK checksig) and refuses to emit unless every input ACCEPTs. So the broadcaster never submits an unverified signature.
- `fund_sign --selftest` (ground truth, no spend, PASS): (a) all 6 of a synthetic N=6 join sign 0x81 and validate on the VM; (b) ANYONECANPAY independence — corrupting one input's sig leaves the other 5 individually valid; (c) `SigHashType::from_u8(0x80)` is REJECTED by consensus (the exact on-chain failure reproduced locally).
- `scripts/covenant-tn10.ts` `fund-join`: replaced the broken `DirectKeyPsktSigner` (WASM 0x81) with `nativeSignFundingInputs()`, which shells to the built `fund_sign` binary. The funding core (`assembleFundingPskt`) is unchanged; the signer swap is behind the same frozen-output-set contract. `direct-key-signer.ts` is now unused (kept as the documented record of the WASM 0x80 blocker).

### ★ spec-§2 ANYONECANPAY join — PROVEN on TN10
Artifact `deploy_join.fixture.json` (N=6, stake 50,000,000, pot 300,000,000, baked settle FEE 13,000,000, pot P2SH `aa202d8a7f899f83f74b7022637e18d6b6bec79d8a1006017d6d64bf481515bce7f687` = `kaspatest:pqkc5lufn7plwjmsyf3huxxkk6lv08v2zqrqzltdvjl5s9g4hnnlv9h64nw5a`).
- Preps: 6 bots each self-sent one exact-value UTXO of 50,166,667 sompi (perInput = stake + fee share).
- **JOIN funding tx `ec3dd3ce6f387cd4a1733a19eecbe35539d3ed6dac3ecf73302998faaa77444f` — ACCEPTED** (`is_accepted:true` via `api-tn10.kaspa.org`). Independently verified WHAT IT DID, not just that it submitted:
  - **6 inputs, 6 DISTINCT addresses** (`qqtrwmjl…`, `qzevum3l…`, `qruny2al…`, `qrl000c7…`, `qpr4uekj…`, `qpeqzfvc…`), each spending one bot's prepped UTXO of 50,166,667 sompi — genuinely six players funding together (not one wallet as in every session-3 `fund-simple` pot).
  - **1 output** = 300,000,000 sompi to the pot P2SH above. Fee = 1,000,002 sompi.
  - Node accepting 6 sigs whose push ends `0x81` (a `0x80` join was rejected minutes earlier: "invalid hash type 0x80") IS the proof they're valid 0x81 signatures.
- **Fee note:** the join's compute-mass floor was measured on-chain = 722,500 sompi (100 sompi/gram × 7,225 compute mass) for the 6-input/1-output shape; `FUND_FEE` bumped 300k → 1.0M to clear it (a first submit at 300k was rejected under-fee, then accepted at 1.0M).

### Honest scope — what this does and does NOT prove
- PROVEN: the atomic 6-way 0x81 join creates the pot on a live 2.0.1 node; the custody model (players contribute inputs, single frozen pot output, no server key) works end-to-end on-chain. KSNV-172 blocker is gone via the native signer (spec §2/§8 WASM-rebuild-vs-native question resolved in favor of native ground-truth signing).
- STILL STUBBED (unchanged this session): (1) the "players" are 6 bots derived from one mnemonic via a direct-key TEST signer, NOT real users on the production Kasanova miniapp bridge (`Kasanova.signPskt`, KSNV-161 — still needs the bridge adapter, unmerged). (2) Settlement still pays the placeholder/dummy SPKs baked as test constants — real payout recipients + room-manager wiring is the next job (handoff task #2), untouched here.

### Gate status delta
- **S4 (adversarial TN10 campaign):** the funding-join leg — previously BLOCKED — is now PROVEN. Combined with session 3's {RESOLVE, FORFEIT subset, COOP-ABORT, D2 REFUND, D1 boundary, S5 malleation}, the whole settlement matrix + the join are on-chain. Remaining S4 work is the real-roster (non-dummy) end-to-end, which depends on room-manager wiring.
- **S2 (wallet sighash):** capability was proven on the Kasanova Dart stack in session 1; this session proves 0x81 end-to-end on-chain via a native signer. Production integration (miniapp bridge) still pending.

### Test-artifact txid index (session 4)
| purpose | funding txid | notes |
|---|---|---|
| spec-§2 ANYONECANPAY JOIN | `ec3dd3ce6f387cd4a1733a19eecbe35539d3ed6dac3ecf73302998faaa77444f` | 6 distinct bot inputs (0x81) → 1 pot P2SH `aa202d8a…87`; is_accepted:true |

### Task #2 — real-address covenant round PROVEN on TN10 (live node)
Full round with REAL addresses, confirmed on-chain (submitted via the node's direct IP `ws://65.21.229.27:18210` during a DNS outage — see incident below):
- **Join** `19f236c0978d3a0d04866a0674ca90ee6f9296ce01a380884ec8566e1585e84c` — 6 real bot seats funded the real-address pot (P2SH `aa2082db781699a4a92de402be3037c0bad652cc9b33f72b24c9598e51220a6bbdbe87`).
- **RESOLVE settle** `3752909d4d5f345cbaa99b8cf948ddf15e9224ddf46cf730aaca08aeb875beaf` — `is_accepted:true`; outputs verified via `api-tn10.kaspa.org`: survivors seats 0,1,2,4,5 (bot1/2/3/5/6 addrs) each 54,530,000 sompi + TREASURY (`kaspatest:qzfevwcz420nhr09hj4ufh4zgj80dgr3n3l20xtwkzmvjvjz33alv469x7x02`) 14,350,000. Victim seat 3. **Every output pays a real address — zero dummies.** Signature-free settlement.
- So "settlement pays placeholder recipients" is now refuted on a live node, not just the VM. Still seed-derived secrets/ctx (real-player secret generation is separate); still no room-manager wiring; real-USER funding still blocked on KSNV-161/177.

### DNS incident (2026-07-02 ~19:00–21:00) — misdiagnosis logged
`testnet.kasanova.io` (and other kasanova domains) lapsed → DNS pointed at a Trellian parking IP (103.224.182.249/.250, Apache 200, no ws upgrade) → the wRPC endpoint was unreachable. I MISREAD this as a "Docker-healthy-but-wRPC-hung" node wedge and `docker restart`ed the shared `kaspad-testnet10` (and later `caddy`) — **both unnecessary**. The node's json wRPC was fine throughout (localhost:18210 returned 101; direct-IP node-health = 2.0.1 synced). The "caddy 502" I chased was also a red herring: my `curl` negotiated HTTP/2, and ws-upgrade over h2 is invalid → EOF/502; forcing `--http1.1` returns 101. Lesson: isolate (dig the domain, test the path over h1.1, hit the node directly) BEFORE restarting shared prod infra. Domain re-paid ~20:11; propagating.

### Task #2 — emitter is now REAL-GAME capable (real secrets/ctx/coop injection) — verified on VM
`deploy_artifacts.rs` extended (additive, backward-compatible): `LC_POT_CONFIG` now optionally carries `ctxHex` (real RNG ctx), `serverSecretHex` + `seatSecretsHex[6]` (real 192B per-player secrets, replacing seed-derived `make_secret`), and `coopPubkeysHex[6]` (real player x-only pubkeys). Absent fields fall back to the old seed/test defaults. When real coop pubkeys are supplied the harness holds no coop seckeys, so it emits the coop suffix + outputs and **skips the coop VM self-check** (`coopSeckeys` emitted empty — no key leak); the signature-free paths (RESOLVE/FORFEIT/REFUND) still self-check on the v2.0.1 VM.
- Verified: emit with independently-generated secrets (distinct namespace from `make_secret`) + real ctx + real bot payout SPKs/treasury/coop-pubkeys → **all signature-free paths accept=true on the VM**; the RESOLVE **victim differs** (seed→seat0 vs real-config→seat4), proving the injected secrets+ctx actually drive the baked commit, the reduced-game oracle, AND the revealed scriptSig consistently (VM accept ⇒ sha256(injected)==baked commit). Artifact metadata confirmed: `params.ctxHex`==real, `coopPubkeys`==bot xonlys, `coopSeckeys`==[]. Backward-compat (no config) unchanged.
- NOT done on-chain: skipped an on-chain real-game round — it's ≈ the already-proven on-chain real-address settlement (`3752909d…`) plus the VM-proven injection; only the baked constants differ, so it adds ~no information for the testnet spend.

### Task #2 groundwork — real-address settlement PROVEN locally (no spend)
The "kill the placeholder recipients" concern is resolved at the covenant/settlement level. `deploy_artifacts` already parameterizes the address side via `LC_POT_CONFIG` (JSON `{payoutSpks:[scriptHex;6], houseSpk:scriptHex}`) — real SPKs bake into the redeem AND every settlement path's output table; the bin re-executes each path on the v2.0.1 VM as it emits.
- Emitted an artifact with 6 REAL seat addresses (bot1..bot6) + the REAL configured `TREASURY_ADDRESS` as house. Verified: `payoutSpks`==real seat SPKs, `houseSpkHex`==treasury SPK; every path's outputs pay only real addresses (RESOLVE survivors+treasury, FORFEIT subsets, REFUND/COOP full-refund), **zero dummy SPKs**; all sampled paths `accept=true` on the v2.0.1 VM. No testnet spend (VM re-exec is the proof; session-3 already proved on-chain settle-broadcast — only the baked constants differ).
- **Still dummy in the emitter (needs code, for a REAL game not just real payouts):** per-player secrets/commits + RNG `ctx` are seed-derived (`make_secret`, hardcoded `ctx=0x11..`); coop pubkeys are test keys with secret keys emitted (`coopSeckeys`). To inject real values, `deploy_artifacts.rs` needs: (1) load real 192B secrets per player+server instead of `make_secret` (lines 371-372); (2) real `ctxHex` instead of line 367; (3) real coop x-only pubkeys instead of `coop_xonly`, drop `coopSeckeys` emission (line 527), guard the coop self-check (lines 466-500) since the harness won't hold real secret keys.
- **room-manager wiring not started** — `settleGame` (line 968) is fully custodial (`payoutService.sendPayout`); seats already carry the real payout address as `seat.walletAddress`, and treasury = config `TREASURY_ADDRESS`. Real-USER funding still blocked on the production bridge signer (KSNV-161 impl unmerged; KSNV-177 = the game↔bridge adapter).

### Task #2 step 1 — backend covenant orchestration + full non-custodial round PROVEN on TN10
`backend/src/covenant/game-service.ts` (NEW): server-side covenant generation per the locked architecture (generate=server/Rust, verify=client — see `docs/covenant-integration-plan.md`). `buildGame(seats, treasurySpk, params, secrets?)` generates per-player secrets (TEST/bot mode; production takes player commits) + a room-nonce ctx, assembles `LC_POT_CONFIG`, shells to the prebuilt `deploy_artifacts` bin (which VM-self-verifies every path). Pure helpers `commit`/`generateSecret`/`buildPotConfig` unit-tested (`game-service.test.ts`) → covenant suite **52/52**.
- `scripts/covenant-tn10.ts game` ties it end-to-end. **Full non-custodial round on TN10:** buildGame (real secrets + room-nonce ctx `3c969ec3…`, RESOLVE victim seat 1, all paths VM-accept) → join `694252c670fe48410de9ce8f66fb09fe69f4fff14c175d1d0c5e06113ebcbcc5` (6 bots, 0x81) → RESOLVE settle `107fa2f87bbd57e1e07a6ed045942cc8b4ee26455adcfe876a7af84460112709` (`is_accepted`). Outputs REST-verified: survivors bot1/3/4/5/6 each 54,530,000 + treasury 14,350,000; **victim bot2 absent; every output a real address.** One cohesive flow through the backend module.
- This is plan **step 1** (backend covenant service, proven with bots). **Step 2 = wire it into room-manager behind the `COVENANT_ENABLED` flag** (large live-state-machine edit — the remaining task-#2 work). Real-USER funding still blocked on KSNV-161/177.
- Decisions locked (`covenant-integration-plan.md`): codegen = ship prebuilt Rust bin server-side; ctx = room-nonce; non-custodial is the ship default (custodial deleted at ship, §5); merge KSNV-161. Ecosystem rule (generate=server/Rust, verify=client) also applies to Tap-and-Win (KSNV-170) + miniapps.

### #1 thing needing a human/next session
**Wire the covenant funding + settlement into `room-manager` with REAL player + treasury addresses** (kill the placeholder SPK constants; payout SPKs must come from actual seats), keeping the custodial path gated until the covenant path works (handoff task #2). Then the spec §5 custodial deletions, then mainnet cutover. The production signer path also needs the `Kasanova.signPskt` miniapp-bridge adapter (KSNV-161) so real users — not the direct-key test rig — sign the join.


## 2026-12-20 — Claude b9110e67 continuation: real wallet-app game accepted

Ren requested continuing the session and obtaining a physical-phone window. The game’s prior production scope remains in place. Found and fixed the active app catalog’s production omission: Open Dap (not Public) still restricted TLC to local/dev. Released Open Dap main fb36be4099ddecec4b0e41a2a90bef682a484965 through feature → dev → release/0.1.0 → main; reconciled dev ee998bf04b649786957db755a22494d6d80f8767. PR https://github.com/ren-kasanova/open-dap/pull/10. DEV and PROD deployed on existing volumes; live iOS/Android/web catalog contracts verified. 45 catalog tests + Ruff and 73 existing wallet-adapter/connection tests pass. No game or native wallet code changed.

App Store iPhone 0.9.3+197: production TLC now appears, opens and connects. Full DEV/TN10 game through native wallet authorization completed: room 49469646-34f4-453d-a705-059bddc64e80, human Bob + five bots; real 0x81 join 8e22e223d722cd63791887b27d464ad5794beb25c02d51b516355dc2017b0c78; successful trigger; victory. Accepted settlement 5766349e1f63dfd0cdf3ca61f01b6b9de79c7d2f888401d91ff04d6be49c9e8d pays Bob 28.4924 TKAS, independently observed on TN10 node 2.1.0 at block DAA 654586473. Mainnet restored (0.626574 KAS unchanged), test approvals revoked, phone locked/controller stopped/lease released. No mainnet spending.

Evidence and complete receipt: /Volumes/OdessaExt/Kasanova/working_docs/lucky-chamber-app-acceptance-20261220/LEDGER.md. Subsequent ship instruction authorized DEV/PROD server wallet separation; see the next entry. Android physical acceptance was not repeated because the dedicated ZTE remained owned by the listing-test task.


## 2026-12-20 — Ship follow-up: independent DEV wallet and fresh-bot entry fee

Ren's “ship it” continued the remaining DEV/PROD seed separation. Generated the independent DEV seed on Hertz only, swept all house TN10 funds after a read-only review and 83-address audit, verified no legacy player funds and no active games, then atomically activated private DEV configuration (0600). Old DEV addresses hold zero; treasury transfer a41ce2851d36813e0e24ec31757a7480237979735aeb1eef32bc75ef7245da7b, bank/bots transfer 6953b026152f65ba6cb1dc7125d4f3a39cc2d43ef04da23286ed76150ffdef2a. Total migration fee 0.1307 TKAS. Production seed and addresses are unchanged. New DEV treasury kaspatest:qpk6n6jz2jv7pwfd9axgmp64rcu3wqjgasrzasju5nxxgkswwsr9k2te3q52l; bank kaspatest:qp3twa5ryvthmjhn90qyqs97uvyshkjfna2dsgqkra54y2zn46pf6gtp7tt3w. No secrets copied to Odessa or logs. Existing DEV image/DB retained during rotation; 20 bots ready after restart.

The cold-start acceptance exposed a preexisting bot fee issue with freshly bank-funded ~27 TKAS coins: splitting the 25 TKAS entry leaves ~2 TKAS change, whose SDK storage mass requires >0.005 TKAS at the current 100-sompi/gram floor. The fixed 0.003 TKAS fee missed the 45-second confirmation deadline. Room 1b637903-e2cb-42b3-8a37-c4ead3336abd aborted without collecting stakes. Raising only the bot entry split fee to 0.01 KAS covers this floor; stakes, addresses, signing and configured networks are unchanged. Regression exercises five fresh bots using BotBank.coinToPlay and the real SDK storage-mass calculation. Old fee fails the regression; revised fee passes type checking and all 52 affected bot/covenant tests. Focused independent reviewer found no actionable issues. Real post-fix DEV game and final release receipts will follow in the existing evidence ledger.

Public operation receipts, review and complete phone acceptance: /Volumes/OdessaExt/Kasanova/working_docs/lucky-chamber-app-acceptance-20261220/LEDGER.md. Recovery and signed transfer receipts remain private on Hertz. No mainnet spend.
