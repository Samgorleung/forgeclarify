import Resolver from '@forge/resolver';
import api, { route } from '@forge/api';

// Create the Forge Resolver instance used by the Custom UI Confluence context menu.
// Each resolver.define(...) entry maps to an invoke('<name>', payload) call in static/hello-world/src/App.js.
const resolver = new Resolver();

// Shared system prompt instructing Gemini to return the exact JSON schema
// expected by both the Custom UI frontend (App.js) and the ForgeClarify Rovo Agent.
const AUDIT_SYSTEM_INSTRUCTION = `You are ForgeClarify, an elite Agile & Systems Architecture Auditor.
Audit the provided requirement text concisely. Identify:
1. Ambiguities & edge cases (2 to 4 concise bullet strings).
2. Architecture risks and non-functional requirements (2 to 4 concise bullet strings).
3. Generate 2 to 3 structured Jira Backlog items (User Stories with Given/When/Then Acceptance Criteria, or Technical Spike tasks).

Return strictly JSON matching this exact structure:
{
  "summary": "Brief 1-2 sentence executive summary of findings",
  "readinessScore": 45,
  "ambiguities": ["Item 1", "Item 2"],
  "architectureRisks": ["Risk 1", "Risk 2"],
  "suggestedTickets": [
    {
      "summary": "Short title",
      "issueType": "Story",
      "description": "User story details with Given/When/Then acceptance criteria"
    },
    {
      "summary": "Technical spike title",
      "issueType": "Task",
      "description": "Technical spike details"
    }
  ]
}`;

/**
 * Runs a fetch request and reads its text body under a hard wall-clock timeout.
 *
 * Forge's egress `fetch` wrapper does not always reject promptly when only
 * `AbortController.abort()` is called, which can allow a stalled request to
 * hit Forge's 25-second invocation limit. Combining `controller.abort()` with
 * `Promise.race` guarantees control returns to our fallback loop on time while
 * still signalling cancellation to the underlying socket when supported.
 *
 * @param {string} url - Request URL.
 * @param {Object} options - Standard fetch options (excluding `signal`).
 * @param {number} timeoutMs - Hard timeout in milliseconds.
 * @returns {Promise<{ok: boolean, status: number, rawBody: string}>}
 */
