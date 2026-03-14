/**
 * CLI Client for Solana Rate Limiter
 *
 * A minimal CLI that demonstrates all rate limiter operations.
 * Usage: npx ts-node app/cli.ts <command> [options]
 */

import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { PublicKey, SystemProgram, Keypair, Connection } from "@solana/web3.js";
import { SolanaRateLimiter } from "../target/types/solana_rate_limiter";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// ============================================================
// Setup
// ============================================================

function loadKeypair(keypairPath?: string): Keypair {
  const resolved = keypairPath || path.join(os.homedir(), ".config", "solana", "id.json");
  const raw = JSON.parse(fs.readFileSync(resolved, "utf-8"));
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

function getProvider(): anchor.AnchorProvider {
  const rpcUrl = process.env.ANCHOR_PROVIDER_URL || process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
  const connection = new Connection(rpcUrl, "confirmed");
  const keypair = loadKeypair(process.env.ANCHOR_WALLET);
  const wallet = new anchor.Wallet(keypair);
  return new anchor.AnchorProvider(connection, wallet, {
    commitment: "confirmed",
  });
}

function getProgram(provider: anchor.AnchorProvider): Program<SolanaRateLimiter> {
  // Load IDL from the build output
  const idlPath = path.join(__dirname, "..", "target", "idl", "solana_rate_limiter.json");
  const idl = JSON.parse(fs.readFileSync(idlPath, "utf-8"));
  return new Program(idl, provider) as Program<SolanaRateLimiter>;
}

function findPolicyPda(program: Program<SolanaRateLimiter>, authority: PublicKey, name: string): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("policy"), authority.toBuffer(), Buffer.from(name)],
    program.programId
  );
}

function findBucketPda(program: Program<SolanaRateLimiter>, policy: PublicKey, owner: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("bucket"), policy.toBuffer(), owner.toBuffer()],
    program.programId
  );
}

// ============================================================
// Commands
// ============================================================

async function createPolicy(args: string[]) {
  const provider = getProvider();
  const program = getProgram(provider);
  const authority = provider.wallet.publicKey;

  const opts = parseArgs(args, ["name", "max-tokens", "refill-rate", "refill-interval", "max-burst"]);
  const name = opts["name"] || "default";
  const maxTokens = parseInt(opts["max-tokens"] || "10");
  const refillRate = parseInt(opts["refill-rate"] || "10");
  const refillInterval = parseInt(opts["refill-interval"] || "60");
  const maxBurst = parseInt(opts["max-burst"] || String(maxTokens * 2));

  const [policyPda] = findPolicyPda(program, authority, name);

  console.log(`Creating policy "${name}"...`);
  console.log(`  Max tokens: ${maxTokens}`);
  console.log(`  Refill rate: ${refillRate} tokens every ${refillInterval}s`);
  console.log(`  Max burst: ${maxBurst}`);
  console.log(`  Policy PDA: ${policyPda.toBase58()}`);

  const tx = await program.methods
    .createPolicy(name, new anchor.BN(maxTokens), new anchor.BN(refillRate), new anchor.BN(refillInterval), new anchor.BN(maxBurst))
    .accounts({
      policy: policyPda,
      authority,
      systemProgram: SystemProgram.programId,
    })
    .rpc();

  console.log(`\n✅ Policy created! Tx: ${tx}`);
}

async function initBucket(args: string[]) {
  const provider = getProvider();
  const program = getProgram(provider);
  const authority = provider.wallet.publicKey;

  const opts = parseArgs(args, ["policy", "authority"]);
  const policyName = opts["policy"] || "default";
  const policyAuthority = opts["authority"] ? new PublicKey(opts["authority"]) : authority;

  const [policyPda] = findPolicyPda(program, policyAuthority, policyName);
  const [bucketPda] = findBucketPda(program, policyPda, authority);

  console.log(`Initializing bucket for policy "${policyName}"...`);
  console.log(`  Owner: ${authority.toBase58()}`);
  console.log(`  Bucket PDA: ${bucketPda.toBase58()}`);

  const tx = await program.methods
    .initBucket()
    .accounts({
      policy: policyPda,
      bucket: bucketPda,
      owner: authority,
      systemProgram: SystemProgram.programId,
    })
    .rpc();

  console.log(`\n✅ Bucket initialized! Tx: ${tx}`);
}

async function consume(args: string[]) {
  const provider = getProvider();
  const program = getProgram(provider);
  const authority = provider.wallet.publicKey;

  const opts = parseArgs(args, ["policy", "cost", "authority"]);
  const policyName = opts["policy"] || "default";
  const cost = parseInt(opts["cost"] || "1");
  const policyAuthority = opts["authority"] ? new PublicKey(opts["authority"]) : authority;

  const [policyPda] = findPolicyPda(program, policyAuthority, policyName);
  const [bucketPda] = findBucketPda(program, policyPda, authority);

  console.log(`Consuming ${cost} token(s) from policy "${policyName}"...`);

  try {
    const tx = await program.methods
      .consume(new anchor.BN(cost))
      .accounts({
        policy: policyPda,
        bucket: bucketPda,
        owner: authority,
      })
      .rpc();

    const bucket = await program.account.tokenBucket.fetch(bucketPda);
    console.log(`\n✅ Consumed! Remaining: ${bucket.tokens.toNumber()} tokens. Tx: ${tx}`);
  } catch (err: any) {
    if (err?.error?.errorCode?.code === "RateLimited") {
      console.log(`\n❌ RATE LIMITED! Not enough tokens. Try again later.`);
      const bucket = await program.account.tokenBucket.fetch(bucketPda);
      console.log(`   Remaining: ${bucket.tokens.toNumber()} tokens`);
    } else {
      throw err;
    }
  }
}

