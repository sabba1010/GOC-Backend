const MentorSession = require("../models/MentorSession");
const User = require("../models/User");
const {
  createGoogleMeetForSession,
  updateGoogleCalendarEvent,
  deleteGoogleCalendarEvent,
} = require("../services/googleMeetService");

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

const getUtcWeekBounds = (dateInput) => {
  const d = new Date(dateInput);
  const utcDay = d.getUTCDay(); // 0=Sun..6=Sat
  const diffToMon = (utcDay + 6) % 7;
  const weekStart = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diffToMon)
  );
  const weekEnd = new Date(weekStart.getTime() + 7 * 86400000);
  return { weekStart, weekEnd };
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
    }).select("name username email avatar bio availableSlots timezone mentorCapacity");

    if (!mentor) {
      return res.status(404).json({ message: "Mentor not found or unavailable" });
    }

    const cap = {
      maxSessionsPerDay: mentor.mentorCapacity?.maxSessionsPerDay ?? 3,
      maxSessionsPerWeek: mentor.mentorCapacity?.maxSessionsPerWeek ?? 10,
      maxActiveStudents: mentor.mentorCapacity?.maxActiveStudents ?? 10,
      acceptingBookings: mentor.mentorCapacity?.acceptingBookings ?? true,
    };

    if (!cap.acceptingBookings) {
      return res.status(400).json({
        message: "This mentor is currently not accepting new session bookings.",
      });
    }

    // Verify slot exists in mentor's availableSlots
    const matchedSlot = (mentor.availableSlots || []).find(
      (s) => s.day === day && s.startTime === startTime && s.endTime === endTime
    );
    if (!matchedSlot) {
      return res.status(400).json({
        message: "Selected time slot is no longer available in this mentor's schedule",
      });
    }

    const slotMaxStudents = matchedSlot.maxStudents || 1;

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

    // Check existing active bookings for this specific slot on this date
    const slotBookings = await MentorSession.find({
      mentor: mentorId,
      sessionDate: normalizedDate,
      startTime,
      endTime,
      status: { $in: ["Pending", "Accepted"] },
    }).select("student");

    const studentAlreadyBookedSlot = slotBookings.some(
      (b) => b.student.toString() === req.user.id.toString()
    );
    if (studentAlreadyBookedSlot) {
      return res.status(409).json({
        message: "You have already booked this time slot on the selected date.",
      });
    }

    // Enforce per-slot student capacity
    if (slotBookings.length >= slotMaxStudents) {
      return res.status(409).json({
        message: `This time slot is full (${slotBookings.length}/${slotMaxStudents} student${slotMaxStudents === 1 ? "" : "s"} booked) on the selected date. Please choose another date or slot.`,
      });
    }

    const slotAlreadyHasSession = slotBookings.length > 0;

    // Enforce Daily Session Capacity Limit (distinct sessions per day; joining an already-open group slot doesn't add a new session)
    if (cap.maxSessionsPerDay > 0 && !slotAlreadyHasSession) {
      const daySessions = await MentorSession.find({
        mentor: mentorId,
        sessionDate: normalizedDate,
        status: { $in: ["Pending", "Accepted"] },
      }).select("startTime endTime");
      const uniqueDaySlots = new Set(
        daySessions.map((s) => `${s.startTime}|${s.endTime}`)
      );
      if (uniqueDaySlots.size >= cap.maxSessionsPerDay) {
        return res.status(409).json({
          message: `This mentor has reached their daily limit of ${cap.maxSessionsPerDay} session${cap.maxSessionsPerDay === 1 ? "" : "s"} on this date. Please pick another date.`,
        });
      }
    }

    // Enforce Weekly Session Capacity Limit (distinct sessions per week)
    if (cap.maxSessionsPerWeek > 0 && !slotAlreadyHasSession) {
      const { weekStart, weekEnd } = getUtcWeekBounds(normalizedDate);
      const weekSessions = await MentorSession.find({
        mentor: mentorId,
        sessionDate: { $gte: weekStart, $lt: weekEnd },
        status: { $in: ["Pending", "Accepted"] },
      }).select("sessionDate startTime endTime");
      const uniqueWeekSlots = new Set(
        weekSessions.map(
          (s) =>
            `${new Date(s.sessionDate).toISOString().split("T")[0]}|${s.startTime}|${s.endTime}`
        )
      );
      if (uniqueWeekSlots.size >= cap.maxSessionsPerWeek) {
        return res.status(409).json({
          message: `This mentor has reached their weekly limit of ${cap.maxSessionsPerWeek} session${cap.maxSessionsPerWeek === 1 ? "" : "s"} for that week. Please choose another week.`,
        });
      }
    }

    // Enforce Max Active Students Capacity Limit
    if (cap.maxActiveStudents > 0) {
      const activeStudents = await MentorSession.distinct("student", {
        mentor: mentorId,
        sessionDate: { $gte: todayUtc },
        status: { $in: ["Pending", "Accepted"] },
      });
      const alreadyGuided = activeStudents.some(
        (sid) => sid.toString() === req.user.id.toString()
      );
      if (!alreadyGuided && activeStudents.length >= cap.maxActiveStudents) {
        return res.status(409).json({
          message: `This mentor is currently guiding their maximum of ${cap.maxActiveStudents} student${cap.maxActiveStudents === 1 ? "" : "s"}. Please try another mentor or check back later.`,
        });
      }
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
      .populate("mentor", "name username email avatar bio timezone mentorCapacity")
      .populate("student", "name username email avatar school")
      .sort({ sessionDate: 1, createdAt: -1 });

    let capacityUsage = null;
    let overviewStats = null;
    if (req.user.role === "mentor") {
      const todayUtc = new Date();
      todayUtc.setUTCHours(0, 0, 0, 0);
      const { weekStart, weekEnd } = getUtcWeekBounds(todayUtc);
      const activeUpcoming = sessions.filter(
        (s) =>
          (s.status === "Pending" || s.status === "Accepted") &&
          new Date(s.sessionDate) >= todayUtc
      );
      const todaySessions = new Set(
        activeUpcoming
          .filter((s) => new Date(s.sessionDate).getTime() === todayUtc.getTime())
          .map((s) => `${s.startTime}|${s.endTime}`)
      ).size;
      const thisWeekSessions = new Set(
        activeUpcoming
          .filter((s) => {
            const t = new Date(s.sessionDate);
            return t >= weekStart && t < weekEnd;
          })
          .map(
            (s) =>
              `${new Date(s.sessionDate).toISOString().split("T")[0]}|${s.startTime}|${s.endTime}`
          )
      ).size;
      const activeStudentsCount = new Set(
        activeUpcoming.map((s) => s.student?._id?.toString()).filter(Boolean)
      ).size;

      capacityUsage = {
        todaySessions,
        thisWeekSessions,
        activeStudentsCount,
      };

      const pendingRequests = sessions.filter((s) => s.status === "Pending").length;
      const acceptedMeetings = sessions.filter((s) => s.status === "Accepted").length;
      const upcomingSessions = sessions.filter(
        (s) => s.status === "Accepted" && new Date(s.sessionDate) >= todayUtc
      ).length;
      const completedSessions = sessions.filter((s) => s.status === "Completed").length;
      const ratedSessions = sessions.filter(
        (s) => typeof s.rating === "number" && s.rating >= 1 && s.rating <= 5
      );
      const totalReviews = ratedSessions.length;
      const averageRating =
        totalReviews > 0
          ? Number(
              (
                ratedSessions.reduce((sum, s) => sum + s.rating, 0) / totalReviews
              ).toFixed(1)
            )
          : null;

      overviewStats = {
        pendingRequests,
        acceptedMeetings,
        upcomingSessions,
        completedSessions,
        averageRating,
        totalReviews,
      };
    }

    res.status(200).json({
      success: true,
      count: sessions.length,
      sessions,
      capacityUsage,
      overviewStats,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   PUT /api/mentorship/:id/status
// @desc    Mentor accepts/rejects/cancels (with optional meeting link/note/reason), or student cancels
// @access  Private
// ──────────────────────────────────────────────
const updateSessionStatus = async (req, res) => {
  try {
    const { status, meetingLink, mentorNote, cancelReason } = req.body;
    const session = await MentorSession.findById(req.params.id)
      .populate("mentor", "name username email avatar timezone googleMeet.connected")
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
      if (session.status === "Cancelled" || session.status === "Rejected") {
        return res.status(400).json({ message: "Session is already closed" });
      }
      session.status = "Cancelled";
      session.cancelledBy = "student";
      if (cancelReason !== undefined) {
        session.cancelReason = String(cancelReason).trim();
      }
      await session.save();
      if (session.googleEventId) {
        await deleteGoogleCalendarEvent(session.mentor._id, session);
      }
      return res.status(200).json({
        success: true,
        message: "Meeting cancelled and slot is now free for booking again.",
        session,
      });
    }

    // Mentor update
    if (
      status &&
      !["Pending", "Accepted", "Completed", "Rejected", "Cancelled"].includes(status)
    ) {
      return res.status(400).json({ message: "Invalid status value" });
    }

    const prevStatus = session.status;
    if (status) session.status = status;
    if (meetingLink !== undefined) {
      const trimmedLink = String(meetingLink).trim();
      session.meetingLink = trimmedLink;
      if (trimmedLink && !session.meetingProvider) {
        session.meetingProvider = trimmedLink.includes("meet.google.com")
          ? "google_meet"
          : "manual";
      }
    }
    if (mentorNote !== undefined) session.mentorNote = String(mentorNote).trim();
    if (status === "Cancelled") {
      session.cancelledBy = "mentor";
      if (cancelReason !== undefined) {
        session.cancelReason = String(cancelReason).trim();
      }
    }

    // Auto-generate Google Meet link on Accept when mentor has Google Meet connected and no link was provided
    let googleMeetAutoGenerated = false;
    let googleMeetWarning = "";
    if (
      status === "Accepted" &&
      !session.meetingLink &&
      session.mentor?.googleMeet?.connected
    ) {
      try {
        const meetResult = await createGoogleMeetForSession(
          session.mentor._id,
          session
        );
        session.meetingLink = meetResult.meetingLink;
        session.googleEventId = meetResult.googleEventId || session.googleEventId;
        session.googleSpaceName =
          meetResult.googleSpaceName || session.googleSpaceName;
        session.meetingProvider = "google_meet";
        googleMeetAutoGenerated = true;
      } catch (meetErr) {
        console.warn("Auto Google Meet generation on Accept failed:", meetErr.message);
        googleMeetWarning = meetErr.message;
      }
    }

    await session.save();

    if (status === "Cancelled" && session.googleEventId) {
      await deleteGoogleCalendarEvent(session.mentor._id, session);
    }

    // Sync notification/calendar reminder to Student when Mentor Accepts, Completes, Rejects, or Cancels
    if (
      status &&
      status !== prevStatus &&
      ["Accepted", "Completed", "Rejected", "Cancelled"].includes(status)
    ) {
      try {
        const studentDoc = await User.findById(session.student._id);
        if (studentDoc) {
          const timeRange = `${formatTime12h(session.startTime)} – ${formatTime12h(session.endTime)}`;
          const mentorName = session.mentor.name || "Your Mentor";
          let noteText =
            status === "Accepted"
              ? `${mentorName} accepted your mentoring session (${session.day}, ${timeRange}).`
              : status === "Completed"
                ? `${mentorName} marked your mentoring session as completed! Visit Mentors → My Sessions to leave a rating.`
                : status === "Cancelled"
                  ? `${mentorName} cancelled your mentoring session (${session.day}, ${timeRange}). The slot is free again.`
                  : `${mentorName} could not accept your mentoring session (${session.day}, ${timeRange}).`;

          if (status === "Accepted" && session.meetingLink) {
            noteText += ` Meeting link: ${session.meetingLink}`;
          }
          if (status === "Cancelled" && session.cancelReason) {
            noteText += ` Reason: ${session.cancelReason}`;
          } else if (session.mentorNote) {
            noteText += ` Note: ${session.mentorNote}`;
          }

          const titleText =
            status === "Accepted"
              ? `Mentor Session: ${mentorName} — ${session.topic}`
              : status === "Completed"
                ? `Session Completed: ${mentorName} — ${session.topic}`
                : status === "Cancelled"
                  ? `Session Cancelled: ${mentorName} — ${session.topic}`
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
      message:
        session.status === "Cancelled"
          ? "Meeting cancelled and slot is now free for booking again."
          : googleMeetAutoGenerated
            ? "Session accepted and a Google Meet link was automatically created!"
            : `Session updated to ${session.status}`,
      googleMeetAutoGenerated,
      googleMeetWarning,
      session,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   PUT /api/mentorship/:id/reschedule
// @desc    Mentor or student reschedules a Pending/Accepted meeting to another available slot & date
// @access  Private
// ──────────────────────────────────────────────
const rescheduleSession = async (req, res) => {
  try {
    const { day, startTime, endTime, sessionDate, reason } = req.body;

    if (!day || !startTime || !endTime || !sessionDate) {
      return res.status(400).json({
        message: "day, startTime, endTime, and sessionDate are required to reschedule",
      });
    }

    const session = await MentorSession.findById(req.params.id)
      .populate("mentor", "name username email avatar bio timezone availableSlots mentorCapacity")
      .populate("student", "name username email avatar school");

    if (!session) {
      return res.status(404).json({ message: "Session not found" });
    }

    const isMentorOwner = session.mentor._id.toString() === req.user.id.toString();
    const isStudentOwner = session.student._id.toString() === req.user.id.toString();

    if (!isMentorOwner && !isStudentOwner && req.user.role !== "admin") {
      return res.status(403).json({ message: "Not authorized to reschedule this session" });
    }

    if (!["Pending", "Accepted"].includes(session.status)) {
      return res.status(400).json({
        message: `Cannot reschedule a session with status "${session.status}"`,
      });
    }

    const mentor = session.mentor;
    const cap = {
      maxSessionsPerDay: mentor.mentorCapacity?.maxSessionsPerDay ?? 3,
      maxSessionsPerWeek: mentor.mentorCapacity?.maxSessionsPerWeek ?? 10,
      maxActiveStudents: mentor.mentorCapacity?.maxActiveStudents ?? 10,
      acceptingBookings: mentor.mentorCapacity?.acceptingBookings ?? true,
    };

    // Verify new slot exists in mentor's availableSlots
    const matchedSlot = (mentor.availableSlots || []).find(
      (s) => s.day === day && s.startTime === startTime && s.endTime === endTime
    );
    if (!matchedSlot) {
      return res.status(400).json({
        message: "Selected time slot is not in this mentor's available schedule",
      });
    }

    const slotMaxStudents = matchedSlot.maxStudents || 1;

    const parsedDate = new Date(sessionDate);
    if (isNaN(parsedDate.getTime())) {
      return res.status(400).json({ message: "Invalid new session date" });
    }

    const normalizedDate = new Date(
      Date.UTC(parsedDate.getUTCFullYear(), parsedDate.getUTCMonth(), parsedDate.getUTCDate())
    );
    const todayUtc = new Date();
    todayUtc.setUTCHours(0, 0, 0, 0);
    if (normalizedDate < todayUtc) {
      return res.status(400).json({ message: "New session date cannot be in the past" });
    }

    const actualDayName = JS_DAY_TO_NAME[normalizedDate.getUTCDay()];
    if (actualDayName !== day) {
      return res.status(400).json({
        message: `Selected date (${sessionDate}) is a ${actualDayName}, not a ${day}`,
      });
    }

    // Check if identical to current schedule
    const currentDateIso = new Date(session.sessionDate).toISOString().split("T")[0];
    const newDateIso = normalizedDate.toISOString().split("T")[0];
    if (
      currentDateIso === newDateIso &&
      session.startTime === startTime &&
      session.endTime === endTime
    ) {
      return res.status(400).json({
        message: "Please choose a different date or time slot to reschedule.",
      });
    }

    // Check target slot capacity (excluding this session itself)
    const targetSlotBookings = await MentorSession.find({
      _id: { $ne: session._id },
      mentor: mentor._id,
      sessionDate: normalizedDate,
      startTime,
      endTime,
      status: { $in: ["Pending", "Accepted"] },
    }).select("student");

    if (
      targetSlotBookings.some(
        (b) => b.student.toString() === session.student._id.toString()
      )
    ) {
      return res.status(409).json({
        message: "This student already has a booking in that exact slot and date.",
      });
    }

    if (targetSlotBookings.length >= slotMaxStudents) {
      return res.status(409).json({
        message: `Selected slot is full (${targetSlotBookings.length}/${slotMaxStudents} students booked).`,
      });
    }

    const targetSlotAlreadyOpen = targetSlotBookings.length > 0;

    // Enforce Daily Limit on new date (excluding current session)
    if (cap.maxSessionsPerDay > 0 && !targetSlotAlreadyOpen) {
      const daySessions = await MentorSession.find({
        _id: { $ne: session._id },
        mentor: mentor._id,
        sessionDate: normalizedDate,
        status: { $in: ["Pending", "Accepted"] },
      }).select("startTime endTime");
      const uniqueDaySlots = new Set(
        daySessions.map((s) => `${s.startTime}|${s.endTime}`)
      );
      if (uniqueDaySlots.size >= cap.maxSessionsPerDay) {
        return res.status(409).json({
          message: `Daily limit of ${cap.maxSessionsPerDay} session${cap.maxSessionsPerDay === 1 ? "" : "s"} reached on ${newDateIso}.`,
        });
      }
    }

    // Enforce Weekly Limit on new week (excluding current session)
    if (cap.maxSessionsPerWeek > 0 && !targetSlotAlreadyOpen) {
      const { weekStart, weekEnd } = getUtcWeekBounds(normalizedDate);
      const weekSessions = await MentorSession.find({
        _id: { $ne: session._id },
        mentor: mentor._id,
        sessionDate: { $gte: weekStart, $lt: weekEnd },
        status: { $in: ["Pending", "Accepted"] },
      }).select("sessionDate startTime endTime");
      const uniqueWeekSlots = new Set(
        weekSessions.map(
          (s) =>
            `${new Date(s.sessionDate).toISOString().split("T")[0]}|${s.startTime}|${s.endTime}`
        )
      );
      if (uniqueWeekSlots.size >= cap.maxSessionsPerWeek) {
        return res.status(409).json({
          message: `Weekly limit of ${cap.maxSessionsPerWeek} session${cap.maxSessionsPerWeek === 1 ? "" : "s"} reached for that week.`,
        });
      }
    }

    // Record previous time before overwriting
    session.rescheduledFrom = {
      day: session.day,
      startTime: session.startTime,
      endTime: session.endTime,
      sessionDate: session.sessionDate,
    };
    session.day = day;
    session.startTime = startTime;
    session.endTime = endTime;
    session.sessionDate = normalizedDate;
    session.rescheduleReason = reason ? String(reason).trim() : "";

    // If student reschedules an Accepted meeting, revert to Pending so mentor re-confirms
    if (isStudentOwner && !isMentorOwner && session.status === "Accepted") {
      session.status = "Pending";
    }

    await session.save();

    // Sync updated time to Google Calendar if this session has a linked Google Calendar event
    if (session.googleEventId) {
      await updateGoogleCalendarEvent(session.mentor._id, session);
    }
    try {
      const studentDoc = await User.findById(session.student._id);
      if (studentDoc) {
        const newTimeRange = `${formatTime12h(startTime)} – ${formatTime12h(endTime)}`;
        const actor = isMentorOwner ? mentor.name || "Your Mentor" : "You";
        const titleText = `Meeting Rescheduled: ${mentor.name || "Mentor"} — ${session.topic}`;
        let noteText = `${actor} rescheduled the session to ${day}, ${newDateIso} (${newTimeRange}).`;
        if (session.rescheduleReason) {
          noteText += ` Reason: ${session.rescheduleReason}`;
        }

        if (!studentDoc.reminders) studentDoc.reminders = [];
        studentDoc.reminders.unshift({
          title: titleText,
          date: normalizedDate,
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
              status: session.status,
              notes: noteText,
              createdAt: new Date(),
            });
          }
        } catch (socketErr) {
          console.error("Reschedule socket emit error:", socketErr);
        }
      }
    } catch (remErr) {
      console.error("Failed to sync student reminder on reschedule:", remErr);
    }

    const updatedPopulated = await MentorSession.findById(session._id)
      .populate("mentor", "name username email avatar bio timezone mentorCapacity")
      .populate("student", "name username email avatar school");

    res.status(200).json({
      success: true,
      message: "Meeting rescheduled successfully! Previous slot is now free.",
      session: updatedPopulated,
    });
  } catch (error) {
    console.error("Reschedule session error:", error);
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   PUT /api/mentorship/:id/rate
// @desc    Student rates a Completed (or Accepted) session (1-5 stars + optional review)
// @access  Private
// ──────────────────────────────────────────────
const rateSession = async (req, res) => {
  try {
    const { rating, review } = req.body;
    const parsedRating = Number(rating);

    if (!Number.isInteger(parsedRating) || parsedRating < 1 || parsedRating > 5) {
      return res.status(400).json({ message: "Rating must be a whole number from 1 to 5" });
    }

    const session = await MentorSession.findById(req.params.id)
      .populate("mentor", "name username email avatar bio timezone mentorCapacity")
      .populate("student", "name username email avatar school");

    if (!session) {
      return res.status(404).json({ message: "Session not found" });
    }

    if (session.student._id.toString() !== req.user.id.toString()) {
      return res.status(403).json({ message: "Only the student who booked this session can rate it" });
    }

    if (!["Accepted", "Completed"].includes(session.status)) {
      return res.status(400).json({
        message: "Only accepted or completed sessions can be rated",
      });
    }

    session.rating = parsedRating;
    session.review = review ? String(review).trim() : "";
    session.ratedAt = new Date();
    await session.save();

    res.status(200).json({
      success: true,
      message: "Thank you! Your rating has been submitted.",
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
  rescheduleSession,
  rateSession,
};
