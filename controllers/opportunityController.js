const Opportunity = require("../models/Opportunity");

// Lightweight in-memory cache for list responses (speeds up repeated reads drastically)
const LIST_CACHE_TTL_MS = 30 * 1000;
let cachedAllOpps = null;
let cachedAllOppsAt = 0;
let cachedCount = null;
let cachedCountAt = 0;

const invalidateOpportunitiesCache = () => {
  cachedAllOpps = null;
  cachedAllOppsAt = 0;
  cachedCount = null;
  cachedCountAt = 0;
};

const getRequestBaseUrl = (req) => {
  const forwardedProto = req.headers["x-forwarded-proto"];
  const proto = (
    Array.isArray(forwardedProto)
      ? forwardedProto[0]
      : (forwardedProto || req.protocol || "http").split(",")[0]
  ).trim();
  const host = (req.headers["x-forwarded-host"] || req.get("host") || "localhost:5000")
    .toString()
    .split(",")[0]
    .trim();
  return `${proto}://${host}`;
};

/**
 * Replaces huge inline Base64 data URIs on an opportunity with lightweight,
 * browser-cacheable binary streaming URLs (/api/opportunities/:id/media/...).
 * Cuts list & profile JSON payloads from ~5+ MB down to ~1-2 KB!
 */
const formatOpportunityMedia = (opp, req) => {
  if (!opp || typeof opp !== "object") return opp;
  const obj = typeof opp.toObject === "function" ? opp.toObject() : { ...opp };
  if (!obj._id) return obj;

  const baseUrl = getRequestBaseUrl(req);
  const version = obj.updatedAt
    ? new Date(obj.updatedAt).getTime()
    : obj.createdAt
      ? new Date(obj.createdAt).getTime()
      : 1;

  if (typeof obj.image === "string" && obj.image.startsWith("data:") && obj.image.length > 1024) {
    obj.image = `${baseUrl}/api/opportunities/${obj._id}/media/image?v=${version}`;
  }
  if (typeof obj.pdfFile === "string" && obj.pdfFile.startsWith("data:") && obj.pdfFile.length > 1024) {
    obj.pdfFile = `${baseUrl}/api/opportunities/${obj._id}/media/pdf?v=${version}`;
  }

  return obj;
};

const isMediaStreamUrl = (val) =>
  typeof val === "string" && /\/api\/opportunities\/[^/]+\/media\/(image|pdf)/.test(val);

// ──────────────────────────────────────────────
// @route   POST /api/opportunities
// @desc    Create a new opportunity
// @access  Private/Admin
// ──────────────────────────────────────────────
const createOpportunity = async (req, res) => {
  try {
    const opp = await Opportunity.create(req.body);
    invalidateOpportunitiesCache();
    res.status(201).json({ success: true, opportunity: formatOpportunityMedia(opp, req) });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   GET /api/opportunities
// @desc    Get all opportunities
// @access  Public
// ──────────────────────────────────────────────
const getAllOpportunities = async (req, res) => {
  try {
    const { countOnly, summary } = req.query;

    if (countOnly === "true") {
      if (cachedCount !== null && Date.now() - cachedCountAt < LIST_CACHE_TTL_MS) {
        res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=60");
        return res.status(200).json({ success: true, count: cachedCount, opportunities: [] });
      }
      const count = await Opportunity.countDocuments();
      cachedCount = count;
      cachedCountAt = Date.now();
      res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=60");
      return res.status(200).json({ success: true, count, opportunities: [] });
    }

    if (summary === "true") {
      const opps = await Opportunity.find({})
        .select("-image -pdfFile")
        .sort({ createdAt: -1 })
        .lean();
      res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=60");
      return res.status(200).json({ success: true, count: opps.length, opportunities: opps });
    }

    const now = Date.now();
    let formattedOpps;
    if (cachedAllOpps && now - cachedAllOppsAt < LIST_CACHE_TTL_MS) {
      formattedOpps = cachedAllOpps;
    } else {
      const rawOpps = await Opportunity.find({}).sort({ createdAt: -1 }).lean();
      formattedOpps = rawOpps.map((o) => formatOpportunityMedia(o, req));
      cachedAllOpps = formattedOpps;
      cachedAllOppsAt = now;
      cachedCount = formattedOpps.length;
      cachedCountAt = now;
    }

    res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=60");
    res.status(200).json({
      success: true,
      count: formattedOpps.length,
      opportunities: formattedOpps,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   GET /api/opportunities/:id/media/:field
// @desc    Stream Base64 image/PDF as cacheable binary response
// @access  Public
// ──────────────────────────────────────────────
const getOpportunityMedia = async (req, res) => {
  try {
    const { id, field } = req.params;
    const dbField = field === "pdf" ? "pdfFile" : field === "image" ? "image" : null;
    if (!dbField) {
      return res.status(400).json({ message: "Invalid media field" });
    }

    const opp = await Opportunity.findById(id).select(`${dbField} updatedAt createdAt`).lean();
    if (!opp || !opp[dbField]) {
      return res.status(404).json({ message: "Media not found" });
    }

    const value = opp[dbField];
    if (typeof value === "string" && value.startsWith("data:")) {
      const commaIdx = value.indexOf(",");
      if (commaIdx === -1) {
        return res.status(404).json({ message: "Invalid media data" });
      }
      const header = value.slice(5, commaIdx);
      const mimeType = header.split(";")[0] || (field === "pdf" ? "application/pdf" : "application/octet-stream");
      const base64Data = value.slice(commaIdx + 1);
      const buffer = Buffer.from(base64Data, "base64");

      const etag = `"${id}-${field}-${new Date(opp.updatedAt || opp.createdAt || 0).getTime()}"`;
      if (req.headers["if-none-match"] === etag) {
        return res.status(304).end();
      }

      res.set("Content-Type", mimeType);
      res.set("Content-Length", buffer.length);
      res.set("ETag", etag);
      res.set("Cache-Control", "public, max-age=31536000, immutable");
      return res.status(200).send(buffer);
    }

    return res.redirect(302, value);
  } catch (error) {
    res.status(500).json({ message: "Failed to load media", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   PUT /api/opportunities/:id
// @desc    Update an opportunity
// @access  Private/Admin
// ──────────────────────────────────────────────
const updateOpportunity = async (req, res) => {
  try {
    const updatePayload = { ...req.body };
    if (isMediaStreamUrl(updatePayload.image)) {
      delete updatePayload.image;
    }
    if (isMediaStreamUrl(updatePayload.pdfFile)) {
      delete updatePayload.pdfFile;
    }

    const opp = await Opportunity.findByIdAndUpdate(req.params.id, updatePayload, {
      new: true,
      runValidators: true,
    });
    if (!opp) return res.status(404).json({ message: "Opportunity not found" });
    invalidateOpportunitiesCache();
    res.status(200).json({ success: true, opportunity: formatOpportunityMedia(opp, req) });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// ──────────────────────────────────────────────
// @route   DELETE /api/opportunities/:id
// @desc    Delete an opportunity
// @access  Private/Admin
// ──────────────────────────────────────────────
const deleteOpportunity = async (req, res) => {
  try {
    const opp = await Opportunity.findByIdAndDelete(req.params.id);
    if (!opp) return res.status(404).json({ message: "Opportunity not found" });
    invalidateOpportunitiesCache();
    res.status(200).json({ success: true, message: "Opportunity deleted" });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

module.exports = {
  createOpportunity,
  getAllOpportunities,
  getOpportunityMedia,
  updateOpportunity,
  deleteOpportunity,
  formatOpportunityMedia,
  invalidateOpportunitiesCache,
};
