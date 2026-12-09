# abww — Agent Browser with Warden

One command-line tool for Chromium profiles, Vaultwarden-backed sign-in, and filtered browser tools for agents. It installs pinned copies of Bitwarden Password Manager CLI and agent-browser as dependencies; neither needs a separate global installation.

## Set up

Requires [Bun](https://bun.com/docs/installation) 1.4.5 or newer on macOS or Linux. From this checkout:

    bun install --frozen-lockfile
    bun link
    abww setup
    abww profile add work

When upgrading from an older Node.js checkout, run `abww stop` once if its worker is still running. The next browser command starts a Bun worker without clearing vault authorization or browser profiles.

Run setup **once in your own terminal**, not as an agent tool. It asks for your Vaultwarden HTTPS URL, browser, optional CA certificate, and identity masking preference, then opens the bundled Bitwarden login or unlock prompt. Press Enter to accept a displayed default. By default abww prepares Chrome for Testing; you can enter the absolute path of an installed Chromium-based browser instead. See `abww setup --help` to prefill advanced options.

abww saves the resulting session key in macOS Keychain or the Linux desktop Secret Service, not in its configuration or shell environment. It does not save the master password. If Vaultwarden invalidates the login, run `abww setup --login` to sign in again. Password masking is always enabled. You can register additional site-specific identifiers to mask with `--mask <value>` on the binding.

In your existing Vaultwarden vault, make sure the login item contains the site's HTTPS URI. Bind its UUID to a profile and specify the distinct, same-origin page that the site opens after sign-in:

    abww account bind portal --profile work --item 12345678-1234-1234-1234-1234567890ab \
      --login-url https://app.example.com/sign-in \
      --success-url https://app.example.com/dashboard

Use `--success-selector <selector>` to additionally require a login-only element to be visible. Use separate profiles for separate identities on the same site. Profiles store browser state locally under `~/.abww/profiles`; cookies and localStorage survive a browser restart according to the site's own expiry rules. Use `abww profile add work --allow https://docs.example.com` to register additional navigation origins. Bindings can be listed or removed with `abww account list` and `abww account unbind portal`.

There is no service to start manually. The first browser command launches the local worker in the background, and later commands reuse it. `abww stop` stops the worker without removing authorization. `abww vault revoke` removes the saved key, locks the vault and stops the worker; it does not clear website sessions. `abww serve` runs the worker in the foreground for troubleshooting. On machines without an available OS credential store, `abww serve --temporary` is an optional foreground session that unlocks interactively and does not save the key.

## Give the agent browser access

Use the CLI in the same style as agent-browser. The browser commands are a filtered subset; abww does not forward arbitrary agent-browser commands or flags.

    abww --profile work open https://app.example.com/dashboard
    abww --profile work snapshot -i
    abww --profile work click @e3
    abww --profile work get text main --json
    abww --profile work close

If `open` lands on a single registered login page on the requested origin, abww signs in and resumes the requested page once. Use `abww --profile work auth login portal` to choose a binding explicitly. Pass a registered profile name with `--profile`, or register a profile named `default` to omit the flag. `click`, `fill`, and `get text` accept a CSS selector or a snapshot reference. Keep `setup`, `profile`, `account`, `vault`, `serve`, and `stop` as operator commands.

## What the boundary protects

- Only registered bindings can supply a password. The trusted worker validates the vault URI and login page, then grants the private credential plugin a one-use lookup. It checks the configured post-login path rather than treating form submission as success.
- Agent tools do not expose raw agent-browser output, arbitrary JavaScript, screenshots, network capture, cookies, saved state, or storage. Reads return text filtered in the worker. Known passwords and common escaped/URL-encoded forms are always redacted; optional identity masking is limited to known vault values, not arbitrary PII detection.
- Allow the agent to invoke only the supported abww browser commands. Run the worker where the agent cannot directly reach its process, debugging endpoint, or files. The CLI is not a sandbox for a process with unrestricted shell access under the worker's OS identity. The worker and browser remain trusted, as does the registered login site. Output filtering cannot guarantee removal if a site deliberately transforms a secret into an unknown representation.
- v1 supports a single same-origin HTTPS POST login form and a distinct authenticated landing path. If necessary, set `--username-selector`, `--password-selector`, or `--submit-selector` on the binding. Multi-step logins, third-party SSO, site MFA, and cross-origin credential forms are not supported. Navigation checks restrict what the agent can open or observe; they are not a browser network firewall.

## Development

    bun install --frozen-lockfile
    bun run check
    bun test

The browser test uses a local HTTPS login fixture and a synthetic vault credential. It runs against Chrome on macOS, or a path supplied via `ABWW_TEST_CHROMIUM` on another host. An actual Vaultwarden login requires your instance and credentials; the fixture does not touch them.
