const DEFAULT_EXTENSION_BASE_URL = "https://app.girlsoncampus.org";

function getExtensionBaseUrl() {
  return (process.env.GOC_EXTENSION_API_URL || DEFAULT_EXTENSION_BASE_URL)
    .trim()
    .replace(/\/+$/, "");
}

function getGraphQLEndpoint() {
  return `${getExtensionBaseUrl()}/api/graphql`;
}

const USER_FIELDS_FULL = `
  id
  name
  email
  isAdmin
  isSubscribed
  subscriptionEndDate
  pendingReferralCount
  address
  state
  country
`;

const USER_FIELDS_BASIC = `
  id
  name
  email
  isAdmin
  isSubscribed
  subscriptionEndDate
`;

const USER_FIELDS_MINIMAL = `
  id
  name
  email
`;

const OPPORTUNITY_FIELDS_FULL = `
  id
  title
  type
  organization
  primaryDateLabel
  primaryDateValue
  deadline
  eventDate
  startDate
  endDate
  registrationDate
  country
  city
  isOnline
  sourceUrl
  applicationUrl
  websiteName
  eligibility
  degreeLevel
  tags
  description
  benefits
  fundingStatus
  location
  category
  duration
  contactInfo
  reminderDays
  createdAt
  updatedAt
`;

const OPPORTUNITY_FIELDS_CORE = `
  id
  title
  type
  organization
  primaryDateLabel
  primaryDateValue
  deadline
  eventDate
  startDate
  endDate
  registrationDate
  country
  city
  isOnline
  sourceUrl
  applicationUrl
  websiteName
  eligibility
  degreeLevel
  tags
  description
  benefits
  fundingStatus
  createdAt
`;

const OPPORTUNITY_FIELDS_MINIMAL = `
  id
  title
  type
  sourceUrl
`;

const ANALYZE_ITEM_FIELDS_FULL = `
  title
  type
  organization
  primaryDateLabel
  primaryDateValue
  deadline
  eventDate
  startDate
  endDate
  registrationDate
  country
  city
  isOnline
  sourceUrl
  applicationUrl
  websiteName
  eligibility
  degreeLevel
  tags
  description
  benefits
  fundingStatus
`;

const ANALYZE_ITEM_FIELDS_MINIMAL = `
  title
  type
  sourceUrl
  tags
`;

