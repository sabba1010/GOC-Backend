const express = require("express");
const router = express.Router();
const { protect, authorizeRoles } = require("../middleware/authMiddleware");
const {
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
} = require("../controllers/gocExtensionController");

// Public password reset endpoints for Extension accounts
router.post("/forgot-password", requestExtensionPasswordReset);
router.post("/reset-password", confirmExtensionPasswordReset);

// Authenticated per-user Extension account & opportunity routes
router.get("/status", protect, getExtensionStatus);
router.post("/login", protect, loginExtensionAccount);
router.post("/register", protect, registerExtensionAccount);
router.post("/disconnect", protect, disconnectExtensionAccount);

router.get("/opportunities", protect, getExtensionOpportunities);
router.post("/analyze", protect, analyzePage);
router.post("/opportunities", protect, saveExtensionOpportunity);
router.delete("/opportunities/:id", protect, deleteExtensionOpportunity);
router.delete("/opportunities", protect, deleteAllExtensionOpportunities);
router.post("/share", protect, shareExtensionOpportunities);
router.post("/send-reminder", protect, sendSelfDeadlineReminder);

// Admin-only Extension management routes (strictly gated behind our Admin role!)
router.get("/admin/users", protect, authorizeRoles("admin"), adminListExtensionUsers);
router.post(
  "/admin/users/:userId/give-free-month",
  protect,
  authorizeRoles("admin"),
  adminGiveFreeMonth
);
router.post(
  "/admin/users/:userId/promote-admin",
  protect,
  authorizeRoles("admin"),
  adminPromoteExtensionUser
);
router.delete(
  "/admin/users/:userId",
  protect,
  authorizeRoles("admin"),
  adminDeleteExtensionUser
);
router.post(
  "/admin/send-reminder",
  protect,
  authorizeRoles("admin"),
  adminSendDeadlineReminder
);

module.exports = router;
