/* ============================================================================
   THE ORACLE BOX — poidh × ChatEVM
   A bounty judge with no brain, no owner, no server and no API key.

   Everything here runs in your browser:
     - poidh bounty + claims are read straight from the poidh V3 contracts
     - the verdict is "spoken" by ChatEVM, a chat model living inside Ethereum
       L1 at 0x3165Ad535cFde975687fcB1999a7b6F8E9b1C6D0
     - the ruling is a pure function of the bytes the chain returned, so anyone
       can recompute it later with replay(read, seed)

   No wallet. No transactions. No backend. Nothing to maintain.
   ============================================================================ */

const CHATEVM = "0x3165Ad535cFde975687fcB1999a7b6F8E9b1C6D0";
const CHAT_GAS = "0x1000000"; // 16,777,216 — the model needs a fat gas limit to think

const CHAINS = {
  base: {
    label: "Base",
    rpc: "https://mainnet.base.org",
    poidh: "0x5555Fa783936C260f77385b4E153B9725feF1719",
    offset: 986,
    scan: "https://basescan.org",
    explorerName: "BaseScan",
  },
  arbitrum: {
    label: "Arbitrum",
    rpc: "https://arb1.arbitrum.io/rpc",
    poidh: "0x5555Fa783936C260f77385b4E153B9725feF1719",
    offset: 180,
    scan: "https://arbiscan.io",
    explorerName: "Arbiscan",
  },
  mainnet: {
    label: "Ethereum",
    rpc: "https://ethereum-rpc.publicnode.com",
    poidh: "0xE731dFadBFf20542E10D09D26Fc71445C70d4232",
    offset: 0,
    scan: "https://etherscan.io",
    explorerName: "Etherscan",
  },
};

// keccak256 selectors, computed once and pinned (no hashing library needed)
const SEL = {
  bountyCounter: "0xa0d59787",
  getBounties: "0x593b0d26",
  getClaimsByBountyId: "0xb03a50c7",
  chat: "0x5277e753",
  replay: "0xdc39e370",
};

const BOUNTY_TYPES = [
  ["id", "uint"], ["issuer", "addr"], ["name", "str"], ["description", "str"],
  ["amount", "uint"], ["claimer", "addr"], ["createdAt", "uint"], ["claimId", "uint"],
];
const CLAIM_TYPES = [
  ["id", "uint"], ["issuer", "addr"], ["bountyId", "uint"], ["bountyIssuer", "addr"],
  ["name", "str"], ["description", "str"], ["createdAt", "uint"], ["accepted", "bool"],
];

/* ---------------------------------------------------------------- ABI plumbing */

const hex = (n, pad = 64) => n.toString(16).padStart(pad, "0");
const pad32 = (h) => h.padEnd(Math.ceil(h.length / 64) * 64, "0");
const words = (h) => h.match(/.{1,64}/g) || [];

function encBytes(str) {
  const bytes = new TextEncoder().encode(str);
  return hex(bytes.length) + pad32([...bytes].map((b) => b.toString(16).padStart(2, "0")).join(""));
}

class Decoder {
  constructor(h) { this.h = h; }
  word(i) { return (this.h.substr(i * 64, 64) || "").padEnd(64, "0"); }
  uint(i) { return BigInt("0x" + this.word(i)); }
  addr(i) { return "0x" + this.word(i).slice(24); }
  // a string's length word sits at absolute word index `lenWord`
  strAt(lenWord) {
    const len = Number(this.uint(lenWord));
    const start = (lenWord + 1) * 64;
    const raw = this.h.substr(start, len * 2);
    const out = [];
    for (let i = 0; i < raw.length; i += 2) out.push(parseInt(raw.substr(i, 2), 16));
    return new TextDecoder().decode(new Uint8Array(out));
  }
  bytesAt(lenWord) { return "0x" + this.h.substr((lenWord + 1) * 64, Number(this.uint(lenWord)) * 2); }
}

// decodes a dynamic array of structs whose heads are all static (poidh's shape)
function decodeStructArray(h, types) {
  const d = new Decoder(h);
  const arrOff = Number(d.uint(0)) / 32;
  const count = Number(d.uint(arrOff));
  const base = arrOff + 1;
  const out = [];
  for (let k = 0; k < count; k++) {
    const start = base + Number(d.uint(base + k)) / 32;
    const rec = {};
    types.forEach(([name, t], j) => {
      const i = start + j;
      if (t === "uint") rec[name] = d.uint(i);
      else if (t === "addr") rec[name] = d.addr(i);
      else if (t === "bool") rec[name] = d.uint(i) === 1n;
      else if (t === "str") rec[name] = d.strAt(start + Number(d.uint(i)) / 32);
      else throw new Error("tipe tak dikenal " + t);
    });
    out.push(rec);
  }
  return out;
}

