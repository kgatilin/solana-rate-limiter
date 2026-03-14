#!/usr/bin/env npx ts-node
/**
 * CLI Client for the On-Chain Rate Limiter
 *
 * Usage:
 *   npx ts-node cli/rate-limiter.ts create-policy --name "api-v1" --tokens 100 --rate 10 --interval 60 --burst 200
 *   npx ts-node cli/rate-limiter.ts init-bucket --policy <PUBKEY>
 *   npx ts-node cli/rate-limiter.ts consume --policy <PUBKEY> --cost 1
 *   npx ts-node cli/rate-limiter.ts status --policy <PUBKEY>
 *   npx ts-node cli/rate-limiter.ts reset-bucket --policy <PUBKEY> --user <PUBKEY>
 *   npx ts-node cli/rate-limiter.ts close-bucket --policy <PUBKEY>
 */

import * as anchor from "@coral-xyz/anchor";
import { Program, AnchorProvider, Wallet } from "@coral-xyz/anchor";
import {
  PublicKey,
  Keypair,
  Connection,
  clusterApiUrl,
} from "@solana/web3.js";
import { readFileSync } from "fs";
import { SolanaRateLimiter } from "../target/types/solana_rate_limiter";
import IDL from "../target/idl/solana_rate_limiter.json";

// ============================================================
// Config
// ============================================================

const PROGRAM_ID = new PublicKey(
  "CyQP7jYmQvVBr3qRMWfyP9wVa1y6eWVGXHrzPf1E8yTZ"
);

function loadKeypair(path: string): Keypair {
  const raw = JSON.parse(readFileSync(path, "utf-8"));
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

function getProvider(): AnchorProvider {
  const rpcUrl =
    process.env.SOLANA_RPC_URL || clusterApiUrl("devnet");
  const keypairPath =
    process.env.KEYPAIR_PATH || `${process.env.HOME}/.config/solana/id.json`;

  const connection = new Connection(rpcUrl, "confirmed");
  const keypair = loadKeypair(keypairPath);
  const wallet = new Wallet(keypair);

  return new AnchorProvider(connection, wallet, {
    commitment: "confirmed",
  });
}

function getProgram(): Program<SolanaRateLimiter> {
  const provider = getProvider();
  anchor.setProvider(provider);
  return new Program(IDL as any, provider) as any;
}

function getPolicyPda(
  authority: PublicKey,
  name: string
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("policy"), authority.toBuffer(), Buffer.from(name)],
    PROGRAM_ID
  );
}

function getBucketPda(
  policy: PublicKey,
  owner: PublicKey
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("bucket"), policy.toBuffer(), owner.toBuffer()],
    PROGRAM_ID
  );
}

// ============================================================
// Commands
// ============================================================

async function createPolicy(args: string[]) {
  const program = getProgram();
  const authority = program.provider.publicKey!;

  const name = getArg(args, "--name") || "default";
  const tokens = parseInt(getArg(args, "--tokens") || "100");
  const rate = parseInt(getArg(args, "--rate") || "10");
  const interval = parseInt(getArg(args, "--interval") || "60");
  const burst = parseInt(getArg(args, "--burst") || String(tokens * 2));

  const [policyPda] = getPolicyPda(authority, name);

  console.log(`Creating policy "${name}"...`);
  console.log(`  Max tokens: ${tokens}`);
  console.log(`  Refill rate: ${rate} tokens/${interval}s`);
  console.log(`  Max burst: ${burst}`);
  console.log(`  Policy PDA: ${policyPda.toString()}`);

  const tx = await program.methods
    .createPolicy(
      name,
      new anchor.BN(tokens),
      new anchor.BN(rate),
      new anchor.BN(interval),
      new anchor.BN(burst)
    )
    .accounts({
      policy: policyPda,
      authority,
      systemProgram: anchor.web3.SystemProgram.programId,
    })
    .rpc();

  console.log(`\n✅ Policy created! TX: ${tx}`);
  console.log(`   Policy address: ${policyPda.toString()}`);
}

async function initBucket(args: string[]) {
  const program = getProgram();
  const owner = program.provider.publicKey!;
  const policyAddr = new PublicKey(getArg(args, "--policy")!);
  const [bucketPda] = getBucketPda(policyAddr, owner);

  console.log(`Initializing bucket...`);
  console.log(`  Policy: ${policyAddr.toString()}`);
  console.log(`  Owner: ${owner.toString()}`);
  console.log(`  Bucket PDA: ${bucketPda.toString()}`);

  const tx = await program.methods
    .initBucket()
    .accounts({
      policy: policyAddr,
      bucket: bucketPda,
      owner,
      systemProgram: anchor.web3.SystemProgram.programId,
    })
    .rpc();

  console.log(`\n✅ Bucket initialized! TX: ${tx}`);
}

