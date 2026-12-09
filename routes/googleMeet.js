const express = require("express");
const router = express.Router();
const { protect } = require("../middleware/authMiddleware");
const {
  getGoogleMeetStatus,
  getGoogleMeetAuthUrl,
  handleGoogleMeetCallback,
  disconnectGoogleMeetAccount,
  generateMeetLinkForSession,
} = require("../controllers/googleMeetController");

router.get("/status", protect, getGoogleMeetStatus);
router.get("/auth-url", protect, getGoogleMeetAuthUrl);
router.get("/callback", handleGoogleMeetCallback);
router.post("/disconnect", protect, disconnectGoogleMeetAccount);
router.post("/sessions/:id/create-link", protect, generateMeetLinkForSession);

module.exports = router;
