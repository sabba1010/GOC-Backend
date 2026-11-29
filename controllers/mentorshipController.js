const MentorSession = require("../models/MentorSession");
const User = require("../models/User");

const JS_DAY_TO_NAME = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

const formatTime12h = (time24) => {
  if (!time24 || !time24.includes(":")) return time24 || "";
  const [hStr, mStr] = time24.split(":");
  const h = parseInt(hStr, 10);
  const m = parseInt(mStr, 10);
  if (isNaN(h) || isNaN(m)) return time24;
  const suffix = h >= 12 ? "PM" : "AM";
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return `${hour12}:${String(m).padStart(2, "0")} ${suffix}`;
};

// ──────────────────────────────────────────────
// @route   POST /api/mentorship/book
// @desc    Student books a session in one of mentor's available time slots
// @access  Private
// ──────────────────────────────────────────────
const bookSession = async (req, res) => {
  try {
    const { mentorId, day, startTime, endTime, sessionDate, topic, notes } = req.body;

    if (!mentorId || !day || !startTime || !endTime || !sessionDate || !topic) {
      return res.status(400).json({
        message: "mentorId, day, startTime, endTime, sessionDate, and topic are required",
      });
    }

    if (mentorId.toString() === req.user.id.toString()) {
      return res.status(400).json({ message: "You cannot book a session with yourself" });
    }

    const mentor = await User.findOne({
      _id: mentorId,
      role: "mentor",
      status: "Active",
    }).select("name username email avatar bio availableSlots timezone");

    if (!mentor) {
      return res.status(404).json({ message: "Mentor not found or unavailable" });
    }

    // Verify slot exists in mentor's availableSlots
    const slotExists = (mentor.availableSlots || []).some(
      (s) => s.day === day && s.startTime === startTime && s.endTime === endTime
    );
    if (!slotExists) {
      return res.status(400).json({
        message: "Selected time slot is no longer available in this mentor's schedule",
      });
    }

    const parsedDate = new Date(sessionDate);
    if (isNaN(parsedDate.getTime())) {
      return res.status(400).json({ message: "Invalid session date" });
    }

    // Normalize date to start of UTC day for consistent duplicate checks
    const normalizedDate = new Date(
      Date.UTC(parsedDate.getUTCFullYear(), parsedDate.getUTCMonth(), parsedDate.getUTCDate())
    );
    const todayUtc = new Date();
    todayUtc.setUTCHours(0, 0, 0, 0);
    if (normalizedDate < todayUtc) {
      return res.status(400).json({ message: "Session date cannot be in the past" });
    }

    // Ensure date matches requested day of week
    const actualDayName = JS_DAY_TO_NAME[normalizedDate.getUTCDay()];
    if (actualDayName !== day) {
      return res.status(400).json({
        message: `Selected date (${sessionDate}) is a ${actualDayName}, not a ${day}`,
      });
    }

    // Prevent double-booking the same mentor slot on the same date
    const existingBooking = await MentorSession.findOne({
      mentor: mentorId,
      sessionDate: normalizedDate,
      startTime,
      endTime,
      status: { $in: ["Pending", "Accepted"] },
    });

    if (existingBooking) {
      return res.status(409).json({
        message: "This time slot on the selected date is already booked. Please choose another date or slot.",
      });
    }

    const session = await MentorSession.create({
      mentor: mentorId,
      student: req.user.id,
      day,
      startTime,
      endTime,
      sessionDate: normalizedDate,
      topic: String(topic).trim(),
      notes: notes ? String(notes).trim() : "",
      status: "Pending",
    });

    const populated = await MentorSession.findById(session._id)
      .populate("mentor", "name username email avatar bio timezone")
      .populate("student", "name username email avatar school");

    res.status(201).json({
      success: true,
      message: "Session request sent to mentor!",
      session: populated,
    });
  } catch (error) {
    console.error("Book session error:", error);
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   GET /api/mentorship/my-sessions
// @desc    Get sessions for logged-in mentor or student
// @access  Private
// ──────────────────────────────────────────────
const getMySessions = async (req, res) => {
  try {
    const query =
      req.user.role === "mentor"
        ? { mentor: req.user.id }
        : { student: req.user.id };

    const sessions = await MentorSession.find(query)
      .populate("mentor", "name username email avatar bio timezone")
      .populate("student", "name username email avatar school")
      .sort({ sessionDate: 1, createdAt: -1 });

    res.status(200).json({
      success: true,
      count: sessions.length,
      sessions,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   PUT /api/mentorship/:id/status
// @desc    Mentor accepts/rejects (with optional meeting link/note), or student cancels
// @access  Private
// ──────────────────────────────────────────────
const updateSessionStatus = async (req, res) => {
  try {
    const { status, meetingLink, mentorNote } = req.body;
    const session = await MentorSession.findById(req.params.id)
      .populate("mentor", "name username email avatar timezone")
      .populate("student", "name username email avatar school");

    if (!session) {
      return res.status(404).json({ message: "Session not found" });
    }

    const isMentorOwner = session.mentor._id.toString() === req.user.id.toString();
    const isStudentOwner = session.student._id.toString() === req.user.id.toString();

    if (!isMentorOwner && !isStudentOwner && req.user.role !== "admin") {
      return res.status(403).json({ message: "Not authorized to update this session" });
    }

    if (isStudentOwner && !isMentorOwner) {
      if (status !== "Cancelled") {
        return res.status(403).json({ message: "Students can only cancel their own sessions" });
      }
      session.status = "Cancelled";
      await session.save();
      return res.status(200).json({
        success: true,
        message: "Session cancelled",
        session,
      });
    }

    // Mentor update
    if (status && !["Pending", "Accepted", "Rejected", "Cancelled"].includes(status)) {
      return res.status(400).json({ message: "Invalid status value" });
    }

    const prevStatus = session.status;
    if (status) session.status = status;
    if (meetingLink !== undefined) session.meetingLink = String(meetingLink).trim();
    if (mentorNote !== undefined) session.mentorNote = String(mentorNote).trim();

    await session.save();

    // Sync notification/calendar reminder to Student when Mentor Accepts or Rejects
    if (status && status !== prevStatus && (status === "Accepted" || status === "Rejected")) {
      try {
        const studentDoc = await User.findById(session.student._id);
        if (studentDoc) {
          const timeRange = `${formatTime12h(session.startTime)} – ${formatTime12h(session.endTime)}`;
          const mentorName = session.mentor.name || "Your Mentor";
          let noteText =
            status === "Accepted"
              ? `${mentorName} accepted your mentoring session (${session.day}, ${timeRange}).`
              : `${mentorName} could not accept your mentoring session (${session.day}, ${timeRange}).`;

          if (session.meetingLink) {
            noteText += ` Meeting link: ${session.meetingLink}`;
          }
          if (session.mentorNote) {
            noteText += ` Note: ${session.mentorNote}`;
          }

          const titleText =
            status === "Accepted"
              ? `Mentor Session: ${mentorName} — ${session.topic}`
              : `Session Declined: ${mentorName} — ${session.topic}`;

          if (!studentDoc.reminders) studentDoc.reminders = [];
          studentDoc.reminders.unshift({
            title: titleText,
            date: session.sessionDate,
            type: "personal_reminder",
            notes: noteText,
            isCompleted: false,
          });
          await studentDoc.save();

          try {
            const { getIO } = require("../socket/chatSocket");
            const io = getIO();
            if (io) {
              io.to(`user_${studentDoc._id.toString()}`).emit("notification:new", {
                title: titleText,
                status,
                notes: noteText,
                createdAt: new Date(),
              });
            }
          } catch (socketErr) {
            console.error("Mentorship socket emit error:", socketErr);
          }
        }
      } catch (remErr) {
        console.error("Failed to sync student reminder for mentorship session:", remErr);
      }
    }

    res.status(200).json({
      success: true,
      message: `Session updated to ${session.status}`,
      session,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

module.exports = {
  bookSession,
  getMySessions,
  updateSessionStatus,
};