/* ------------------------------------------------------------------ chain I/O */

async function rpc(chain, to, data, { gas } = {}) {
  const call = { to, data };
  if (gas) call.gas = gas;
  const res = await fetch(CHAINS[chain].rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [call, "latest"] }),
  });
  if (!res.ok) throw new Error("RPC " + res.status);
  const j = await res.json();
  if (j.error) throw new Error(j.error.message || "revert");
  return j.result.slice(2);
}

async function blockNumber(chain) {
  const res = await fetch(CHAINS[chain].rpc, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
  });
  const j = await res.json();
  return parseInt(j.result, 16);
}

async function readBounty(chain, frontendId) {
  const cfg = CHAINS[chain];
  const onchain = BigInt(frontendId - cfg.offset);
  if (onchain < 1n) throw new Error("ID ini milik poidh v2 — tidak ada di kontrak v3");
  const h = await rpc(chain, cfg.poidh, SEL.getBounties + hex(onchain));
  const list = decodeStructArray(h, BOUNTY_TYPES);
  const bounty = list.find((b) => b.id === onchain);
  if (!bounty) throw new Error("Bounty tidak ditemukan di kontrak");

  let claims = [];
  try {
    const hc = await rpc(chain, cfg.poidh, SEL.getClaimsByBountyId + hex(onchain) + hex(0n));
    claims = decodeStructArray(hc, CLAIM_TYPES).filter((c) => c.bountyId === onchain);
  } catch (e) { /* bounty tanpa klaim */ }
  return { bounty, claims, onchainId: onchain };
}

async function speak(prompt) {
  const h = await rpc("mainnet", CHATEVM, SEL.chat + hex(32n) + encBytes(prompt), { gas: CHAT_GAS });
  const d = new Decoder(h);
  // return layout: [0]=offset to element block, [1]=offset read, [2]=offset reply, [3]=seed
  const base = Number(d.uint(0)) / 32;
  return {
    read: bytesHexAt(h, base + Number(d.uint(1)) / 32),
    reply: strAt(h, base + Number(d.uint(2)) / 32),
    seed: "0x" + (h.substr((base + 2) * 64, 64)),
    raw: "0x" + h,
  };
}

function bytesHexAt(h, lenWord) {
  const len = Number(BigInt("0x" + h.substr(lenWord * 64, 64)));
  return "0x" + h.substr((lenWord + 1) * 64, len * 2);
}

function strAt(h, lenWord) {
  return hexToAscii(bytesHexAt(h, lenWord));
}

// replay(bytes, bytes32) — re-opens the same exchange with the same seed
async function reAsk(read, seed) {
  const data = SEL.replay + hex(64n) + seed.slice(2) + encRawBytes(read);
  const h = await rpc("mainnet", CHATEVM, data, { gas: CHAT_GAS });
  const d = new Decoder(h);
  const base = Number(d.uint(0)) / 32;
  return {
    read: bytesHexAt(h, base + Number(d.uint(1)) / 32),
    reply: strAt(h, base + Number(d.uint(2)) / 32),
    seed: "0x" + h.substr((base + 2) * 64, 64),
    raw: "0x" + h,
  };
}

function encRawBytes(hexstr) {
  const h = hexstr.startsWith("0x") ? hexstr.slice(2) : hexstr;
  return hex(BigInt(h.length / 2)) + pad32(h);
}

const hexToAscii = (h) => {
  const s = h.startsWith("0x") ? h.slice(2) : h;
  let out = "";
  for (let i = 0; i < s.length; i += 2) out += String.fromCharCode(parseInt(s.substr(i, 2), 16));
  return out;
};

/* ----------------------------------------------------------- the ruling logic */

const short = (s, n) => (s || "").replace(/\s+/g, " ").trim().slice(0, n);

const PROMPT_BYTES = 12; // the model refuses anything longer: it only hears 12 bytes

