import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { SolanaRateLimiter } from "../target/types/solana_rate_limiter";
import { expect } from "chai";
import { PublicKey, Keypair, SystemProgram } from "@solana/web3.js";

describe("solana-rate-limiter", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = anchor.workspace
    .solanaRateLimiter as Program<SolanaRateLimiter>;
  const authority = provider.wallet;
  const policyName = "api-standard";

  let policyPda: PublicKey;
  let policyBump: number;
  let bucketPda: PublicKey;
  let bucketBump: number;
  const user = Keypair.generate();

  before(async () => {
    // Derive PDAs
    [policyPda, policyBump] = PublicKey.findProgramAddressSync(
      [
        Buffer.from("policy"),
        authority.publicKey.toBuffer(),
        Buffer.from(policyName),
      ],
      program.programId
    );

    [bucketPda, bucketBump] = PublicKey.findProgramAddressSync(
      [Buffer.from("bucket"), policyPda.toBuffer(), user.publicKey.toBuffer()],
      program.programId
    );

    // Airdrop SOL to the test user
    const sig = await provider.connection.requestAirdrop(
      user.publicKey,
      2 * anchor.web3.LAMPORTS_PER_SOL
    );
    await provider.connection.confirmTransaction(sig);
  });

  it("creates a rate limit policy", async () => {
    await program.methods
      .createPolicy(
        policyName,
        new anchor.BN(10), // max_tokens: 10 requests
        new anchor.BN(5), // refill_rate: 5 tokens per interval
        new anchor.BN(60), // refill_interval: 60 seconds
        new anchor.BN(20) // max_burst: 20 tokens max
      )
      .accounts({
        policy: policyPda,
        authority: authority.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    const policy = await program.account.rateLimitPolicy.fetch(policyPda);
    expect(policy.name).to.equal(policyName);
    expect(policy.maxTokens.toNumber()).to.equal(10);
    expect(policy.refillRate.toNumber()).to.equal(5);
    expect(policy.refillInterval.toNumber()).to.equal(60);
    expect(policy.maxBurst.toNumber()).to.equal(20);
    expect(policy.active).to.be.true;
    expect(policy.totalBuckets.toNumber()).to.equal(0);
    expect(policy.authority.toString()).to.equal(
      authority.publicKey.toString()
    );
  });

  it("updates a policy", async () => {
    await program.methods
      .updatePolicy(
        new anchor.BN(15), // new max_tokens
        null, // keep refill_rate
        null, // keep refill_interval
        new anchor.BN(30), // new max_burst
        null // keep active
      )
      .accounts({
        policy: policyPda,
        authority: authority.publicKey,
      })
      .rpc();

    const policy = await program.account.rateLimitPolicy.fetch(policyPda);
    expect(policy.maxTokens.toNumber()).to.equal(15);
    expect(policy.maxBurst.toNumber()).to.equal(30);
    // Unchanged
    expect(policy.refillRate.toNumber()).to.equal(5);
  });

  it("initializes a bucket for a user", async () => {
    await program.methods
      .initBucket()
      .accounts({
        policy: policyPda,
        bucket: bucketPda,
        owner: user.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .signers([user])
      .rpc();

    const bucket = await program.account.tokenBucket.fetch(bucketPda);
    expect(bucket.owner.toString()).to.equal(user.publicKey.toString());
    expect(bucket.tokens.toNumber()).to.equal(15); // matches updated max_tokens
    expect(bucket.totalConsumed.toNumber()).to.equal(0);
    expect(bucket.totalRejected.toNumber()).to.equal(0);

    // Policy should show 1 bucket
    const policy = await program.account.rateLimitPolicy.fetch(policyPda);
    expect(policy.totalBuckets.toNumber()).to.equal(1);
  });

  it("consumes tokens successfully", async () => {
    await program.methods
      .consume(new anchor.BN(3))
      .accounts({
        policy: policyPda,
        bucket: bucketPda,
        owner: user.publicKey,
      })
      .signers([user])
      .rpc();

    const bucket = await program.account.tokenBucket.fetch(bucketPda);
    expect(bucket.tokens.toNumber()).to.equal(12); // 15 - 3
    expect(bucket.totalConsumed.toNumber()).to.equal(3);
  });

  it("consumes more tokens", async () => {
    await program.methods
      .consume(new anchor.BN(10))
      .accounts({
        policy: policyPda,
        bucket: bucketPda,
        owner: user.publicKey,
      })
      .signers([user])
      .rpc();

    const bucket = await program.account.tokenBucket.fetch(bucketPda);
    expect(bucket.tokens.toNumber()).to.equal(2); // 12 - 10
    expect(bucket.totalConsumed.toNumber()).to.equal(13);
  });

  it("rejects when rate limited", async () => {
    try {
      await program.methods
        .consume(new anchor.BN(5)) // needs 5, only has 2
        .accounts({
          policy: policyPda,
          bucket: bucketPda,
          owner: user.publicKey,
        })
        .signers([user])
        .rpc();

      expect.fail("should have thrown");
    } catch (err: any) {
      expect(err.error.errorCode.code).to.equal("RateLimited");
      expect(err.error.errorMessage).to.include("Rate limited");
    }

    // Note: On Solana, failed transactions don't persist state changes.
    // The total_rejected counter is incremented in the program but rolled
    // back when the error is returned. This is a key Web2→Solana difference:
    // in Redis you'd track rejections separately, but on-chain the atomic
    // transaction model means rejection counts only work with a two-step
    // pattern (check-then-act with separate success/fail instructions).
    const bucket = await program.account.tokenBucket.fetch(bucketPda);
    expect(bucket.totalRejected.toNumber()).to.equal(0); // rolled back
    expect(bucket.tokens.toNumber()).to.equal(2); // unchanged
  });

  it("checks remaining tokens", async () => {
    // This is a read-only instruction, just verify it doesn't error
    await program.methods
      .checkRemaining()
      .accounts({
        policy: policyPda,
        bucket: bucketPda,
      })
      .rpc();
  });

  it("admin can reset a bucket", async () => {
    await program.methods
      .resetBucket()
      .accounts({
        policy: policyPda,
        bucket: bucketPda,
        authority: authority.publicKey,
      })
      .rpc();

    const bucket = await program.account.tokenBucket.fetch(bucketPda);
    expect(bucket.tokens.toNumber()).to.equal(15); // back to max
  });

  it("user can close bucket and reclaim rent", async () => {
    const balanceBefore = await provider.connection.getBalance(user.publicKey);

    await program.methods
      .closeBucket()
      .accounts({
        policy: policyPda,
        bucket: bucketPda,
        owner: user.publicKey,
      })
      .signers([user])
      .rpc();

    const balanceAfter = await provider.connection.getBalance(user.publicKey);
    expect(balanceAfter).to.be.greaterThan(balanceBefore);

    // Policy bucket count decremented
    const policy = await program.account.rateLimitPolicy.fetch(policyPda);
    expect(policy.totalBuckets.toNumber()).to.equal(0);

    // Bucket account should be gone
    const bucket = await provider.connection.getAccountInfo(bucketPda);
    expect(bucket).to.be.null;
  });

  it("rejects invalid policy config", async () => {
    const [badPolicyPda] = PublicKey.findProgramAddressSync(
      [
        Buffer.from("policy"),
        authority.publicKey.toBuffer(),
        Buffer.from("bad-policy"),
      ],
      program.programId
    );

    try {
      await program.methods
        .createPolicy(
          "bad-policy",
          new anchor.BN(0), // invalid: 0 max_tokens
          new anchor.BN(5),
          new anchor.BN(60),
          new anchor.BN(20)
        )
        .accounts({
          policy: badPolicyPda,
          authority: authority.publicKey,
          systemProgram: SystemProgram.programId,
        })
        .rpc();

      expect.fail("should have thrown");
    } catch (err: any) {
      expect(err.error.errorCode.code).to.equal("InvalidConfig");
    }
  });

  it("can deactivate a policy", async () => {
    await program.methods
      .updatePolicy(null, null, null, null, false)
      .accounts({
        policy: policyPda,
        authority: authority.publicKey,
      })
      .rpc();

    const policy = await program.account.rateLimitPolicy.fetch(policyPda);
    expect(policy.active).to.be.false;
  });
});
