// ABOUTME: Runs every way a pot can move or close, and tampered versions of each, on the consensus script engine.

use kaspa_consensus_core::config::params::MAINNET_PARAMS;
use kaspa_consensus_core::hashing::sighash::SigHashReusedValuesUnsync;
use kaspa_consensus_core::mass::MassCalculator;
use kaspa_consensus_core::tx::*;
use kaspa_txscript::caches::Cache;
use kaspa_txscript::covenants::CovenantsContext;
use kaspa_txscript::{EngineCtx, EngineFlags, TxScriptEngine, pay_to_script_hash_script};
use lucky_chamber_covenant::*;

const STAKE: i64 = 2_500_000_000;
const FEE: i64 = 4_000_000;
const STEP: i64 = 3_000_000;
const DAA: i64 = 650_000_000;

struct Game {
    pot: Pot,
    t: Templates,
    s: Scripts,
    server: Secret,
    seats: Vec<Secret>,
}

type Outs = Vec<(Vec<u8>, i64)>;

fn secret(seed: usize, who: usize) -> Secret {
    Secret((0..ROUNDS).flat_map(|k| sha256(format!("{seed}/{who}/{k}").as_bytes())).collect())
}

fn spk(b: u8) -> Vec<u8> {
    [vec![0, 0, 0x20], vec![b; 32], vec![0xac]].concat()
}

fn game(n: usize, seed: usize) -> Game {
    let server = secret(seed, 99);
    let seats: Vec<Secret> = (0..n).map(|i| secret(seed, i)).collect();
    let pot = Pot {
        server_hashes: server.hashes(),
        seat_hashes: seats.iter().map(|s| s.hashes()).collect(),
        payout_spks: (0..n).map(|i| spk(i as u8 + 1)).collect(),
        house_spk: spk(0xee),
        stake: STAKE,
        settle_fee: FEE,
        step_fee: STEP,
        refund_daa: DAA,
    };
    let t = templates(n);
    let s = pot.fill(&t);
    Game { pot, t, s, server, seats }
}

/// One spend attempt. `lock` is the transaction lock time, `age` the input's relative lock.
#[derive(Clone)]
struct Spend<'a> {
    redeem: &'a [u8],
    template: &'a Template,
    value: i64,
    entry: String,
    args: Vec<Vec<u8>>,
    outs: Outs,
    lock: i64,
    age: i64,
}

struct Run {
    ok: bool,
    units: u64,
    fee_floor: u64,
}

impl Spend<'_> {
    fn run(&self) -> Run {
        let mut sig = sig_script(self.template, &self.entry, &self.args);
        sig.extend(push(self.redeem));
        let input = TransactionInput::new(TransactionOutpoint::new(TransactionId::from_bytes([9; 32]), 0), sig, self.age as u64, 255);
        let outputs = self.outs.iter().map(|(s, v)| TransactionOutput::new(*v as u64, ScriptPublicKey::new(0, s[2..].to_vec().into()))).collect();
        let tx = Transaction::new(0, vec![input.clone()], outputs, self.lock as u64, Default::default(), 0, vec![]);
        let utxo = UtxoEntry::new(self.value as u64, pay_to_script_hash_script(self.redeem), 0, false, None);
        let populated = PopulatedTransaction::new(&tx, vec![utxo.clone()]);
        let (reused, cache) = (SigHashReusedValuesUnsync::new(), Cache::new(100));
        let cov = CovenantsContext::from_tx(&populated).unwrap();
        let ctx = EngineCtx::new(&cache).with_reused(&reused).with_covenants_ctx(&cov);
        let mut vm = TxScriptEngine::from_transaction_input(&populated, &input, 0, &utxo, ctx, EngineFlags::default());
        let ok = vm.execute().is_ok();
        let units = vm.used_script_units().0;
        // price the transaction with the sigop count it would really declare
        let mut priced = tx.clone();
        priced.inputs[0] = TransactionInput::new(input.previous_outpoint, input.signature_script.clone(), 0, sig_ops(units));
        let nc = MassCalculator::new_with_consensus_params(&MAINNET_PARAMS).calc_non_contextual_masses(&priced);
        let cofactors = MAINNET_PARAMS.block_mass_limits.cofactors();
        Run { ok, units, fee_floor: nc.compute_mass.max(nc.normalized_transient(&cofactors)) * 100 }
    }
    fn ok(&self) -> bool {
        self.run().ok
    }
    fn with(&self, change: impl FnOnce(&mut Self)) -> Self {
        let mut s = self.clone();
        change(&mut s);
        s
    }

    /// The honest spend works; every single-field change to its outputs or arguments is refused.
    fn assert_exact(&self) {
        let name = &self.entry;
        assert!(self.ok(), "{name}");
        for i in 0..self.outs.len() {
            for delta in [-1, 1] {
                assert!(!self.with(|s| s.outs[i].1 += delta).ok(), "{name}: output {i} amount {delta}");
            }
            assert!(!self.with(|s| s.outs[i].0 = spk(0x77)).ok(), "{name}: output {i} redirected");
        }
        assert!(!self.with(|s| s.outs.push((spk(0x77), 1))).ok(), "{name}: extra output");
        assert!(!self.with(|s| drop(s.outs.pop())).ok(), "{name}: missing output");
        for i in 0..self.args.len() {
            assert!(!self.with(|s| s.args[i][0] ^= 1).ok(), "{name}: argument {i} altered");
            assert!(!self.with(|s| *s.args[i].last_mut().unwrap() ^= 1).ok(), "{name}: argument {i} altered at the end");
            assert!(!self.with(|s| s.args[i].push(0)).ok(), "{name}: argument {i} lengthened");
            assert!(!self.with(|s| s.args[i].truncate(s.args[i].len() - 1)).ok(), "{name}: argument {i} shortened");
        }
    }
}

