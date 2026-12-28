const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, "Name is required"],
      trim: true,
    },
    username: {
      type: String,
      required: [true, "Username is required"],
      unique: true,
      trim: true,
      lowercase: true,
    },
    email: {
      type: String,
      required: [true, "Email is required"],
      unique: true,
      lowercase: true,
      trim: true,
      match: [/^\S+@\S+\.\S+$/, "Please enter a valid email"],
    },
    password: {
      type: String,
      required: [true, "Password is required"],
      minlength: [6, "Password must be at least 6 characters"],
    },
    role: {
      type: String,
      enum: ["student", "mentor", "admin"],
      default: "student",
    },
    avatar: {
      type: String,
      default: "",
    },
    isVerified: {
      type: Boolean,
      default: false,
    },
    bio: {
      type: String,
      default: "",
    },
    jobTitle: {
      type: String,
      default: "",
      trim: true,
    },
    company: {
      type: String,
      default: "",
      trim: true,
    },
    education: {
      type: String,
      default: "",
      trim: true,
    },
    professionalExperience: {
      type: String,
      default: "",
      trim: true,
    },
    expertise: {
      type: [String],
      default: [],
    },
    linkedinUrl: {
      type: String,
      default: "",
      trim: true,
    },
    timezone: {
      type: String,
      default: "UTC",
    },
    availableSlots: [
      {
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
        maxStudents: {
          type: Number,
          default: 1,
          min: 1,
          max: 100,
        },
      },
    ],
    mentorCapacity: {
      maxSessionsPerDay: {
        type: Number,
        default: 3,
        min: 0,
        max: 50,
      },
      maxSessionsPerWeek: {
        type: Number,
        default: 10,
        min: 0,
        max: 200,
      },
      maxActiveStudents: {
        type: Number,
        default: 10,
        min: 0,
        max: 500,
      },
      acceptingBookings: {
        type: Boolean,
        default: true,
      },
    },
    school: {
      type: String,
      default: "",
    },
    certificates: [
      {
        title: { type: String },
        url: { type: String },
      },
    ],
    customFields: [
      {
        label: { type: String },
        value: { type: String },
      },
    ],
    status: {
      type: String,
      enum: ["Active", "Suspended"],
      default: "Active",
    },
    savedOpportunities: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Opportunity",
      },
    ],
    appliedOpportunities: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Opportunity",
      },
    ],
    applications: [
      {
        opportunity: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Opportunity",
        },
        status: {
          type: String,
          enum: ["Pending", "Approved", "Rejected"],
          default: "Pending",
        },
        note: {
          type: String,
          default: "",
        },
        appliedAt: {
          type: Date,
          default: Date.now,
        },
      },
    ],
    reminders: [
      {
        title: { type: String, required: true },
        date: { type: Date, required: true },
        opportunityId: { type: mongoose.Schema.Types.ObjectId, ref: "Opportunity" },
        type: {
          type: String,
          enum: ["opportunity_deadline", "application_deadline", "saved_deadline", "personal_reminder", "application_status"],
          default: "personal_reminder",
        },
        notes: { type: String, default: "" },
        isCompleted: { type: Boolean, default: false },
        createdAt: { type: Date, default: Date.now },
      },
    ],
    chatMutedUntil: {
      type: Date,
      default: null,
    },
    chatRestrictedUntil: {
      type: Date,
      default: null,
    },
    chatAccessRevoked: {
      type: Boolean,
      default: false,
    },
    chatMuteNotificationsUntil: {
      type: Date,
      default: null,
    },
    // Stripe Subscription Fields
    stripeCustomerId: {
      type: String,
      default: "",
    },
    stripeSubscriptionId: {
      type: String,
      default: "",
    },
    subscriptionPlan: {
      type: String,
      enum: ["monthly", "yearly", "none"],
      default: "none",
    },
    subscriptionStatus: {
      type: String,
      enum: [
        "active",
        "trialing",
        "past_due",
        "canceled",
        "unpaid",
        "incomplete",
        "inactive",
        "expired",
      ],
      default: "inactive",
    },
    currentPeriodStart: {
      type: Date,
      default: null,
    },
    currentPeriodEnd: {
      type: Date,
      default: null,
    },
    cancelAtPeriodEnd: {
      type: Boolean,
      default: false,
    },
    // Google Meet / Calendar OAuth Integration (for Mentors)
    googleMeet: {
      connected: { type: Boolean, default: false },
      email: { type: String, default: "" },
      accessToken: { type: String, default: "", select: false },
      refreshToken: { type: String, default: "", select: false },
      tokenExpiry: { type: Date, default: null },
      connectedAt: { type: Date, default: null },
    },
    // GOC Chrome Extension Account Link (per-user GraphQL JWT)
    gocExtension: {
      connected: { type: Boolean, default: false },
      userId: { type: String, default: "" },
      name: { type: String, default: "" },
      email: { type: String, default: "" },
      isAdmin: { type: Boolean, default: false },
      token: { type: String, default: "", select: false },
      connectedAt: { type: Date, default: null },
    },
    // Invites Sent by User
    invites: [
      {
        email: { type: String },
        name: { type: String },
        inviteCode: { type: String },
        referredUser: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        status: { type: String, enum: ["pending", "accepted"], default: "pending" },
        createdAt: { type: Date, default: Date.now },
      },
    ],
    // Referral Tracking
    referredBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    referredByCode: {
      type: String,
      default: "",
      trim: true,
      lowercase: true,
    },
    // Shared Opportunities (Received)
    receivedOpportunities: [
      {
        opportunity: { type: mongoose.Schema.Types.ObjectId, ref: "Opportunity" },
        sender: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        notes: { type: String, default: "" },
        sharedAt: { type: Date, default: Date.now },
      },
    ],
    // Shared Opportunities (Sent)
    sentOpportunities: [
      {
        opportunity: { type: mongoose.Schema.Types.ObjectId, ref: "Opportunity" },
        recipient: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        recipientEmail: { type: String, default: "" },
        notes: { type: String, default: "" },
        sharedAt: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true }
);

userSchema.index({ role: 1, status: 1 });

// Method to check if user has active resource dashboard access
// Strictly enforces currentPeriodEnd so 1-month / 1-year passes expire automatically on time
userSchema.methods.hasResourceAccess = function () {
  if (this.role === "admin" || this.role === "mentor") return true;

  const allowedStatuses = ["active", "trialing", "canceled"];
  if (!allowedStatuses.includes(this.subscriptionStatus)) return false;

  if (!this.currentPeriodEnd) return false;

  const endDate = new Date(this.currentPeriodEnd);
  if (isNaN(endDate.getTime())) return false;

  return endDate.getTime() > Date.now();
};

// Hash password before saving
userSchema.pre("save", async function (next) {
  if (!this.isModified("password")) return next();
  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
  next();
});

// Compare password method
userSchema.methods.matchPassword = async function (enteredPassword) {
  return await bcrypt.compare(enteredPassword, this.password);
};

module.exports = mongoose.model("User", userSchema);