async function executeGraphQL({
  query,
  variables = {},
  token = "",
  operationName,
  timeoutMs = 30000,
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const headers = {
    "Content-Type": "application/json",
    "Apollo-Require-Preflight": "true",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const body = { query, variables };
  if (operationName) body.operationName = operationName;

  try {
    const res = await fetch(getGraphQLEndpoint(), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const rawText = await res.text();
    let json = null;
    try {
      json = rawText ? JSON.parse(rawText) : {};
    } catch {
      const err = new Error(
        `GOC Extension API returned non-JSON response (HTTP ${res.status})`
      );
      err.statusCode = res.status >= 400 ? res.status : 502;
      throw err;
    }

    if (Array.isArray(json.errors) && json.errors.length > 0) {
      const firstErr = json.errors[0];
      const err = new Error(firstErr.message || "GOC Extension GraphQL error");
      err.graphQLErrors = json.errors;
      err.code = firstErr.extensions?.code || "";
      err.statusCode =
        firstErr.message === "Login to continue"
          ? 401
          : firstErr.message === "Only Admins can perform this action"
            ? 403
            : res.status >= 400 && res.status < 500
              ? res.status
              : 400;
      throw err;
    }

    if (!res.ok) {
      const err = new Error(
        json.message ||
          json.error ||
          `GOC Extension API request failed (HTTP ${res.status})`
      );
      err.statusCode = res.status;
      throw err;
    }

    return json.data || {};
  } catch (err) {
    if (err.name === "AbortError") {
      const timeoutErr = new Error("GOC Extension API request timed out");
      timeoutErr.statusCode = 504;
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function isFieldValidationError(err) {
  if (!err) return false;
  if (err.code === "GRAPHQL_VALIDATION_FAILED") return true;
  const msg = String(err.message || "");
  return (
    msg.includes("Cannot query field") ||
    msg.includes("Unknown argument") ||
    msg.includes("Did you mean")
  );
}

async function executeWithFieldFallback(queryBuilders, options) {
  let lastErr = null;
  for (let i = 0; i < queryBuilders.length; i++) {
    try {
      return await executeGraphQL({
        ...options,
        query: queryBuilders[i](),
      });
    } catch (err) {
      lastErr = err;
      if (i < queryBuilders.length - 1 && isFieldValidationError(err)) {
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

// 1. user (Query)
async function extGetCurrentUser(token) {
  const data = await executeWithFieldFallback(
    [
      () => `query user { user { ${USER_FIELDS_FULL} } }`,
      () => `query user { user { ${USER_FIELDS_BASIC} } }`,
      () => `query user { user { ${USER_FIELDS_MINIMAL} } }`,
    ],
    { token, operationName: "user" }
  );
  return data.user || null;
}

// 2. users (Query — Admin-only on our side!)
async function extListUsers(token = "") {
  const data = await executeWithFieldFallback(
    [
      () => `query users { users { ${USER_FIELDS_FULL} } }`,
      () => `query users { users { ${USER_FIELDS_BASIC} } }`,
      () => `query users { users { ${USER_FIELDS_MINIMAL} } }`,
    ],
    { token, operationName: "users" }
  );
  return Array.isArray(data.users) ? data.users : [];
}

// 3. registerUser (Mutation)
async function extRegisterUser({
  name,
  email,
  password,
  address,
  state,
  country,
}) {
  const variables = {
    name: String(name || "").trim(),
    email: String(email || "").trim(),
    password: String(password || ""),
  };
  if (address) variables.address = String(address).trim();
  if (state) variables.state = String(state).trim();
  if (country) variables.country = String(country).trim();

  const query = `
    mutation registerUser(
      $name: String!
      $email: String!
      $password: String!
      $address: String
      $state: String
      $country: String
    ) {
      registerUser(
        name: $name
        email: $email
        password: $password
        address: $address
        state: $state
        country: $country
      ) {
        id
        name
        email
        token
      }
    }
  `;

  const data = await executeGraphQL({
    query,
    variables,
    operationName: "registerUser",
  });
  return data.registerUser;
}

// 4. login (Mutation)
async function extLogin({ email, password }, timeoutMs = 15000) {
  const data = await executeWithFieldFallback(
    [
      () => `
        mutation login($email: String!, $password: String!) {
          login(email: $email, password: $password) {
            token
            error
            user { ${USER_FIELDS_BASIC} }
          }
        }
      `,
      () => `
        mutation login($email: String!, $password: String!) {
          login(email: $email, password: $password) {
            token
            error
            user { ${USER_FIELDS_MINIMAL} }
          }
        }
      `,
    ],
    {
      variables: {
        email: String(email || "").trim(),
        password: String(password || ""),
      },
      operationName: "login",
      timeoutMs,
    }
  );
  return data.login;
}

// 5. sendResetPasswordLink (Mutation)
async function extSendResetPasswordLink({ email }) {
  const query = `
    mutation sendResetPasswordLink($email: String!) {
      sendResetPasswordLink(email: $email) {
        message
      }
    }
  `;
  const data = await executeGraphQL({
    query,
    variables: { email: String(email || "").trim() },
    operationName: "sendResetPasswordLink",
  });
  return data.sendResetPasswordLink;
}

// 6. resetPassword (Mutation)
async function extResetPassword({ password, token }) {
  const query = `
    mutation resetPassword($password: String!, $token: String!) {
      resetPassword(password: $password, token: $token) {
        status
        message
      }
    }
  `;
  const data = await executeGraphQL({
    query,
    variables: {
      password: String(password || ""),
      token: String(token || "").trim(),
    },
    operationName: "resetPassword",
  });
  return data.resetPassword;
}

// 7. updateAdminStatus (Mutation — Admin bearer required; note upstream always promotes to true)
async function extUpdateAdminStatus(token, { userId, status = true }) {
  const query = `
    mutation updateAdminStatus($userId: String!, $status: Boolean) {
      updateAdminStatus(userId: $userId, status: $status) {
        id
        isAdmin
      }
    }
  `;
  const data = await executeGraphQL({
    query,
    variables: { userId: String(userId), status: Boolean(status) },
    token,
    operationName: "updateAdminStatus",
  });
  return data.updateAdminStatus;
}

// 8. deleteUser (Mutation — Admin bearer required)
async function extDeleteUser(token, { id }) {
  const query = `
    mutation deleteUser($id: String!) {
      deleteUser(id: $id) {
        id
        name
        email
      }
    }
  `;
  const data = await executeGraphQL({
    query,
    variables: { id: String(id) },
    token,
    operationName: "deleteUser",
  });
  return data.deleteUser;
}

// 9. giveFreeMonth (Mutation — Admin bearer required)
async function extGiveFreeMonth(token, { userId }) {
  const data = await executeWithFieldFallback(
    [
      () => `
        mutation giveFreeMonth($userId: String!) {
          giveFreeMonth(userId: $userId) {
            id
            subscriptionEndDate
            pendingReferralCount
          }
        }
      `,
      () => `
        mutation giveFreeMonth($userId: String!) {
          giveFreeMonth(userId: $userId) {
            id
            subscriptionEndDate
          }
        }
      `,
    ],
    {
      variables: { userId: String(userId) },
      token,
      operationName: "giveFreeMonth",
    }
  );
  return data.giveFreeMonth;
}

// 10. opportunities (Query — Bearer token required)
async function extGetOpportunities(token, { type, search } = {}) {
  const variables = {};
  if (type && type !== "all") variables.type = String(type).trim();
  if (search && String(search).trim()) variables.search = String(search).trim();

  const data = await executeWithFieldFallback(
    [
      () => `
        query opportunities($type: String, $search: String) {
          opportunities(type: $type, search: $search) {
            ${OPPORTUNITY_FIELDS_FULL}
          }
        }
      `,
      () => `
        query opportunities($type: String, $search: String) {
          opportunities(type: $type, search: $search) {
            ${OPPORTUNITY_FIELDS_CORE}
          }
        }
      `,
      () => `
        query opportunities($type: String, $search: String) {
          opportunities(type: $type, search: $search) {
            ${OPPORTUNITY_FIELDS_MINIMAL}
          }
        }
      `,
    ],
    { token, variables, operationName: "opportunities" }
  );
  return Array.isArray(data.opportunities) ? data.opportunities : [];
}

// 11. analyzePageForOpportunities (Mutation — Bearer token required; AI preview only)
async function extAnalyzePageForOpportunities(token, { html, title, url }) {
  const variables = {
    html: String(html || ""),
    title: String(title || "").trim(),
    url: String(url || "").trim(),
  };

  const data = await executeWithFieldFallback(
    [
      () => `
        mutation analyzePageForOpportunities($html: String!, $title: String!, $url: String!) {
          analyzePageForOpportunities(html: $html, title: $title, url: $url) {
            saved { ${ANALYZE_ITEM_FIELDS_FULL} }
            skipped
            total
          }
        }
      `,
      () => `
        mutation analyzePageForOpportunities($html: String!, $title: String!, $url: String!) {
          analyzePageForOpportunities(html: $html, title: $title, url: $url) {
            saved { ${ANALYZE_ITEM_FIELDS_MINIMAL} }
            skipped
            total
          }
        }
      `,
    ],
    {
      token,
      variables,
      operationName: "analyzePageForOpportunities",
      timeoutMs: 90000,
    }
  );
  return data.analyzePageForOpportunities;
}

// 12. saveOpportunity (Mutation — Bearer token required; upserts by userId + title + sourceUrl)
async function extSaveOpportunity(token, input) {
  const allowedOptionalKeys = [
    "organization",
    "primaryDateLabel",
    "primaryDateValue",
    "deadline",
    "eventDate",
    "startDate",
    "endDate",
    "registrationDate",
    "country",
    "city",
    "isOnline",
    "applicationUrl",
    "websiteName",
    "eligibility",
    "degreeLevel",
    "tags",
    "description",
    "benefits",
    "fundingStatus",
  ];

  const variables = {
    title: String(input.title || "").trim(),
    type: String(input.type || "scholarship").trim(),
    sourceUrl: String(input.sourceUrl || "").trim(),
  };

  for (const key of allowedOptionalKeys) {
    if (input[key] !== undefined && input[key] !== null && input[key] !== "") {
      if (key === "tags") {
        variables.tags = Array.isArray(input.tags)
          ? input.tags.map((t) => String(t).trim()).filter(Boolean)
          : String(input.tags)
              .split(",")
              .map((t) => t.trim())
              .filter(Boolean);
      } else if (key === "isOnline") {
        variables.isOnline = Boolean(input.isOnline);
      } else {
        variables[key] = String(input[key]).trim();
      }
    }
  }

  const mutationHeader = `
    mutation saveOpportunity(
      $title: String!
      $type: String!
      $sourceUrl: String!
      $organization: String
      $primaryDateLabel: String
      $primaryDateValue: String
      $deadline: String
      $eventDate: String
      $startDate: String
      $endDate: String
      $registrationDate: String
      $country: String
      $city: String
      $isOnline: Boolean
      $applicationUrl: String
      $websiteName: String
      $eligibility: String
      $degreeLevel: String
      $tags: [String!]
      $description: String
      $benefits: String
      $fundingStatus: String
    ) {
      saveOpportunity(
        title: $title
        type: $type
        sourceUrl: $sourceUrl
        organization: $organization
        primaryDateLabel: $primaryDateLabel
        primaryDateValue: $primaryDateValue
        deadline: $deadline
        eventDate: $eventDate
        startDate: $startDate
        endDate: $endDate
        registrationDate: $registrationDate
        country: $country
        city: $city
        isOnline: $isOnline
        applicationUrl: $applicationUrl
        websiteName: $websiteName
        eligibility: $eligibility
        degreeLevel: $degreeLevel
        tags: $tags
        description: $description
        benefits: $benefits
        fundingStatus: $fundingStatus
      )
  `;

  const data = await executeWithFieldFallback(
    [
      () => `${mutationHeader} { ${OPPORTUNITY_FIELDS_CORE} } }`,
      () => `${mutationHeader} { ${OPPORTUNITY_FIELDS_MINIMAL} } }`,
    ],
    { token, variables, operationName: "saveOpportunity" }
  );
  return data.saveOpportunity;
}

// 13. deleteOpportunity (Mutation — Bearer token required; owner only)
async function extDeleteOpportunity(token, { id }) {
  const query = `
    mutation deleteOpportunity($id: String!) {
      deleteOpportunity(id: $id) {
        id
        title
        type
        sourceUrl
      }
    }
  `;
  const data = await executeGraphQL({
    query,
    variables: { id: String(id) },
    token,
    operationName: "deleteOpportunity",
  });
  return data.deleteOpportunity;
}

// 14. deleteAllOpportunities (Mutation — Bearer token required)
async function extDeleteAllOpportunities(token) {
  const query = `
    mutation deleteAllOpportunities {
      deleteAllOpportunities
    }
  `;
  const data = await executeGraphQL({
    query,
    variables: {},
    token,
    operationName: "deleteAllOpportunities",
  });
  return data.deleteAllOpportunities;
}

// 15. shareOpportunitiesByEmail (Mutation — Bearer token required)
async function extShareOpportunitiesByEmail(
  token,
  { recipientEmail, opportunityIds }
) {
  const query = `
    mutation shareOpportunitiesByEmail($recipientEmail: String!, $opportunityIds: [String!]!) {
      shareOpportunitiesByEmail(recipientEmail: $recipientEmail, opportunityIds: $opportunityIds) {
        status
        message
      }
    }
  `;
  const data = await executeGraphQL({
    query,
    variables: {
      recipientEmail: String(recipientEmail || "").trim(),
      opportunityIds: Array.isArray(opportunityIds)
        ? opportunityIds.map(String)
        : [],
    },
    token,
    operationName: "shareOpportunitiesByEmail",
  });
  return data.shareOpportunitiesByEmail;
}

// 16. POST /api/send-deadline-reminders (Wrapped safely behind our backend auth)
async function extSendDeadlineReminders({ email }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(`${getExtensionBaseUrl()}/api/send-deadline-reminders`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: String(email || "").trim() }),
      signal: controller.signal,
    });

    const rawText = await res.text();
    let json = {};
    try {
      json = rawText ? JSON.parse(rawText) : {};
    } catch {
      json = { message: rawText || `HTTP ${res.status}` };
    }

    if (!res.ok) {
      const err = new Error(
        json.error || json.message || `Reminder email failed (HTTP ${res.status})`
      );
      err.statusCode = res.status;
      throw err;
    }
    return json;
  } catch (err) {
    if (err.name === "AbortError") {
      const timeoutErr = new Error("Deadline reminder request timed out");
      timeoutErr.statusCode = 504;
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Best-effort auto-sync between Website login/register and GOC Extension account.
 * Never throws or blocks website auth if credentials differ or upstream is slow.
 */
async function tryAutoSyncExtensionAccount(
  userDoc,
  { email, password, name = "", allowRegister = false }
) {
  if (!userDoc || !email || !password) return false;
  try {
    const loginRes = await extLogin({ email, password }, 4000);
    if (loginRes && loginRes.token && !loginRes.error) {
      userDoc.gocExtension = {
        connected: true,
        userId: loginRes.user?.id || "",
        name: loginRes.user?.name || userDoc.name || "",
        email: loginRes.user?.email || email,
        isAdmin: Boolean(loginRes.user?.isAdmin),
        token: loginRes.token,
        connectedAt: new Date(),
      };
      await userDoc.save();
      return true;
    }

    if (allowRegister) {
      const cleanName = String(name || userDoc.name || "")
        .replace(/\d+/g, "")
        .trim();
      const validPassword =
        password.length >= 6 &&
        password.length <= 32 &&
        /[A-Za-z]/.test(password) &&
        /\d/.test(password);

      if (cleanName && validPassword) {
        const regRes = await extRegisterUser({
          name: cleanName,
          email,
          password,
        });
        if (regRes && regRes.token) {
          userDoc.gocExtension = {
            connected: true,
            userId: regRes.id || "",
            name: regRes.name || cleanName,
            email: regRes.email || email,
            isAdmin: false,
            token: regRes.token,
            connectedAt: new Date(),
          };
          await userDoc.save();
          return true;
        }
      }
    }
  } catch (err) {
    // Non-blocking best-effort sync
    console.warn("Extension auto-sync skipped:", err.message);
  }
  return false;
}

module.exports = {
  getExtensionBaseUrl,
  getGraphQLEndpoint,
  extGetCurrentUser,
  extListUsers,
  extRegisterUser,
  extLogin,
  extSendResetPasswordLink,
  extResetPassword,
  extUpdateAdminStatus,
  extDeleteUser,
  extGiveFreeMonth,
  extGetOpportunities,
  extAnalyzePageForOpportunities,
  extSaveOpportunity,
  extDeleteOpportunity,
  extDeleteAllOpportunities,
  extShareOpportunitiesByEmail,
  extSendDeadlineReminders,
  tryAutoSyncExtensionAccount,
};
