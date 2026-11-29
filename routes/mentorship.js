const express = require("express");
const router = express.Router();
const {
  bookSession,
  getMySessions,
  updateSessionStatus,
  rescheduleSession,
} = require("../controllers/mentorshipController");
const { protect } = require("../middleware/authMiddleware");

router.post("/book", protect, bookSession);
router.get("/my-sessions", protect, getMySessions);
router.put("/:id/status", protect, updateSessionStatus);
router.put("/:id/reschedule", protect, rescheduleSession);

module.exports = router;
