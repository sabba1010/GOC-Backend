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
const { requireSubscription } = require("../middleware/subscriptionMiddleware");

const protectOpportunityList = (req, res, next) => {
  if (req.query.countOnly === "true") return next();
  return protect(req, res, next);
};

const requireOpportunitySubscription = (req, res, next) => {
  if (req.query.countOnly === "true") return next();
  return requireSubscription(req, res, next);
};

// ── Public ──────────────────────────────────────
router.get("/", protectOpportunityList, requireOpportunitySubscription, getAllOpportunities);
router.get("/:id/media/:field", getOpportunityMedia); // Cached binary image/pdf streaming

// ── Admin Only ──────────────────────────────────
router.post("/", protect, authorizeRoles("admin"), createOpportunity);
router.put("/:id", protect, authorizeRoles("admin"), updateOpportunity);
router.delete("/:id", protect, authorizeRoles("admin"), deleteOpportunity);

module.exports = router;
