const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const User = require("../models/User");

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";
const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const GOOGLE_CALENDAR_EVENTS_URL =
  "https://www.googleapis.com/calendar/v3/calendars/primary/events";
const GOOGLE_MEET_SPACES_URL = "https://meet.googleapis.com/v2/spaces";

const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/meetings.space.created",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/userinfo.email",
];

function getGoogleConfig() {
  return {
    clientId: (process.env.GOOGLE_CLIENT_ID || "").trim(),
    clientSecret: (process.env.GOOGLE_CLIENT_SECRET || "").trim(),
    explicitRedirectUri: (process.env.GOOGLE_REDIRECT_URI || "").trim(),
  };
}

function isGoogleMeetConfigured() {
  const { clientId, clientSecret } = getGoogleConfig();
  return Boolean(clientId && clientSecret);
}

function getRedirectUri(req) {
  const { explicitRedirectUri } = getGoogleConfig();
  if (explicitRedirectUri) return explicitRedirectUri;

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

  return `${proto}://${host}/api/google-meet/callback`;
}

function sanitizeReturnUrl(rawUrl) {
  const fallback = "https://duplicate-web-pal.vercel.app/mentor";
  if (!rawUrl || typeof rawUrl !== "string") return fallback;
  try {
    const parsed = new URL(rawUrl);
    if (!["http:", "https:"].includes(parsed.protocol)) return fallback;
    const host = parsed.hostname.toLowerCase();
    const isAllowed =
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "50.6.249.165" ||
      host === "50.6.198.65" ||
      host === "www.girlsoncampus.org" ||
      host.endsWith(".vercel.app") ||
      (process.env.ALLOWED_ORIGINS || "")
        .split(",")
        .some((o) => {
          try {
            return new URL(o.trim()).hostname.toLowerCase() === host;
          } catch {
            return false;
          }
        });
    if (!isAllowed) return fallback;
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return fallback;
  }
}

function buildAuthUrl({ userId, returnTo, redirectUri }) {
  const { clientId } = getGoogleConfig();
  if (!clientId) {
    throw new Error("Google Meet OAuth is not configured on the server.");
  }

  const state = jwt.sign(
    {
      purpose: "google_meet_oauth",
      userId: String(userId),
      returnTo: sanitizeReturnUrl(returnTo),
      redirectUri,
    },
    process.env.JWT_SECRET,
    { expiresIn: "15m" }
  );

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: GOOGLE_SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });

  return `${GOOGLE_AUTH_URL}?${params.toString()}`;
}

function verifyOAuthState(stateToken) {
  const payload = jwt.verify(stateToken, process.env.JWT_SECRET);
  if (!payload || payload.purpose !== "google_meet_oauth" || !payload.userId) {
    throw new Error("Invalid OAuth state token");
  }
  return payload;
}

