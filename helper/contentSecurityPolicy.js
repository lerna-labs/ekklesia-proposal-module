// Report-only: browsers report what the policy would block and block nothing.
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

export function contentSecurityPolicyReportOnly(req, res, next) {
  res.setHeader("Content-Security-Policy-Report-Only", CONTENT_SECURITY_POLICY);
  next();
}
