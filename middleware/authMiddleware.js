const jwt = require("jsonwebtoken");
const User = require("../models/User");

// Protect routes — verify JWT token
const protect = async (req, res, next) => {
  let token;


  if (req.headers.authorization?.startsWith("Bearer")) {
    try {
      token = req.headers.authorization.split(" ")[1];
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      req.user = await User.findById(decoded.id).select("-password");
      if (!req.user) return res.status(401).json({ message: "User not found" });
      if (req.user.status === "Suspended") {
        return res.status(403).json({
          message: "Your account has been suspended by the Admin. Please contact support.",
        });
      }
      next();
    } catch {
      return res.status(401).json({ message: "Not authorized, token invalid" });
    }
  }

  if (!token) {
    return res.status(401).json({ message: "Not authorized, no token provided" });
  }
};

// Role-based access control
const authorizeRoles = (...roles) => {
  return (req, res, next) => {
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({
        message: `Role '${req.user.role}' is not authorized`,
      });
    }
    next();
  };
};

module.exports = { protect, authorizeRoles };
