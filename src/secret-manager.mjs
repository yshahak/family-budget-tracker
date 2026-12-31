import { SecretManagerServiceClient } from '@google-cloud/secret-manager';

const DEFAULT_PROJECT = process.env.GOOGLE_CLOUD_PROJECT || process.env.GCP_PROJECT || 'shahakbudgethelper';

let _client = null;
function getClient() {
  if (!_client) _client = new SecretManagerServiceClient();
  return _client;
}

/**
 * Redact known secret values, long opaque tokens, and 6+ digit numbers (account/ID numbers)
 * so they never leak into stdout or Firestore scrape_logs.
 */
export function redactSecrets(input, secrets = []) {
  let text = String(input ?? '');
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 6) {
      text = text.split(s).join('[REDACTED]');
    }
  }
  // Mask base64url/opaque tokens (40+ chars)
  text = text.replace(/[A-Za-z0-9_-]{40,}/g, '[REDACTED_TOKEN]');
  // Mask 6+ digit numbers (account numbers, IDs, etc.), keeping last 4 digits
  text = text.replace(/\b\d{6,}\b/g, m => '…' + m.slice(-4));
  return text;
}

export async function readSecret(secretName, { projectId = DEFAULT_PROJECT, client = getClient() } = {}) {
  const name = `projects/${projectId}/secrets/${secretName}/versions/latest`;
  try {
    const [version] = await client.accessSecretVersion({ name });
    const raw = version?.payload?.data;
    if (!raw) return null;
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : Buffer.from(raw).toString('utf8');
    const trimmed = text.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch (err) {
    if (err?.code === 5) return null; // NOT_FOUND
    throw err;
  }
}

export async function writeSecretVersion(secretName, value, { projectId = DEFAULT_PROJECT, client = getClient() } = {}) {
  if (!value || typeof value !== 'string') {
    throw new Error('Refusing to write empty secret version');
  }
  const parent = `projects/${projectId}/secrets/${secretName}`;
  const [version] = await client.addSecretVersion({
    parent,
    payload: { data: Buffer.from(value, 'utf8') },
  });
  return version?.name ?? null;
}