async function fetchWithHardTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  let timeoutId;

  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      try {
        controller.abort();
      } catch (_abortErr) {
        // Ignore if the Forge fetch shim does not support aborting in-flight calls.
      }
      reject(new Error(`Request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  // Bound both headers and response body reading inside the same timeout window.
  const requestPromise = (async () => {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });
    const rawBody = await response.text();
    return {
      ok: response.ok,
      status: response.status,
      rawBody
    };
  })();

  // Prevent unhandled rejection noise if the underlying fetch settles after a timeout.
  requestPromise.catch(() => {});

  try {
    return await Promise.race([requestPromise, timeoutPromise]);
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Calls the Google Gemini API using a four-tier fallback chain:
 *   1. `gemini-helium` (primary, thinkingLevel: 'minimal', up to 10s)
 *   2. `gemini-4-hydrogen` (fallback, thinkingLevel: 'low', up to 10s)
 *   3. `gemini-3.8-flash` (fallback, thinkingLevel: 'low', up to 9s)
 *   4. `gemini-3.6-flash` (last-resort fallback, thinkingLevel: 'minimal', full remaining budget up to 18s)
 *
 * Sampling parameters (`temperature`, `topP`, `topK`) are intentionally omitted
 * from `generationConfig` because Gemini Helium and Gemini 4 Hydrogen reject or
 * ignore sampling overrides. `maxOutputTokens` is capped at 1200 and all attempts
 * share a strict 21-second total budget with immediate zero-sleep cascading on
 * fast 503/429 errors so the function stays safely under Forge's 25-second limit.
 *
 * @param {string} systemInstruction - Role and strict JSON output specification for Gemini.
 * @param {string} userText - The requirement specification text to audit.
 * @returns {Promise<Object>} Parsed audit JSON object with `modelUsed` metadata.
 */
async function callGeminiWithFallback(systemInstruction, userText) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY environment variable is not configured.');
  }

  // Ordered 4-tier model fallback chain with per-model thinkingLevel and timeout caps.
  // `gemini-3.6-flash` supports `thinkingLevel: 'minimal'` (near-off thinking) and
  // receives the full remaining budget (up to 18s) so it is never cut off mid-generation.
  const candidateModels = [
    { name: 'gemini-helium', thinkingLevel: 'minimal', maxTimeoutMs: 10000 },
    { name: 'gemini-4-hydrogen', thinkingLevel: 'low', maxTimeoutMs: 10000 },
    { name: 'gemini-3.8-flash', thinkingLevel: 'low', maxTimeoutMs: 9000 },
    { name: 'gemini-3.6-flash', thinkingLevel: 'minimal', maxTimeoutMs: 18000 }
  ];

  // Strict 21s total budget leaves a ~4s safety margin below Forge's 25s hard limit.
  // Fast failures (e.g. HTTP 503/429 in 1-4s) cascade immediately with zero sleep
  // to the next tier; if earlier models consume the budget via timeouts, later
  // tiers are skipped cleanly once remaining time drops below `minRemainingBudgetMs`.
  const totalBudgetMs = 21000;
  const minRemainingBudgetMs = 2500;
  const deadline = Date.now() + totalBudgetMs;

  let lastError = null;

  for (let i = 0; i < candidateModels.length; i += 1) {
    const { name: model, thinkingLevel, maxTimeoutMs } = candidateModels[i];
    const remainingMs = deadline - Date.now();

    if (remainingMs < minRemainingBudgetMs) {
      console.warn(
        `Skipping ${model}: only ${remainingMs}ms remaining in ${totalBudgetMs}ms budget.`
      );
      break;
    }

    const timeoutMs = Math.min(maxTimeoutMs, remainingMs);
    const attemptStart = Date.now();

    try {
      console.log(
        `Calling Gemini with model: ${model} (thinkingLevel: ${thinkingLevel}, maxOutputTokens: 1200, timeout: ${timeoutMs}ms, budgetLeft: ${remainingMs}ms)...`
      );
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

      const { ok, status, rawBody } = await fetchWithHardTimeout(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [
              {
                role: 'user',
                parts: [{ text: `Requirement text to audit:\n${userText}` }]
              }
            ],
            systemInstruction: {
              parts: [{ text: systemInstruction }]
            },
            // Omit sampling params (temperature, topP/top_p, topK/top_k) for
            // Gemini Helium & Gemini 4 Hydrogen compatibility.
            generationConfig: {
              responseMimeType: 'application/json',
              maxOutputTokens: 1200,
              thinkingConfig: {
                thinkingLevel
              }
            }
          })
        },
        timeoutMs
      );

      const elapsedMs = Date.now() - attemptStart;

      if (ok) {
        const result = JSON.parse(rawBody);
        const parts = result.candidates?.[0]?.content?.parts || [];
        // Skip thought parts when thinkingConfig is enabled and read the JSON answer part.
        const textPart = parts.find((p) => !p.thought && p.text) || parts[parts.length - 1];
        const rawJson = textPart?.text;

        if (!rawJson) {
          throw new Error('Empty JSON response from Gemini.');
        }

        const parsedAudit = JSON.parse(rawJson);
        console.log(`Model ${model} succeeded in ${elapsedMs}ms (modelUsed: ${model}).`);
        return {
          ...parsedAudit,
          modelUsed: model
        };
      }

      console.warn(`Model ${model} returned HTTP ${status} in ${elapsedMs}ms: ${rawBody}`);
      lastError = new Error(`Gemini API error (${status})`);

      // Fail fast on authentication errors since switching models won't fix a bad key.
      if (status === 401) {
        break;
      }

      // Immediately cascade (no sleep/backoff) to the next fallback model on
      // 503/429 high demand, missing model access (404), unsupported params (400),
      // or transient server errors.
      continue;
    } catch (err) {
      const elapsedMs = Date.now() - attemptStart;
      console.warn(`Call failed for ${model} after ${elapsedMs}ms: ${err.message}`);
      lastError = err;
    }
  }

  throw new Error(`Audit failed: ${lastError?.message || 'Service busy'}. Please click Run Audit again.`);
}

/**
 * Shared requirement-auditing workflow used by both the Confluence Custom UI
 * resolver and the ForgeClarify Rovo Agent action.
 *
 * @param {string} text - Raw requirement text to audit.
 * @returns {Promise<Object>} Structured audit findings from Gemini.
 */
async function auditRequirementText(text) {
  if (!text || typeof text !== 'string' || !text.trim()) {
    throw new Error('Please provide or highlight requirement text first.');
  }

  return await callGeminiWithFallback(AUDIT_SYSTEM_INSTRUCTION, text.trim());
}

// Warm-container cache mapping Jira cloudId -> real tenant baseUrl (e.g. https://site.atlassian.net).
const siteBaseUrlCache = new Map();

/**
 * Resolves the real user-facing Jira base URL (for example, "https://one-atlas-u2k8n.atlassian.net")
 * without risking latency or failing issue creation.
 *
 * Resolution order:
 * 1. Invocation context (`siteUrl` or origin of `confluence.url`) -> 0ms.
 * 2. Warm in-memory cache keyed by `cloudId` -> 0ms.
 * 3. `GET /rest/api/3/serverInfo` (run concurrently with issue creation, capped at 2s) -> ~0ms added latency.
 *
 * @param {Object} [invocationContext] - Combined Forge/Rovo invocation context.
 * @returns {Promise<string|null>} Base URL without trailing slash, or null if unavailable.
 */
async function resolveJiraSiteBaseUrl(invocationContext = {}) {
  const directUrl =
    invocationContext?.siteUrl ||
    invocationContext?.confluence?.url ||
    null;

  if (directUrl && typeof directUrl === 'string') {
    try {
      const origin = new URL(directUrl).origin;
      if (origin && !origin.includes('api.atlassian.com')) {
        return origin.replace(/\/+$/, '');
      }
    } catch (_err) {
      // Ignore malformed context URL and fall through to serverInfo.
    }
  }

  const cloudId = invocationContext?.cloudId || null;
  if (cloudId && siteBaseUrlCache.has(cloudId)) {
    return siteBaseUrlCache.get(cloudId);
  }

  // Cap serverInfo at 2s and swallow errors so URL lookup can never block or fail issue creation.
  let timeoutId;
  const timeoutPromise = new Promise((resolve) => {
    timeoutId = setTimeout(() => resolve(null), 2000);
  });

  const serverInfoPromise = (async () => {
    try {
      const response = await api.asApp().requestJira(route`/rest/api/3/serverInfo`, {
        headers: {
          'Accept': 'application/json'
        }
      });

      if (!response.ok) {
        return null;
      }

      const info = await response.json();
      if (info?.baseUrl && typeof info.baseUrl === 'string') {
        const normalized = info.baseUrl.replace(/\/+$/, '');
        if (cloudId) {
          siteBaseUrlCache.set(cloudId, normalized);
        }
        return normalized;
      }
      return null;
    } catch (err) {
      console.warn(`Could not resolve Jira baseUrl from serverInfo: ${err.message}`);
      return null;
    }
  })();

  try {
    return await Promise.race([serverInfoPromise, timeoutPromise]);
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Shared Jira issue creation workflow used by both the Custom UI resolver
 * and the ForgeClarify Rovo Agent action.
 *
 * Uses Atlassian Document Format (ADF) for the description field as required by
 * Jira Cloud REST API v3, and Forge's `route` tagged template literal for safe URL construction.
 * Also resolves the real site browse URL concurrently so Rovo Chat can render a real link
 * without ever guessing a placeholder domain.
 *
 * @param {Object} params
 * @param {string} [params.projectKey='SCRUM'] - Target Jira project key.
 * @param {string} [params.summary='ForgeClarify Backlog Item'] - Short issue title.
 * @param {string} [params.description='Generated by ForgeClarify'] - Issue body text.
 * @param {string} [params.issueType='Story'] - Jira issue type name (e.g. Story, Task).
 * @param {Object} [invocationContext] - Optional Forge/Rovo invocation context for site URL resolution.
 * @returns {Promise<{key: string, id: string, projectKey: string, issueType: string, summary: string, url?: string}>}
 */
async function createJiraIssueRecord(
  {
    projectKey = 'SCRUM',
    summary,
    description,
    issueType = 'Story'
  } = {},
  invocationContext = {}
) {
  const normalizedProjectKey = (projectKey && String(projectKey).trim()) || 'SCRUM';
  const normalizedSummary = (summary && String(summary).trim()) || 'ForgeClarify Backlog Item';
  const normalizedDescription =
    (description && String(description).trim()) || 'Generated by ForgeClarify';
  const normalizedIssueType = (issueType && String(issueType).trim()) || 'Story';

  const payload = {
    fields: {
      project: { key: normalizedProjectKey },
      summary: normalizedSummary,
      description: {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: normalizedDescription }]
          }
        ]
      },
      issuetype: { name: normalizedIssueType }
    }
  };

  // Start resolving the real Jira site baseUrl in parallel with issue creation so it adds ~0ms.
  const baseUrlPromise = resolveJiraSiteBaseUrl(invocationContext);

  // Call Jira REST API v3 as the installed Forge app (preserving the existing working
  // cross-product Confluence -> Jira and autonomous Rovo Agent creation flow).
  const response = await api.asApp().requestJira(route`/rest/api/3/issue`, {
    method: 'POST',
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const errorData = await response.text();
    throw new Error(`Failed to create Jira ticket: ${errorData}`);
  }

  const data = await response.json();
  const baseUrl = await baseUrlPromise;
  const browseUrl = baseUrl ? `${baseUrl}/browse/${data.key}` : undefined;

  return {
    key: data.key,
    id: data.id,
    projectKey: normalizedProjectKey,
    issueType: normalizedIssueType,
    summary: normalizedSummary,
    ...(browseUrl ? { url: browseUrl } : {})
  };
}

/**
 * Recursively extracts plain text from an Atlassian Document Format (ADF) node tree.
 * Used as a fallback when a Rovo Agent is assigned directly to a Jira work item and
 * we need to read that issue's description text.
 *
 * @param {Object|string|null} node - ADF document/node or plain string.
 * @returns {string} Flattened plain text.
 */
function extractTextFromAdf(node) {
  if (!node) {
    return '';
  }
  if (typeof node === 'string') {
    return node;
  }
  if (typeof node.text === 'string') {
    return node.text;
  }
  if (Array.isArray(node.content)) {
    return node.content
      .map((child) => extractTextFromAdf(child))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/**
 * Fetches a Jira issue's summary and description as plain text when Rovo invokes
 * the audit action from a Jira work item context without explicit text input.
 * Uses the existing `read:jira-work` scope declared in manifest.yml.
 *
 * @param {string} issueKey - Jira issue key (for example, SCRUM-12).
 * @returns {Promise<string>} Combined summary and description text.
 */
async function fetchJiraIssueRequirementText(issueKey) {
  const response = await api
    .asApp()
    .requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary,description`, {
      headers: {
        'Accept': 'application/json'
      }
    });

  if (!response.ok) {
    const errorData = await response.text();
    throw new Error(`Failed to load Jira issue ${issueKey}: ${errorData}`);
  }

  const issue = await response.json();
  const summary = issue?.fields?.summary || '';
  const descriptionText = extractTextFromAdf(issue?.fields?.description);

  return [summary, descriptionText].filter(Boolean).join('\n\n');
}

