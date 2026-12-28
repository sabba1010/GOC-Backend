const jwt = require("jsonwebtoken");
const User = require("../models/User");
const Opportunity = require("../models/Opportunity");
const MentorSession = require("../models/MentorSession");
const {
  ensureUserSubscriptionFresh,
  expireOverdueSubscriptions,
} = require("../services/subscriptionExpiryService");
const {
  tryAutoSyncExtensionAccount,
  extLogin,
  extGetCurrentUser,
} = require("../services/gocExtensionService");
const { formatOpportunityMedia } = require("./opportunityController");

async function generateUniqueUsername(baseInput) {
  const cleaned =
    String(baseInput || "student")
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, "")
      .slice(0, 20) || "student";
  let candidate = cleaned;
  let counter = 1;
  while (await User.exists({ username: candidate })) {
    candidate = `${cleaned}${counter}`;
    counter += 1;
  }
  return candidate;
}

// ── Generate JWT ───────────────────────────────
const generateToken = (id, role) => {
  return jwt.sign({ id, role }, process.env.JWT_SECRET, { expiresIn: "7d" });
};

// ──────────────────────────────────────────────
// @route   POST /api/users/register
// @desc    Register new user
// @access  Public
// ──────────────────────────────────────────────
const registerUser = async (req, res) => {
  try {
    const { name, username, email, password, role, referralCode } = req.body;

    if (!name || !username || !email || !password) {
      return res.status(400).json({ message: "All fields are required" });
    }

    const allowedPublicRoles = ["student", "mentor"];
    if (role && !allowedPublicRoles.includes(role)) {
      return res.status(403).json({ message: "Admin accounts cannot be created from signup" });
    }

    if (await User.findOne({ email })) {
      return res.status(400).json({ message: "Email already registered" });
    }
    if (await User.findOne({ username })) {
      return res.status(400).json({ message: "Username already taken" });
    }

    const normalizedReferralCode = String(referralCode || "").trim().toLowerCase();
    let referrer = null;
    if (normalizedReferralCode) {
      referrer = await User.findOne({ username: normalizedReferralCode }).select("_id");
      if (!referrer) {
        return res.status(400).json({ message: "Referral code is not valid" });
      }
    }

    const user = await User.create({
      name,
      username,
      email,
      password,
      role: role || "student",
      referredBy: referrer?._id || null,
      referredByCode: referrer ? normalizedReferralCode : "",
    });

    if (referrer) {
      await User.findByIdAndUpdate(referrer._id, {
        $push: {
          invites: {
            email,
            name,
            referredUser: user._id,
            status: "accepted",
            createdAt: new Date(),
          },
        },
      });
    }

    // Best-effort auto-link with GOC Extension backend (never blocks website signup)
    await tryAutoSyncExtensionAccount(user, {
      email: user.email,
      password,
      name: user.name,
      allowRegister: true,
    });

    res.status(201).json({
      success: true,
      message: "Account created successfully",
      token: generateToken(user._id, user.role),
      user: {
        id: user._id,
        name: user.name,
        username: user.username,
        email: user.email,
        role: user.role,
        avatar: user.avatar,
        bio: user.bio,
      },
    });
  } catch (error) {
    console.error("Register error:", error.message);
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   POST /api/users/login
// @desc    Login & return JWT
// @access  Public
// ──────────────────────────────────────────────
const loginUser = async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ message: "Email and password are required" });
    }

    const identifier = email.trim().toLowerCase();
    let user = await User.findOne({
      $or: [{ email: identifier }, { username: identifier }],
    });
    let passwordMatches = user ? await user.matchPassword(password) : false;

    // Fallback: If user signed up in the GOC Chrome Extension (or reset their password there),
    // verify against the Extension GraphQL login API and auto-provision/link their Website account.
    if ((!user || !passwordMatches) && identifier.includes("@")) {
      // Never allow external Extension auth to override a Website Admin account password
      const canFallbackForUser = !user || user.role !== "admin";
      if (canFallbackForUser) {
        try {
          const extRes = await extLogin({ email: identifier, password }, 6000);
          if (extRes && extRes.token && !extRes.error) {
            let extProfile = extRes.user || null;
            try {
              const fullProfile = await extGetCurrentUser(extRes.token);
              if (fullProfile) extProfile = fullProfile;
            } catch {
              // Fallback to login user payload
            }

            if (!user) {
              const rawName = (extProfile?.name || identifier.split("@")[0] || "Student").trim();
              const uniqueUsername = await generateUniqueUsername(identifier.split("@")[0]);
              user = await User.create({
                name: rawName,
                username: uniqueUsername,
                email: identifier,
                password,
                role: "student",
                gocExtension: {
                  connected: true,
                  userId: extProfile?.id || "",
                  name: rawName,
                  email: extProfile?.email || identifier,
                  isAdmin: Boolean(extProfile?.isAdmin),
                  token: extRes.token,
                  connectedAt: new Date(),
                },
              });
              passwordMatches = true;
            } else if (user.status !== "Suspended") {
              user.password = password;
              user.gocExtension = {
                connected: true,
                userId: extProfile?.id || user.gocExtension?.userId || "",
                name: extProfile?.name || user.name,
                email: extProfile?.email || user.email,
                isAdmin: Boolean(extProfile?.isAdmin),
                token: extRes.token,
                connectedAt: new Date(),
              };
              await user.save();
              passwordMatches = true;
            }
          }
        } catch (extErr) {
          console.warn("Extension login fallback skipped:", extErr.message);
        }
      }
    }

    if (!user || !passwordMatches) {
      return res.status(401).json({ message: "Invalid email or password" });
    }

    if (user.status === "Suspended") {
      return res.status(403).json({ message: "Your account has been suspended by the Admin. Please contact support." });
    }

    await ensureUserSubscriptionFresh(user);

    // Best-effort auto-link with GOC Extension backend if not yet connected
    if (!user.gocExtension?.connected) {
      await tryAutoSyncExtensionAccount(user, {
        email: user.email,
        password,
        allowRegister: false,
      });
    }

    res.status(200).json({
      success: true,
      message: "Login successful",
      token: generateToken(user._id, user.role),
      user: {
        id: user._id,
        name: user.name,
        username: user.username,
        email: user.email,
        role: user.role,
        avatar: user.avatar,
        bio: user.bio,
      },
    });
  } catch (error) {
    console.error("Login error:", error.message);
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   GET /api/users/me
// @desc    Get logged-in user profile
// @access  Private
// ──────────────────────────────────────────────
const getMe = async (req, res) => {
  try {
    const user = await User.findById(req.user.id)
      .select("-password")
      .populate("savedOpportunities")
      .populate("appliedOpportunities")
      .populate("applications.opportunity");
    if (!user) return res.status(404).json({ message: "User not found" });
    await ensureUserSubscriptionFresh(user);
    const userObj = user.toObject();
    userObj.hasResourceAccess = user.hasResourceAccess();
    if (Array.isArray(userObj.savedOpportunities)) {
      userObj.savedOpportunities = userObj.savedOpportunities.map((o) =>
        formatOpportunityMedia(o, req)
      );
    }
    if (Array.isArray(userObj.appliedOpportunities)) {
      userObj.appliedOpportunities = userObj.appliedOpportunities.map((o) =>
        formatOpportunityMedia(o, req)
      );
    }
    if (Array.isArray(userObj.applications)) {
      userObj.applications = userObj.applications.map((app) =>
        app && app.opportunity
          ? { ...app, opportunity: formatOpportunityMedia(app.opportunity, req) }
          : app
      );
    }
    res.status(200).json({ success: true, user: userObj });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   PUT /api/users/me
// @desc    Update logged-in user profile
// @access  Private
// ──────────────────────────────────────────────
const VALID_DAYS = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
];
const TIME_24H_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

const validateAvailableSlots = (slots) => {
  if (!Array.isArray(slots)) {
    return { error: "availableSlots must be an array" };
  }

  const sanitized = [];
  const byDay = {};

  for (const slot of slots) {
    if (!slot || typeof slot !== "object") {
      return { error: "Each time slot must be an object" };
    }
    const day = String(slot.day || "").trim();
    const startTime = String(slot.startTime || "").trim();
    const endTime = String(slot.endTime || "").trim();

    if (!VALID_DAYS.includes(day)) {
      return { error: `Invalid day "${day}". Must be Monday through Sunday.` };
    }
    if (!TIME_24H_REGEX.test(startTime) || !TIME_24H_REGEX.test(endTime)) {
      return { error: `Invalid time format on ${day}. Use HH:MM (24-hour).` };
    }
    if (startTime >= endTime) {
      return { error: `End time must be after start time on ${day}.` };
    }

    const rawMaxStudents =
      slot.maxStudents !== undefined && slot.maxStudents !== null && slot.maxStudents !== ""
        ? Number(slot.maxStudents)
        : 1;
    if (!Number.isInteger(rawMaxStudents) || rawMaxStudents < 1 || rawMaxStudents > 100) {
      return {
        error: `Max students for slot on ${day} must be a whole number between 1 and 100.`,
      };
    }

    if (!byDay[day]) byDay[day] = [];
    byDay[day].push({ startTime, endTime });
    sanitized.push({ day, startTime, endTime, maxStudents: rawMaxStudents });
  }

  // Check overlapping slots per day
  for (const [day, daySlots] of Object.entries(byDay)) {
    daySlots.sort((a, b) => a.startTime.localeCompare(b.startTime));
    for (let i = 1; i < daySlots.length; i++) {
      if (daySlots[i].startTime < daySlots[i - 1].endTime) {
        return {
          error: `Overlapping time slots on ${day} (${daySlots[i - 1].startTime}-${daySlots[i - 1].endTime} and ${daySlots[i].startTime}-${daySlots[i].endTime}).`,
        };
      }
    }
  }

  // Sort cleanly by day order then start time
  sanitized.sort((a, b) => {
    const dayDiff = VALID_DAYS.indexOf(a.day) - VALID_DAYS.indexOf(b.day);
    return dayDiff !== 0 ? dayDiff : a.startTime.localeCompare(b.startTime);
  });

  return { slots: sanitized };
};

const getUtcWeekStartIso = (dateInput) => {
  const d = new Date(dateInput);
  const utcDay = d.getUTCDay(); // 0=Sun..6=Sat
  const diffToMon = (utcDay + 6) % 7; // Mon=0..Sun=6
  const mon = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diffToMon)
  );
  return mon.toISOString().split("T")[0];
};

