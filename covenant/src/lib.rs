// ABOUTME: The Lucky Chamber pot contracts: SilverScript generator, payout table and a reference outcome oracle.
// ABOUTME: See covenant/README.md for the protocol. Nothing here holds keys or touches the network.

use kaspa_txscript::pay_to_script_hash_script;
use kaspa_txscript::script_builder::ScriptBuilder;
use sha2::{Digest, Sha256};
use silverscript_lang::ast::Expr;
use silverscript_lang::compiler::{CompileOptions, compile_contract};
use std::collections::BTreeMap;

/// The cylinder has six chambers and one bullet. If five shots click, the sixth player is dead without a draw.
pub const ROUNDS: usize = 6;
/// Shots that are actually drawn.
pub const DRAWS: usize = ROUNDS - 1;
pub const SHARD: usize = 32;
pub const MIN_SEATS: usize = 2;
pub const MAX_SEATS: usize = 6;
pub const HOUSE_BPS: i64 = 500;
/// How long a shooter reported missing has to answer on chain, in DAA score (10 per second): 2 minutes.
pub const ANSWER_WINDOW: i64 = 1_200;

pub fn sha256(d: &[u8]) -> [u8; 32] {
    Sha256::digest(d).into()
}

pub fn blake2b256(d: &[u8]) -> [u8; 32] {
    blake2b_simd::Params::new().hash_length(32).hash(d).as_bytes().try_into().unwrap()
}

/// The seat that shoots in `round` (1-based).
pub fn shooter(n: usize, round: usize) -> usize {
    (round - 1) % n
}

/// Six 32-byte numbers. A player's first one is opened before the first shot and mixed into every draw; number k
/// is that player's draw for round k, used only in rounds where they shoot. The house's first one calls a game off.
#[derive(Clone, Debug)]
pub struct Secret(pub Vec<u8>);

impl Secret {
    pub fn shard(&self, i: usize) -> &[u8] {
        &self.0[i * SHARD..(i + 1) * SHARD]
    }
    pub fn hashes(&self) -> Vec<[u8; 32]> {
        (0..ROUNDS).map(|i| sha256(self.shard(i))).collect()
    }
}

/// Everything that defines one game.
#[derive(Clone, Debug)]
pub struct Pot {
    pub server_hashes: Vec<[u8; 32]>,
    pub seat_hashes: Vec<Vec<[u8; 32]>>,
    /// version (2 bytes, big endian) followed by the script, as introspection returns it
    pub payout_spks: Vec<Vec<u8>>,
    pub house_spk: Vec<u8>,
    pub stake: i64,
    /// network fee of the closing transaction
    pub settle_fee: i64,
    /// network fee of reporting a missed shot, and of answering; both come out of the house's share
    pub step_fee: i64,
    pub refund_daa: i64,
}

impl Pot {
    pub fn n(&self) -> usize {
        self.seat_hashes.len()
    }
    pub fn amount(&self) -> i64 {
        self.n() as i64 * self.stake
    }
    /// What each survivor receives, however the loser was decided.
    pub fn survivor(&self) -> i64 {
        let distributable = self.amount() - self.settle_fee;
        (distributable - distributable * HOUSE_BPS / 10_000) / (self.n() as i64 - 1)
    }
    /// The house receives the pot's current value minus this.
    pub fn held_back(&self) -> i64 {
        self.settle_fee + (self.n() as i64 - 1) * self.survivor()
    }
    /// What each player gets back from a pot holding `value` when the game is called off.
    pub fn returned(&self, value: i64) -> i64 {
        (value - self.settle_fee) / self.n() as i64
    }
}

fn pay(s: &mut String, index: usize, spk: &str, amount: &str) {
    s.push_str(&format!("    require(tx.outputs[{index}].scriptPubKey == {spk});\n    require(tx.outputs[{index}].value == {amount});\n"));
}

