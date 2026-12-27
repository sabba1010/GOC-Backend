const express = require("express");
const router = express.Router();

const {
  createOpportunity,
  getAllOpportunities,
  getOpportunityMedia,
  updateOpportunity,
  deleteOpportunity,
} = require("../controllers/opportunityController");

const { protect, authorizeRoles } = require("../middleware/authMiddleware");

// ── Public ──────────────────────────────────────
router.get("/", getAllOpportunities); // GET /api/opportunities
router.get("/:id/media/:field", getOpportunityMedia); // Cached binary image/pdf streaming

// ── Admin Only ──────────────────────────────────
router.post("/", protect, authorizeRoles("admin"), createOpportunity);
router.put("/:id", protect, authorizeRoles("admin"), updateOpportunity);
router.delete("/:id", protect, authorizeRoles("admin"), deleteOpportunity);

module.exports = router;
