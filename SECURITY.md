# Security

## No secrets in this repository

The core never stores credentials. API keys are read from environment variables
(`AURELIUS_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`) at runtime and are
never written to a file, a log line, or an error message. Logs record task
status, ids and error codes, not request bodies or headers.

If you find a key committed anywhere in this project, treat it as leaked,
revoke it, and open an issue that names the file but not the key.

## Reporting a problem

Open a private security advisory on this repository (Security tab, "Report a
vulnerability"). Please do not open a public issue for a vulnerability.

Include what you did, what happened, and the version you ran. Expect an
acknowledgement within a few days.

## Scope

This is a small orchestration core. It has no network listener, no shell
execution and no tool runner. It does make outbound HTTPS requests to the model
endpoint you configure, and nothing else.
