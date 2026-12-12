const User = require("../models/User");
const {
  getExtensionBaseUrl,
  extGetCurrentUser,
  extListUsers,
  extRegisterUser,
  extLogin,
  extSendResetPasswordLink,
  extResetPassword,
  extUpdateAdminStatus,
  extDeleteUser,
  extGiveFreeMonth,
  extGetOpportunities,
  extAnalyzePageForOpportunities,
  extSaveOpportunity,
  extDeleteOpportunity,
  extDeleteAllOpportunities,
  extShareOpportunitiesByEmail,
  extSendDeadlineReminders,
} = require("../services/gocExtensionService");

async function getUserExtensionToken(userId) {
  const user = await User.findById(userId).select(
    "+gocExtension.token gocExtension role email name"
  );
  if (!user) {
    const err = new Error("User not found");
    err.statusCode = 404;
    throw err;
  }
  if (!user.gocExtension?.connected || !user.gocExtension?.token) {
    const err = new Error(
      "GOC Extension account is not connected yet. Please sign in or register your Extension account first."
    );
    err.statusCode = 400;
    err.needsConnect = true;
    throw err;
  }
  return { user, token: user.gocExtension.token };
}

function sendError(res, err, fallbackMessage = "GOC Extension request failed") {
  const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 600
    ? err.statusCode
    : 500;
  return res.status(status).json({
    success: false,
    message: err.message || fallbackMessage,
    needsConnect: Boolean(err.needsConnect || status === 401),
  });
}

// ── GET /api/extension/status ──────────────────
const getExtensionStatus = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select(
      "+gocExtension.token gocExtension"
    );
    if (!user) return res.status(404).json({ message: "User not found" });

    if (!user.gocExtension?.connected || !user.gocExtension?.token) {
      return res.status(200).json({
        success: true,
        connected: false,
        extensionBaseUrl: getExtensionBaseUrl(),
        extensionUser: null,
      });
    }

    let liveUser = null;
    try {
      liveUser = await extGetCurrentUser(user.gocExtension.token);
      if (liveUser) {
        const shouldUpdate =
          user.gocExtension.name !== (liveUser.name || "") ||
          user.gocExtension.email !== (liveUser.email || "") ||
          Boolean(user.gocExtension.isAdmin) !== Boolean(liveUser.isAdmin);
        if (shouldUpdate) {
          user.gocExtension.userId = liveUser.id || user.gocExtension.userId;
          user.gocExtension.name = liveUser.name || user.gocExtension.name;
          user.gocExtension.email = liveUser.email || user.gocExtension.email;
          user.gocExtension.isAdmin = Boolean(liveUser.isAdmin);
          await user.save();
        }
      }
    } catch (err) {
      console.warn("Could not refresh live Extension user:", err.message);
    }

    return res.status(200).json({
      success: true,
      connected: true,
      extensionBaseUrl: getExtensionBaseUrl(),
      connectedAt: user.gocExtension.connectedAt,
      extensionUser: liveUser || {
        id: user.gocExtension.userId,
        name: user.gocExtension.name,
        email: user.gocExtension.email,
        isAdmin: user.gocExtension.isAdmin,
      },
    });
  } catch (err) {
    return sendError(res, err, "Failed to load GOC Extension status");
  }
};

// ── POST /api/extension/login ──────────────────
const loginExtensionAccount = async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res
        .status(400)
        .json({ message: "Email and password are required to connect." });
    }

    const loginResult = await extLogin({ email, password });
    if (!loginResult || loginResult.error || !loginResult.token) {
      return res.status(401).json({
        success: false,
        message: loginResult?.error || "Incorrect Extension email or password",
      });
    }

    let profile = loginResult.user || null;
    try {
      const fullProfile = await extGetCurrentUser(loginResult.token);
      if (fullProfile) profile = fullProfile;
    } catch {
      // Fallback to login user payload
    }

    const user = await User.findById(req.user.id).select(
      "+gocExtension.token gocExtension"
    );
    user.gocExtension = {
      connected: true,
      userId: profile?.id || "",
      name: profile?.name || "",
      email: profile?.email || String(email).trim(),
      isAdmin: Boolean(profile?.isAdmin),
      token: loginResult.token,
      connectedAt: new Date(),
    };
    await user.save();

    return res.status(200).json({
      success: true,
      message: "GOC Extension account connected!",
      extensionUser: profile,
    });
  } catch (err) {
    return sendError(res, err, "Failed to sign in to GOC Extension");
  }
};