// ============================================================================
// 1. Custom UI Resolver Handlers (Confluence Context Menu flow)
// ============================================================================

// Audit requirements text (matches static/hello-world/src/App.js schema)
async function handleAudit(req) {
  const { text } = req.payload || {};
  return await auditRequirementText(text);
}

resolver.define('auditRequirement', handleAudit);
resolver.define('auditRequirements', handleAudit);
resolver.define('auditSpec', handleAudit);

// Export validated items directly into Jira project (defaults to SCRUM)
resolver.define('createJiraIssue', async (req) => {
  const created = await createJiraIssueRecord(req.payload || {}, req.context || {});
  return {
    key: created.key,
    id: created.id,
    ...(created.url ? { url: created.url } : {})
  };
});

// Handler referenced by `resolver-fn` in manifest.yml for the Custom UI module.
export const handler = resolver.getDefinitions();

// ============================================================================
// 2. Rovo Agent Action Handlers (Rovo Chat & Assigned Work Item flow)
// ============================================================================

/**
 * Normalizes action inputs passed to a Forge Rovo Action function.
 * Forge passes action inputs directly on `payload` (e.g. `payload.requirementText`),
 * while some invocation wrappers nest them inside `payload.payload`.
 *
 * @param {Object} payload - Raw action invocation payload from Forge.
 * @returns {Object} Normalized input fields object.
 */