async function consume(args: string[]) {
  const program = getProgram();
  const owner = program.provider.publicKey!;
  const policyAddr = new PublicKey(getArg(args, "--policy")!);
  const cost = parseInt(getArg(args, "--cost") || "1");
  const [bucketPda] = getBucketPda(policyAddr, owner);

  try {
    const tx = await program.methods
      .consume(new anchor.BN(cost))
      .accounts({
        policy: policyAddr,
        bucket: bucketPda,
        owner,
      })
      .rpc();

    // Fetch updated bucket
    const bucket = await program.account.tokenBucket.fetch(bucketPda);
    console.log(`✅ Consumed ${cost} token(s). Remaining: ${bucket.tokens.toNumber()}`);
    console.log(`   TX: ${tx}`);
  } catch (err: any) {
    if (err.error?.errorCode?.code === "RateLimited") {
      const bucket = await program.account.tokenBucket.fetch(bucketPda);
      console.log(`❌ RATE LIMITED! Only ${bucket.tokens.toNumber()} tokens available, need ${cost}.`);
      console.log(`   Total rejections: ${bucket.totalRejected.toNumber()}`);
      process.exit(1);
    }
    throw err;
  }
}

async function status(args: string[]) {
  const program = getProgram();
  const policyAddr = new PublicKey(getArg(args, "--policy")!);
  const userAddr = getArg(args, "--user")
    ? new PublicKey(getArg(args, "--user")!)
    : program.provider.publicKey!;

  // Fetch policy
  const policy = await program.account.rateLimitPolicy.fetch(policyAddr);
  console.log(`\n=== Rate Limit Policy: "${policy.name}" ===`);
  console.log(`  Authority: ${policy.authority.toString()}`);
  console.log(`  Active: ${policy.active}`);
  console.log(`  Max tokens: ${policy.maxTokens.toNumber()}`);
  console.log(`  Refill rate: ${policy.refillRate.toNumber()} per ${policy.refillInterval.toNumber()}s`);
  console.log(`  Max burst: ${policy.maxBurst.toNumber()}`);
  console.log(`  Active buckets: ${policy.totalBuckets.toNumber()}`);

  // Try to fetch bucket
  const [bucketPda] = getBucketPda(policyAddr, userAddr);
  try {
    const bucket = await program.account.tokenBucket.fetch(bucketPda);
    const now = Math.floor(Date.now() / 1000);
    const elapsed = now - bucket.lastRefill.toNumber();
    const refillPeriods = Math.floor(elapsed / policy.refillInterval.toNumber());
    const projected = Math.min(
      bucket.tokens.toNumber() + refillPeriods * policy.refillRate.toNumber(),
      policy.maxBurst.toNumber()
    );

    console.log(`\n--- Bucket for ${userAddr.toString()} ---`);
    console.log(`  Tokens (stored): ${bucket.tokens.toNumber()}`);
    console.log(`  Tokens (projected): ${projected}`);
    console.log(`  Last refill: ${elapsed}s ago`);
    console.log(`  Total consumed: ${bucket.totalConsumed.toNumber()}`);
    console.log(`  Total rejected: ${bucket.totalRejected.toNumber()}`);
  } catch {
    console.log(`\n  No bucket found for ${userAddr.toString()}`);
  }
}

async function resetBucket(args: string[]) {
  const program = getProgram();
  const policyAddr = new PublicKey(getArg(args, "--policy")!);
  const userAddr = new PublicKey(
    getArg(args, "--user") || program.provider.publicKey!.toString()
  );
  const [bucketPda] = getBucketPda(policyAddr, userAddr);

  const tx = await program.methods
    .resetBucket()
    .accounts({
      policy: policyAddr,
      bucket: bucketPda,
      authority: program.provider.publicKey!,
    })
    .rpc();

  console.log(`✅ Bucket reset for ${userAddr.toString()}. TX: ${tx}`);
}

async function closeBucket(args: string[]) {
  const program = getProgram();
  const owner = program.provider.publicKey!;
  const policyAddr = new PublicKey(getArg(args, "--policy")!);
  const [bucketPda] = getBucketPda(policyAddr, owner);

  const tx = await program.methods
    .closeBucket()
    .accounts({
      policy: policyAddr,
      bucket: bucketPda,
      owner,
    })
    .rpc();

  console.log(`✅ Bucket closed, rent reclaimed. TX: ${tx}`);
}

// ============================================================
// Helpers
// ============================================================

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

function printUsage() {
  console.log(`
On-Chain Rate Limiter CLI

Commands:
  create-policy  Create a new rate limit policy
    --name       Policy name (default: "default")
    --tokens     Starting tokens per bucket (default: 100)
    --rate       Tokens refilled per interval (default: 10)
    --interval   Refill interval in seconds (default: 60)
    --burst      Max burst tokens (default: 2x tokens)

  init-bucket    Initialize your token bucket under a policy
    --policy     Policy address (required)

  consume        Consume tokens (rate limit check)
    --policy     Policy address (required)
    --cost       Number of tokens to consume (default: 1)

  status         Check policy and bucket status
    --policy     Policy address (required)
    --user       User address (default: your wallet)

  reset-bucket   Admin: reset a user's bucket to full
    --policy     Policy address (required)
    --user       User address (default: your wallet)

  close-bucket   Close your bucket and reclaim rent
    --policy     Policy address (required)

Environment:
  SOLANA_RPC_URL   RPC endpoint (default: devnet)
  KEYPAIR_PATH     Path to keypair (default: ~/.config/solana/id.json)
`);
}

// ============================================================
// Main
// ============================================================

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  switch (command) {
    case "create-policy":
      await createPolicy(args);
      break;
    case "init-bucket":
      await initBucket(args);
      break;
    case "consume":
      await consume(args);
      break;
    case "status":
      await status(args);
      break;
    case "reset-bucket":
      await resetBucket(args);
      break;
    case "close-bucket":
      await closeBucket(args);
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