async function check(args: string[]) {
  const provider = getProvider();
  const program = getProgram(provider);
  const authority = provider.wallet.publicKey;

  const opts = parseArgs(args, ["policy", "authority", "owner"]);
  const policyName = opts["policy"] || "default";
  const policyAuthority = opts["authority"] ? new PublicKey(opts["authority"]) : authority;
  const owner = opts["owner"] ? new PublicKey(opts["owner"]) : authority;

  const [policyPda] = findPolicyPda(program, policyAuthority, policyName);
  const [bucketPda] = findBucketPda(program, policyPda, owner);

  const policy = await program.account.rateLimitPolicy.fetch(policyPda);
  const bucket = await program.account.tokenBucket.fetch(bucketPda);

  const now = Math.floor(Date.now() / 1000);
  const elapsed = now - bucket.lastRefill.toNumber();
  const refillPeriods = Math.floor(elapsed / policy.refillInterval.toNumber());
  const projected = Math.min(
    bucket.tokens.toNumber() + refillPeriods * policy.refillRate.toNumber(),
    policy.maxBurst.toNumber()
  );

  console.log(`\n=== Rate Limit Status ===`);
  console.log(`Policy: "${policy.name}" (${policy.active ? "active" : "INACTIVE"})`);
  console.log(`Owner: ${bucket.owner.toBase58()}`);
  console.log(`Tokens: ${projected}/${policy.maxBurst.toNumber()}`);
  console.log(`Refill: +${policy.refillRate.toNumber()} every ${policy.refillInterval.toNumber()}s`);
  console.log(`Lifetime consumed: ${bucket.totalConsumed.toNumber()}`);
  console.log(`Lifetime rejected: ${bucket.totalRejected.toNumber()}`);
}

async function listPolicies(args: string[]) {
  const provider = getProvider();
  const program = getProgram(provider);

  console.log("Fetching all rate limit policies...\n");
  const policies = await program.account.rateLimitPolicy.all();

  if (policies.length === 0) {
    console.log("No policies found.");
    return;
  }

  for (const p of policies) {
    const d = p.account;
    console.log(`📋 "${d.name}" (${d.active ? "active" : "inactive"})`);
    console.log(`   PDA: ${p.publicKey.toBase58()}`);
    console.log(`   Authority: ${d.authority.toBase58()}`);
    console.log(`   Tokens: ${d.maxTokens.toNumber()} | Refill: ${d.refillRate.toNumber()}/${d.refillInterval.toNumber()}s | Burst: ${d.maxBurst.toNumber()}`);
    console.log(`   Buckets: ${d.totalBuckets.toNumber()} | Created: ${new Date(d.createdAt.toNumber() * 1000).toISOString()}`);
    console.log();
  }
}

// ============================================================
// Helpers
// ============================================================

function parseArgs(args: string[], keys: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) {
      const key = args[i].slice(2);
      if (keys.includes(key) && i + 1 < args.length) {
        result[key] = args[++i];
      }
    }
  }
  return result;
}

function printUsage() {
  console.log(`
Solana Rate Limiter CLI

Usage: npx ts-node app/cli.ts <command> [options]

Commands:
  create-policy   Create a new rate limit policy
  init-bucket     Initialize a token bucket for yourself
  consume         Consume tokens (rate limit check)
  check           Check remaining tokens
  list            List all policies

Options:
  --name <name>           Policy name (default: "default")
  --max-tokens <n>        Starting tokens (default: 10)
  --refill-rate <n>       Tokens per refill (default: 10)
  --refill-interval <n>   Seconds between refills (default: 60)
  --max-burst <n>         Max token accumulation (default: 2x max-tokens)
  --policy <name>         Policy name for bucket operations
  --cost <n>              Tokens to consume (default: 1)
  --authority <pubkey>    Policy authority (default: your wallet)

Environment:
  ANCHOR_PROVIDER_URL     RPC URL (default: devnet)
  ANCHOR_WALLET           Wallet keypair path
`);
}

// ============================================================
// Main
// ============================================================

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];
  const rest = args.slice(1);

  switch (command) {
    case "create-policy":
      await createPolicy(rest);
      break;
    case "init-bucket":
      await initBucket(rest);
      break;
    case "consume":
      await consume(rest);
      break;
    case "check":
      await check(rest);
      break;
    case "list":
      await listPolicies(rest);
      break;
    default:
      printUsage();
      break;
  }
}

main().catch((err) => {
  console.error("Error:", err.message || err);
  process.exit(1);
});