const validateMentorCapacity = (cap) => {
  if (!cap || typeof cap !== "object") {
    return { error: "mentorCapacity must be an object" };
  }

  const parseLimit = (val, fieldName, maxVal, defaultVal) => {
    if (val === undefined || val === null || val === "") return { value: defaultVal };
    const n = Number(val);
    if (!Number.isInteger(n) || n < 0 || n > maxVal) {
      return { error: `${fieldName} must be a whole number between 0 (unlimited) and ${maxVal}` };
    }
    return { value: n };
  };

  const daily = parseLimit(cap.maxSessionsPerDay, "Max sessions per day", 50, 3);
  if (daily.error) return { error: daily.error };

  const weekly = parseLimit(cap.maxSessionsPerWeek, "Max sessions per week", 200, 10);
  if (weekly.error) return { error: weekly.error };

  const students = parseLimit(cap.maxActiveStudents, "Max active students", 500, 10);
  if (students.error) return { error: students.error };

  if (daily.value > 0 && weekly.value > 0 && weekly.value < daily.value) {
    return { error: "Weekly session limit cannot be less than daily session limit" };
  }

  const acceptingBookings =
    cap.acceptingBookings !== undefined ? Boolean(cap.acceptingBookings) : true;

  return {
    capacity: {
      maxSessionsPerDay: daily.value,
      maxSessionsPerWeek: weekly.value,
      maxActiveStudents: students.value,
      acceptingBookings,
    },
  };
};

