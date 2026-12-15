// ABOUTME: The Lucky Chamber pot contract: SilverScript generator, payout table and a reference outcome oracle.
// ABOUTME: See docs/covenant-v2.md for the protocol. Nothing here holds keys or touches the network.

use kaspa_txscript::script_builder::ScriptBuilder;
use sha2::{Digest, Sha256};
use silverscript_lang::ast::Expr;
use silverscript_lang::compiler::{CompileOptions, CompiledContract, compile_contract};

/// The cylinder always has six chambers and one bullet, whatever the player count.
pub const ROUNDS: usize = 6;
pub const SHARD: usize = 32;
pub const MIN_SEATS: usize = 2;
pub const MAX_SEATS: usize = 6;
pub const HOUSE_BPS: i64 = 500;

pub fn sha256(d: &[u8]) -> [u8; 32] {
    Sha256::digest(d).into()
}

pub fn blake2b256(d: &[u8]) -> [u8; 32] {
    blake2b_simd::Params::new().hash_length(32).hash(d).as_bytes().try_into().unwrap()
}

/// Every value baked into one pot.
#[derive(Clone, Debug)]
pub struct Pot {
    pub server_commit: [u8; 32],
    pub commits: Vec<[u8; 32]>,
    /// version (2 bytes, big endian) followed by the script, as introspection returns it
    pub payout_spks: Vec<Vec<u8>>,
    pub house_spk: Vec<u8>,
    pub burn_spk: Vec<u8>,
    pub ctx: [u8; 32],
    pub amounts: Amounts,
    /// forfeit_daa[m - 1] = first DAA score at which m revealing players may forfeit the others
    pub forfeit_daa: Vec<i64>,
    pub refund_daa: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Amounts {
    pub survivor: i64,
    pub house: i64,
    pub own_stake: i64,
    /// burn[m - 1] = burned when m players revealed
    pub burn: Vec<i64>,
}

impl Amounts {
    pub fn new(n: usize, stake: i64, fee: i64) -> Self {
        let distributable = n as i64 * stake - fee;
        let cut = distributable * HOUSE_BPS / 10_000;
        let survivor = (distributable - cut) / (n as i64 - 1);
        let house = distributable - survivor * (n as i64 - 1);
        let own_stake = distributable / n as i64;
        let burn = (1..n as i64).map(|m| distributable - m * own_stake).collect();
        Self { survivor, house, own_stake, burn }
    }
}

/// Seats in `mask`, ascending.
pub fn seats_of(mask: u32, n: usize) -> Vec<usize> {
    (0..n).filter(|s| mask & (1 << s) != 0).collect()
}

/// Forfeit masks: every non-empty proper subset of the seats.
pub fn forfeit_masks(n: usize) -> std::ops::Range<u32> {
    1..(1u32 << n) - 1
}

fn pay(s: &mut String, index: usize, spk: &str, amount: &str) {
    s.push_str(&format!("    require(tx.outputs[{index}].scriptPubKey == {spk});\n    require(tx.outputs[{index}].value == {amount});\n"));
}

/// Settles a game that ended in round `death`. It opens only rounds 1..=death, which are public by the time
/// the shot lands, so no player can block the payout by withholding later reveals.
fn resolve_entry(n: usize, death: usize) -> String {
    let who: Vec<String> = std::iter::once("srv".to_string()).chain((0..n).map(|i| format!("p{i}"))).collect();
    let mut params: Vec<String> = who.iter().map(|w| format!("byte[] h_{w}")).collect();
    for w in &who {
        params.extend((1..=death).map(|k| format!("byte[] s_{w}_{k}")));
    }
    let mut s = format!("  entry resolve{death}({}) {{\n    require(this.activeInputIndex == 0);\n", params.join(", "));
    for w in &who {
        s.push_str(&format!("    require(h_{w}.length == {});\n    require(sha256(h_{w}) == c_{w});\n", ROUNDS * SHARD));
        for k in 1..=death {
            let (a, b) = ((k - 1) * SHARD, k * SHARD);
            s.push_str(&format!(
                "    require(s_{w}_{k}.length == {SHARD});\n    require(byte[](sha256(s_{w}_{k})) == h_{w}.slice({a}, {b}));\n"
            ));
        }
    }
    for k in 1..=death.min(ROUNDS - 1) {
        let column = who.iter().map(|w| format!("s_{w}_{k}")).collect::<Vec<_>>().join(" + ");
        let op = if k == death { "==" } else { "!=" };
        s.push_str(&format!(
            "    int r{k} = int(byte[7](blake2b({column} + byte[](ctx) + byte[](0x0{k})).slice(0, 7)));\n    require(r{k} % {} {op} 0);\n",
            ROUNDS + 1 - k
        ));
    }
    let victim = (death - 1) % n;
    s.push_str(&format!("    require(tx.outputs.length == {n});\n"));
    for (o, seat) in (0..n).filter(|&x| x != victim).enumerate() {
        pay(&mut s, o, &format!("spk{seat}"), "survivorAmount");
    }
    pay(&mut s, n - 1, "houseSpk", "houseAmount");
    s.push_str("  }\n");
    s
}

/// Ends a stalled game: the house and every seat in `mask` open all of their rounds and get their own stake
/// back; the stakes of the seats that did not are burned, so nobody gains from a missing reveal.
fn forfeit_entry(n: usize, mask: u32) -> String {
    let seats = seats_of(mask, n);
    let m = seats.len();
    let who: Vec<String> = std::iter::once("srv".to_string()).chain(seats.iter().map(|i| format!("p{i}"))).collect();
    let params: Vec<String> = who.iter().map(|w| format!("byte[] t_{w}")).collect();
    let mut s = format!(
        "  entry forfeit{mask}({}) {{\n    require(this.activeInputIndex == 0);\n    require(tx.daa >= forfeitDaa{m});\n",
        params.join(", ")
    );
    for w in &who {
        s.push_str(&format!("    require(t_{w}.length == {});\n", ROUNDS * SHARD));
        let hashes = (0..ROUNDS)
            .map(|k| format!("byte[](sha256(t_{w}.slice({}, {})))", k * SHARD, (k + 1) * SHARD))
            .collect::<Vec<_>>()
            .join(" + ");
        s.push_str(&format!("    require(sha256({hashes}) == c_{w});\n"));
    }
    s.push_str(&format!("    require(tx.outputs.length == {});\n", m + 1));
    for (o, seat) in seats.iter().enumerate() {
        pay(&mut s, o, &format!("spk{seat}"), "ownStakeAmount");
    }
    pay(&mut s, m, "burnSpk", &format!("burnAmount{m}"));
    s.push_str("  }\n");
    s
}

/// Last resort: after the refund deadline anyone can return every stake.
fn refund_entry(n: usize) -> String {
    let mut s = format!(
        "  entry refund() {{\n    require(this.activeInputIndex == 0);\n    require(tx.daa >= refundDaa);\n    require(tx.outputs.length == {n});\n"
    );
    for seat in 0..n {
        pay(&mut s, seat, &format!("spk{seat}"), "ownStakeAmount");
    }
    s.push_str("  }\n");
    s
}

pub fn source(n: usize) -> String {
    assert!((MIN_SEATS..=MAX_SEATS).contains(&n), "unsupported seat count {n}");
    let mut params = vec!["byte[32] c_srv".to_string()];
    params.extend((0..n).map(|i| format!("byte[32] c_p{i}")));
    params.extend((0..n).map(|i| format!("byte[] spk{i}")));
    params.extend(["byte[] houseSpk", "byte[] burnSpk", "byte[32] ctx"].map(String::from));
    params.extend(["int survivorAmount", "int houseAmount", "int ownStakeAmount"].map(String::from));
    params.extend((1..n).map(|m| format!("int burnAmount{m}")));
    params.extend((1..n).map(|m| format!("int forfeitDaa{m}")));
    params.push("int refundDaa".to_string());

    let mut s = format!("pragma silverscript ^0.1.0;\n\ncontract LuckyChamber({}) {{\n", params.join(", "));
    for death in 1..=ROUNDS {
        s.push_str(&resolve_entry(n, death));
    }
    for mask in forfeit_masks(n) {
        s.push_str(&forfeit_entry(n, mask));
    }
    s.push_str(&refund_entry(n));
    s.push_str("}\n");
    s
}

impl Pot {
    pub fn n(&self) -> usize {
        self.commits.len()
    }