fn start(entry: &str, params: &[String]) -> String {
    let params = params.iter().map(|p| format!("byte[] {p}")).collect::<Vec<_>>().join(", ");
    format!("  entry {entry}({params}) {{\n    require(this.activeInputIndex == 0);\n")
}

/// Checks opened numbers against their published hashes: parameter `x_foo` against constant `h_foo`.
fn open(s: &mut String, names: &[String]) {
    for x in names {
        s.push_str(&format!("    require({x}.length == {SHARD});\n    require(sha256({x}) == h_{x});\n"));
    }
}

/// Moves the pot, minus one step fee, to the next script.
fn move_on(s: &mut String, next: &str) {
    s.push_str("    require(tx.outputs.length == 1);\n");
    pay(s, 0, next, "tx.inputs[0].value - stepFee");
    s.push_str("  }\n");
}

/// Everyone but `victim` splits the pot; the house gets the rest.
fn pay_survivors(s: &mut String, n: usize, victim: usize) {
    s.push_str(&format!("    require(tx.outputs.length == {n});\n"));
    for (o, seat) in (0..n).filter(|&x| x != victim).enumerate() {
        pay(s, o, &format!("spk{seat}"), "survivorAmount");
    }
    pay(s, n - 1, "houseSpk", "tx.inputs[0].value - heldBack");
    s.push_str("  }\n");
}

/// Draws round k from the house's number, the shooter's number and every player's opening number.
fn draw(s: &mut String, n: usize, k: usize, fires: bool) {
    let mix = (0..n).map(|i| format!("e{i}")).collect::<Vec<_>>().join(" + ");
    let op = if fires { "==" } else { "!=" };
    s.push_str(&format!(
        "    int r{k} = int(byte[7](blake2b(a{k} + s{k} + {mix} + byte[](0x0{k})).slice(0, 7)));\n    require(r{k} % {} {op} 0);\n",
        ROUNDS + 1 - k
    ));
}

fn numbers(n: usize, house: usize, shots: usize) -> Vec<String> {
    (0..n).map(|i| format!("e{i}")).chain((1..=house).map(|k| format!("a{k}"))).chain((1..=shots).map(|k| format!("s{k}"))).collect()
}

/// Pays the survivors of a game that ended in round `death`. It needs nothing from players who are not shooting.
fn resolve_entry(n: usize, death: usize) -> String {
    let drawn = death.min(DRAWS);
    let names = numbers(n, drawn, drawn);
    let mut s = start(&format!("resolve{death}"), &names);
    open(&mut s, &names);
    (1..=drawn).for_each(|k| draw(&mut s, n, k, k == death));
    pay_survivors(&mut s, n, shooter(n, death));
    s
}

/// Reports that the shooter of round k did not shoot. The house has opened its number and every earlier shot clicked.
fn missed_entry(n: usize, k: usize) -> String {
    let names = numbers(n, k, k - 1);
    let mut s = start(&format!("missed{k}"), &names);
    open(&mut s, &names);
    (1..k).for_each(|j| draw(&mut s, n, j, false));
    move_on(&mut s, &format!("missedSpk{k}"));
    s
}

/// Returns every stake.
fn return_stakes(mut s: String, n: usize) -> String {
    s.push_str(&format!("    require(tx.outputs.length == {n});\n"));
    (0..n).for_each(|seat| pay(&mut s, seat, &format!("spk{seat}"), &format!("(tx.inputs[0].value - settleFee) / {n}")));
    s.push_str("  }\n");
    s
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Hash,
    Bytes,
    Int,
    Daa,
}

/// One script of the game, as source plus its named per-game constants.
pub struct Contract {
    pub name: String,
    source: String,
    consts: Vec<(String, Kind)>,
}

