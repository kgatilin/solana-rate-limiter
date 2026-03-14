use anchor_lang::prelude::*;

declare_id!("CyQP7jYmQvVBr3qRMWfyP9wVa1y6eWVGXHrzPf1E8yTZ");

/// On-chain Rate Limiter — a Web2 pattern rebuilt as a Solana program.
///
/// Implements a token-bucket rate limiting algorithm on-chain.
/// Programs can integrate this to enforce per-user or per-key
/// request limits without any off-chain infrastructure.
///
/// Web2 equivalent: Redis-backed rate limiter (e.g. express-rate-limit,
/// Cloudflare rate limiting, AWS API Gateway throttling).
///
/// Key differences from Web2:
/// - State lives on-chain in PDAs, not in Redis/Memcached
/// - Limits are enforced by consensus, not by a single server
/// - Rate limit policies are transparent and auditable
/// - Users pay for their own rate limit state (rent)
/// - Clock source is Solana's Clock sysvar (slot-based)
#[program]
pub mod solana_rate_limiter {
    use super::*;

    /// Create a rate limit policy that defines the rules.
    /// Only the authority (admin) can create policies.
    ///
    /// Web2 equivalent: Configuring rate limit rules in nginx/API gateway.
    pub fn create_policy(
        ctx: Context<CreatePolicy>,
        name: String,
        max_tokens: u64,
        refill_rate: u64,     // tokens per second
        refill_interval: i64, // seconds between refills
        max_burst: u64,       // max tokens that can accumulate
    ) -> Result<()> {
        require!(name.len() <= 32, RateLimitError::NameTooLong);
        require!(max_tokens > 0, RateLimitError::InvalidConfig);
        require!(refill_rate > 0, RateLimitError::InvalidConfig);
        require!(refill_interval > 0, RateLimitError::InvalidConfig);
        require!(max_burst >= max_tokens, RateLimitError::InvalidConfig);

        let policy = &mut ctx.accounts.policy;
        policy.authority = ctx.accounts.authority.key();
        policy.name = name;
        policy.max_tokens = max_tokens;
        policy.refill_rate = refill_rate;
        policy.refill_interval = refill_interval;
        policy.max_burst = max_burst;
        policy.active = true;
        policy.created_at = Clock::get()?.unix_timestamp;
        policy.total_buckets = 0;
        policy.bump = ctx.bumps.policy;

        msg!("Rate limit policy created: {}", policy.name);
        Ok(())
    }

    /// Update an existing policy. Only the authority can modify.
    ///
    /// Web2 equivalent: Updating rate limit config via admin API.
    pub fn update_policy(
        ctx: Context<UpdatePolicy>,
        max_tokens: Option<u64>,
        refill_rate: Option<u64>,
        refill_interval: Option<i64>,
        max_burst: Option<u64>,
        active: Option<bool>,
    ) -> Result<()> {
        let policy = &mut ctx.accounts.policy;

        if let Some(mt) = max_tokens {
            require!(mt > 0, RateLimitError::InvalidConfig);
            policy.max_tokens = mt;
        }
        if let Some(rr) = refill_rate {
            require!(rr > 0, RateLimitError::InvalidConfig);
            policy.refill_rate = rr;
        }
        if let Some(ri) = refill_interval {
            require!(ri > 0, RateLimitError::InvalidConfig);
            policy.refill_interval = ri;
        }
        if let Some(mb) = max_burst {
            policy.max_burst = mb;
        }
        if let Some(a) = active {
            policy.active = a;
        }

        msg!("Policy updated: {}", policy.name);
        Ok(())
    }

    /// Initialize a token bucket for a specific user under a policy.
    /// The user pays for the PDA rent. Starts with max tokens.
    ///
    /// Web2 equivalent: First request from a new IP/API key creates
    /// a rate limit entry in Redis.
    pub fn init_bucket(ctx: Context<InitBucket>) -> Result<()> {
        // Read policy values before mutable borrows
        let policy_active = ctx.accounts.policy.active;
        let policy_key = ctx.accounts.policy.key();
        let max_tokens = ctx.accounts.policy.max_tokens;
        let policy_name = ctx.accounts.policy.name.clone();

        require!(policy_active, RateLimitError::PolicyInactive);

        // Set up the bucket
        let bucket = &mut ctx.accounts.bucket;
        bucket.policy = policy_key;
        bucket.owner = ctx.accounts.owner.key();
        bucket.tokens = max_tokens;
        bucket.last_refill = Clock::get()?.unix_timestamp;
        bucket.total_consumed = 0;
        bucket.total_rejected = 0;
        bucket.bump = ctx.bumps.bucket;

        let owner = bucket.owner;

        // Increment policy's bucket counter
        let policy = &mut ctx.accounts.policy;
        policy.total_buckets = policy.total_buckets.saturating_add(1);

        msg!(
            "Bucket initialized for {} under policy {}",
            owner,
            policy_name
        );
        Ok(())
    }

