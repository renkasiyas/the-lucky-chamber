// ABOUTME: Runs every settlement path, and tampered versions of each, on the consensus script engine.

use kaspa_consensus_core::config::params::MAINNET_PARAMS;
use kaspa_consensus_core::hashing::sighash::SigHashReusedValuesUnsync;
use kaspa_consensus_core::mass::MassCalculator;
use kaspa_consensus_core::tx::*;
use kaspa_txscript::caches::Cache;
use kaspa_txscript::covenants::CovenantsContext;
use kaspa_txscript::{EngineCtx, EngineFlags, TxScriptEngine, pay_to_script_hash_script};
use lucky_chamber_covenant::*;

const STAKE: i64 = 2_500_000_000;
const FEE: i64 = 15_000_000;
const DAA: i64 = 650_000_000;

struct Game {
    pot: Pot,
    template: Template,
    redeem: Vec<u8>,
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
    let mut sorted: Vec<_> = seats.iter().map(|s| s.commit()).collect();
    sorted.sort();
    let ctx = sha256(&[sorted.concat(), server.commit().to_vec()].concat());
    let burn = pay_to_script_hash_script(&BURN_REDEEM);
    let pot = Pot {
        server_commit: server.commit(),
        commits: seats.iter().map(|s| s.commit()).collect(),
        payout_spks: (0..n).map(|i| spk(i as u8 + 1)).collect(),
        house_spk: spk(0xee),
        burn_spk: [burn.version().to_be_bytes().to_vec(), burn.script().to_vec()].concat(),
        ctx,
        amounts: Amounts::new(n, STAKE, FEE),
        forfeit_daa: (1..n).map(|m| DAA + 6_000 + 600 * (n - 1 - m) as i64).collect(),
        refund_daa: DAA + 42_000,
    };
    let template = template(n);
    let redeem = template.fill(&pot);
    Game { pot, template, redeem, server, seats }
}

struct Run {
    ok: bool,
    units: u64,
    fee_floor: u64,
    size: usize,
}

fn run(g: &Game, entry: &str, args: &[Vec<u8>], outs: &Outs, lock: i64) -> Run {
    let mut sig = sig_script(&g.template, entry, args);
    sig.extend(push(&g.redeem));
    let size = sig.len();
    let input = TransactionInput::new(TransactionOutpoint::new(TransactionId::from_bytes([9; 32]), 0), sig, 0, 255);
    let outputs = outs
        .iter()
        .map(|(s, v)| TransactionOutput::new(*v as u64, ScriptPublicKey::new(0, s[2..].to_vec().into())))
        .collect();
    let tx = Transaction::new(0, vec![input.clone()], outputs, lock as u64, Default::default(), 0, vec![]);
    let value = g.pot.n() as u64 * STAKE as u64;
    let utxo = UtxoEntry::new(value, pay_to_script_hash_script(&g.redeem), 0, false, None);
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
    let calc = MassCalculator::new_with_consensus_params(&MAINNET_PARAMS);
    let nc = calc.calc_non_contextual_masses(&priced);
    let cofactors = MAINNET_PARAMS.block_mass_limits.cofactors();
    Run { ok, units, size, fee_floor: nc.compute_mass.max(nc.normalized_transient(&cofactors)) * 100 }
}

fn sig_ops(units: u64) -> u8 {
    units.saturating_sub(9_999).div_ceil(100_000).max(1) as u8
}

fn resolve_outs(p: &Pot, death: usize) -> Outs {
    let n = p.n();
    let mut o: Outs =
        (0..n).filter(|&i| i != (death - 1) % n).map(|i| (p.payout_spks[i].clone(), p.amounts.survivor)).collect();
    o.push((p.house_spk.clone(), p.amounts.house));
    o
}

fn forfeit_outs(p: &Pot, mask: u32) -> Outs {
    let seats = seats_of(mask, p.n());
    let mut o: Outs = seats.iter().map(|&i| (p.payout_spks[i].clone(), p.amounts.own_stake)).collect();
    o.push((p.burn_spk.clone(), p.amounts.burn[seats.len() - 1]));
    o
}

fn refund_outs(p: &Pot) -> Outs {
    p.payout_spks.iter().map(|s| (s.clone(), p.amounts.own_stake)).collect()
}

/// Every single-field change to the outputs must be refused.
fn assert_outputs_forced(g: &Game, entry: &str, args: &[Vec<u8>], outs: &Outs, lock: i64) {
    for i in 0..outs.len() {
        for delta in [-1, 1] {
            let mut o = outs.clone();
            o[i].1 += delta;
            assert!(!run(g, entry, args, &o, lock).ok, "{entry}: output {i} amount {delta}");
        }
        let mut o = outs.clone();
        o[i].0 = spk(0x77);
        assert!(!run(g, entry, args, &o, lock).ok, "{entry}: output {i} redirected");
    }
    let mut o = outs.clone();
    o.push((spk(0x77), 1));
    assert!(!run(g, entry, args, &o, lock).ok, "{entry}: extra output");
    let mut o = outs.clone();
    o.pop();
    assert!(!run(g, entry, args, &o, lock).ok, "{entry}: missing output");
}

#[test]
fn template_fill_matches_the_compiler() {
    for n in MIN_SEATS..=MAX_SEATS {
        for seed in 0..4 {
            let mut g = game(n, seed);
            if seed == 3 {
                // other script lengths and small integers
                g.pot.payout_spks[0] = [vec![0, 0, 0x21], vec![2; 33], vec![0xab]].concat();
                g.pot.forfeit_daa[0] = 5;
                g.pot.refund_daa = 200;
            }
            let src = source(n);
            assert_eq!(g.pot.compile(&src).bytecode, g.template.fill(&g.pot), "n={n} seed={seed}");
        }
    }
}

