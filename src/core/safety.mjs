import path from "node:path";

export const PROTECTED_PATH_LABELS = Object.freeze([
  ".env",
  ".env.*",
  ".git/",
  ".github/workflows/",
  "sonar-project.properties",
  "package.json",
  "package-lock.json",
  "node_modules/",
  "*.bak",
  "*.key",
  "*.pem",
  "*.crt",
  "*.pfx",
  "id_rsa*",
  "credentials*",
  "secrets*"
]);

const PROTECTED_PATTERNS = [
  /(?:^|\/)\.env(?:\.[^/]*)?$/i,
  /(?:^|\/)\.git(?:\/|$)/i,
  /(?:^|\/)\.github(?:\/|$)/i,
  /(?:^|\/)sonar-project\.properties$/i,
  /(?:^|\/)package(?:-lock)?\.json$/i,
  /(?:^|\/)node_modules(?:\/|$)/i,
  /\.bak$/i,
  /\.(?:key|pem|crt|pfx|p12)$/i,
  /(?:^|\/)id_(?:rsa|dsa|ecdsa|ed25519)(?:\.[^/]*)?$/i,
  /(?:^|\/)(?:credentials?|secrets?)(?:\.[^/]*)?$/i,
  /(?:^|\/)store\.key$/i
];

const SENSITIVE_KEY_PATTERN = /^(?:api[-_]?key|access[-_]?token|auth[-_]?token|bearer|client[-_]?secret|credential|credentials|password|passwd|private[-_]?key|secret|secrets|session[-_]?token|sonar[-_]?token|github[-_]?token|openai[-_]?api[-_]?key|anthropic[-_]?api[-_]?key|omega[-_]?store[-_]?key)$/i;

const SECRET_VALUE_RULES = [
  { name: "github_classic_token", pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { name: "github_pat", pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { name: "openai_or_sk_key", pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { name: "aws_access_key", pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "google_api_key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: "slack_token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: "private_key_block", pattern: /-----BEGIN [A-Z0-9 ]{1,40}PRIVATE KEY-----/g },
  { name: "bearer_header", pattern: /Bearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi },
  { name: "env_secret_assignment", pattern: /\b(?:API_KEY|SECRET|PASSWORD|TOKEN|PRIVATE_KEY|OMEGA_STORE_KEY)\s*=\s*[^\s"']{6,}/gi }
];

const REDACTED = "[REDACTED]";

export function normalizePosixPath(value) {
  return String(value ?? "").replaceAll("\\", "/").replace(/^\.\//, "").trim();
}

export function isPathTraversal(filePath) {
  const raw = String(filePath ?? "");
  if (!raw.trim() || raw.includes("\0")) return true;
  if (path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw) || raw.startsWith("/") || raw.startsWith("\\")) {
    return true;
  }
  const normalized = normalizePosixPath(raw);
  const segments = normalized.split("/");
  return segments.includes("..");
}

export function isProtectedPath(filePath) {
  const normalized = normalizePosixPath(filePath);
  if (!normalized) return true;
  if (isPathTraversal(filePath)) return true;
  return PROTECTED_PATTERNS.some(pattern => pattern.test(normalized));
}

function trimEdgeDashes(value) {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "-") {
    start += 1;
  }
  while (end > start && value[end - 1] === "-") {
    end -= 1;
  }
  return value.slice(start, end);
}

export function sanitizeIdSegment(value, fallback = "item") {
  const collapsed = String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-");
  const cleaned = trimEdgeDashes(collapsed).slice(0, 48);
  return cleaned || fallback;
}

export function resolveIsolatedWorkspace(workspaceRoot, runId, taskId) {
  if (typeof workspaceRoot !== "string" || !workspaceRoot.trim()) {
    throw new Error("A non-empty workspaceRoot is required.");
  }
  const rootResolved = path.resolve(workspaceRoot);
  const safeRun = sanitizeIdSegment(runId, "run");
  const safeTask = sanitizeIdSegment(taskId, "task");
  const candidate = path.resolve(rootResolved, safeRun, safeTask);
  const relative = path.relative(rootResolved, candidate);

  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Resolved workspace escapes workspaceRoot: ${safeRun}/${safeTask}`);
  }

  return {
    root: rootResolved,
    path: candidate,
    relativePath: normalizePosixPath(relative),
    branchName: `nightowl/${safeRun}/${safeTask}`,
    isolated: true
  };
}

export function detectSecretPatterns(text) {
  if (typeof text !== "string" || !text) return [];
  const matches = [];
  for (const rule of SECRET_VALUE_RULES) {
    rule.pattern.lastIndex = 0;
    if (rule.pattern.test(text)) {
      matches.push(rule.name);
    }
  }
  return matches;
}

function redactString(value) {
  let output = value;
  for (const rule of SECRET_VALUE_RULES) {
    rule.pattern.lastIndex = 0;
    output = output.replace(rule.pattern, REDACTED);
  }
  return output;
}

export function redactSecrets(value, depth = 0, seen = new WeakSet()) {
  if (depth > 12) return "[TRUNCATED]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactString(value);
  if (typeof value !== "object") return value;
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map(item => redactSecrets(item, depth + 1, seen));
  }

  const sanitized = {};
  for (const [key, entry] of Object.entries(value)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      sanitized[key] = REDACTED;
    } else {
      sanitized[key] = redactSecrets(entry, depth + 1, seen);
    }
  }
  return sanitized;
}

export function sanitizeErrorMessage(error) {
  const raw = error instanceof Error ? error.message : String(error ?? "Unknown error");
  return redactString(raw).slice(0, 1000);
}