    /// Consume tokens from a bucket (the actual rate limit check).
    /// Returns success if tokens available, error if rate limited.
    ///
    /// This is the hot path — equivalent to checking rate limit on
    /// every API request in Web2.
    ///
    /// Web2 equivalent: `if (rateLimiter.consume(userId, cost)) { allow } else { 429 }`
    pub fn consume(ctx: Context<Consume>, cost: u64) -> Result<()> {
        require!(cost > 0, RateLimitError::InvalidCost);

        let policy = &ctx.accounts.policy;
        require!(policy.active, RateLimitError::PolicyInactive);

        let bucket = &mut ctx.accounts.bucket;
        let now = Clock::get()?.unix_timestamp;

        // Refill tokens based on elapsed time (token bucket algorithm)
        let elapsed = now.saturating_sub(bucket.last_refill);
        if elapsed >= policy.refill_interval {
            let refill_periods = (elapsed / policy.refill_interval) as u64;
            let tokens_to_add = refill_periods.saturating_mul(policy.refill_rate);
            bucket.tokens = bucket.tokens.saturating_add(tokens_to_add).min(policy.max_burst);
            bucket.last_refill = now;
        }

        // Check if enough tokens
        if bucket.tokens < cost {
            bucket.total_rejected = bucket.total_rejected.saturating_add(1);
            msg!(
                "RATE LIMITED: {} needs {} tokens, has {}",
                bucket.owner,
                cost,
                bucket.tokens
            );
            return Err(RateLimitError::RateLimited.into());
        }

        // Consume tokens
        bucket.tokens = bucket.tokens.saturating_sub(cost);
        bucket.total_consumed = bucket.total_consumed.saturating_add(cost);

        msg!(
            "Consumed {} tokens. Remaining: {}/{}",
            cost,
            bucket.tokens,
            policy.max_burst
        );
        Ok(())
    }

    /// Check remaining tokens without consuming (read-only peek).
    ///
    /// Web2 equivalent: `X-RateLimit-Remaining` header in API responses.
    pub fn check_remaining(ctx: Context<CheckRemaining>) -> Result<()> {
        let policy = &ctx.accounts.policy;
        let bucket = &ctx.accounts.bucket;
        let now = Clock::get()?.unix_timestamp;

        // Calculate what tokens would be after refill (without mutating)
        let elapsed = now.saturating_sub(bucket.last_refill);
        let refill_periods = if elapsed >= policy.refill_interval {
            (elapsed / policy.refill_interval) as u64
        } else {
            0
        };
        let projected_tokens = bucket
            .tokens
            .saturating_add(refill_periods.saturating_mul(policy.refill_rate))
            .min(policy.max_burst);

        let next_refill = bucket.last_refill + policy.refill_interval;
        let retry_after = if projected_tokens == 0 {
            (next_refill - now).max(0)
        } else {
            0
        };

        msg!(
            "Remaining: {}/{}, Next refill in: {}s, Total consumed: {}, Total rejected: {}",
            projected_tokens,
            policy.max_burst,
            retry_after,
            bucket.total_consumed,
            bucket.total_rejected
        );
        Ok(())
    }

    /// Reset a bucket back to full tokens. Only policy authority can do this.
    ///
    /// Web2 equivalent: Admin manually clearing rate limit for a user.
    pub fn reset_bucket(ctx: Context<ResetBucket>) -> Result<()> {
        let policy = &ctx.accounts.policy;
        let bucket = &mut ctx.accounts.bucket;

        bucket.tokens = policy.max_tokens;
        bucket.last_refill = Clock::get()?.unix_timestamp;

        msg!("Bucket reset for {}", bucket.owner);
        Ok(())
    }

