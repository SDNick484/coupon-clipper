# Server HTTP API

The routes the Flask server in `server/` serves. Every route added to the server gets an entry
here in the same change, with its tests.

## Auth (every route)

The server checks every request before routing, including requests for paths that don't exist:

- **From the LAN:** a request whose source address is in `COUPON_CLIPPER_TRUSTED_NETWORKS` and
  that carries no Cloudflare edge header is trusted. It needs no credentials.
- **Through the tunnel:** a request carrying `Cf-Ray`, `Cf-Connecting-Ip`, or
  `Cf-Access-Jwt-Assertion` came through Cloudflare, whatever its source address (cloudflared
  runs in host network mode, so it connects from loopback). It needs a valid Cloudflare Access
  JWT in `Cf-Access-Jwt-Assertion`: RS256, signed by a key from
  `https://<CF_ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs`, with `aud` containing
  `CF_ACCESS_AUD`, `iss` equal to `https://<CF_ACCESS_TEAM_DOMAIN>`, and unexpired. An email
  one-time PIN session (`email` claim) and a service token (`common_name` claim) both pass.
- **Anything else** (a direct request from outside the trusted ranges) also needs that JWT.

`X-Forwarded-For` and similar headers are ignored.

Refusals are JSON:

| Status | Body | When |
|---|---|---|
| 401 | `{"error": "Cloudflare Access identity required"}` | No `Cf-Access-Jwt-Assertion` header. |
| 403 | `{"error": "invalid Cloudflare Access identity"}` | Bad signature, wrong `aud` or `iss`, expired, unknown key, or the certs could not be fetched. |
| 403 | `{"error": "Access identity has neither an email nor a service token"}` | Valid token without either claim. |
| 403 | `{"error": "Access is not configured on this server"}` | `CF_ACCESS_TEAM_DOMAIN` or `CF_ACCESS_AUD` is unset. LAN requests still work. |

Request bodies over 4 MiB are refused with 413 (a global ceiling; a route may set a lower one).

## Routes

### `GET /healthz`

Liveness check. Opens the database.

```json
{"status": "ok", "schema_version": 1}
```