#[test]
fn only_the_true_outcome_resolves() {
    for n in MIN_SEATS..=MAX_SEATS {
        let mut seen = [0usize; ROUNDS + 1];
        for seed in 0..60 {
            let g = game(n, seed);
            let truth = death_round(&g.server, &g.seats, &g.pot.ctx);
            seen[truth] += 1;
            for death in 1..=ROUNDS {
                let args = resolve_args(death, &g.server, &g.seats);
                let r = run(&g, &format!("resolve{death}"), &args, &resolve_outs(&g.pot, death), 0);
                assert_eq!(r.ok, death == truth, "n={n} seed={seed} truth={truth} claimed={death}");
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
            let death = death_round(&g.server, &g.seats, &g.pot.ctx);
            let (entry, args, outs) =
                (format!("resolve{death}"), resolve_args(death, &g.server, &g.seats), resolve_outs(&g.pot, death));
            assert_outputs_forced(&g, &entry, &args, &outs, 0);
            for i in 0..args.len() {
                let mut a = args.clone();
                a[i][0] ^= 1;
                assert!(!run(&g, &entry, &a, &outs, 0).ok, "argument {i} altered");
                let mut a = args.clone();
                a[i].push(0);
                assert!(!run(&g, &entry, &a, &outs, 0).ok, "argument {i} lengthened");
                let mut a = args.clone();
                a[i].pop();
                assert!(!run(&g, &entry, &a, &outs, 0).ok, "argument {i} shortened");
            }
        }
    }
}

#[test]
fn every_forfeit_subset_pays_revealers_and_burns_the_rest() {
    for n in MIN_SEATS..=MAX_SEATS {
        let g = game(n, 7);
        for mask in forfeit_masks(n) {
            let entry = format!("forfeit{mask}");
            let args = forfeit_args(mask, &g.server, &g.seats);
            let outs = forfeit_outs(&g.pot, mask);
            let due = g.pot.forfeit_daa[mask.count_ones() as usize - 1];
            assert!(run(&g, &entry, &args, &outs, due).ok, "n={n} mask={mask}");
            assert!(!run(&g, &entry, &args, &outs, due - 1).ok, "n={n} mask={mask} early");
            for i in 0..args.len() {
                for byte in [0, ROUNDS * SHARD - 1] {
                    let mut a = args.clone();
                    a[i][byte] ^= 1;
                    assert!(!run(&g, &entry, &a, &outs, due).ok, "n={n} mask={mask} secret {i}");
                }
            }
            if n < MAX_SEATS || mask % 9 == 0 {
                assert_outputs_forced(&g, &entry, &args, &outs, due);
            }
        }
    }
}

#[test]
fn refund_returns_every_stake_after_the_deadline() {
    for n in MIN_SEATS..=MAX_SEATS {
        let g = game(n, 3);
        let outs = refund_outs(&g.pot);
        assert!(run(&g, "refund", &[], &outs, g.pot.refund_daa).ok);
        assert!(!run(&g, "refund", &[], &outs, g.pot.refund_daa - 1).ok);
        assert_outputs_forced(&g, "refund", &[], &outs, g.pot.refund_daa);
    }
}

#[test]
fn amounts_always_conserve_the_pot() {
    for n in MIN_SEATS..=MAX_SEATS {
        for stake in [100_000_000, 100_000_001, 2_500_000_000, 99_999_999_999] {
            let a = Amounts::new(n, stake, FEE);
            let distributable = n as i64 * stake - FEE;
            assert_eq!(a.survivor * (n as i64 - 1) + a.house, distributable);
            assert!(a.house * 10_000 < distributable * HOUSE_BPS + 10_000 * n as i64);
            for m in 1..n {
                assert_eq!(a.own_stake * m as i64 + a.burn[m - 1], distributable);
            }
            assert!(a.own_stake * n as i64 <= distributable);
        }
    }
}

#[test]
fn cost_report() {
    for n in MIN_SEATS..=MAX_SEATS {
        let g = game(n, 1);
        let mut worst = (0, 0, 0, String::new());
        let mut note = |name: String, r: Run| {
            worst.0 = worst.0.max(r.units);
            worst.2 = worst.2.max(r.size);
            if r.fee_floor > worst.1 {
                worst.1 = r.fee_floor;
                worst.3 = name;
            }
        };
        for seed in 0..40 {
            let g = game(n, seed);
            let death = death_round(&g.server, &g.seats, &g.pot.ctx);
            note(format!("resolve{death}"), run(&g, &format!("resolve{death}"), &resolve_args(death, &g.server, &g.seats), &resolve_outs(&g.pot, death), 0));
        }
        for mask in forfeit_masks(n) {
            note(format!("forfeit{mask}"), run(&g, &format!("forfeit{mask}"), &forfeit_args(mask, &g.server, &g.seats), &forfeit_outs(&g.pot, mask), g.pot.refund_daa));
        }
        note("refund".into(), run(&g, "refund", &[], &refund_outs(&g.pot), g.pot.refund_daa));
        println!("n={n} script={} max_sig_script={} max_units={} sig_ops={} fee_floor={} sompi ({})", g.redeem.len(), worst.2, worst.0, sig_ops(worst.0), worst.1, worst.3);
        assert!(worst.2 <= 250_000);
    }
}