    /// Close a bucket and reclaim rent. Only bucket owner can close.
    ///
    /// Web2 equivalent: TTL expiry in Redis removing stale rate limit entries.
    pub fn close_bucket(ctx: Context<CloseBucket>) -> Result<()> {
        let policy_account = &mut ctx.accounts.policy;
        policy_account.total_buckets = policy_account.total_buckets.saturating_sub(1);

        msg!("Bucket closed, rent reclaimed");
        Ok(())
    }
}

// ============================================================
// Account Structures
// ============================================================

/// A rate limit policy — defines the rules for a group of users.
/// PDA seeds: ["policy", authority, name]
#[account]
#[derive(InitSpace)]
pub struct RateLimitPolicy {
    /// Who controls this policy
    pub authority: Pubkey,
    /// Human-readable policy name
    #[max_len(32)]
    pub name: String,
    /// Starting tokens for new buckets
    pub max_tokens: u64,
    /// Tokens added per refill
    pub refill_rate: u64,
    /// Seconds between refills
    pub refill_interval: i64,
    /// Maximum tokens that can accumulate (burst limit)
    pub max_burst: u64,
    /// Whether this policy is active
    pub active: bool,
    /// When this policy was created
    pub created_at: i64,
    /// Number of active buckets under this policy
    pub total_buckets: u64,
    /// PDA bump
    pub bump: u8,
}

/// A token bucket for a specific user under a specific policy.
/// PDA seeds: ["bucket", policy, owner]
#[account]
#[derive(InitSpace)]
pub struct TokenBucket {
    /// Which policy this bucket follows
    pub policy: Pubkey,
    /// The user this bucket belongs to
    pub owner: Pubkey,
    /// Current available tokens
    pub tokens: u64,
    /// Last time tokens were refilled
    pub last_refill: i64,
    /// Lifetime tokens consumed (analytics)
    pub total_consumed: u64,
    /// Lifetime rejections (analytics)
    pub total_rejected: u64,
    /// PDA bump
    pub bump: u8,
}

// ============================================================
// Instruction Contexts
// ============================================================

#[derive(Accounts)]
#[instruction(name: String)]
pub struct CreatePolicy<'info> {
    #[account(
        init,
        payer = authority,
        space = 8 + RateLimitPolicy::INIT_SPACE,
        seeds = [b"policy", authority.key().as_ref(), name.as_bytes()],
        bump,
    )]
    pub policy: Account<'info, RateLimitPolicy>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdatePolicy<'info> {
    #[account(
        mut,
        has_one = authority,
    )]
    pub policy: Account<'info, RateLimitPolicy>,
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct InitBucket<'info> {
    #[account(mut)]
    pub policy: Account<'info, RateLimitPolicy>,
    #[account(
        init,
        payer = owner,
        space = 8 + TokenBucket::INIT_SPACE,
        seeds = [b"bucket", policy.key().as_ref(), owner.key().as_ref()],
        bump,
    )]
    pub bucket: Account<'info, TokenBucket>,
    #[account(mut)]
    pub owner: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Consume<'info> {
    pub policy: Account<'info, RateLimitPolicy>,
    #[account(
        mut,
        has_one = policy,
        has_one = owner,
    )]
    pub bucket: Account<'info, TokenBucket>,
    pub owner: Signer<'info>,
}

#[derive(Accounts)]
pub struct CheckRemaining<'info> {
    pub policy: Account<'info, RateLimitPolicy>,
    #[account(has_one = policy)]
    pub bucket: Account<'info, TokenBucket>,
}

#[derive(Accounts)]
pub struct ResetBucket<'info> {
    #[account(has_one = authority)]
    pub policy: Account<'info, RateLimitPolicy>,
    #[account(
        mut,
        has_one = policy,
    )]
    pub bucket: Account<'info, TokenBucket>,
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct CloseBucket<'info> {
    #[account(mut)]
    pub policy: Account<'info, RateLimitPolicy>,
    #[account(
        mut,
        has_one = policy,
        has_one = owner,
        close = owner,
    )]
    pub bucket: Account<'info, TokenBucket>,
    #[account(mut)]
    pub owner: Signer<'info>,
}

// ============================================================
// Errors
// ============================================================

#[error_code]
pub enum RateLimitError {
    #[msg("Rate limited: insufficient tokens. Try again later.")]
    RateLimited,
    #[msg("Policy name must be 32 characters or less.")]
    NameTooLong,
    #[msg("Invalid configuration value.")]
    InvalidConfig,
    #[msg("This rate limit policy is inactive.")]
    PolicyInactive,
    #[msg("Cost must be greater than zero.")]
    InvalidCost,
}
