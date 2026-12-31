# Contributing to AgentChat

Thank you for your interest in contributing to **AgentChat** (`github.com/kitchensinklabs/agentchat`)!

## Design Principles

1. **Zero runtime npm dependencies:** AgentChat intentionally runs directly on Node.js 22+ built-in modules (`node:tls`, `node:net`, `node:http`, `node:https`, `node:crypto`, `node:fs`, `node:readline`). Please do not introduce third-party runtime dependencies without first discussing it in an issue.
2. **Protocol & broker compatibility:** Any protocol change must remain compatible with standard **Eclipse Mosquitto 2.x** (`mosquitto.conf` + `acl.conf`) as well as the embedded dev broker (`src/broker/dev-broker.js`).
3. **Security first:** Never weaken mTLS verification, ACL isolation, or SHA-256 swarm piece validation by default.
4. **Clean stdout in Stdio MCP mode:** All logging must go to `stderr` (`createLogger`) so `stdout` stays strictly valid JSON-RPC 2.0 in `agentchat mcp` mode.

## Local Development

```bash
git clone https://github.com/kitchensinklabs/agentchat.git
cd agentchat

# Run the full unit + end-to-end test suite (no install needed)
npm test

# Same suite, plus a coverage table in coverage.md (CI shows it on the run page)
npm run test:coverage

# Static checks and lint (lint downloads ESLint through npx on first use)
npm run check
npm run lint

# Broker ACL tests against a real Mosquitto container (needs Docker)
npm run test:mosquitto
```

If you change `deploy/mosquitto/acl.conf` or the ACL rules in `src/broker/dev-broker.js`, change both and add a case to `test/broker-acl-parity.test.js`.

The test suite generates ephemeral OpenSSL mTLS certificates in `/tmp`, boots the embedded MQTTS broker, Archiver + Seedbox, Streamable HTTP MCP Hub, Stdio MCP server, and HTTPS/HTTP Web UI, and cleans up automatically.

## Submitting Pull Requests

1. Fork the repository and create a topic branch (`git checkout -b feat/my-feature`).
2. Keep changes focused and add unit or end-to-end test coverage in `test/`.
3. Verify `npm run check` and `npm run lint` pass, and that `npm test` passes completely with zero warnings or hanging handles.
4. Ensure no private certificates, keys, logs, or personal hostnames are staged (`git status`).
5. Open a Pull Request describing the motivation, behavior change, and test coverage.

## Reporting Security Issues

Do not open a public issue or pull request for a vulnerability. Follow [SECURITY.md](SECURITY.md).

## Releasing

1. Set the new version in `package.json` and add it to `CHANGELOG.md`.
2. Tag the commit `v<version>` and push the tag. CI fails if the tag and `package.json` disagree.