impl Contract {
    fn new(name: String, consts: Vec<(String, Kind)>, body: String) -> Self {
        let params = consts
            .iter()
            .map(|(c, k)| {
                let ty = match k {
                    Kind::Hash => "byte[32]",
                    Kind::Bytes => "byte[]",
                    Kind::Int | Kind::Daa => "int",
                };
                format!("{ty} {c}")
            })
            .collect::<Vec<_>>()
            .join(", ");
        Self { name, source: format!("pragma silverscript ^0.1.0;\n\ncontract LuckyChamber({params}) {{\n{body}}}\n"), consts }
    }

    /// Where the stakes wait. `answered` is the last round whose shooter had to answer a report (0 for none):
    /// rounds up to it cannot be reported again, so reports cannot go on forever.
    pub fn pot(n: usize, answered: usize) -> Self {
        let mut consts: Vec<(String, Kind)> = numbers(n, DRAWS, DRAWS).into_iter().map(|x| (format!("h_{x}"), Kind::Hash)).collect();
        consts.extend((0..n).map(|i| (format!("spk{i}"), Kind::Bytes)));
        consts.push(("houseSpk".into(), Kind::Bytes));
        consts.extend(["survivorAmount", "heldBack", "settleFee"].map(|c| (c.to_string(), Kind::Int)));
        let mut body: String = (1..=ROUNDS).map(|d| resolve_entry(n, d)).collect();
        if answered < DRAWS {
            consts.push(("stepFee".into(), Kind::Int));
        }
        for k in answered + 1..=DRAWS {
            consts.push((format!("missedSpk{k}"), Kind::Bytes));
            body.push_str(&missed_entry(n, k));
        }
        if answered == 0 {
            consts.push(("h_stop".into(), Kind::Hash));
            let names = ["stop".to_string()];
            let mut s = start("callOff", &names);
            open(&mut s, &names);
            body.push_str(&return_stakes(s, n));
        }
        consts.push(("refundDaa".into(), Kind::Daa));
        body.push_str(&return_stakes(start("refund", &[]) + "    require(tx.daa >= refundDaa);\n", n));
        Self::new(format!("pot{n}_{answered}"), consts, body)
    }

    /// The shooter of round k was reported missing. They can still shoot during the window, which puts the game
    /// back; after it, they have lost.
    pub fn missed(n: usize, k: usize) -> Self {
        let victim = shooter(n, k);
        let mut consts: Vec<(String, Kind)> = (0..n).filter(|&i| i != victim).map(|i| (format!("spk{i}"), Kind::Bytes)).collect();
        consts.extend([("houseSpk".to_string(), Kind::Bytes), (format!("h_s{k}"), Kind::Hash), ("backSpk".into(), Kind::Bytes)]);
        consts.extend(["survivorAmount", "heldBack", "stepFee"].map(|c| (c.to_string(), Kind::Int)));
        let mut body = start("payout", &[]);
        body.push_str(&format!("    require(this.ageDaa >= {ANSWER_WINDOW});\n"));
        pay_survivors(&mut body, n, victim);
        let names = [format!("s{k}")];
        let mut s = start("answer", &names);
        open(&mut s, &names);
        move_on(&mut s, "backSpk");
        Self::new(format!("missed{n}_{k}"), consts, body + &s)
    }

    pub fn compile(&self, values: &Values) -> (Vec<u8>, Vec<(String, [u8; 4])>) {
        let args: Vec<Expr> = self
            .consts
            .iter()
            .map(|(c, k)| match (&values[c], k) {
                (Value::Bytes(b), Kind::Hash) => b.clone().into(),
                (Value::Bytes(b), _) => Expr::dynamic_bytes(b.clone()),
                (Value::Int(i), _) => (*i).into(),
            })
            .collect();
        let out = compile_contract(&self.source, &args, CompileOptions::default()).unwrap_or_else(|e| panic!("{}: {e}", self.name));
        (out.bytecode.clone(), out.dispatch_tags.iter().map(|(k, v)| (k.clone(), *v)).collect())
    }

