// TEMPORARY auth stand-in for v1.
//
// Production plan (per REQUIREMENTS.md §4): Zoho One OIDC via the ALB, same pattern as
// SalesEdgeLens — the ALB attaches a signed identity token to each request and the backend
// verifies it (see Lens's token-verification approach with `jose`). That depends on confirming
// ALB/Zoho reuse with whoever manages that infra.
//
// Until that's confirmed, this middleware attaches a single hardcoded "signed-in" sales user
// to every request, so the rest of the app (routes, DB rows, UI) can be built and demoed
// end-to-end without blocking on the auth decision. Replace this file's contents with real
// OIDC token verification — nothing else in the app should need to change, since downstream
// code only ever reads `req.user`.

export const CURRENT_USER = {
  id: "00000000-0000-0000-0000-000000000001",
  name: "Srishti",
  email: "srishti@example.com",
  role: "sales",
};

export function mockAuth(req, res, next) {
  req.user = CURRENT_USER;
  next();
}