    pub fn args(&self) -> Vec<Expr<'static>> {
        let mut a: Vec<Expr> = vec![self.server_commit.to_vec().into()];
        a.extend(self.commits.iter().map(|c| Expr::from(c.to_vec())));
        a.extend(self.payout_spks.iter().map(|s| Expr::dynamic_bytes(s.clone())));
        a.push(Expr::dynamic_bytes(self.house_spk.clone()));
        a.push(Expr::dynamic_bytes(self.burn_spk.clone()));
        a.push(self.ctx.to_vec().into());
        a.extend([self.amounts.survivor, self.amounts.house, self.amounts.own_stake].map(Expr::from));
        a.extend(self.amounts.burn.iter().map(|&b| Expr::from(b)));
        a.extend(self.forfeit_daa.iter().map(|&d| Expr::from(d)));
        a.push(self.refund_daa.into());
        a
    }

    pub fn compile<'a>(&self, source: &'a str) -> CompiledContract<'a> {
        compile_contract(source, &self.args(), CompileOptions::default()).unwrap_or_else(|e| panic!("compile: {e}"))
    }
}

/// `data` pushed the way the compiler pushes constants and the signature script pushes arguments.
pub fn push(data: &[u8]) -> Vec<u8> {
    ScriptBuilder::new().add_data(data).expect("push").drain()
}

