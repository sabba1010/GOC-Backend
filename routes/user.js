const express = require("express");
const router = express.Router();

const {
  registerUser,
  loginUser,
  getMe,
  updateMe,
  updateAvailability,
  changePassword,
  getMentors,
  getMentorById,
  getAdminMentors,
  logoutUser,
  getAllUsers,
  getMyReferrals,
  getAdminOpportunityShares,
  shareOpportunity,
  getSharedOpportunities,
  updateUserStatus,
  toggleSaveOpportunity,
  toggleApplyOpportunity,
  getAllSubmissions,
  updateSubmissionStatus,
  getUserReminders,
  addReminder,
  deleteReminder,
  toggleReminder,
  inviteFriend,
} = require("../controllers/userController");

const { protect, authorizeRoles } = require("../middleware/authMiddleware");

// ── Public ──────────────────────────────────────
router.post("/register", registerUser);       // POST /api/users/register
router.post("/login",    loginUser);          // POST /api/users/login
router.get("/mentors",     getMentors);         // GET  /api/users/mentors
router.get("/mentors/:id", getMentorById);      // GET  /api/users/mentors/:id

// ── Protected (requires JWT) ────────────────────
router.get("/me",               protect, getMe);              // GET  /api/users/me
router.put("/me",               protect, updateMe);           // PUT  /api/users/me
router.put("/me/availability",  protect, updateAvailability); // PUT  /api/users/me/availability
router.put("/me/password",      protect, changePassword);     // PUT  /api/users/me/password
router.post("/logout",          protect, logoutUser);         // POST /api/users/logout
router.post("/invite",          protect, inviteFriend);       // POST /api/users/invite
router.post("/share-opportunity", protect, shareOpportunity); // POST /api/users/share-opportunity
router.get("/shared",            protect, getSharedOpportunities); // GET /api/users/shared
router.post("/save-opportunity/:id", protect, toggleSaveOpportunity);
router.post("/apply-opportunity/:id", protect, toggleApplyOpportunity);
router.get("/referrals", protect, getMyReferrals);
router.get("/admin/opportunity-shares", protect, authorizeRoles("admin"), getAdminOpportunityShares);

// ── Reminders & Calendar ────────────────────────
router.get("/reminders", protect, getUserReminders);
router.post("/reminders", protect, addReminder);
router.delete("/reminders/:id", protect, deleteReminder);
router.put("/reminders/:id/toggle", protect, toggleReminder);

// ── Admin ───────────────────────────────────────
router.get("/",          protect, authorizeRoles("admin"), getAllUsers);
router.get("/admin/mentors", protect, authorizeRoles("admin"), getAdminMentors);
router.get("/submissions", protect, authorizeRoles("admin"), getAllSubmissions);
router.put("/submissions/status", protect, authorizeRoles("admin"), updateSubmissionStatus);
router.put("/:id/status", protect, authorizeRoles("admin"), updateUserStatus);

module.exports = router;
