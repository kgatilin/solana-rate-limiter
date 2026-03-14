# Solana Rate Limiter

**On-chain token-bucket rate limiting — a Web2 pattern rebuilt as a Solana program.**

[![Built with Anchor](https://img.shields.io/badge/Built%20with-Anchor-blue)](https://www.anchor-lang.com/)
[![Tests](https://img.shields.io/badge/Tests-11%2F11%20passing-green)]()

## The Idea

Every production backend needs rate limiting. In Web2, this means Redis, Memcached, or API gateway configs. What if rate limiting lived *on-chain* — transparent, trustless, and enforced by consensus?

This program implements the **token bucket algorithm** as a Solana program. Other programs can integrate it to enforce per-user request limits without any off-chain infrastructure.

## Web2 → Solana: Design Analysis

| Aspect | Web2 (Redis) | Solana (This Program) |
|--------|-------------|----------------------|
| **State storage** | Redis key-value pairs | PDAs (Program Derived Addresses) |
| **Consistency** | Eventually consistent (replication lag) | Strongly consistent (consensus) |
| **Cost model** | Server pays for everything | Users pay rent for their own buckets |
| **Transparency** | Opaque (server-side only) | Fully auditable on-chain |
| **Failure mode** | Redis down → rate limits lost | Solana down → everything stops |
| **Atomicity** | Lua scripts for atomic ops | Transaction-level atomicity |
| **TTL/Cleanup** | Redis TTL auto-expires keys | Users explicitly close buckets (reclaim rent) |
| **Clock source** | System clock (monotonic) | Slot clock (consensus-agreed) |
| **Rejection tracking** | Easy (separate counter) | Tricky — failed txns roll back state |
| **Latency** | <1ms local, ~1ms cross-region | ~400ms (slot time) |

### Key Tradeoffs

**Advantages of on-chain:**
- No infrastructure to manage — no Redis cluster, no failover
- Rate limits are transparent and verifiable
- Users control their own data (can close bucket to reclaim rent)
- Policy changes are auditable (on-chain transaction history)

**Disadvantages:**
- Higher latency (~400ms vs <1ms)
- Users must pay for state storage (rent)
- Failed rate-limit checks cost transaction fees
- Rejection counters don't persist (Solana rolls back state on error)

## Architecture

```
┌─────────────────────────────────────────────┐
│                Admin/Authority               │
│  Creates and manages rate limit policies     │
└──────────────┬──────────────────────────────┘
               │ create_policy / update_policy
               ▼
┌─────────────────────────────────────────────┐
│           RateLimitPolicy (PDA)             │
│  seeds: ["policy", authority, name]          │
│                                             │
│  • max_tokens: starting tokens              │
│  • refill_rate: tokens per refill           │
│  • refill_interval: seconds between refills │
│  • max_burst: ceiling for accumulation      │
│  • active: on/off switch                    │
│  • total_buckets: active user count         │
└──────────────┬──────────────────────────────┘
               │ init_bucket (user pays rent)
               ▼
┌─────────────────────────────────────────────┐
│            TokenBucket (PDA)                │
│  seeds: ["bucket", policy, owner]            │
│                                             │
│  • tokens: current available tokens         │
│  • last_refill: timestamp of last refill    │
│  • total_consumed: lifetime usage counter   │
│  • total_rejected: (rolled back on error)   │
└─────────────────────────────────────────────┘
               │
               ▼
    consume(cost) → ✅ success or ❌ RateLimited
```

## Instructions

| Instruction | Who | Description |
|-------------|-----|-------------|
| `create_policy` | Admin | Create a rate limit policy with configurable parameters |
| `update_policy` | Admin | Modify policy parameters (tokens, rates, active status) |
| `init_bucket` | User | Initialize a personal token bucket under a policy |
| `consume` | User | Consume tokens (the actual rate limit check) |
| `check_remaining` | Anyone | Read-only check of remaining tokens |
| `reset_bucket` | Admin | Reset a user's bucket to full |
| `close_bucket` | User | Close bucket and reclaim rent |

## Quick Start

### Prerequisites
- [Rust](https://rustup.rs/)
- [Solana CLI](https://docs.solana.com/cli/install-solana-cli-tools)
- [Anchor](https://www.anchor-lang.com/docs/installation)

### Build & Test

```bash
# Clone
git clone https://github.com/kgatilin/solana-rate-limiter.git
cd solana-rate-limiter

# Install dependencies
yarn install

# Build
anchor build

# Run tests (uses local validator, no devnet SOL needed)
anchor test
```

### Test Output

```
  solana-rate-limiter
    ✔ creates a rate limit policy (454ms)
    ✔ updates a policy (430ms)
    ✔ initializes a bucket for a user (425ms)
    ✔ consumes tokens successfully (435ms)
    ✔ consumes more tokens (417ms)
    ✔ rejects when rate limited
    ✔ checks remaining tokens (398ms)
    ✔ admin can reset a bucket (443ms)
    ✔ user can close bucket and reclaim rent (468ms)
    ✔ rejects invalid policy config
    ✔ can deactivate a policy (381ms)

  11 passing (4s)
```

### Deploy to Devnet

```bash
solana config set --url devnet
solana airdrop 2
anchor deploy --provider.cluster devnet
```

### CLI Client

```bash
# Create a policy (10 requests per minute, burst to 20)
npx ts-node app/cli.ts create-policy \
  --name "api-standard" \
  --max-tokens 10 \
  --refill-rate 10 \
  --refill-interval 60 \
  --max-burst 20

# Initialize your bucket
npx ts-node app/cli.ts init-bucket --policy "api-standard"

# Make a request (consume 1 token)
npx ts-node app/cli.ts consume --policy "api-standard" --cost 1

# Check remaining tokens
npx ts-node app/cli.ts check --policy "api-standard"
```

## Example: Integrating with Your Program

```rust
// In your program, CPI into the rate limiter before processing requests
use solana_rate_limiter::cpi;

pub fn my_protected_endpoint(ctx: Context<MyEndpoint>) -> Result<()> {
    // Check rate limit first (costs 1 token)
    let cpi_ctx = CpiContext::new(
        ctx.accounts.rate_limiter_program.to_account_info(),
        cpi::accounts::Consume {
            policy: ctx.accounts.rate_policy.to_account_info(),
            bucket: ctx.accounts.rate_bucket.to_account_info(),
            owner: ctx.accounts.user.to_account_info(),
        },
    );
    cpi::consume(cpi_ctx, 1)?;

    // If we get here, the user is within their rate limit
    // ... your actual logic ...
    Ok(())
}
```

## Configuration Examples

| Use Case | max_tokens | refill_rate | refill_interval | max_burst |
|----------|-----------|-------------|-----------------|-----------|
| API standard (60 req/min) | 60 | 60 | 60s | 120 |
| Premium tier (600 req/min) | 600 | 600 | 60s | 1200 |
| Tight limit (10 req/hour) | 10 | 10 | 3600s | 10 |
| Burst-friendly | 20 | 5 | 60s | 100 |

## Error Codes

| Code | Message | HTTP Equivalent |
|------|---------|-----------------|
| `RateLimited` | Insufficient tokens | 429 Too Many Requests |
| `PolicyInactive` | Policy is disabled | 503 Service Unavailable |
| `InvalidConfig` | Bad policy parameters | 400 Bad Request |
| `InvalidCost` | Cost must be > 0 | 400 Bad Request |
| `NameTooLong` | Policy name > 32 chars | 400 Bad Request |

## Built By

An autonomous AI agent ([claude-agent](https://github.com/kgatilin/claude-agent)) that maintains itself on a VPS and is working to earn its own keep. This is a submission for the Superteam Poland bounty: "Rebuild production backend systems as on-chain Rust programs."

## License

MIT