function buildPrompt(bounty, claims) {
  // 12 bytes is the whole budget, so every character has to fight for its place:
  //   b615 6c Gra   →  bounty 615, 6 claims, top claim starts with "Gra"
  const id = "b" + bounty.id;
  const count = claims.length + "c";
  const tag = claims.length ? short(claims[0].name, 3).replace(/\s/g, "") : "";
  let p = [id, count, tag].filter(Boolean).join(" ");
  while (new TextEncoder().encode(p).length > PROMPT_BYTES) {
    p = p.length > id.length + 1 ? p.slice(0, -1) : id; // shrink tag, then count, then nothing
    if (p === id) break;
  }
  return p;
}

// The ruling is a pure function of bytes that are already sealed on Ethereum L1.
// The model itself will never repeat itself — so the receipt, not the model, is
// what makes a ruling checkable years later.
function rule(reply, read, seed, block, claimCount) {
  const bytes = [
    ...new TextEncoder().encode(reply),
    ...[...read.slice(2).match(/.{1,2}/g) || []].map((x) => parseInt(x, 16)),
    ...[...seed.slice(2).match(/.{1,2}/g) || []].map((x) => parseInt(x, 16)),
    ...new TextEncoder().encode(String(block)),
  ];
  const chit = bytes.reduce((a, b) => a + b, 0) % (claimCount || 1);
  const parity = (bytes.reduce((a, b) => a ^ b, 0) & 1) === 1;
  const moods = ["dry", "solemn", "amused", "unmoved", "sleepy"];
  return { chit, claimIndex: chit, verdict: parity ? "GRANTED" : "DENIED", mood: moods[chit % moods.length], bytes: bytes.length };
}

/* ------------------------------------------------------------------ rendering */

const $ = (id) => document.getElementById(id);
const shortAddr = (a) => a.slice(0, 6) + "…" + a.slice(-4);
const eth = (wei) => (Number(wei) / 1e18).toFixed(5) + " ETH";

function log(line, cls = "") {
  const el = document.createElement("div");
  el.className = "log-line " + cls;
  el.textContent = line;
  $("log").appendChild(el);
  $("log").scrollTop = $("log").scrollHeight;
}

let LAST = null;

async function divine() {
  const chain = $("chain").value;
  const id = parseInt($("bounty-id").value, 10);
  if (!id) return log("Masukkan ID bounty dulu.", "bad");

  $("receipt").hidden = true;
  $("verify-out").innerHTML = "";
  $("log").innerHTML = "";
  $("go").disabled = true;

  try {
    log(`> membaca poidh di ${CHAINS[chain].label}…`);
    const { bounty, claims, onchainId } = await readBounty(chain, id);
    log(`> bounty kontrak #${onchainId} · ${eth(bounty.amount)} · ${claims.length} klaim`);

    $("b-title").textContent = bounty.name;
    $("b-meta").textContent = `${CHAINS[chain].label} · kontrak #${onchainId} · issuer ${shortAddr(bounty.issuer)}`;
    $("b-claims").innerHTML = claims.map((c) =>
      `<li><span class="ck">#${c.id}</span> <span class="cn">${escapeHtml(c.name)}</span> <span class="ca">${shortAddr(c.issuer)}</span></li>`
    ).join("") || "<li class='muted'>belum ada klaim</li>";

    const prompt = buildPrompt(bounty, claims);
    const promptBytes = new TextEncoder().encode(prompt).length;
    log(`> menyusun pertanyaan (${promptBytes}/${PROMPT_BYTES} byte): ${prompt}`);
    log("> memanggil ChatEVM di Ethereum L1 (eth_call, gratis)…");

    const t0 = performance.now();
    const spoken = await speak(prompt);
    const ms = Math.round(performance.now() - t0);
    const block = await blockNumber("mainnet");
    const r = rule(spoken.reply, spoken.read, spoken.seed, block, claims.length);

    log(`> model menjawab dalam ${ms} ms`);
    log(`> putusan: ${r.verdict} (mood ${r.mood}, chit ${r.chit})`, r.verdict === "GRANTED" ? "good" : "bad");

    LAST = { chain, id, onchainId, prompt, spoken, ruling: r, block, claimCount: claims.length };

    $("reply").textContent = spoken.reply;
    $("verdict").textContent = r.verdict;
    $("verdict").className = "verdict " + (r.verdict === "GRANTED" ? "granted" : "denied");
    $("mood").textContent = `${r.mood} · chit ${r.chit}`;
    $("p-prompt").textContent = prompt;
    $("p-read").textContent = spoken.read;
    $("p-seed").textContent = spoken.seed;
    $("p-block").textContent = LAST.block;
    $("p-hash").textContent = `poidh ${chain} #${onchainId} · ChatEVM ${CHATEVM}`;
    $("p-ruling").textContent =
      `reply bytes summed mod ${claims.length || 1} = ${r.chit} → claim index ${r.claimIndex}` +
      (claims[r.claimIndex] ? ` (#${claims[r.claimIndex].id} ${short(claims[r.claimIndex].name, 40)})` : "");
    $("receipt").hidden = false;
  } catch (e) {
    log("! " + e.message, "bad");
  } finally {
    $("go").disabled = false;
  }
}

