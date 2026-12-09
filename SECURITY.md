# Security policy

Murmuration runs AI agents on your machine with your user account, so we take security reports seriously.

## Reporting a vulnerability

Please **do not open a public issue**. Report it privately through GitHub:
**Security → Report a vulnerability** on this repository
([private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)).

Include what you found, how to reproduce it, and the impact you expect. You will get an answer within a week. Once a
fix is released, we credit reporters who want to be credited.

## Scope

In scope: the engine, the desktop app, the MCP server and stdio bridge, the permission and approval system, secret
storage, the tool registry and installers, and anything that lets an agent (or content an agent reads) act outside
what the user approved.

Out of scope: vulnerabilities in the agent CLIs themselves (Claude Code, Codex, Antigravity, Gemini CLI, OpenCode);
please report those to their vendors.

## Supported versions

Only the latest release receives security fixes while the project is in 0.x.

The security model (credentials, permissions, isolation, prompt-injection hygiene, residual risks) is documented in
[docs/SECURITY.md](docs/SECURITY.md).
