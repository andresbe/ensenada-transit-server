# Passenger account deletion

`DELETE /auth/account` (Authorization: Bearer <passenger JWT>) permanently deletes the caller's account. The account is the JWT subject; the body can never select one.

Re-authentication (body, JSON):
- email/password account: `{ "password": "..." }`
- Google account: `{ "provider": "google", "provider_token": "<fresh Google ID token>" }` (subject must match the linked identity; missing token returns 428)
- guest: `{ "confirm": true }`

Responses: `200 { "deleted": true, "deleted_at": "<ISO time>" }`; `400` missing proof; `401` bad/expired/already-deleted session or wrong credential; `403` admin, driver or non-passenger identity; `428` Google proof required; `429/503` auth rate limiter.

Behaviour: one transaction locks the user row, verifies proof, deletes `guest_account_transfers` rows for the user, then deletes the `users` row. All other passenger tables cascade (preferences, favorites, saved journeys/places, reports, support tickets, trips, boardings, devices/push tokens, notification subscriptions/deliveries, social identities, avatar, tester audit rows). Any failure rolls everything back. Existing JWTs fail immediately because auth middleware requires the `users` row. Routes, stops, fleet, GPS history, admins and conductores are untouched. No migration is required.

Apple: `/auth/social` returns 503 for `apple` and stores no Apple identity or refresh token, so there is nothing to revoke. If Apple sign-in is enabled later, store the Apple refresh token and revoke it via `https://appleid.apple.com/auth/revoke` before the DELETE.

Tests: `npm run test:account-deletion`.