const updateMe = async (req, res) => {
  try {
    const {
      name,
      bio,
      description,
      avatar,
      jobTitle,
      company,
      education,
      professionalExperience,
      expertise,
      linkedinUrl,
      school,
      email,
      certificates,
      customFields,
      availableSlots,
      timezone,
      mentorCapacity,
    } = req.body;
    const updates = {};

    if (name !== undefined) {
      const trimmedName = String(name).trim();
      if (!trimmedName) {
        return res.status(400).json({ message: "Name cannot be empty" });
      }
      updates.name = trimmedName;
    }

    const nextBio = bio !== undefined ? bio : description;
    if (nextBio !== undefined) {
      updates.bio = String(nextBio).trim();
    }

    if (avatar !== undefined) {
      updates.avatar = String(avatar);
    }

    if (jobTitle !== undefined) {
      updates.jobTitle = String(jobTitle).trim();
    }

    if (company !== undefined) {
      updates.company = String(company).trim();
    }

    if (education !== undefined) {
      updates.education = String(education).trim();
    }

    if (professionalExperience !== undefined) {
      updates.professionalExperience = String(professionalExperience).trim();
    }

    if (expertise !== undefined) {
      let tags = [];
      if (Array.isArray(expertise)) {
        tags = expertise;
      } else if (typeof expertise === "string") {
        tags = expertise.split(",");
      }
      const cleaned = Array.from(
        new Set(
          tags
            .map((t) => String(t).trim())
            .filter(Boolean)
            .slice(0, 20)
        )
      );
      updates.expertise = cleaned;
    }

    if (linkedinUrl !== undefined) {
      const cleanLinkedin = String(linkedinUrl).trim();
      if (cleanLinkedin) {
        const normalizedUrl = /^https?:\/\//i.test(cleanLinkedin)
          ? cleanLinkedin
          : `https://${cleanLinkedin}`;
        if (!/^https?:\/\/([a-z0-9-]+\.)*linkedin\.com(\/.*)?$/i.test(normalizedUrl)) {
          return res.status(400).json({
            message: "Please enter a valid LinkedIn profile URL (e.g. https://linkedin.com/in/your-name)",
          });
        }
        updates.linkedinUrl = normalizedUrl;
      } else {
        updates.linkedinUrl = "";
      }
    }

    if (school !== undefined) {
      updates.school = String(school).trim();
    }

    if (timezone !== undefined) {
      updates.timezone = String(timezone).trim() || "UTC";
    }

    if (availableSlots !== undefined) {
      const validation = validateAvailableSlots(availableSlots);
      if (validation.error) {
        return res.status(400).json({ message: validation.error });
      }
      updates.availableSlots = validation.slots;
    }

    if (mentorCapacity !== undefined) {
      const capValidation = validateMentorCapacity(mentorCapacity);
      if (capValidation.error) {
        return res.status(400).json({ message: capValidation.error });
      }
      updates.mentorCapacity = capValidation.capacity;
    }

    if (certificates !== undefined) {
      updates.certificates = certificates;
    }

    if (customFields !== undefined) {
      updates.customFields = customFields;
    }

    // Check if email is being changed and is already in use
    if (email !== undefined) {
      const cleanEmail = String(email).trim().toLowerCase();
      if (cleanEmail && cleanEmail !== req.user.email) {
        const existingUser = await User.findOne({ email: cleanEmail });
        if (existingUser && existingUser._id.toString() !== req.user.id) {
          return res.status(400).json({ message: "Email is already taken" });
        }
        updates.email = cleanEmail;
      }
    }

    const user = await User.findByIdAndUpdate(
      req.user.id,
      { $set: updates },
      { new: true, runValidators: true }
    ).select("-password");

    res.status(200).json({ success: true, user });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   PUT /api/users/me/availability
// @desc    Update logged-in mentor's available time slots, timezone & capacity
// @access  Private
// ──────────────────────────────────────────────
const updateAvailability = async (req, res) => {
  try {
    const { availableSlots, timezone, mentorCapacity } = req.body;
    const updates = {};

    if (availableSlots !== undefined) {
      const validation = validateAvailableSlots(availableSlots);
      if (validation.error) {
        return res.status(400).json({ message: validation.error });
      }
      updates.availableSlots = validation.slots;
    }

    if (timezone !== undefined) {
      updates.timezone = String(timezone).trim() || "UTC";
    }

    if (mentorCapacity !== undefined) {
      const capValidation = validateMentorCapacity(mentorCapacity);
      if (capValidation.error) {
        return res.status(400).json({ message: capValidation.error });
      }
      updates.mentorCapacity = capValidation.capacity;
    }

    const user = await User.findByIdAndUpdate(
      req.user.id,
      { $set: updates },
      { new: true, runValidators: true }
    ).select("-password");

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    res.status(200).json({
      success: true,
      message: "Availability and capacity updated successfully",
      availableSlots: user.availableSlots,
      timezone: user.timezone,
      mentorCapacity: user.mentorCapacity,
      user,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   PUT /api/users/me/password
// @desc    Change logged-in user's password
// @access  Private
// ──────────────────────────────────────────────
const changePassword = async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ message: "Current password and new password are required" });
    }

    if (String(newPassword).length < 6) {
      return res.status(400).json({ message: "New password must be at least 6 characters" });
    }

    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const isMatch = await user.matchPassword(currentPassword);
    if (!isMatch) {
      return res.status(400).json({ message: "Current password is incorrect" });
    }

    if (currentPassword === newPassword) {
      return res.status(400).json({ message: "New password must be different from current password" });
    }

    user.password = newPassword;
    await user.save();

    res.status(200).json({ success: true, message: "Password updated successfully" });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   GET /api/users/mentors
// @desc    Get active mentors directory
// @access  Public
// ──────────────────────────────────────────────
const getMentors = async (req, res) => {
  try {
    const mentors = await User.find({ role: "mentor", status: "Active" })
      .select(
        "name username avatar role school bio jobTitle company education professionalExperience expertise linkedinUrl availableSlots timezone mentorCapacity createdAt"
      )
      .sort({ createdAt: -1 })
      .lean();

    const todayUtc = new Date();
    todayUtc.setUTCHours(0, 0, 0, 0);
    const currentWeekKey = getUtcWeekStartIso(todayUtc);
    const todayKey = todayUtc.toISOString().split("T")[0];

    // Fetch all upcoming active sessions for these mentors in a single query
    const mentorIds = mentors.map((m) => m._id);
    const [activeSessions, completedAndRated] = await Promise.all([
      MentorSession.find({
        mentor: { $in: mentorIds },
        status: { $in: ["Pending", "Accepted"] },
        sessionDate: { $gte: todayUtc },
      })
        .select("mentor student day startTime endTime sessionDate status")
        .lean(),
      MentorSession.find({
        mentor: { $in: mentorIds },
        $or: [{ status: "Completed" }, { rating: { $gte: 1 } }],
      })
        .select("mentor status rating")
        .lean(),
    ]);

    const sessionsByMentor = new Map();
    for (const s of activeSessions) {
      const mId = s.mentor.toString();
      if (!sessionsByMentor.has(mId)) sessionsByMentor.set(mId, []);
      sessionsByMentor.get(mId).push(s);
    }

    const completedCountByMentor = new Map();
    const ratingsByMentor = new Map();
    for (const s of completedAndRated) {
      const mId = s.mentor.toString();
      if (s.status === "Completed") {
        completedCountByMentor.set(mId, (completedCountByMentor.get(mId) || 0) + 1);
      }
      if (typeof s.rating === "number" && s.rating >= 1 && s.rating <= 5) {
        if (!ratingsByMentor.has(mId)) ratingsByMentor.set(mId, []);
        ratingsByMentor.get(mId).push(s.rating);
      }
    }

    const enrichedMentors = mentors.map((mentor) => {
      const mId = mentor._id.toString();
      const mSessions = sessionsByMentor.get(mId) || [];
      const cap = {
        maxSessionsPerDay: mentor.mentorCapacity?.maxSessionsPerDay ?? 3,
        maxSessionsPerWeek: mentor.mentorCapacity?.maxSessionsPerWeek ?? 10,
        maxActiveStudents: mentor.mentorCapacity?.maxActiveStudents ?? 10,
        acceptingBookings: mentor.mentorCapacity?.acceptingBookings ?? true,
      };

      const dailySlotSets = {};
      const weeklySlotSets = {};
      const studentIdSet = new Set();
      const slotBookingCounts = {};
      const upcomingBookedSlots = [];

      for (const s of mSessions) {
        const dIso = new Date(s.sessionDate).toISOString().split("T")[0];
        const wIso = getUtcWeekStartIso(s.sessionDate);
        const slotKey = `${dIso}|${s.startTime}|${s.endTime}`;

        if (!dailySlotSets[dIso]) dailySlotSets[dIso] = new Set();
        dailySlotSets[dIso].add(slotKey);

        if (!weeklySlotSets[wIso]) weeklySlotSets[wIso] = new Set();
        weeklySlotSets[wIso].add(slotKey);

        const sid = s.student.toString();
        studentIdSet.add(sid);

        if (!slotBookingCounts[slotKey]) {
          slotBookingCounts[slotKey] = { count: 0, studentIds: [] };
        }
        slotBookingCounts[slotKey].count += 1;
        if (!slotBookingCounts[slotKey].studentIds.includes(sid)) {
          slotBookingCounts[slotKey].studentIds.push(sid);
        }

        upcomingBookedSlots.push({
          sessionDate: dIso,
          day: s.day,
          startTime: s.startTime,
          endTime: s.endTime,
        });
      }

      const dailyCounts = {};
      for (const [k, set] of Object.entries(dailySlotSets)) {
        dailyCounts[k] = set.size;
      }
      const weeklyCounts = {};
      for (const [k, set] of Object.entries(weeklySlotSets)) {
        weeklyCounts[k] = set.size;
      }

      const mRatings = ratingsByMentor.get(mId) || [];
      const averageRating =
        mRatings.length > 0
          ? Number(
            (mRatings.reduce((sum, r) => sum + r, 0) / mRatings.length).toFixed(1)
          )
          : null;

      return {
        ...mentor,
        availableSlots: (mentor.availableSlots || []).map((sl) => ({
          ...sl,
          maxStudents: sl.maxStudents ?? 1,
        })),
        mentorCapacity: cap,
        ratingStats: {
          average: averageRating,
          totalReviews: mRatings.length,
        },
        completedSessionsCount: completedCountByMentor.get(mId) || 0,
        capacityStats: {
          todaySessions: dailyCounts[todayKey] || 0,
          thisWeekSessions: weeklyCounts[currentWeekKey] || 0,
          activeStudentsCount: studentIdSet.size,
          activeStudentIds: Array.from(studentIdSet),
          dailyCounts,
          weeklyCounts,
          slotBookingCounts,
          upcomingBookedSlots,
        },
      };
    });

    res.status(200).json({
      success: true,
      count: enrichedMentors.length,
      mentors: enrichedMentors,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   GET /api/users/mentors/:id
// @desc    Get single mentor full profile with live availability & capacity stats
// @access  Public
// ──────────────────────────────────────────────
const getMentorById = async (req, res) => {
  try {
    const mentor = await User.findOne({
      _id: req.params.id,
      role: "mentor",
      status: "Active",
    })
      .select(
        "name username avatar role school bio jobTitle company education professionalExperience expertise linkedinUrl availableSlots timezone mentorCapacity createdAt"
      )
      .lean();

    if (!mentor) {
      return res.status(404).json({ message: "Mentor not found" });
    }

    const todayUtc = new Date();
    todayUtc.setUTCHours(0, 0, 0, 0);
    const currentWeekKey = getUtcWeekStartIso(todayUtc);
    const todayKey = todayUtc.toISOString().split("T")[0];

    const activeSessions = await MentorSession.find({
      mentor: mentor._id,
      status: { $in: ["Pending", "Accepted"] },
      sessionDate: { $gte: todayUtc },
    })
      .select("student day startTime endTime sessionDate status")
      .lean();

    const [acceptedTotal, completedTotal, ratedSessions] = await Promise.all([
      MentorSession.countDocuments({
        mentor: mentor._id,
        status: "Accepted",
      }),
      MentorSession.countDocuments({
        mentor: mentor._id,
        status: "Completed",
      }),
      MentorSession.find({
        mentor: mentor._id,
        rating: { $gte: 1 },
      })
        .select("rating review topic ratedAt student")
        .populate("student", "name avatar")
        .sort({ ratedAt: -1 })
        .limit(50)
        .lean(),
    ]);

    const breakdown = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
    for (const s of ratedSessions) {
      if (breakdown[s.rating] !== undefined) {
        breakdown[s.rating] += 1;
      }
    }

    const averageRating =
      ratedSessions.length > 0
        ? Number(
          (
            ratedSessions.reduce((sum, s) => sum + s.rating, 0) /
            ratedSessions.length
          ).toFixed(1)
        )
        : null;

    const cap = {
      maxSessionsPerDay: mentor.mentorCapacity?.maxSessionsPerDay ?? 3,
      maxSessionsPerWeek: mentor.mentorCapacity?.maxSessionsPerWeek ?? 10,
      maxActiveStudents: mentor.mentorCapacity?.maxActiveStudents ?? 10,
      acceptingBookings: mentor.mentorCapacity?.acceptingBookings ?? true,
    };

    const dailySlotSets = {};
    const weeklySlotSets = {};
    const studentIdSet = new Set();
    const slotBookingCounts = {};
    const upcomingBookedSlots = [];

    for (const s of activeSessions) {
      const dIso = new Date(s.sessionDate).toISOString().split("T")[0];
      const wIso = getUtcWeekStartIso(s.sessionDate);
      const slotKey = `${dIso}|${s.startTime}|${s.endTime}`;

      if (!dailySlotSets[dIso]) dailySlotSets[dIso] = new Set();
      dailySlotSets[dIso].add(slotKey);

      if (!weeklySlotSets[wIso]) weeklySlotSets[wIso] = new Set();
      weeklySlotSets[wIso].add(slotKey);

      const sid = s.student.toString();
      studentIdSet.add(sid);

      if (!slotBookingCounts[slotKey]) {
        slotBookingCounts[slotKey] = { count: 0, studentIds: [] };
      }
      slotBookingCounts[slotKey].count += 1;
      if (!slotBookingCounts[slotKey].studentIds.includes(sid)) {
        slotBookingCounts[slotKey].studentIds.push(sid);
      }

      upcomingBookedSlots.push({
        sessionDate: dIso,
        day: s.day,
        startTime: s.startTime,
        endTime: s.endTime,
      });
    }

    const dailyCounts = {};
    for (const [k, set] of Object.entries(dailySlotSets)) dailyCounts[k] = set.size;
    const weeklyCounts = {};
    for (const [k, set] of Object.entries(weeklySlotSets)) weeklyCounts[k] = set.size;

    res.status(200).json({
      success: true,
      mentor: {
        ...mentor,
        availableSlots: (mentor.availableSlots || []).map((sl) => ({
          ...sl,
          maxStudents: sl.maxStudents ?? 1,
        })),
        mentorCapacity: cap,
        ratingStats: {
          average: averageRating,
          totalReviews: ratedSessions.length,
          breakdown,
        },
        completedSessionsCount: completedTotal,
        recentReviews: ratedSessions,
        capacityStats: {
          todaySessions: dailyCounts[todayKey] || 0,
          thisWeekSessions: weeklyCounts[currentWeekKey] || 0,
          activeStudentsCount: studentIdSet.size,
          activeStudentIds: Array.from(studentIdSet),
          acceptedSessionsTotal: acceptedTotal,
          dailyCounts,
          weeklyCounts,
          slotBookingCounts,
          upcomingBookedSlots,
        },
      },
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   POST /api/users/logout
// @desc    Logout user
// @access  Private
// ──────────────────────────────────────────────
const logoutUser = async (req, res) => {
  res.status(200).json({
    success: true,
    message: "Logged out. Please delete token from client.",
  });
};

// ──────────────────────────────────────────────
// @route   GET /api/users
// @desc    Get all users (Admin only)
// @access  Private/Admin
// ──────────────────────────────────────────────
const getAllUsers = async (req, res) => {
  try {
    if (req.query.summary === "true") {
      const [count, mentorsCount] = await Promise.all([
        User.countDocuments({ role: { $ne: "admin" } }),
        User.countDocuments({ role: "mentor" }),
      ]);
      return res.status(200).json({ success: true, count, mentorsCount });
    }

    await expireOverdueSubscriptions();
    const users = await User.find({ role: { $ne: "admin" } })
      .select("-password -certificates -reminders -applications")
      .populate("referredBy", "name username email")
      .lean();
    res.status(200).json({ success: true, count: users.length, users });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

const getMyReferrals = async (req, res) => {
  try {
    const referrals = await User.find({ referredBy: req.user._id })
      .select("name username email createdAt")
      .sort({ createdAt: -1 })
      .lean();
    res.status(200).json({ success: true, referrals });
  } catch (error) {
    res.status(500).json({ message: "Failed to load referrals", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   PUT /api/users/:id/status
// @desc    Update user status (Active/Suspended)
// @access  Private/Admin
// ──────────────────────────────────────────────
const updateUserStatus = async (req, res) => {
  try {
    const { status } = req.body;
    if (!["Active", "Suspended"].includes(status)) {
      return res.status(400).json({ message: "Invalid status value" });
    }

    const user = await User.findById(req.params.id);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    // Prevent changing admin status if it's the main admin
    if (user.role === "admin" && user.email === "admin@girlsoncampus.org") {
      return res.status(403).json({ message: "Cannot suspend super admin" });
    }

    user.status = status;
    await user.save();

    res.status(200).json({ success: true, message: `User status updated to ${status}`, user });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   POST /api/users/save-opportunity/:id
// @desc    Toggle saving an opportunity
// @access  Private
// ──────────────────────────────────────────────
const toggleSaveOpportunity = async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: "User not found" });

    const oppId = req.params.id;
    const isSaved = user.savedOpportunities.includes(oppId);

    if (isSaved) {
      user.savedOpportunities = user.savedOpportunities.filter(
        (id) => id.toString() !== oppId
      );
    } else {
      user.savedOpportunities.push(oppId);
    }

    await user.save();
    res.status(200).json({ success: true, savedOpportunities: user.savedOpportunities });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   POST /api/users/apply-opportunity/:id
// @desc    Toggle applying to an opportunity
// @access  Private
// ──────────────────────────────────────────────
const toggleApplyOpportunity = async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: "User not found" });

    const oppId = req.params.id;
    const { note } = req.body || {};
    const isApplied = user.appliedOpportunities.some((id) => id.toString() === oppId);

    if (isApplied) {
      user.appliedOpportunities = user.appliedOpportunities.filter(
        (id) => id.toString() !== oppId
      );
      if (user.applications) {
        user.applications = user.applications.filter(
          (app) => app.opportunity && app.opportunity.toString() !== oppId
        );
      }
    } else {
      user.appliedOpportunities.push(oppId);
      if (!user.applications) user.applications = [];
      user.applications.push({
        opportunity: oppId,
        status: "Pending",
        note: note || "",
        appliedAt: new Date(),
      });
    }

    await user.save();
    res.status(200).json({ success: true, appliedOpportunities: user.appliedOpportunities });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   GET /api/users/submissions
// @desc    Get all student submissions for Admin review
// @access  Private/Admin
// ──────────────────────────────────────────────
const getAllSubmissions = async (req, res) => {
  try {
    if (req.query.countOnly === "true") {
      const users = await User.find({
        appliedOpportunities: { $exists: true, $not: { $size: 0 } },
      })
        .select("applications.opportunity appliedOpportunities")
        .populate("applications.opportunity", "_id")
        .populate("appliedOpportunities", "_id")
        .lean();
      const count = users.reduce((total, user) => {
        if (user.applications?.length) {
          return (
            total +
            user.applications.filter((application) => application.opportunity?._id)
              .length
          );
        }
        return (
          total + (user.appliedOpportunities || []).filter((opportunity) => opportunity?._id)
            .length
        );
      }, 0);

      return res.status(200).json({ success: true, count });
    }

    const users = await User.find({
      appliedOpportunities: { $exists: true, $not: { $size: 0 } }
    })
      .populate({
        path: "appliedOpportunities",
        select: "title category organization deadline",
      })
      .populate({
        path: "applications.opportunity",
        select: "title category organization deadline",
      })
      .select("-password -certificates -avatar");

    let submissions = [];
    users.forEach(user => {
      if (user.applications && user.applications.length > 0) {
        user.applications.forEach(app => {
          if (app.opportunity) {
            const opp = app.opportunity;
            submissions.push({
              id: `${user._id}_${opp._id}`,
              userId: user._id,
              opportunityId: opp._id,
              user: {
                id: user._id,
                name: user.name,
                email: user.email,
                school: user.school,
                certificates: user.certificates,
                customFields: user.customFields,
                avatar: user.avatar,
                bio: user.bio,
                username: user.username
              },
              opportunity: {
                id: opp._id,
                title: opp.title,
                category: opp.category || "General",
                organization: opp.organization || "",
                deadline: opp.deadline || "No deadline specified",
                image: opp.image || ""
              },
              status: app.status || "Pending",
              note: app.note || "",
              appliedAt: app.appliedAt || user.updatedAt
            });
          }
        });
      } else if (user.appliedOpportunities && user.appliedOpportunities.length > 0) {
        user.appliedOpportunities.forEach(opp => {
          if (opp && opp._id) {
            submissions.push({
              id: `${user._id}_${opp._id}`,
              userId: user._id,
              opportunityId: opp._id,
              user: {
                id: user._id,
                name: user.name,
                email: user.email,
                school: user.school,
                certificates: user.certificates,
                customFields: user.customFields,
                avatar: user.avatar,
                bio: user.bio,
                username: user.username
              },
              opportunity: {
                id: opp._id,
                title: opp.title,
                category: opp.category || "General",
                organization: opp.organization || "",
                deadline: opp.deadline || "No deadline specified",
                image: opp.image || ""
              },
              status: "Pending",
              note: "",
              appliedAt: user.updatedAt
            });
          }
        });
      }
    });

    res.status(200).json({ success: true, submissions });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   PUT /api/users/submissions/status
// @desc    Update submission status (Pending/Approved/Rejected)
// @access  Private/Admin
// ──────────────────────────────────────────────
const updateSubmissionStatus = async (req, res) => {
  try {
    const { userId, opportunityId, status } = req.body;

    if (!userId || !opportunityId || !status) {
      return res.status(400).json({ message: "userId, opportunityId, and status are required" });
    }

    if (!["Pending", "Approved", "Rejected"].includes(status)) {
      return res.status(400).json({ message: "Status must be Pending, Approved, or Rejected" });
    }

    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ message: "User not found" });

    if (!user.applications) user.applications = [];

    const existingAppIndex = user.applications.findIndex(
      (app) => app.opportunity && app.opportunity.toString() === opportunityId
    );

    if (existingAppIndex > -1) {
      user.applications[existingAppIndex].status = status;
    } else {
      user.applications.push({
        opportunity: opportunityId,
        status: status,
        appliedAt: new Date(),
      });
    }

    // Fetch opportunity details for notification text
    const opportunity = await Opportunity.findById(opportunityId);
    const oppTitle = opportunity ? opportunity.title : "Opportunity";

    let noteMessage = `Your application status for "${oppTitle}" has been updated to ${status}.`;
    if (status === "Approved") {
      noteMessage = `Congratulations! Your application for "${oppTitle}" has been Approved! 🎉`;
    } else if (status === "Rejected") {
      noteMessage = `Your application for "${oppTitle}" was updated to Rejected.`;
    }

    const notificationItem = {
      title: `Application ${status}: ${oppTitle}`,
      date: new Date(),
      opportunityId: opportunityId,
      type: "application_status",
      notes: noteMessage,
      isCompleted: false,
    };

    if (!user.reminders) user.reminders = [];
    user.reminders.unshift(notificationItem);

    await user.save();

    // Emit real-time Socket notification to user
    try {
      const { getIO } = require("../socket/chatSocket");
      const io = getIO();
      if (io) {
        io.to(`user_${user._id.toString()}`).emit("notification:new", {
          title: notificationItem.title,
          status: status,
          opportunityTitle: oppTitle,
          notes: noteMessage,
          createdAt: new Date(),
        });
      }
    } catch (socketErr) {
      console.error("Socket emit notification error:", socketErr);
    }

    res.status(200).json({ success: true, message: `Submission status updated to ${status}` });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   GET /api/users/reminders
// @desc    Get user personal reminders & opportunity deadlines
// @access  Private
// ──────────────────────────────────────────────
const getUserReminders = async (req, res) => {
  try {
    const userQuery = User.findById(req.user.id).select(
      "reminders savedOpportunities appliedOpportunities"
    );
    const user =
      req.query.summary === "true"
        ? await userQuery
            .populate({ path: "savedOpportunities", select: "deadline" })
            .populate({ path: "appliedOpportunities", select: "deadline" })
        : await userQuery
            .populate("savedOpportunities")
            .populate("appliedOpportunities");

    if (!user) return res.status(404).json({ message: "User not found" });

    const savedOpps = (user.savedOpportunities || []).filter(Boolean);
    const appliedOpps = (user.appliedOpportunities || []).filter(Boolean);

    if (req.query.summary === "true") {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const upcomingReminders = (user.reminders || []).filter(
        (reminder) => new Date(reminder.date) >= today && !reminder.isCompleted
      ).length;
      const upcomingDeadlines = [...savedOpps, ...appliedOpps].filter(
        (opportunity) =>
          opportunity.deadline && new Date(opportunity.deadline) >= today
      ).length;

      return res.status(200).json({
        success: true,
        savedCount: savedOpps.length,
        appliedCount: appliedOpps.length,
        calendarCount: upcomingReminders + upcomingDeadlines,
      });
    }

    res.status(200).json({
      success: true,
      reminders: user.reminders || [],
      savedOpportunities: savedOpps,
      appliedOpportunities: appliedOpps,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   POST /api/users/reminders
// @desc    Add a reminder
// @access  Private
// ──────────────────────────────────────────────
const addReminder = async (req, res) => {
  try {
    const { title, date, opportunityId, type, notes } = req.body;

    if (!title || !date) {
      return res.status(400).json({ message: "Title and date are required" });
    }

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: "User not found" });

    const newReminder = {
      title,
      date: new Date(date),
      opportunityId: opportunityId || null,
      type: type || "personal_reminder",
      notes: notes || "",
      isCompleted: false,
    };

    user.reminders.push(newReminder);
    await user.save();

    res.status(201).json({ success: true, reminders: user.reminders });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   DELETE /api/users/reminders/:id
// @desc    Delete a reminder
// @access  Private
// ──────────────────────────────────────────────
const deleteReminder = async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: "User not found" });

    user.reminders = user.reminders.filter(
      (r) => r._id.toString() !== req.params.id
    );

    await user.save();
    res.status(200).json({ success: true, reminders: user.reminders });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   PUT /api/users/reminders/:id/toggle
// @desc    Toggle reminder completion
// @access  Private
// ──────────────────────────────────────────────
const toggleReminder = async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: "User not found" });

    const reminder = user.reminders.id(req.params.id);
    if (!reminder) return res.status(404).json({ message: "Reminder not found" });

    reminder.isCompleted = !reminder.isCompleted;
    await user.save();

    res.status(200).json({ success: true, reminders: user.reminders });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   POST /api/users/invite
// @desc    Invite a friend (referral)
// @access  Private
// ──────────────────────────────────────────────
const inviteFriend = async (req, res) => {
  try {
    const { email, name } = req.body;

    if (!email || !name) {
      return res.status(400).json({ message: "Name and email are required" });
    }

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: "User not found" });

    // Check if this email is already registered
    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({ message: "This email is already registered" });
    }

    // Create an invite record
    const inviteCode = Math.random().toString(36).substring(2, 8).toUpperCase();

    const newInvite = {
      email,
      name,
      inviteCode,
      status: "pending",
      createdAt: new Date(),
    };

    if (!user.invites) user.invites = [];
    user.invites.push(newInvite);
    await user.save();

    res.status(201).json({
      success: true,
      message: "Invite sent successfully!",
      inviteCode,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   POST /api/users/share-opportunity
// @desc    Share an opportunity with a friend
// @access  Private
// ──────────────────────────────────────────────
const shareOpportunity = async (req, res) => {
  try {
    const { email, opportunityId, notes } = req.body;
    const recipientEmail = String(email || "").trim().toLowerCase();

    if (!/^\S+@\S+\.\S+$/.test(recipientEmail) || !opportunityId) {
      return res.status(400).json({ message: "A valid email and opportunity are required" });
    }
    if (typeof notes !== "undefined" && (typeof notes !== "string" || notes.length > 500)) {
      return res.status(400).json({ message: "The note must be 500 characters or fewer" });
    }

    const sender = await User.findById(req.user.id);
    if (!sender) return res.status(404).json({ message: "Sender not found" });

    const opportunity = await Opportunity.findOne({ _id: opportunityId, status: "Published" });
    if (!opportunity) return res.status(404).json({ message: "Published opportunity not found" });

    // Find recipient by email
    const recipient = await User.findOne({ email: recipientEmail });
    if (recipient && recipient._id.toString() === sender._id.toString()) {
      return res.status(400).json({ message: "You cannot share an opportunity with yourself" });
    }

    // Record in sender's sent list
    sender.sentOpportunities.push({
      opportunity: opportunityId,
      recipient: recipient ? recipient._id : null,
      recipientEmail,
      notes: notes?.trim() || "",
      sharedAt: new Date(),
    });
    await sender.save();

    // If recipient exists, add to their received list and notify
    if (recipient) {
      recipient.receivedOpportunities.push({
        opportunity: opportunityId,
        sender: sender._id,
        notes: notes || "",
        sharedAt: new Date(),
      });

      // Add notification reminder
      recipient.reminders.unshift({
        title: `${sender.name} shared an opportunity: ${opportunity.title}`,
        date: new Date(),
        opportunityId: opportunityId,
        type: "personal_reminder",
        notes: notes || "Check out this opportunity!",
        isCompleted: false,
      });

      await recipient.save();

      // Socket notification
      try {
        const { getIO } = require("../socket/chatSocket");
        const io = getIO();
        if (io) {
          io.to(`user_${recipient._id.toString()}`).emit("notification:new", {
            title: "New Opportunity Shared",
            message: `${sender.name} shared "${opportunity.title}" with you!`,
            type: "share",
          });
        }
      } catch (err) {
        console.error("Failed to notify friend about shared opportunity:", err.message);
      }
    }

    res.status(200).json({ success: true, message: "Opportunity shared successfully!" });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   GET /api/users/shared
// @desc    Get shared opportunities (received and sent)
// @access  Private
// ──────────────────────────────────────────────
const getSharedOpportunities = async (req, res) => {
  try {
    const normalizedEmail = req.user.email.toLowerCase();
    const [user, pendingShareSenders] = await Promise.all([
      User.findById(req.user.id)
        .populate("receivedOpportunities.opportunity")
        .populate("receivedOpportunities.sender", "name username avatar")
        .populate("sentOpportunities.opportunity")
        .populate("sentOpportunities.recipient", "name username avatar"),
      User.find({
        "sentOpportunities.recipientEmail": new RegExp(`^${normalizedEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
        "sentOpportunities.recipient": null,
      })
        .select("name username avatar sentOpportunities")
        .populate("sentOpportunities.opportunity")
        .lean(),
    ]);

    if (!user) return res.status(404).json({ message: "User not found" });

    const pendingReceived = pendingShareSenders.flatMap((sender) =>
      (sender.sentOpportunities || [])
        .filter((share) => share.recipient == null && share.recipientEmail?.toLowerCase() === normalizedEmail && share.opportunity)
        .map((share) => ({
          _id: share._id,
          opportunity: share.opportunity,
          sender: { _id: sender._id, name: sender.name, username: sender.username, avatar: sender.avatar },
          notes: share.notes,
          sharedAt: share.sharedAt,
        }))
    );

    res.status(200).json({
      success: true,
      received: [...(user.receivedOpportunities || []), ...pendingReceived],
      sent: user.sentOpportunities || [],
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

const getAdminOpportunityShares = async (req, res) => {
  try {
    const senders = await User.find({ "sentOpportunities.0": { $exists: true } })
      .select("name username sentOpportunities")
      .populate("sentOpportunities.opportunity", "title category deadline")
      .populate("sentOpportunities.recipient", "name username email")
      .lean();
    const shares = senders.flatMap((sender) =>
      (sender.sentOpportunities || []).map((share) => ({
        ...share,
        sender: { _id: sender._id, name: sender.name, username: sender.username },
      }))
    );
    shares.sort((a, b) => new Date(b.sharedAt).getTime() - new Date(a.sharedAt).getTime());
    res.status(200).json({ success: true, shares });
  } catch (error) {
    res.status(500).json({ message: "Failed to load opportunity shares", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   GET /api/users/admin/mentors
// @desc    Get all mentors with full profile, schedule, capacity, sessions, stats & reviews (Admin only)
// @access  Private/Admin
// ──────────────────────────────────────────────
const getAdminMentors = async (req, res) => {
  try {
    const mentors = await User.find({ role: "mentor" })
      .select("-password")
      .sort({ createdAt: -1 })
      .lean();

    const mentorIds = mentors.map((m) => m._id);
    const allSessions = await MentorSession.find({
      mentor: { $in: mentorIds },
    })
      .populate("student", "name username email avatar school")
      .sort({ sessionDate: -1, createdAt: -1 })
      .lean();

    const sessionsByMentor = new Map();
    for (const s of allSessions) {
      const mId = s.mentor.toString();
      if (!sessionsByMentor.has(mId)) sessionsByMentor.set(mId, []);
      sessionsByMentor.get(mId).push(s);
    }

    const todayUtc = new Date();
    todayUtc.setUTCHours(0, 0, 0, 0);

    const enriched = mentors.map((mentor) => {
      const mId = mentor._id.toString();
      const mSessions = sessionsByMentor.get(mId) || [];

      const pendingRequests = mSessions.filter((s) => s.status === "Pending").length;
      const acceptedMeetings = mSessions.filter((s) => s.status === "Accepted").length;
      const upcomingSessions = mSessions.filter(
        (s) => s.status === "Accepted" && new Date(s.sessionDate) >= todayUtc
      ).length;
      const completedSessions = mSessions.filter((s) => s.status === "Completed").length;
      const cancelledSessions = mSessions.filter((s) => s.status === "Cancelled").length;
      const rejectedSessions = mSessions.filter((s) => s.status === "Rejected").length;

      const activeStudentIds = new Set(
        mSessions
          .filter(
            (s) =>
              (s.status === "Pending" || s.status === "Accepted") &&
              new Date(s.sessionDate) >= todayUtc
          )
          .map((s) => s.student?._id?.toString())
          .filter(Boolean)
      );

      const reviews = mSessions
        .filter((s) => typeof s.rating === "number" && s.rating >= 1 && s.rating <= 5)
        .sort(
          (a, b) =>
            new Date(b.ratedAt || b.createdAt).getTime() -
            new Date(a.ratedAt || a.createdAt).getTime()
        )
        .map((s) => ({
          _id: s._id,
          rating: s.rating,
          review: s.review || "",
          topic: s.topic,
          ratedAt: s.ratedAt || s.updatedAt,
          student: s.student,
        }));

      const breakdown = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
      for (const r of reviews) {
        if (breakdown[r.rating] !== undefined) breakdown[r.rating] += 1;
      }

      const averageRating =
        reviews.length > 0
          ? Number(
            (
              reviews.reduce((sum, r) => sum + r.rating, 0) / reviews.length
            ).toFixed(1)
          )
          : null;

      return {
        ...mentor,
        availableSlots: (mentor.availableSlots || []).map((sl) => ({
          ...sl,
          maxStudents: sl.maxStudents ?? 1,
        })),
        mentorCapacity: {
          maxSessionsPerDay: mentor.mentorCapacity?.maxSessionsPerDay ?? 3,
          maxSessionsPerWeek: mentor.mentorCapacity?.maxSessionsPerWeek ?? 10,
          maxActiveStudents: mentor.mentorCapacity?.maxActiveStudents ?? 10,
          acceptingBookings: mentor.mentorCapacity?.acceptingBookings ?? true,
        },
        overviewStats: {
          totalSessions: mSessions.length,
          pendingRequests,
          acceptedMeetings,
          upcomingSessions,
          completedSessions,
          cancelledSessions,
          rejectedSessions,
          activeStudentsCount: activeStudentIds.size,
          averageRating,
          totalReviews: reviews.length,
          breakdown,
        },
        sessions: mSessions,
        reviews,
      };
    });

    res.status(200).json({
      success: true,
      count: enriched.length,
      mentors: enriched,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

module.exports = {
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
  shareOpportunity,
  getSharedOpportunities,
};