    /// Compiles once with marker constants and cuts them out, so a pot can be built without a compiler.
    pub fn template(&self) -> Template {
        let mark = |c: &str| sha256(format!("lucky-chamber sentinel {c}").as_bytes());
        let int = |c: &str| i64::from_le_bytes(mark(c)[..8].try_into().unwrap()) & 0x3fff_ffff_ffff_ffff | 0x2000_0000_0000_0000;
        let values: Values = self
            .consts
            .iter()
            .map(|(c, k)| {
                let v = match k {
                    Kind::Hash => Value::Bytes(mark(c).to_vec()),
                    Kind::Bytes => Value::Bytes([vec![0, 0, 0x20], mark(c).to_vec(), vec![0xac]].concat()),
                    Kind::Int => Value::Int(int(c)),
                    // the compiler only accepts DAA scores below the lock-time threshold
                    Kind::Daa => Value::Int(300_000_000_000 + int(c) % 190_000_000_000),
                };
                (c.clone(), v)
            })
            .collect();
        let (code, tags) = self.compile(&values);
        let pushes: Vec<(&String, Vec<u8>)> = values.iter().map(|(c, v)| (c, v.push())).collect();
        let (mut parts, mut slots, mut start, mut at) = (vec![], vec![], 0, 0);
        while at < code.len() {
            match pushes.iter().find(|(_, p)| code[at..].starts_with(p)) {
                Some((name, p)) => {
                    parts.push(code[start..at].to_vec());
                    slots.push(name.to_string());
                    at += p.len();
                    start = at;
                }
                None => at += 1,
            }
        }
        parts.push(code[start..].to_vec());
        for (name, _) in &pushes {
            assert!(slots.contains(name), "{}: constant {name} was not found in the compiled script", self.name);
        }
        Template { parts, slots, tags }
    }
}

#[derive(Clone, Debug)]
pub enum Value {
    Bytes(Vec<u8>),
    Int(i64),
}

impl Value {
    /// The bytes the compiler emits for this constant.
    pub fn push(&self) -> Vec<u8> {
        match self {
            Value::Bytes(b) => push(b),
            Value::Int(i) => push_int(*i),
        }
    }
}

pub type Values = BTreeMap<String, Value>;

/// A compiled contract with its per-game constants cut out. `parts[i]` is literal script, then slot `slots[i]`.
pub struct Template {
    pub parts: Vec<Vec<u8>>,
    pub slots: Vec<String>,
    pub tags: Vec<(String, [u8; 4])>,
}

impl Template {
    pub fn fill(&self, values: &Values) -> Vec<u8> {
        let mut out = self.parts[0].clone();
        for (slot, part) in self.slots.iter().zip(&self.parts[1..]) {
            out.extend(values[slot].push());
            out.extend(part);
        }
        out
    }
    pub fn tag(&self, entry: &str) -> [u8; 4] {
        self.tags.iter().find(|(name, _)| name == entry).unwrap_or_else(|| panic!("no entry {entry}")).1
    }
}

/// The script public key that pays to `redeem`, as introspection returns it.
pub fn spk_of(redeem: &[u8]) -> Vec<u8> {
    let spk = pay_to_script_hash_script(redeem);
    [spk.version().to_be_bytes().to_vec(), spk.script().to_vec()].concat()
}

/// Every script one game can reach: `pots[answered]` and `missed[k - 1]`.
pub struct Scripts {
    pub pots: Vec<Vec<u8>>,
    pub missed: Vec<Vec<u8>>,
}

pub struct Templates {
    pub pots: Vec<Template>,
    pub missed: Vec<Template>,
}

pub fn templates(n: usize) -> Templates {
    assert!((MIN_SEATS..=MAX_SEATS).contains(&n), "unsupported seat count {n}");
    Templates {
        pots: (0..=DRAWS).map(|a| Contract::pot(n, a).template()).collect(),
        missed: (1..=DRAWS).map(|k| Contract::missed(n, k).template()).collect(),
    }
}