async function exchangeCodeForTokens({ code, redirectUri }) {
  const { clientId, clientSecret } = getGoogleConfig();
  const body = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  });

  const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  const tokenData = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenData.access_token) {
    const errMsg =
      tokenData.error_description ||
      tokenData.error ||
      "Failed to exchange Google authorization code";
    throw new Error(errMsg);
  }

  let email = "";
  try {
    const infoRes = await fetch(GOOGLE_USERINFO_URL, {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    if (infoRes.ok) {
      const info = await infoRes.json();
      email = info.email || "";
    }
  } catch (err) {
    console.warn("Google userinfo fetch warning:", err.message);
  }

  const expiresInSec = Number(tokenData.expires_in) || 3600;
  return {
    accessToken: tokenData.access_token,
    refreshToken: tokenData.refresh_token || "",
    tokenExpiry: new Date(Date.now() + expiresInSec * 1000),
    email,
  };
}

async function getValidAccessToken(userId) {
  const user = await User.findById(userId).select(
    "+googleMeet.accessToken +googleMeet.refreshToken"
  );

  if (!user || !user.googleMeet?.connected) {
    throw new Error(
      "Google Meet is not connected. Please connect your Google account first."
    );
  }

  const now = Date.now();
  const expiryMs = user.googleMeet.tokenExpiry
    ? new Date(user.googleMeet.tokenExpiry).getTime()
    : 0;

  if (user.googleMeet.accessToken && expiryMs > now + 60 * 1000) {
    return user.googleMeet.accessToken;
  }

  if (!user.googleMeet.refreshToken) {
    user.googleMeet.connected = false;
    await user.save();
    throw new Error(
      "Google Meet session expired. Please reconnect your Google account."
    );
  }

  const { clientId, clientSecret } = getGoogleConfig();
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: user.googleMeet.refreshToken,
    grant_type: "refresh_token",
  });

  const refreshRes = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const refreshData = await refreshRes.json().catch(() => ({}));

  if (!refreshRes.ok || !refreshData.access_token) {
    if (refreshData.error === "invalid_grant") {
      user.googleMeet.connected = false;
      user.googleMeet.accessToken = "";
      user.googleMeet.refreshToken = "";
      await user.save();
      throw new Error(
        "Google Meet authorization was revoked. Please reconnect your Google account."
      );
    }
    throw new Error(
      refreshData.error_description ||
        refreshData.error ||
        "Failed to refresh Google access token"
    );
  }

  const expiresInSec = Number(refreshData.expires_in) || 3600;
  user.googleMeet.accessToken = refreshData.access_token;
  user.googleMeet.tokenExpiry = new Date(Date.now() + expiresInSec * 1000);
  if (refreshData.refresh_token) {
    user.googleMeet.refreshToken = refreshData.refresh_token;
  }
  await user.save();

  return user.googleMeet.accessToken;
}

function getSafeTimezone(tz) {
  if (!tz || typeof tz !== "string") return "UTC";
  try {
    Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
}

function buildCalendarDateTimes(session, timezone) {
  const safeTz = getSafeTimezone(timezone);
  const dateIso = new Date(session.sessionDate).toISOString().split("T")[0];
  const start = session.startTime || "09:00";
  const end = session.endTime || "10:00";
  return {
    start: {
      dateTime: `${dateIso}T${start}:00`,
      timeZone: safeTz,
    },
    end: {
      dateTime: `${dateIso}T${end}:00`,
      timeZone: safeTz,
    },
  };
}

async function createViaCalendarApi(accessToken, session) {
  const mentorName = session.mentor?.name || "Mentor";
  const studentName = session.student?.name || "Student";
  const studentEmail = session.student?.email || "";
  const timezone = session.mentor?.timezone || "UTC";
  const { start, end } = buildCalendarDateTimes(session, timezone);

  const attendees = [];
  if (studentEmail) {
    attendees.push({ email: studentEmail, displayName: studentName });
  }

  const descriptionParts = [
    `Girls On Campus Mentorship Session`,
    `Mentor: ${mentorName}`,
    `Student: ${studentName}`,
    `Topic: ${session.topic || "Mentoring Session"}`,
  ];
  if (session.notes) descriptionParts.push(`Student Notes: ${session.notes}`);
  if (session.mentorNote) descriptionParts.push(`Mentor Note: ${session.mentorNote}`);

  const eventPayload = {
    summary: `GOC Mentorship: ${session.topic || "1:1 Session"} (${studentName})`,
    description: descriptionParts.join("\n"),
    start,
    end,
    attendees,
    conferenceData: {
      createRequest: {
        requestId: `goc-${session._id}-${crypto.randomBytes(6).toString("hex")}`,
        conferenceSolutionKey: { type: "hangoutsMeet" },
      },
    },
  };

  const res = await fetch(
    `${GOOGLE_CALENDAR_EVENTS_URL}?conferenceDataVersion=1&sendUpdates=all`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(eventPayload),
    }
  );

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const apiErr = data.error?.message || `Calendar API error (${res.status})`;
    const err = new Error(apiErr);
    err.statusCode = res.status;
    throw err;
  }

  const meetingLink =
    data.hangoutLink ||
    data.conferenceData?.entryPoints?.find((e) => e.entryPointType === "video")?.uri ||
    "";

  if (!meetingLink) {
    throw new Error("Google Calendar created an event without a Meet video link");
  }

  return {
    meetingLink,
    googleEventId: data.id || "",
    googleSpaceName: "",
    meetingProvider: "google_meet",
  };
}

