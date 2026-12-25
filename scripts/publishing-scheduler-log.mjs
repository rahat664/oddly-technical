export function sanitizeSchedulerLogMessage(value) {
  return String(value)
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
    .replace(/((?:access|refresh)_token|client_secret|app_secret|password|authorization)\s*[:=]\s*([^\s,;]+)/gi, '$1=[REDACTED]')
    .replace(/https?:\/\/[^\s"']+[?&](?:access_token|code|client_secret)=[^\s"']+/gi, '[REDACTED_URL]')
    .slice(0, 1200);
}