pub fn push_int(v: i64) -> Vec<u8> {
    ScriptBuilder::new().add_i64(v).expect("push int").drain()
}

/// One participant's secret: six 32-byte shards, one per round.
#[derive(Clone, Debug)]
pub struct Secret(pub Vec<u8>);

impl Secret {
    pub fn shard(&self, round: usize) -> &[u8] {
        &self.0[(round - 1) * SHARD..round * SHARD]
    }
    pub fn hashes(&self) -> Vec<u8> {
        (1..=ROUNDS).flat_map(|k| sha256(self.shard(k))).collect()
    }
    pub fn commit(&self) -> [u8; 32] {
        sha256(&self.hashes())
    }
}

/// Reference outcome, written independently of the contract: the round in which the gun fires.
pub fn death_round(server: &Secret, seats: &[Secret], ctx: &[u8]) -> usize {
    for k in 1..ROUNDS {
        let mut pre = server.shard(k).to_vec();
        seats.iter().for_each(|s| pre.extend_from_slice(s.shard(k)));
        pre.extend_from_slice(ctx);
        pre.push(k as u8);
        let d = blake2b256(&pre);
        // 7-byte little-endian signed magnitude; the sign does not affect divisibility
        let magnitude = (0..7).map(|i| ((if i == 6 { d[i] & 0x7f } else { d[i] }) as u64) << (8 * i)).sum::<u64>();
        if magnitude % (ROUNDS + 1 - k) as u64 == 0 {
            return k;
        }
    }
    ROUNDS
}

/// The burn output is P2SH of a lone OP_RETURN: a standard output whose only redeem script always fails.
pub const BURN_REDEEM: [u8; 1] = [0x6a];

/// A compiled pot with its per-game constants cut out. `parts[i]` is literal script, then slot `slots[i]`.
pub struct Template {
    pub parts: Vec<Vec<u8>>,
    pub slots: Vec<String>,
    pub tags: Vec<(String, [u8; 4])>,
}

impl Pot {
    /// (slot name, the bytes the compiler emits for that constant)
    pub fn slot_pushes(&self) -> Vec<(String, Vec<u8>)> {
        let n = self.n();
        let mut v = vec![("serverCommit".to_string(), push(&self.server_commit))];
        v.extend((0..n).map(|i| (format!("commit{i}"), push(&self.commits[i]))));
        v.extend((0..n).map(|i| (format!("payoutSpk{i}"), push(&self.payout_spks[i]))));
        v.push(("houseSpk".into(), push(&self.house_spk)));
        v.push(("burnSpk".into(), push(&self.burn_spk)));
        v.push(("ctx".into(), push(&self.ctx)));
        v.push(("survivorAmount".into(), push_int(self.amounts.survivor)));
        v.push(("houseAmount".into(), push_int(self.amounts.house)));
        v.push(("ownStakeAmount".into(), push_int(self.amounts.own_stake)));
        v.extend((1..n).map(|m| (format!("burnAmount{m}"), push_int(self.amounts.burn[m - 1]))));
        v.extend((1..n).map(|m| (format!("forfeitDaa{m}"), push_int(self.forfeit_daa[m - 1]))));
        v.push(("refundDaa".into(), push_int(self.refund_daa)));
        v
    }

