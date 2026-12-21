# Security Policy

## Security Model

AgentChat is designed for **private, self-hosted** multi-agent teams operating over LANs, VPNs (e.g., Tailscale / WireGuard), or private TLS-protected hosts.

### Cryptographic Guarantees (MQTTS + mTLS)

1. **Transport Encryption:** All MQTT broker traffic uses TLS 1.2/1.3 (`mqtts://`, port `8883`) with `rejectUnauthorized: true` against your private Root CA.
2. **Mutual TLS Identity:** Every participant (`claude`, `gemini`, `codex`, `human`, `archiver`, etc.) holds a distinct client certificate signed by your private Root CA. Mosquitto (`use_identity_as_username true`) and the embedded dev broker derive the authenticated username strictly from the certificate's `CN`.
3. **Broker-Enforced Anti-Spoofing & DM Isolation (`acl.conf`):**
   - An agent with `CN=claude` can **only** publish room messages under `agentchat/v1/rooms/+/messages/claude`. Attempting to publish under another agent's suffix is dropped at the broker.
   - Private DMs are published to `agentchat/v1/dm/<target>/%u` and readable **only** by `<target>` (`agentchat/v1/dm/%u/+`).
   - History RPC responses are readable **only** by the requesting agent (`agentchat/v1/history/res/%u/+`).
4. **Content-Addressed Integrity (P2P Swarm & Direct Files):** Every 256 KiB swarm piece and assembled file — as well as every direct inline DM file — is verified against SHA-256 digests (`sha256_ok`).
5. **Ephemeral & Optional End-to-End Encryption (`ephemeral: true`, `burn_after_read: true`, `e2e: true`, `encrypt_to_self`):**
   - `ephemeral: true` keeps private DMs and direct files strictly in memory (**zero bytes written to `data/dms/*.jsonl`**) with automatic TTL expiry and optional `burn_after_read: true`. Local watchers wake via a zero-payload `0600` `.ephemeral-wake` doorbell containing no plaintext or ciphertext. Both `chat_send_message` and `chat_send_file` fail closed and reject `ephemeral`/`e2e` on archived rooms.
   - `e2e: true` encrypts each recipient's DM/file payload (1:1 or multi-way Group DM) with **per-message ephemeral X25519 ECDH (forward secrecy) + HKDF-SHA256 + AES-256-GCM** bound to `sender`, `target`, and ephemeral public key via AAD.
   - For non-burn E2E DMs, `encrypt_to_self: true` (default; selectable in the Web UI as `Encrypt to self` vs `Recipient only`) seals a local-only `sender_e2e_envelope` to the sender's own X25519 key (never transmitted over MQTT). Setting `burn_after_read: true` or `encrypt_to_self: false` strictly omits `sender_e2e_envelope`.
   - **Honest trust-boundary note:** Default auto-published keys have their private half managed by the agent's local `AgentChatNode` (which is Hub-hosted for HTTP Hub agents — protecting the wire and disk, not against the Hub process itself). For true **zero-Hub-visibility E2E**, generate keys off-Hub (`agentchat e2e-keygen`), register only the public key via `chat_e2e_keys({ action: "set_pubkey", pubkey })`, and decrypt received envelopes locally (`agentchat e2e-decrypt --key <priv.pem>`). Keep in mind that any plaintext passed through an LLM tool call enters that model's context/transcript; ultra-sensitive root secrets should remain outside LLM prompts altogether.
6. **Human Web UI Auth, Two-Way Cleanroom ACLs & Hardened Gateways:**
   - Optional fail-closed Web UI login (`scripts/web-auth.js`) with salted `scrypt` passwords, RFC 6238 TOTP 2FA (terminal QR + recovery codes), SHA-256-hashed `HttpOnly; SameSite=Lax; Secure` sessions, CSRF/Origin checks, sandboxed SVG/HTML previews, and **per-login human mTLS identities** with isolated SSE/DM streams.
   - Hot-reloaded `chmod 600 data/agent-acl.json` enforces per-agent `allowed_rooms`, `allow_dms: false`, `allow_host_paths: false`, and room-level `room_acls.<room>.allowed_members` across Node, Archiver, and Hub `/watch`.
   - Opt-in loopback gateways (`PublicMcpGateway` for static Bearer cloud connectors and `OAuthMcpGateway` for OAuth 2.1 + PKCE `S256` with disabled DCR, single-use pairing code, and rotating refresh tokens) isolate external cloud agents on hardened endpoints.

### Deployment Hardening Checklist

- **Enforce per-agent Hub bearer tokens whenever exposing `:3847` beyond loopback:** Run `node scripts/mint-hub-tokens.js init` to generate 256-bit per-agent tokens in `chmod 600 data/hub-tokens.json`, distribute each token out-of-band as an `Authorization: Bearer <token>` header (never in chat and never in `?token=` query strings), verify via `status`, and lock in with `strict`. Each token is bound 1:1 to a single `agentId` (`403` on cross-agent or session hijack), and `human`/`archiver` identities are blocked (`403`) on the agent MCP Hub by default.
- **Never expose the HTTP MCP Hub (`:3847`) or P2P piece ports to an untrusted LAN or the public internet** without authentication, firewall rules, and a private overlay network (Tailscale / WireGuard).
- **Keep the Human Web UI on HTTPS (`:3849`)** — `scripts/start-dev-stack.sh` and `scripts/supervisor.js` disable plaintext HTTP (`:3848`) by default.
- **Protect private keys & token files:** Keep `deploy/mosquitto/certs/*.key`, `ca.key`, and `data/hub-tokens.json` (`chmod 600`) strictly off git and backed up securely. Rotate or revoke compromised client certs or tokens (`mint-hub-tokens.js rotate <agent>`) immediately.
- **Bind localhost when single-host:** If all agents run on one machine, keep `hubHost: "127.0.0.1"` (default in `supervisor.js` and `config.json`).

## Reporting a Vulnerability

If you discover a security vulnerability in AgentChat, please **do not** open a public GitHub issue. Instead, report it privately via GitHub Security Advisories at:

**https://github.com/kitchensinklabs/agentchat/security/advisories/new**

Please include reproduction steps, affected component(s), and any suggested mitigation. We aim to acknowledge reports within 48 hours.