fn sig_ops(units: u64) -> u8 {
    units.saturating_sub(9_999).div_ceil(100_000).max(1) as u8
}

impl Game {
    fn n(&self) -> usize {
        self.pot.n()
    }
    fn truth(&self) -> usize {
        death_round(&self.server, &self.seats)
    }
    fn survivors(&self, victim: usize, value: i64) -> Outs {
        let mut o: Outs = (0..self.n()).filter(|&i| i != victim).map(|i| (self.pot.payout_spks[i].clone(), self.pot.survivor())).collect();
        o.push((self.pot.house_spk.clone(), value - self.pot.held_back()));
        o
    }
    /// The pot's value after `answered` full report-and-answer exchanges.
    fn value(&self, exchanges: usize) -> i64 {
        self.pot.amount() - 2 * STEP * exchanges as i64
    }
    fn from_pot(&self, answered: usize, value: i64, entry: String, args: Vec<Vec<u8>>, outs: Outs) -> Spend<'_> {
        Spend { redeem: &self.s.pots[answered], template: &self.t.pots[answered], value, entry, args, outs, lock: 0, age: 0 }
    }
    fn resolve(&self, answered: usize, value: i64, death: usize) -> Spend<'_> {
        let drawn = death.min(DRAWS);
        let args = open_numbers(&self.server, &self.seats, drawn, drawn);
        self.from_pot(answered, value, format!("resolve{death}"), args, self.survivors(shooter(self.n(), death), value))
    }
    fn missed(&self, answered: usize, value: i64, k: usize) -> Spend<'_> {
        let args = open_numbers(&self.server, &self.seats, k, k - 1);
        self.from_pot(answered, value, format!("missed{k}"), args, vec![(spk_of(&self.s.missed[k - 1]), value - STEP)])
    }
    fn after_miss(&self, k: usize, value: i64, entry: &str, args: Vec<Vec<u8>>, outs: Outs, age: i64) -> Spend<'_> {
        Spend { redeem: &self.s.missed[k - 1], template: &self.t.missed[k - 1], value, entry: entry.into(), args, outs, lock: 0, age }
    }
    fn payout(&self, k: usize, value: i64) -> Spend<'_> {
        self.after_miss(k, value, "payout", vec![], self.survivors(shooter(self.n(), k), value), ANSWER_WINDOW)
    }
    fn answer(&self, k: usize, value: i64) -> Spend<'_> {
        let shot = self.seats[shooter(self.n(), k)].shard(k).to_vec();
        self.after_miss(k, value, "answer", vec![shot], vec![(spk_of(&self.s.pots[k]), value - STEP)], 0)
    }
    fn stakes_back(&self, value: i64) -> Outs {
        self.pot.payout_spks.iter().map(|s| (s.clone(), self.pot.returned(value))).collect()
    }
}

#[test]
fn templates_match_the_compiler() {
    for n in MIN_SEATS..=MAX_SEATS {
        for seed in 0..3 {
            let mut g = game(n, seed);
            if seed == 2 {
                // other script lengths and small integers
                g.pot.payout_spks[0] = [vec![0, 0, 0x21], vec![2; 33], vec![0xab]].concat();
                g.pot.refund_daa = 200;
                g.pot.step_fee = 5;
            }
            let compiled = g.pot.scripts(|step, v| match step {
                Step::Pot(a) => Contract::pot(n, a).compile(v).0,
                Step::Missed(k) => Contract::missed(n, k).compile(v).0,
            });
            let filled = g.pot.fill(&g.t);
            assert_eq!(compiled.pots, filled.pots, "n={n} seed={seed}");
            assert_eq!(compiled.missed, filled.missed, "n={n} seed={seed}");
        }
    }
}

#[test]
fn only_the_true_outcome_resolves() {
    for n in MIN_SEATS..=MAX_SEATS {
        let mut seen = [0usize; ROUNDS + 1];
        for seed in 0..60 {
            let g = game(n, seed);
            let truth = g.truth();
            seen[truth] += 1;
            for death in 1..=ROUNDS {
                for answered in [0, seed % (DRAWS + 1)] {
                    let ok = g.resolve(answered, g.value(answered), death).ok();
                    assert_eq!(ok, death == truth, "n={n} seed={seed} truth={truth} claimed={death} answered={answered}");
                }
            }
        }
        assert!(seen[1..].iter().all(|&c| c > 0), "n={n}: not every round was exercised: {seen:?}");
    }
}

