// ABOUTME: Writes the per-seat-count script templates and the cross-language test vectors.
// ABOUTME: Usage: cargo run --release --bin export -- <output dir>. CI compares the result with the committed files.

use lucky_chamber_covenant::*;
use serde_json::{Map, Value, json};

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn vector(n: usize, seed: usize) -> Value {
    let secret = |who: usize| Secret((0..ROUNDS).flat_map(|k| sha256(format!("vector/{seed}/{who}/{k}").as_bytes())).collect());
    let server = secret(99);
    let seats: Vec<Secret> = (0..n).map(secret).collect();
    let mut sorted: Vec<_> = seats.iter().map(|s| s.commit()).collect();
    sorted.sort();
    let ctx = sha256(&[sorted.concat(), server.commit().to_vec()].concat());
    let spk = |b: u8| [vec![0, 0, 0x20], vec![b; 32], vec![0xac]].concat();
    let burn = kaspa_txscript::pay_to_script_hash_script(&BURN_REDEEM);
    let (stake, fee, daa) = (2_500_000_000 + seed as i64, 15_000_000, 650_000_000 + seed as i64);
    let pot = Pot {
        server_commit: server.commit(),
        commits: seats.iter().map(|s| s.commit()).collect(),
        payout_spks: (0..n).map(|i| spk(i as u8 + 1)).collect(),
        house_spk: spk(0xee),
        burn_spk: [burn.version().to_be_bytes().to_vec(), burn.script().to_vec()].concat(),
        ctx,
        amounts: Amounts::new(n, stake, fee),
        forfeit_daa: (1..n).map(|m| daa + 6_000 + 600 * (n - 1 - m) as i64).collect(),
        refund_daa: daa + 42_000,
    };
    let t = template(n);
    let redeem = t.fill(&pot);
    let death = death_round(&server, &seats, &ctx);
    let mask = 1 + (seed as u32 * 7) % ((1 << n) - 2);
    json!({
        "n": n, "stake": stake.to_string(), "fee": fee.to_string(),
        "serverSecret": hex(&server.0), "seatSecrets": seats.iter().map(|s| hex(&s.0)).collect::<Vec<_>>(),
        "serverCommit": hex(&pot.server_commit), "commits": pot.commits.iter().map(|c| hex(c)).collect::<Vec<_>>(),
        "payoutScripts": pot.payout_spks.iter().map(|s| hex(&s[2..])).collect::<Vec<_>>(),
        "houseScript": hex(&pot.house_spk[2..]), "burnScript": hex(&pot.burn_spk[2..]), "ctx": hex(&ctx),
        "forfeitDaa": pot.forfeit_daa, "refundDaa": pot.refund_daa,
        "survivorAmount": pot.amounts.survivor.to_string(), "houseAmount": pot.amounts.house.to_string(),
        "ownStakeAmount": pot.amounts.own_stake.to_string(),
        "burnAmounts": pot.amounts.burn.iter().map(|b| b.to_string()).collect::<Vec<_>>(),
        "redeemSha256": hex(&sha256(&redeem)), "redeemLength": redeem.len(),
        "potScript": hex(kaspa_txscript::pay_to_script_hash_script(&redeem).script()),
        "deathRound": death,
        "resolveSigScriptSha256": hex(&sha256(&sig_script(&t, &format!("resolve{death}"), &resolve_args(death, &server, &seats)))),
        "forfeitMask": mask,
        "forfeitSigScriptSha256": hex(&sha256(&sig_script(&t, &format!("forfeit{mask}"), &forfeit_args(mask, &server, &seats)))),
        "refundSigScript": hex(&sig_script(&t, "refund", &[])),
    })
}

fn main() {
    let dir = std::path::PathBuf::from(std::env::args().nth(1).expect("output directory"));
    std::fs::create_dir_all(&dir).unwrap();
    for n in MIN_SEATS..=MAX_SEATS {
        let t = template(n);
        let tags: Map<String, Value> = t.tags.iter().map(|(k, v)| (k.clone(), json!(hex(v)))).collect();
        let body = json!({ "seats": n, "parts": t.parts.iter().map(|p| hex(p)).collect::<Vec<_>>(), "slots": t.slots, "tags": tags });
        std::fs::write(dir.join(format!("template-{n}.json")), format!("{body}\n")).unwrap();
    }
    let vectors: Vec<Value> = (MIN_SEATS..=MAX_SEATS).flat_map(|n| (0..12).map(move |seed| vector(n, seed))).collect();
    std::fs::write(dir.join("vectors.json"), format!("{}\n", serde_json::to_string_pretty(&vectors).unwrap())).unwrap();
}