async function createViaMeetSpacesApi(accessToken) {
  const res = await fetch(GOOGLE_MEET_SPACES_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({}),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.meetingUri) {
    const apiErr = data.error?.message || `Google Meet API error (${res.status})`;
    const err = new Error(apiErr);
    err.statusCode = res.status;
    throw err;
  }

  return {
    meetingLink: data.meetingUri,
    googleEventId: "",
    googleSpaceName: data.name || "",
    meetingProvider: "google_meet",
  };
}

/**
 * Generates a real Google Meet link for a mentorship session.
 * Primary: Google Calendar API v3 (creates Meet link + scheduled event + student invite).
 * Fallback: Google Meet REST API v2 (creates Meet space URI directly).
 */
async function createGoogleMeetForSession(mentorUserId, session) {
  const accessToken = await getValidAccessToken(mentorUserId);

  try {
    return await createViaCalendarApi(accessToken, session);
  } catch (calendarErr) {
    console.warn(
      "Google Calendar API create failed, falling back to Google Meet REST API v2:",
      calendarErr.message
    );
    try {
      return await createViaMeetSpacesApi(accessToken);
    } catch (meetErr) {
      throw new Error(
        `Could not create Google Meet link. Make sure Google Meet REST API or Google Calendar API is enabled in Google Cloud Console. (${meetErr.message})`
      );
    }
  }
}

async function updateGoogleCalendarEvent(mentorUserId, session) {
  if (!session.googleEventId) return;
  try {
    const accessToken = await getValidAccessToken(mentorUserId);
    const timezone = session.mentor?.timezone || "UTC";
    const { start, end } = buildCalendarDateTimes(session, timezone);

    const res = await fetch(
      `${GOOGLE_CALENDAR_EVENTS_URL}/${encodeURIComponent(session.googleEventId)}?sendUpdates=all`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ start, end }),
      }
    );

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      console.warn(
        "Google Calendar reschedule sync warning:",
        data.error?.message || res.status
      );
    }
  } catch (err) {
    console.warn("Google Calendar reschedule sync skipped:", err.message);
  }
}

async function deleteGoogleCalendarEvent(mentorUserId, session) {
  if (!session.googleEventId) return;
  try {
    const accessToken = await getValidAccessToken(mentorUserId);
    const res = await fetch(
      `${GOOGLE_CALENDAR_EVENTS_URL}/${encodeURIComponent(session.googleEventId)}?sendUpdates=all`,
      {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      }
    );

    if (!res.ok && res.status !== 404 && res.status !== 410) {
      const data = await res.json().catch(() => ({}));
      console.warn(
        "Google Calendar cancel sync warning:",
        data.error?.message || res.status
      );
    }
  } catch (err) {
    console.warn("Google Calendar cancel sync skipped:", err.message);
  }
}

async function disconnectGoogleMeet(userId) {
  const user = await User.findById(userId).select(
    "+googleMeet.accessToken +googleMeet.refreshToken"
  );
  if (!user) return;

  const tokenToRevoke = user.googleMeet?.refreshToken || user.googleMeet?.accessToken;
  if (tokenToRevoke) {
    try {
      await fetch(`${GOOGLE_REVOKE_URL}?token=${encodeURIComponent(tokenToRevoke)}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      });
    } catch (err) {
      console.warn("Google token revoke warning:", err.message);
    }
  }

  user.googleMeet = {
    connected: false,
    email: "",
    accessToken: "",
    refreshToken: "",
    tokenExpiry: null,
    connectedAt: null,
  };
  await user.save();
}

module.exports = {
  isGoogleMeetConfigured,
  getRedirectUri,
  sanitizeReturnUrl,
  buildAuthUrl,
  verifyOAuthState,
  exchangeCodeForTokens,
  getValidAccessToken,
  createGoogleMeetForSession,
  updateGoogleCalendarEvent,
  deleteGoogleCalendarEvent,
  disconnectGoogleMeet,
};