// ── POST /api/extension/register ───────────────
const registerExtensionAccount = async (req, res) => {
  try {
    const { name, email, password, address, state, country } = req.body;
    if (!name || !email || !password) {
      return res
        .status(400)
        .json({ message: "Name, email, and password are required." });
    }
    if (/\d/.test(String(name))) {
      return res.status(400).json({
        message: "Extension account name cannot contain digits.",
      });
    }
    if (
      String(password).length < 6 ||
      String(password).length > 32 ||
      !/[A-Za-z]/.test(String(password)) ||
      !/\d/.test(String(password))
    ) {
      return res.status(400).json({
        message:
          "Password must be 6–32 characters and include at least one letter and one number.",
      });
    }

    const regResult = await extRegisterUser({
      name,
      email,
      password,
      address,
      state,
      country,
    });

    if (!regResult || !regResult.token) {
      return res
        .status(400)
        .json({ message: "Could not register Extension account." });
    }

    const user = await User.findById(req.user.id).select(
      "+gocExtension.token gocExtension"
    );
    user.gocExtension = {
      connected: true,
      userId: regResult.id || "",
      name: regResult.name || String(name).trim(),
      email: regResult.email || String(email).trim(),
      isAdmin: false,
      token: regResult.token,
      connectedAt: new Date(),
    };
    await user.save();

    return res.status(201).json({
      success: true,
      message: "GOC Extension account created and linked!",
      extensionUser: {
        id: regResult.id,
        name: regResult.name,
        email: regResult.email,
        isAdmin: false,
      },
    });
  } catch (err) {
    return sendError(res, err, "Failed to register GOC Extension account");
  }
};

// ── POST /api/extension/disconnect ─────────────
const disconnectExtensionAccount = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select(
      "+gocExtension.token gocExtension"
    );
    if (!user) return res.status(404).json({ message: "User not found" });

    user.gocExtension = {
      connected: false,
      userId: "",
      name: "",
      email: "",
      isAdmin: false,
      token: "",
      connectedAt: null,
    };
    await user.save();

    return res.status(200).json({
      success: true,
      message: "GOC Extension account disconnected.",
    });
  } catch (err) {
    return sendError(res, err, "Failed to disconnect Extension account");
  }
};

// ── POST /api/extension/forgot-password ────────
const requestExtensionPasswordReset = async (req, res) => {
  try {
    const { email } = req.body;
    if (!email || !String(email).trim()) {
      return res.status(400).json({ message: "Email is required" });
    }
    const result = await extSendResetPasswordLink({ email });
    return res.status(200).json({
      success: true,
      message: result?.message || "Password reset email sent",
    });
  } catch (err) {
    return sendError(res, err, "Could not send password reset email");
  }
};

// ── POST /api/extension/reset-password ─────────
const confirmExtensionPasswordReset = async (req, res) => {
  try {
    const { password, token } = req.body;
    if (!password || !token) {
      return res
        .status(400)
        .json({ message: "Reset token and new password are required" });
    }
    if (
      String(password).length < 6 ||
      String(password).length > 32 ||
      !/[A-Za-z]/.test(String(password)) ||
      !/\d/.test(String(password))
    ) {
      return res.status(400).json({
        message:
          "Password must be 6–32 characters and contain at least one letter and one number.",
      });
    }

    const result = await extResetPassword({ password, token });
    const isSuccess =
      String(result?.status || "").toUpperCase() === "SUCCESS";

    return res.status(isSuccess ? 200 : 400).json({
      success: isSuccess,
      status: result?.status,
      message:
        result?.message ||
        (isSuccess
          ? "Extension password updated successfully!"
          : result?.status || "Reset link has expired or is invalid."),
    });
  } catch (err) {
    return sendError(res, err, "Failed to reset Extension password");
  }
};

