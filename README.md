# abww — Agent Browser with Warden

abww is a [Bun](https://bun.com/) CLI for browser agents that need to sign in to websites. It wraps [agent-browser](https://github.com/vercel-labs/agent-browser) with persistent [Camoucat](https://github.com/daijro/camoucat) profiles and uses logins from your self-hosted [Vaultwarden](https://github.com/dani-garcia/vaultwarden). A local worker submits passwords and returns filtered browser output to the agent.

## Quick start

### Install and authorize

On macOS or Linux with Bun 1.4.5 or newer:

    git clone https://github.com/syi0808/abww.git
    cd abww
    bun install --frozen-lockfile
    bun link
    abww setup

Run setup yourself in a terminal. It prompts for the Vaultwarden HTTPS URL, optional private CA, and identity masking preference, then signs in to or unlocks your vault. Press Enter to accept a displayed default. No separate installation of agent-browser, Camoucat, or the Bitwarden CLI is needed. The first setup downloads the Camoucat build paired with this version of abww: about 1.3 GB, or 2.4 GB unpacked.

### Bind a login to a profile

    abww profile add work
    abww account bind portal --profile work --item 12345678-1234-1234-1234-1234567890ab \
      --login-url https://app.example.com/sign-in \
      --success-url https://app.example.com/dashboard

Replace the example UUID with the Vaultwarden login item's ID. The item must include an HTTPS URI on the login origin, and the success URL must be a different path on that same origin. Add `--success-selector` to require an element visible only after sign-in. Use a separate profile for each identity on the same site.

### Give the agent browser commands

    abww --profile work open https://app.example.com/dashboard
    abww --profile work snapshot -i
    abww --profile work click @e3
    abww --profile work get text main --json

The first browser command starts the local worker in the background. The first command for a new profile takes several seconds longer while Camoucat prepares its device fingerprint. If navigation redirects to a uniquely registered sign-in page on the requested origin, abww signs in and resumes navigation once. Use `abww --profile work auth login portal` to choose a binding explicitly. `click`, `fill`, and `get text` accept CSS selectors or references from `snapshot`.

abww exposes a subset of the agent-browser CLI, not arbitrary commands or flags. Allow the agent to run browser commands only; keep `setup`, `profile`, `account`, `vault`, `serve`, and `stop` as operator commands. Run `abww --help` for the supported syntax.

## Supported sign-in flows

The current version supports a single same-origin HTTPS POST form and a distinct authenticated landing path. Login flows that stay at the same path, use third-party SSO, require multiple steps or site MFA, or submit to another origin are not supported. Configure `--username-selector`, `--password-selector`, and `--submit-selector` if the default selectors do not match the form.

## Local state and authorization

- **Vault authorization:** abww keeps the session key in macOS Keychain or the Linux desktop Secret Service. It does not save the master password. If access expires, rerun `abww setup`; use `abww setup --login` to sign in again.
- **Browser profiles:** Cookies and local storage stay in the profile under `~/.abww/profiles` by default and can survive a restart, subject to site expiry. Each profile also keeps one device fingerprint, which is redrawn when the Camoucat version changes. The browser closes after an hour without commands. Use `abww profile add work --allow https://docs.example.com` to allow another navigation origin. To inspect or remove login bindings, use `abww account list` or `abww account unbind portal`.
- **Worker controls:** `abww stop` stops the worker without revoking vault access. `abww vault revoke` removes the saved authorization and stops the worker without clearing website sessions. For troubleshooting, use `abww serve` to run in the foreground, or `abww serve --temporary` to unlock without saving the session key if the OS credential store is unavailable.

**Security boundary:** The worker validates the registered vault URI and login page before providing credentials for one login. Agent commands do not expose arbitrary JavaScript, screenshots, network captures, raw cookies, browser state, or storage. Page output is filtered for known passwords and common escaped forms; identity masking is optional. This is not a sandbox for an agent with unrestricted shell access under the worker's OS identity, and navigation checks are not a network firewall. Use trusted login sites: filtering cannot catch every way a site might transform a secret.

## Development

    bun install --frozen-lockfile
    bun run check
    bun test

The browser test uses a local HTTPS site and synthetic credentials. It is skipped unless Camoucat is installed; `bunx --bun camoucat fetch` installs it without running setup. Tests do not contact your Vaultwarden.

abww attaches agent-browser to Camoucat over WebDriver BiDi, because agent-browser's own Firefox launcher accepts neither Camoucat nor persistent profiles. To update the browser, change the `camoucat` version in `package.json`, which pins the matching build, and run `abww setup` again.

When upgrading a checkout that used Chromium, run `abww stop`, `bun install --frozen-lockfile`, and `abww setup`. Vault authorization and login bindings are kept, but website sessions are not: each profile starts signed out in Camoucat, and its old Chromium data stays unused in the profile directory.