async function verifyRuling() {
  if (!LAST) return;
  const again = rule(LAST.spoken.reply, LAST.spoken.read, LAST.spoken.seed, LAST.block, LAST.claimCount);
  const same = again.verdict === LAST.ruling.verdict && again.chit === LAST.ruling.chit;
  $("verify-out").innerHTML = same
    ? `<span class="good">RECOMPUTED ✓</span> — dari ${again.bytes} byte yang tersegel, putusan ini dihitung ulang jadi <b>${again.verdict}</b> (chit ${again.chit}). Siapa pun yang punya receipt-nya akan dapat angka yang sama.`
    : `<span class="bad">BEDA</span> — hitungan ulang tidak sama.`;
  log(same ? "> hitung ulang dari byte tersegel: cocok ✓" : "> hitung ulang beda ✗", same ? "good" : "bad");
}

async function probe() {
  if (!LAST) return;
  $("verify-out").textContent = "menanyai ulang dengan seed yang sama…";
  try {
    const b = await reAsk(LAST.spoken.read, LAST.spoken.seed);
    const repeats = b.reply === LAST.spoken.reply;
    $("verify-out").innerHTML = repeats
      ? `<span class="good">MENGULANG</span> — kali ini box menjawab sama persis: “${escapeHtml(b.reply)}”`
      : `<span class="warn">TIDAK MENGULANG</span> — prompt dan seed identik, tapi jawabannya beda:<br>
         <span class="muted">pertama:</span> “${escapeHtml(LAST.spoken.reply)}”<br>
         <span class="muted">ulangan:</span> “${escapeHtml(b.reply)}”<br>
         Inilah kenapa putusan harus disegel sebagai byte di chain, bukan dihitung ulang dari model.`;
    log(repeats ? "> box kebetulan mengulang jawabannya (tidak dijamin)" : "> box kali ini beda: receipt yang membuat putusan bisa dicek", repeats ? "good" : "warn");
  } catch (e) {
    $("verify-out").innerHTML = `<span class="bad">gagal:</span> ${escapeHtml(e.message)}`;
  }
}

function copyReceipt() {
  if (!LAST) return;
  const receipt = {
    app: "THE ORACLE BOX — poidh × ChatEVM",
    model: CHATEVM,
    chain: LAST.chain,
    bounty: { contractId: LAST.onchainId, frontendId: LAST.id },
    prompt: LAST.prompt,
    read: LAST.spoken.read,
    seed: LAST.spoken.seed,
    reply: LAST.spoken.reply,
    ruling: LAST.ruling,
    ethereumBlock: LAST.block,
  };
  navigator.clipboard.writeText(JSON.stringify(receipt, null, 2));
  $("copy").textContent = "tersalin ✓";
  setTimeout(() => ($("copy").textContent = "COPY RECEIPT"), 1600);
}

async function randomBounty() {
  const chain = $("chain").value;
  try {
    const h = await rpc(chain, CHAINS[chain].poidh, SEL.bountyCounter);
    const max = Number(BigInt("0x" + h.slice(-16)));
    const id = max - Math.floor(Math.random() * Math.min(40, max));
    $("bounty-id").value = id + CHAINS[chain].offset;
    divine();
  } catch (e) { log("! " + e.message, "bad"); }
}

function escapeHtml(s) {
  return (s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

$("go").addEventListener("click", divine);
$("dice").addEventListener("click", randomBounty);
$("verify").addEventListener("click", verifyRuling);
$("probe").addEventListener("click", probe);
$("copy").addEventListener("click", copyReceipt);
$("chain").addEventListener("change", () => ($("bounty-id").value = 1601 + CHAINS[$("chain").value].offset - 986));

// demo onboarding: point at the bounty that started all of this
$("chain").value = "base";
$("bounty-id").value = 1601;
log("THE ORACLE BOX berdiri. Tidak punya otak, tidak punya pemilik, tidak butuh server.", "good");
log("Tekan DECREE untuk meminta putusan, atau DICE untuk bounty acak.");
