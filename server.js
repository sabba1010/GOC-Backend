const dns = require("dns");
if (process.platform === "win32" && !process.env.VERCEL) {
  try {
    dns.setServers(["8.8.8.8", "1.1.1.1", "8.8.4.4"]);
    if (dns.setDefaultResultOrder) {
      dns.setDefaultResultOrder("ipv4first");
    }
  } catch (e) {
    console.warn("DNS override note:", e.message);
  }
}

require("dotenv").config();
const express = require("express");
const path = require("path");
const cors = require("cors");
const compression = require("compression");
const connectDB = require("./config/db");

const app = express();

// ── Connect MongoDB (non-blocking warm-up) ─────
connectDB().catch((err) => console.error("Initial DB connect warning:", err.message));

// ── CORS Configuration ─────────────────────────
const isOriginAllowed = (origin) => {
  if (!origin) return true;

  const cleanOrigin = origin.replace(/\/+$/, "");

  const allowedOrigins = [
    "http://localhost:5173",
    "http://localhost:3000",
    "http://localhost:8080",
    "http://192.168.31.133:8080",
    "https://duplicate-web-pal.vercel.app",
    "http://50.6.249.165",
    "https://50.6.249.165",
    "http://50.6.198.65",
    "https://50.6.198.65",
    "https://www.girlsoncampus.org",
    "https://girlsoncampus.org",
    "https://www.girlsoncampus.app",
    "https://girlsoncampus.app",
  ];

  if (allowedOrigins.includes(cleanOrigin)) return true;
  if (cleanOrigin.endsWith(".vercel.app")) return true;

  // Allow girlsoncampus.app / girlsoncampus.org (with or without www)
  if (/^https?:\/\/(www\.)?girlsoncampus\.(app|org)(:\d+)?$/.test(cleanOrigin)) return true;

  // Allow the deployed frontend hosts on any port (HTTP & HTTPS)
  if (/^https?:\/\/50\.6\.(249\.165|198\.65)(:\d+)?$/.test(cleanOrigin)) return true;

  // Allow localhost / 127.0.0.1 on any port
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(cleanOrigin)) return true;

  // Allow local LAN IPs (192.168.x.x, 10.x.x.x, 172.16-31.x.x) on any port
  if (/^https?:\/\/(192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$/.test(cleanOrigin)) return true;

  if (process.env.ALLOWED_ORIGINS) {
    const envOrigins = process.env.ALLOWED_ORIGINS.split(",").map((o) => o.trim().replace(/\/+$/, ""));
    if (envOrigins.includes(cleanOrigin)) return true;
  }

  return false;
};

const corsOptions = {
  origin: function (origin, callback) {
    if (isOriginAllowed(origin)) {
      callback(null, true);
    } else {
      callback(new Error("Not allowed by CORS"));
    }
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With"],
};

app.use(cors(corsOptions));
app.options("*", cors(corsOptions));

// ── Gzip Compression for faster API responses ──
app.use(compression({ threshold: 1024 }));

// ── Stripe Webhook (Raw Body Parser before express.json) ──────
app.post("/api/subscription/webhook", express.raw({ type: "application/json" }), require("./controllers/subscriptionController").handleWebhook);

app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));

// ── Health Check ───────────────────────────────
app.get("/", (req, res) => {
  res.json({ message: "🎀 GOC API is running!", status: "ok" });
});

// ── Ensure MongoDB is connected on Serverless cold starts ───
app.use("/api", async (req, res, next) => {
  if (req.method === "OPTIONS") return next();
  try {
    await connectDB();
    next();
  } catch (err) {
    console.error("DB middleware connection error:", err.message);
    res.status(503).json({
      success: false,
      message: "Database temporarily unavailable. Please retry in a moment.",
    });
  }
});

const http = require("http");
const { Server } = require("socket.io");
const { setupChatSocket } = require("./socket/chatSocket");

const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: function (origin, callback) {
      if (isOriginAllowed(origin)) {
        callback(null, true);
      } else {
        callback(new Error("Not allowed by CORS"));
      }
    },
    credentials: true,
  },
});

setupChatSocket(io);

// ── Routes ─────────────────────────────────────
app.use("/api/users", require("./routes/user"));
app.use("/api/opportunities", require("./routes/opportunity"));
app.use("/api/upload", require("./routes/upload"));
app.use("/api/resources", require("./routes/resource"));
app.use("/api/mentorship", require("./routes/mentorship"));
app.use("/api/google-meet", require("./routes/googleMeet"));
app.use("/api/extension", require("./routes/gocExtension"));
app.use("/api/chat", require("./routes/chat"));
app.use("/api/admin/chat", require("./routes/adminChat"));
app.use("/api/subscription", require("./routes/subscription"));

// ── Serve Static Files ─────────────────────────────────────
app.use("/uploads", express.static(path.join(__dirname, "uploads")));

// ── 404 Handler ────────────────────────────────
app.use((req, res) => {
  res.status(404).json({ message: `Route ${req.originalUrl} not found` });
});

// ── Global Error Handler ───────────────────────
app.use((err, req, res, next) => {
  console.error("Global error:", err.stack);
  res.status(err.status || 500).json({ message: err.message || "Internal Server Error" });
});

// ── Start Server ───────────────────────────────
const { expireOverdueSubscriptions } = require("./services/subscriptionExpiryService");
if (!process.env.VERCEL) {
  const PORT = process.env.PORT || 5000;
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`🚀 Server & Socket.IO running on port ${PORT} (0.0.0.0)`);
    // Auto-expire overdue Monthly / Yearly passes on boot and every 5 minutes
    setTimeout(() => expireOverdueSubscriptions(), 4000);
    setInterval(() => expireOverdueSubscriptions(), 5 * 60 * 1000);
  });
}

module.exports = app;