function extractActionInputs(payload) {
  if (payload && typeof payload.payload === 'object' && payload.payload !== null) {
    return payload.payload;
  }
  return payload || {};
}

/**
 * Rovo Action handler for `audit-requirement-spec` (`rovo-audit-fn` in manifest.yml).
 * Reuses the exact Gemini Helium -> Gemini 4 Hydrogen -> Gemini 3.8 Flash audit engine
 * used by the Confluence Custom UI panel.
 *
 * @param {Object} payload - Action inputs from Rovo (`requirementText`, plus optional `context`).
 * @param {Object} context - Forge invocation context metadata.
 * @returns {Promise<Object>} Structured audit report returned back to the Rovo Agent.
 */
export async function rovoAuditRequirement(payload, context) {
  const inputs = extractActionInputs(payload);
  let textToAudit = inputs.requirementText || inputs.text || '';

  // If ForgeClarify was assigned to or invoked on a Jira work item without explicit text,
  // attempt to load the requirement spec directly from that Jira issue.
  if (!textToAudit || !String(textToAudit).trim()) {
    const issueKey =
      payload?.context?.jira?.issueKey ||
      context?.jira?.issueKey ||
      inputs.issueKey;

    if (issueKey) {
      console.log(`Rovo audit action falling back to Jira issue ${issueKey}...`);
      textToAudit = await fetchJiraIssueRequirementText(issueKey);
    }
  }

  return await auditRequirementText(textToAudit);
}

/**
 * Rovo Action handler for `create-jira-backlog-issue` (`rovo-create-jira-fn` in manifest.yml).
 * Reuses the shared Jira issue creation logic so users can turn audited specs into
 * Jira Stories or Technical Spike Tasks directly from Rovo Chat.
 *
 * @param {Object} payload - Action inputs (`projectKey`, `summary`, `description`, `issueType`).
 * @param {Object} _context - Forge invocation context metadata.
 * @returns {Promise<Object>} Created Jira issue key and metadata returned to Rovo.
 */
export async function rovoCreateJiraIssue(payload, context) {
  const inputs = extractActionInputs(payload);
  const combinedContext = {
    ...(payload?.context || {}),
    ...(context || {})
  };
  return await createJiraIssueRecord(
    {
      projectKey: inputs.projectKey,
      summary: inputs.summary,
      description: inputs.description,
      issueType: inputs.issueType
    },
    combinedContext
  );
}
