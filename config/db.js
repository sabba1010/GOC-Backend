const mongoose = require("mongoose");
const dns = require("dns");

// Only override DNS on local Windows machines (to bypass Windows/local router DNS SRV blocks).
// On Vercel/Linux serverless containers, native resolver is faster and avoids cold-start timeouts.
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

let cachedConnectPromise = null;

const connectDB = async () => {
  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }

  if (!cachedConnectPromise) {
    cachedConnectPromise = mongoose
      .connect(process.env.MONGO_URI, {
        serverSelectionTimeoutMS: 10000,
        socketTimeoutMS: 45000,
        family: 4,
      })
      .then((conn) => {
        console.log(`✅ MongoDB Connected: ${conn.connection.host}`);
        return conn;
      })
      .catch((error) => {
        cachedConnectPromise = null;
        console.error(`❌ MongoDB connection error: ${error.message}`);
        if (!process.env.VERCEL) {
          process.exit(1);
        }
        throw error;
      });
  }

  return cachedConnectPromise;
};

module.exports = connectDB;