#[test]
fn resolve_refuses_tampering() {
    for n in MIN_SEATS..=MAX_SEATS {
        for seed in 0..8 {
            let g = game(n, seed);
            for answered in 0..=DRAWS {
                g.resolve(answered, g.value(answered), g.truth()).assert_exact();
            }
        }
    }
}

#[test]
fn a_missed_shot_is_reported_only_in_its_own_round() {
    for n in MIN_SEATS..=MAX_SEATS {
        for seed in 0..12 {
            let g = game(n, seed);
            for k in 1..=DRAWS {
                for answered in 0..k {
                    // reportable only while every earlier shot clicked
                    assert_eq!(g.missed(answered, g.value(answered), k).ok(), k <= g.truth(), "n={n} seed={seed} round={k}");
                }
                if k <= g.truth() {
                    g.missed(0, g.value(0), k).assert_exact();
                }
            }
        }
    }
}

#[test]
fn a_shooter_who_stays_away_loses_to_the_others() {
    for n in MIN_SEATS..=MAX_SEATS {
        let g = game(n, 4);
        for k in 1..=DRAWS {
            let payout = g.payout(k, g.value(0) - STEP);
            payout.assert_exact();
            assert!(!payout.with(|s| s.age -= 1).ok(), "n={n} round={k}: paid before the window ended");
            let shot = g.resolve(0, g.value(0), k);
            let (by_miss, by_shot) = (&payout.outs, &shot.outs);
            assert_eq!(by_miss[..n - 1], by_shot[..n - 1], "survivors get the same either way");
        }
    }
}

#[test]
fn a_connected_shooter_can_always_answer_and_the_game_goes_on() {
    for n in MIN_SEATS..=MAX_SEATS {
        for seed in 0..10 {
            let g = game(n, seed);
            let (mut value, mut answered) = (g.pot.amount(), 0);
            // the worst case: every shot is reported as missed
            for k in 1..=g.truth().min(DRAWS) {
                assert!(g.missed(answered, value, k).ok());
                value -= STEP;
                let answer = g.answer(k, value);
                answer.assert_exact();
                assert!(!answer.with(|s| s.args[0] = g.seats[(shooter(n, k) + 1) % n].shard(k).to_vec()).ok(), "someone else's number");
                value -= STEP;
                answered = k;
                let tag_is_gone = g.t.pots[answered].tags.iter().all(|(name, _)| *name != format!("missed{k}"));
                assert!(tag_is_gone, "round {k} could be reported twice");
            }
            assert!(g.resolve(answered, value, g.truth()).ok(), "n={n} seed={seed}");
            assert!(value - g.pot.held_back() > 0, "the house share covers every step");
        }
    }
}

#[test]
fn stakes_come_back_when_called_off_or_after_the_deadline() {
    for n in MIN_SEATS..=MAX_SEATS {
        let g = game(n, 3);
        g.from_pot(0, g.value(0), "callOff".into(), vec![g.server.shard(0).to_vec()], g.stakes_back(g.value(0))).assert_exact();
        for answered in 0..=DRAWS {
            let value = g.value(answered);
            let refund = g.from_pot(answered, value, "refund".into(), vec![], g.stakes_back(value)).with(|s| s.lock = DAA);
            refund.assert_exact();
            assert!(!refund.with(|s| s.lock -= 1).ok());
            assert!(g.pot.returned(value) * n as i64 + FEE <= value);
        }
    }
}

#[test]
fn cost_report() {
    for n in MIN_SEATS..=MAX_SEATS {
        let (mut settle, mut step, mut units) = (0, 0, 0);
        for seed in 0..40 {
            let g = game(n, seed);
            let mut spends = vec![(true, g.resolve(0, g.value(0), g.truth()))];
            spends.extend((1..=DRAWS.min(g.truth())).map(|k| (false, g.missed(0, g.value(0), k))));
            spends.extend((1..=DRAWS).flat_map(|k| [(true, g.payout(k, g.value(0))), (false, g.answer(k, g.value(0)))]));
            spends.push((true, g.from_pot(0, g.value(0), "callOff".into(), vec![g.server.shard(0).to_vec()], g.stakes_back(g.value(0)))));
            for (closes, spend) in spends {
                let r = spend.run();
                assert!(r.ok, "{}", spend.entry);
                units = units.max(r.units);
                if closes { settle = settle.max(r.fee_floor) } else { step = step.max(r.fee_floor) }
            }
        }
        let g = game(n, 1);
        println!("n={n} pot={} missed={} settle_floor={settle} step_floor={step} sig_ops={}", g.s.pots[0].len(), g.s.missed[0].len(), sig_ops(units));
    }
}