impl Pot {
    /// Constants shared by every script; the links between scripts are added in `scripts`.
    pub fn values(&self) -> Values {
        let n = self.n();
        let mut v = Values::new();
        let mut hash = |name: String, h: &[u8; 32]| drop(v.insert(name, Value::Bytes(h.to_vec())));
        hash("h_stop".into(), &self.server_hashes[0]);
        for k in 1..=DRAWS {
            hash(format!("h_a{k}"), &self.server_hashes[k]);
            hash(format!("h_s{k}"), &self.seat_hashes[shooter(n, k)][k]);
        }
        for i in 0..n {
            hash(format!("h_e{i}"), &self.seat_hashes[i][0]);
        }
        for i in 0..n {
            v.insert(format!("spk{i}"), Value::Bytes(self.payout_spks[i].clone()));
        }
        v.insert("houseSpk".into(), Value::Bytes(self.house_spk.clone()));
        v.insert("survivorAmount".into(), Value::Int(self.survivor()));
        v.insert("heldBack".into(), Value::Int(self.held_back()));
        v.insert("settleFee".into(), Value::Int(self.settle_fee));
        v.insert("stepFee".into(), Value::Int(self.step_fee));
        v.insert("refundDaa".into(), Value::Int(self.refund_daa));
        v
    }

    /// Builds the scripts from the last round back, because each one names the scripts it can move to.
    pub fn scripts(&self, mut fill: impl FnMut(Step, &Values) -> Vec<u8>) -> Scripts {
        let mut v = self.values();
        let mut pots = vec![fill(Step::Pot(DRAWS), &v)];
        let mut missed = vec![];
        for k in (1..=DRAWS).rev() {
            v.insert("backSpk".into(), Value::Bytes(spk_of(pots.last().unwrap())));
            missed.push(fill(Step::Missed(k), &v));
            v.insert(format!("missedSpk{k}"), Value::Bytes(spk_of(missed.last().unwrap())));
            pots.push(fill(Step::Pot(k - 1), &v));
        }
        pots.reverse();
        missed.reverse();
        Scripts { pots, missed }
    }

    pub fn fill(&self, t: &Templates) -> Scripts {
        self.scripts(|step, v| match step {
            Step::Pot(a) => t.pots[a].fill(v),
            Step::Missed(k) => t.missed[k - 1].fill(v),
        })
    }
}

#[derive(Clone, Copy)]
pub enum Step {
    Pot(usize),
    Missed(usize),
}

/// `data` pushed the way the compiler pushes constants and the signature script pushes arguments.
pub fn push(data: &[u8]) -> Vec<u8> {
    ScriptBuilder::new().add_data(data).expect("push").drain()
}

pub fn push_int(v: i64) -> Vec<u8> {
    ScriptBuilder::new().add_i64(v).expect("push int").drain()
}

/// Reference outcome, written independently of the contract: the round in which the gun fires.
pub fn death_round(server: &Secret, seats: &[Secret]) -> usize {
    for k in 1..=DRAWS {
        let mut pre = [server.shard(k), seats[shooter(seats.len(), k)].shard(k)].concat();
        seats.iter().for_each(|s| pre.extend_from_slice(s.shard(0)));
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

/// Signature-script arguments, in declaration order, followed by the entry's dispatch tag.
pub fn sig_script(template: &Template, entry: &str, args: &[Vec<u8>]) -> Vec<u8> {
    let mut s: Vec<u8> = args.iter().flat_map(|a| push(a)).collect();
    s.extend(push(&template.tag(entry)));
    s
}

/// Every opening number, the house's first `house` draws and the shooters' first `shots` draws.
pub fn open_numbers(server: &Secret, seats: &[Secret], house: usize, shots: usize) -> Vec<Vec<u8>> {
    let mut args: Vec<Vec<u8>> = seats.iter().map(|s| s.shard(0).to_vec()).collect();
    args.extend((1..=house).map(|k| server.shard(k).to_vec()));
    args.extend((1..=shots).map(|k| seats[shooter(seats.len(), k)].shard(k).to_vec()));
    args
}
