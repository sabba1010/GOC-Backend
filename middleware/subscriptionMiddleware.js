const { ensureUserSubscriptionFresh } = require("../services/subscriptionExpiryService");

// Middleware to enforce active, non-expired subscription access for protected resources
const requireSubscription = async (req, res, next) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: "Authentication required" });
    }

    await ensureUserSubscriptionFresh(req.user);

    // Admins, Mentors, or students with an active non-expired pass get access
    if (req.user.hasResourceAccess && req.user.hasResourceAccess()) {
      return next();
    }

    const isExpired = req.user.subscriptionStatus === "expired";
    return res.status(403).json({
      success: false,
      message: isExpired
        ? "Your pass has expired. Please renew your Monthly or Yearly Pass to continue accessing Resources."
        : "Active subscription required to access the Resources Dashboard.",
      requiresSubscription: true,
      expired: isExpired,
    });
  } catch (error) {
    console.error("requireSubscription error:", error);
    return res.status(500).json({ message: "Subscription verification failed" });
  }
};

module.exports = { requireSubscription };