    fn sentinel(n: usize) -> Self {
        let mark = |label: &str, i: usize| sha256(format!("lucky-chamber sentinel {label} {i}").as_bytes());
        let spk = |i: usize| [vec![0, 0, 0x20], mark("spk", i).to_vec(), vec![0xac]].concat();
        let int = |i: usize| i64::from_le_bytes(mark("int", i)[..8].try_into().unwrap()) & 0x3fff_ffff_ffff_ffff | 0x2000_0000_0000_0000;
        // the compiler only accepts DAA scores below the lock-time threshold
        let daa = |i: usize| 300_000_000_000 + int(i) % 190_000_000_000;
        Pot {
            server_commit: mark("server", 0),
            commits: (0..n).map(|i| mark("commit", i)).collect(),
            payout_spks: (0..n).map(spk).collect(),
            house_spk: spk(100),
            burn_spk: spk(101),
            ctx: mark("ctx", 0),
            amounts: Amounts { survivor: int(0), house: int(1), own_stake: int(2), burn: (1..n).map(|m| int(10 + m)).collect() },
            forfeit_daa: (1..n).map(|m| daa(20 + m)).collect(),
            refund_daa: daa(3),
        }
    }
}

pub fn template(n: usize) -> Template {
    let pot = Pot::sentinel(n);
    let src = source(n);
    let compiled = pot.compile(&src);
    let pushes = pot.slot_pushes();
    let (mut parts, mut slots, mut start, mut at) = (vec![], vec![], 0, 0);
    while at < compiled.bytecode.len() {
        match pushes.iter().find(|(_, p)| compiled.bytecode[at..].starts_with(p)) {
            Some((name, p)) => {
                parts.push(compiled.bytecode[start..at].to_vec());
                slots.push(name.clone());
                at += p.len();
                start = at;
            }
            None => at += 1,
        }
    }
    parts.push(compiled.bytecode[start..].to_vec());
    for (name, _) in &pushes {
        assert!(slots.contains(name), "constant {name} was not found in the compiled script");
    }
    Template { parts, slots, tags: compiled.dispatch_tags.iter().map(|(k, v)| (k.clone(), *v)).collect() }
}

impl Template {
    pub fn fill(&self, pot: &Pot) -> Vec<u8> {
        let pushes = pot.slot_pushes();
        let mut out = self.parts[0].clone();
        for (slot, part) in self.slots.iter().zip(&self.parts[1..]) {
            out.extend(&pushes.iter().find(|(name, _)| name == slot).expect("slot").1);
            out.extend(part);
        }
        out
    }
    pub fn tag(&self, entry: &str) -> [u8; 4] {
        self.tags.iter().find(|(name, _)| name == entry).unwrap_or_else(|| panic!("no entry {entry}")).1
    }
}

/// Signature-script arguments, in declaration order, followed by the entry's dispatch tag.
pub fn sig_script(template: &Template, entry: &str, args: &[Vec<u8>]) -> Vec<u8> {
    let mut s: Vec<u8> = args.iter().flat_map(|a| push(a)).collect();
    s.extend(push(&template.tag(entry)));
    s
}

pub fn resolve_args(death: usize, server: &Secret, seats: &[Secret]) -> Vec<Vec<u8>> {
    let who: Vec<&Secret> = std::iter::once(server).chain(seats).collect();
    let mut args: Vec<Vec<u8>> = who.iter().map(|s| s.hashes()).collect();
    for s in who {
        args.extend((1..=death).map(|k| s.shard(k).to_vec()));
    }
    args
}

pub fn forfeit_args(mask: u32, server: &Secret, seats: &[Secret]) -> Vec<Vec<u8>> {
    std::iter::once(server.0.clone()).chain(seats_of(mask, seats.len()).into_iter().map(|i| seats[i].0.clone())).collect()
}