// ── GET /api/extension/opportunities ───────────
const getExtensionOpportunities = async (req, res) => {
  try {
    const { token } = await getUserExtensionToken(req.user.id);
    const { type, search } = req.query;
    const opportunities = await extGetOpportunities(token, { type, search });
    return res.status(200).json({
      success: true,
      count: opportunities.length,
      opportunities,
    });
  } catch (err) {
    return sendError(res, err, "Failed to load Extension saved opportunities");
  }
};

// ── POST /api/extension/analyze ────────────────
const analyzePage = async (req, res) => {
  try {
    const { token } = await getUserExtensionToken(req.user.id);
    const { html, title, url } = req.body;
    if (!html || !title || !url) {
      return res.status(400).json({
        message: "Page content (html/text), title, and source URL are required.",
      });
    }

    const result = await extAnalyzePageForOpportunities(token, {
      html,
      title,
      url,
    });
    return res.status(200).json({
      success: true,
      previews: result?.saved || [],
      skipped: result?.skipped || 0,
      total: result?.total || 0,
    });
  } catch (err) {
    return sendError(res, err, "AI opportunity extraction failed");
  }
};

// ── POST /api/extension/opportunities ──────────
const saveExtensionOpportunity = async (req, res) => {
  try {
    const { token } = await getUserExtensionToken(req.user.id);
    const { title, type, sourceUrl } = req.body;
    if (!title || !type || !sourceUrl) {
      return res.status(400).json({
        message: "title, type, and sourceUrl are required.",
      });
    }

    const opportunity = await extSaveOpportunity(token, req.body);
    return res.status(201).json({
      success: true,
      message: "Opportunity saved to your GOC Extension library!",
      opportunity,
    });
  } catch (err) {
    return sendError(res, err, "Failed to save opportunity to Extension");
  }
};

// ── DELETE /api/extension/opportunities/:id ────
const deleteExtensionOpportunity = async (req, res) => {
  try {
    const { token } = await getUserExtensionToken(req.user.id);
    const deleted = await extDeleteOpportunity(token, { id: req.params.id });
    return res.status(200).json({
      success: true,
      message: "Opportunity removed from Extension library.",
      opportunity: deleted,
    });
  } catch (err) {
    return sendError(res, err, "Failed to delete Extension opportunity");
  }
};

// ── DELETE /api/extension/opportunities ────────
const deleteAllExtensionOpportunities = async (req, res) => {
  try {
    const { token } = await getUserExtensionToken(req.user.id);
    const deletedCount = await extDeleteAllOpportunities(token);
    return res.status(200).json({
      success: true,
      deletedCount,
      message: `Deleted ${deletedCount} saved opportunit${deletedCount === 1 ? "y" : "ies"}.`,
    });
  } catch (err) {
    return sendError(res, err, "Failed to delete all Extension opportunities");
  }
};

// ── POST /api/extension/share ──────────────────
const shareExtensionOpportunities = async (req, res) => {
  try {
    const { token } = await getUserExtensionToken(req.user.id);
    const { recipientEmail, opportunityIds } = req.body;
    if (!recipientEmail || !String(recipientEmail).trim()) {
      return res.status(400).json({ message: "Recipient email is required." });
    }
    if (!Array.isArray(opportunityIds) || opportunityIds.length === 0) {
      return res
        .status(400)
        .json({ message: "Select at least one opportunity to share." });
    }

    const result = await extShareOpportunitiesByEmail(token, {
      recipientEmail,
      opportunityIds,
    });
    const isSuccess = String(result?.status || "").toLowerCase() === "success";
    return res.status(isSuccess ? 200 : 400).json({
      success: isSuccess,
      status: result?.status,
      message:
        result?.message ||
        (isSuccess
          ? `Shared opportunities with ${recipientEmail}`
          : "Failed to share opportunities by email"),
    });
  } catch (err) {
    return sendError(res, err, "Failed to share Extension opportunities");
  }
};

