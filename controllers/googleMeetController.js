const User = require("../models/User");
const MentorSession = require("../models/MentorSession");
const {
  isGoogleMeetConfigured,
  getRedirectUri,
  sanitizeReturnUrl,
  buildAuthUrl,
  verifyOAuthState,
  exchangeCodeForTokens,
  createGoogleMeetForSession,
  disconnectGoogleMeet,
} = require("../services/googleMeetService");

// @route   GET /api/google-meet/status
// @desc    Get logged-in user's Google Meet connection status
// @access  Private
const getGoogleMeetStatus = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select("googleMeet role");
    if (!user) return res.status(404).json({ message: "User not found" });

    res.status(200).json({
      success: true,
      configured: isGoogleMeetConfigured(),
      connected: Boolean(user.googleMeet?.connected),
      email: user.googleMeet?.email || "",
      connectedAt: user.googleMeet?.connectedAt || null,
      redirectUri: getRedirectUri(req),
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// @route   GET /api/google-meet/auth-url
// @desc    Generate Google OAuth2 URL to connect mentor's Google Meet / Calendar account
// @access  Private
const getGoogleMeetAuthUrl = async (req, res) => {
  try {
    if (!isGoogleMeetConfigured()) {
      return res.status(503).json({
        message: "Google Meet integration is not configured on the server yet.",
      });
    }

    const redirectUri = getRedirectUri(req);
    const returnTo = sanitizeReturnUrl(req.query.returnTo || req.headers.origin);
    const url = buildAuthUrl({
      userId: req.user.id,
      returnTo,
      redirectUri,
    });

    res.status(200).json({
      success: true,
      url,
      redirectUri,
    });
  } catch (error) {
    res.status(500).json({ message: error.message || "Could not create Google auth URL" });
  }
};

// @route   GET /api/google-meet/callback
// @desc    Handle Google OAuth2 callback, save tokens, redirect back to Mentor Dashboard
// @access  Public (verified via signed JWT state)
const handleGoogleMeetCallback = async (req, res) => {
  const { code, state, error: oauthError } = req.query;
  let returnTo = "https://duplicate-web-pal.vercel.app/mentor";

  try {
    if (!state) {
      return res.redirect(`${returnTo}?tab=Requests&gmeet=error&reason=missing_state`);
    }

    const statePayload = verifyOAuthState(String(state));
    returnTo = sanitizeReturnUrl(statePayload.returnTo);

    if (oauthError) {
      return res.redirect(
        `${returnTo}?tab=Requests&gmeet=error&reason=${encodeURIComponent(String(oauthError))}`
      );
    }

    if (!code) {
      return res.redirect(`${returnTo}?tab=Requests&gmeet=error&reason=missing_code`);
    }

    const redirectUri = statePayload.redirectUri || getRedirectUri(req);
    const tokens = await exchangeCodeForTokens({
      code: String(code),
      redirectUri,
    });

    const user = await User.findById(statePayload.userId).select(
      "+googleMeet.accessToken +googleMeet.refreshToken"
    );
    if (!user) {
      return res.redirect(`${returnTo}?tab=Requests&gmeet=error&reason=user_not_found`);
    }

    user.googleMeet = {
      connected: true,
      email: tokens.email || user.googleMeet?.email || user.email,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken || user.googleMeet?.refreshToken || "",
      tokenExpiry: tokens.tokenExpiry,
      connectedAt: new Date(),
    };
    await user.save();

    return res.redirect(`${returnTo}?tab=Requests&gmeet=connected`);
  } catch (err) {
    console.error("Google Meet OAuth callback error:", err.message);
    return res.redirect(
      `${returnTo}?tab=Requests&gmeet=error&reason=${encodeURIComponent(err.message || "oauth_failed")}`
    );
  }
};

// @route   POST /api/google-meet/disconnect
// @desc    Disconnect mentor's Google Meet account and revoke stored tokens
// @access  Private
const disconnectGoogleMeetAccount = async (req, res) => {
  try {
    await disconnectGoogleMeet(req.user.id);
    res.status(200).json({
      success: true,
      message: "Google Meet account disconnected.",
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// @route   POST /api/google-meet/sessions/:id/create-link
// @desc    Generate a live Google Meet link for a mentorship session and save it
// @access  Private (Mentor owner or Admin)
const generateMeetLinkForSession = async (req, res) => {
  try {
    const session = await MentorSession.findById(req.params.id)
      .populate("mentor", "name username email avatar timezone googleMeet.connected")
      .populate("student", "name username email avatar school");

    if (!session) {
      return res.status(404).json({ message: "Session not found" });
    }

    const isMentorOwner = session.mentor._id.toString() === req.user.id.toString();
    if (!isMentorOwner && req.user.role !== "admin") {
      return res.status(403).json({
        message: "Only the session mentor can generate a Google Meet link.",
      });
    }

    if (!["Pending", "Accepted"].includes(session.status)) {
      return res.status(400).json({
        message: `Cannot generate a Google Meet link for a ${session.status} session.`,
      });
    }

    const meetResult = await createGoogleMeetForSession(session.mentor._id, session);

    session.meetingLink = meetResult.meetingLink;
    session.googleEventId = meetResult.googleEventId || session.googleEventId;
    session.googleSpaceName = meetResult.googleSpaceName || session.googleSpaceName;
    session.meetingProvider = "google_meet";
    await session.save();

    res.status(200).json({
      success: true,
      message: "Google Meet link created!",
      meetingLink: session.meetingLink,
      googleEventId: session.googleEventId,
      session,
    });
  } catch (error) {
    console.error("Generate Google Meet link error:", error.message);
    const statusCode =
      error.message.includes("not connected") ||
      error.message.includes("reconnect") ||
      error.message.includes("revoked")
        ? 400
        : 500;
    res.status(statusCode).json({
      message: error.message || "Failed to generate Google Meet link",
      needsReconnect: statusCode === 400,
    });
  }
};

module.exports = {
  getGoogleMeetStatus,
  getGoogleMeetAuthUrl,
  handleGoogleMeetCallback,
  disconnectGoogleMeetAccount,
  generateMeetLinkForSession,
};
