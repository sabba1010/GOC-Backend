const mongoose = require("mongoose");

const mentorSessionSchema = new mongoose.Schema(
  {
    mentor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    student: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    day: {
      type: String,
      enum: [
        "Monday",
        "Tuesday",
        "Wednesday",
        "Thursday",
        "Friday",
        "Saturday",
        "Sunday",
      ],
      required: true,
    },
    startTime: {
      type: String,
      required: true,
    },
    endTime: {
      type: String,
      required: true,
    },
    sessionDate: {
      type: Date,
      required: true,
    },
    topic: {
      type: String,
      required: [true, "Session topic is required"],
      trim: true,
      maxlength: 200,
    },
    notes: {
      type: String,
      default: "",
      trim: true,
      maxlength: 1000,
    },
    status: {
      type: String,
      enum: ["Pending", "Accepted", "Completed", "Rejected", "Cancelled"],
      default: "Pending",
    },
    meetingLink: {
      type: String,
      default: "",
      trim: true,
    },
    googleEventId: {
      type: String,
      default: "",
      trim: true,
    },
    googleSpaceName: {
      type: String,
      default: "",
      trim: true,
    },
    meetingProvider: {
      type: String,
      enum: ["", "google_meet", "manual"],
      default: "",
    },
    mentorNote: {
      type: String,
      default: "",
      trim: true,
      maxlength: 500,
    },
    rating: {
      type: Number,
      min: 1,
      max: 5,
      default: null,
    },
    review: {
      type: String,
      default: "",
      trim: true,
      maxlength: 500,
    },
    ratedAt: {
      type: Date,
      default: null,
    },
    rescheduledFrom: {
      day: { type: String, default: "" },
      startTime: { type: String, default: "" },
      endTime: { type: String, default: "" },
      sessionDate: { type: Date, default: null },
    },
    rescheduleReason: {
      type: String,
      default: "",
      trim: true,
      maxlength: 500,
    },
    cancelledBy: {
      type: String,
      enum: ["", "mentor", "student"],
      default: "",
    },
    cancelReason: {
      type: String,
      default: "",
      trim: true,
      maxlength: 500,
    },
  },
  { timestamps: true }
);

mentorSessionSchema.index({ mentor: 1, status: 1, sessionDate: 1 });
mentorSessionSchema.index({ student: 1, sessionDate: 1 });

module.exports = mongoose.model("MentorSession", mentorSessionSchema);