// ── POST /api/extension/send-reminder ──────────
const sendSelfDeadlineReminder = async (req, res) => {
  try {
    const { user } = await getUserExtensionToken(req.user.id);
    const targetEmail = user.gocExtension.email || user.email;
    const result = await extSendDeadlineReminders({ email: targetEmail });
    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (err) {
    return sendError(res, err, "Failed to send deadline reminder email");
  }
};

// ── ADMIN: GET /api/extension/admin/users ──────
const adminListExtensionUsers = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select(
      "+gocExtension.token gocExtension"
    );
    const token = user?.gocExtension?.connected ? user.gocExtension.token : "";
    const users = await extListUsers(token);
    return res.status(200).json({
      success: true,
      count: users.length,
      users,
      extensionAdminConnected: Boolean(
        user?.gocExtension?.connected && user?.gocExtension?.isAdmin
      ),
    });
  } catch (err) {
    return sendError(res, err, "Failed to load Extension users");
  }
};

// ── ADMIN: POST /api/extension/admin/users/:userId/give-free-month ──
const adminGiveFreeMonth = async (req, res) => {
  try {
    const { token } = await getUserExtensionToken(req.user.id);
    const updated = await extGiveFreeMonth(token, {
      userId: req.params.userId,
    });
    return res.status(200).json({
      success: true,
      message: "Granted +1 free month on GOC Extension!",
      user: updated,
    });
  } catch (err) {
    return sendError(res, err, "Failed to grant free month");
  }
};

// ── ADMIN: POST /api/extension/admin/users/:userId/promote-admin ────
const adminPromoteExtensionUser = async (req, res) => {
  try {
    const { token } = await getUserExtensionToken(req.user.id);
    // Upstream resolver ignores false and always promotes to admin=true; only expose promotion safely.
    const updated = await extUpdateAdminStatus(token, {
      userId: req.params.userId,
      status: true,
    });
    return res.status(200).json({
      success: true,
      message: "User promoted to Extension Admin.",
      user: updated,
    });
  } catch (err) {
    return sendError(res, err, "Failed to update Extension admin status");
  }
};

// ── ADMIN: DELETE /api/extension/admin/users/:userId ────────────────
const adminDeleteExtensionUser = async (req, res) => {
  try {
    const { token } = await getUserExtensionToken(req.user.id);
    const deleted = await extDeleteUser(token, { id: req.params.userId });
    return res.status(200).json({
      success: true,
      message: `Deleted Extension account (${deleted?.email || req.params.userId}).`,
      user: deleted,
    });
  } catch (err) {
    return sendError(res, err, "Failed to delete Extension user");
  }
};

// ── ADMIN: POST /api/extension/admin/send-reminder ──────────────────
const adminSendDeadlineReminder = async (req, res) => {
  try {
    const { email } = req.body;
    if (!email || !String(email).trim()) {
      return res.status(400).json({ message: "Target user email is required." });
    }
    const result = await extSendDeadlineReminders({ email });
    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (err) {
    return sendError(res, err, "Failed to send deadline reminder email");
  }
};

module.exports = {
  getExtensionStatus,
  loginExtensionAccount,
  registerExtensionAccount,
  disconnectExtensionAccount,
  requestExtensionPasswordReset,
  confirmExtensionPasswordReset,
  getExtensionOpportunities,
  analyzePage,
  saveExtensionOpportunity,
  deleteExtensionOpportunity,
  deleteAllExtensionOpportunities,
  shareExtensionOpportunities,
  sendSelfDeadlineReminder,
  adminListExtensionUsers,
  adminGiveFreeMonth,
  adminPromoteExtensionUser,
  adminDeleteExtensionUser,
  adminSendDeadlineReminder,
};
