const secrets = new Set();

function registerSecret(value) {
  if (typeof value === 'string' && value.length >= 4) secrets.add(value);
}

function redactSecrets(value) {
  let text = String(value);
  for (const secret of secrets) {
    text = text.split(secret).join('[REDACTED]');
    text = text.split(encodeURIComponent(secret)).join('[REDACTED]');
  }
  return text
    .replace(/([?&](?:key|api_key|token|access_token)=)[^\s&"']+/gi, '$1[REDACTED]')
    .replace(/("(?:api_key|apiKey|secret_key|kling_access_key|kling_secret_key|access_key_id|secret_access_key|authorization|proxy-authorization|x-goog-api-key|password|proxy_password)"\s*:\s*")[^"]*/gi, '$1[REDACTED]')
    .replace(/\b(Bearer|Token|Basic)\s+[A-Za-z0-9._~+\/=-]+/g, '$1 [REDACTED]')
    .replace(/(https?:\/\/[^/\s:@]+:)[^@\s/]+@/gi, '$1[REDACTED]@');
}

module.exports = { registerSecret, redactSecrets };
