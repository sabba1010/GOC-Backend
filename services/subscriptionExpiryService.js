const User = require("../models/User");
const { getStripe } = require("./stripeService");

/**
 * Adds exactly 1 calendar month (for monthly pass) or 1 calendar year (for yearly pass),
 * safely clamping month-end dates (e.g., Jan 31 + 1 month -> Feb 28/29).
 */
function calculatePassEndDate(startDate, plan) {
  const start = new Date(startDate || Date.now());
  const end = new Date(start.getTime());

  if (plan === "yearly") {
    const targetYear = end.getUTCFullYear() + 1;
    const origMonth = end.getUTCMonth();
    end.setUTCFullYear(targetYear);
    // Handle Feb 29 -> non-leap year Feb 28
    if (end.getUTCMonth() !== origMonth) {
      end.setUTCDate(0);
    }
  } else {
    const origDay = end.getUTCDate();
    const targetMonth = end.getUTCMonth() + 1;
    end.setUTCDate(1);
    end.setUTCMonth(targetMonth);
    const daysInTargetMonth = new Date(
      Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)
    ).getUTCDate();
    end.setUTCDate(Math.min(origDay, daysInTargetMonth));
  }

  return end;
}

/**
 * Checks whether a single user's Monthly/Yearly pass has expired.
 * - If currentPeriodEnd <= now:
 *   1. If they have a Stripe subscription with auto-renewal enabled, checks Stripe once to see if a renewal occurred.
 *   2. Otherwise (or if Stripe didn't renew), expires the pass immediately in MongoDB.
 */
async function ensureUserSubscriptionFresh(user) {
  if (!user || user.role === "admin" || user.role === "mentor") {
    return user;
  }

  const now = Date.now();
  const hasEndDate = Boolean(user.currentPeriodEnd);
  const endMs = hasEndDate ? new Date(user.currentPeriodEnd).getTime() : NaN;
  const isPeriodValid = !isNaN(endMs) && endMs > now;
  const hasActiveFlag = ["active", "trialing", "canceled"].includes(
    user.subscriptionStatus
  );

  // Still valid and not expired
  if (hasActiveFlag && isPeriodValid) {
    return user;
  }

  // Already inactive/expired with no plan left
  if (
    (user.subscriptionStatus === "inactive" ||
      user.subscriptionStatus === "expired") &&
    user.subscriptionPlan === "none"
  ) {
    return user;
  }

  // Period has ended (or missing end date while marked active/trialing/canceled)
  if (hasActiveFlag && !isPeriodValid) {
    // If auto-renewing Stripe subscription exists, check if Stripe already renewed into a new period
    if (user.stripeSubscriptionId && !user.cancelAtPeriodEnd) {
      try {
        const stripe = getStripe();
        const sub = await stripe.subscriptions.retrieve(user.stripeSubscriptionId);
        const item = sub.items?.data?.[0];
        const stripeEndSec = sub.current_period_end || item?.current_period_end;
        const stripeStartSec =
          sub.current_period_start || item?.current_period_start || sub.start_date;

        if (
          sub &&
          (sub.status === "active" || sub.status === "trialing") &&
          stripeEndSec &&
          stripeEndSec * 1000 > now
        ) {
          user.subscriptionStatus = sub.status;
          if (stripeStartSec) user.currentPeriodStart = new Date(stripeStartSec * 1000);
          user.currentPeriodEnd = new Date(stripeEndSec * 1000);
          user.cancelAtPeriodEnd = Boolean(sub.cancel_at_period_end);
          await user.save();
          return user;
        }
      } catch (err) {
        console.warn(
          `Stripe renewal check skipped for ${user.email}: ${err.message}`
        );
      }
    }

    // Expire pass in database immediately
    user.subscriptionStatus = "expired";
    user.subscriptionPlan = "none";
    user.cancelAtPeriodEnd = false;
    await user.save();
    console.log(
      `⏰ Subscription pass expired for ${user.email} (ended ${user.currentPeriodEnd ? new Date(user.currentPeriodEnd).toISOString() : "unknown"
      })`
    );
  }

  return user;
}

let lastSweepAt = 0;
let activeSweepPromise = null;
const SWEEP_COOLDOWN_MS = 60 * 1000; // At most once per minute across HTTP requests

/**
 * Bulk-sweeps all students with overdue subscription periods so expired passes
 * are automatically revoked in MongoDB even if the user hasn't logged in recently.
 */
async function expireOverdueSubscriptions(force = false) {
  const nowMs = Date.now();
  if (!force && nowMs - lastSweepAt < SWEEP_COOLDOWN_MS) {
    return 0;
  }
  if (activeSweepPromise) {
    return activeSweepPromise;
  }

  activeSweepPromise = (async () => {
    try {
      const now = new Date();
      lastSweepAt = now.getTime();
      const overdueUsers = await User.find({
        role: "student",
        subscriptionStatus: { $in: ["active", "trialing", "canceled"] },
        $or: [
          { currentPeriodEnd: { $lte: now } },
          { currentPeriodEnd: null },
          { currentPeriodEnd: { $exists: false } },
        ],
      });

      if (overdueUsers.length === 0) return 0;

      let expiredCount = 0;
      for (const user of overdueUsers) {
        const prevStatus = user.subscriptionStatus;
        await ensureUserSubscriptionFresh(user);
        if (user.subscriptionStatus === "expired" && prevStatus !== "expired") {
          expiredCount++;
        }
      }

      if (expiredCount > 0) {
        console.log(`⏰ Auto-expired ${expiredCount} overdue student pass(es).`);
      }
      return expiredCount;
    } catch (err) {
      console.error("Failed to sweep overdue subscriptions:", err.message);
      return 0;
    } finally {
      activeSweepPromise = null;
    }
  })();

  return activeSweepPromise;
}

module.exports = {
  calculatePassEndDate,
  ensureUserSubscriptionFresh,
  expireOverdueSubscriptions,
};
