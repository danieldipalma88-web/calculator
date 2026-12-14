# Local HighLevel quote pilot

From the calculator checkout, using Node 24 with the project dependencies installed:

```powershell
node scripts/highlevel-pilot/server.mjs
```

Open either loopback address printed by the command. Each installer has its own
in-memory QA server, sample contacts and example quote. Use **Current quote**,
**Preview full quote**, select a split layout and **Review draft**. The download
is a self-contained HTML sample, not an issued quote. For a new job, use **New
quote from contact** and add equipment as usual. The QA rebate fixture supports
Fujitsu General AOTG09KMTC/ASTG09KMTC and Fujitsu AOTH24KBTA/ARTH24KHTA.
Use sample information only. Stop the servers with Ctrl+C.

This is not a production integration. Nothing under this folder is imported by
the live calculator. No OAuth, real contacts, credentials, CRM writes, automated
messages or delivery endpoints. The templates are local representations, not
copies of HighLevel's legal documents. Field mappings are for review only.
The only verified deposit rule modelled is Green Energy's back-to-back split.
Mixed split/ducted or multi-head proposals are outside this pilot.

The draft reads a single saved option from the QA actor's snapshot, checks
the matching business, unique sample contact, installation postcode, quote
version, equipment, saved line prices and displayed totals. Rebate is never
deducted again. Fractional cents from equal allocations use a single package
price. Download revalidates the draft. No sales commission or cost breakdown is
exported. Mock identities and the QA role cookie are not an authorisation system.

```powershell
node scripts/highlevel-pilot/verify.mjs
node scripts/highlevel-pilot/verify-browser.mjs
node scripts/highlevel-pilot/verify-connection.mjs
node scripts/highlevel-pilot/verify-connected-browser.mjs
```

The browser checks require Playwright and Chrome (or set
`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`). They block all non-local requests.
Screenshots and sample HTML go to `outputs/highlevel-local/`.

## Calculator connection (not the QA server)

The separate calculator route is disabled by default. Use only a dedicated
private HighLevel sub-account OAuth app. Configure its redirect URI as
`https://calculator.rebateportal.com.au/api/quote-crm/callback` and grant
exactly `contacts.readonly` and `users.readonly`. Keep the app's install URL
in `HIGHLEVEL_INSTALL_URL`, secret in `HIGHLEVEL_CLIENT_SECRET` and an independent
random 32-byte hex encryption key in `HIGHLEVEL_COOKIE_KEY`, all server-only.
Never log or paste credentials, callback codes, session cookies or customer data.
Do not enable `HIGHLEVEL_ENABLED=1` until the approved release and access checks.
Disable that flag and redeploy to remove the connection. The browser session is
temporary, with no refresh-token storage, polling or background contact sync.

Set HIGHLEVEL_PILOT_HASH to the lowercase SHA-256 hex digest of the one approved
calculator user's auth ID, a colon and their lowercase email. HIGHLEVEL_PILOT_USER
must be the matching HighLevel user ID. Missing values disable the integration.
Only the state-aware OAuth chooser can be used for sign-in. Never substitute
a location's draft installation page: it cannot bind the callback to the user.
Company grants and bulk installations are not supported.
An optional second binding uses HIGHLEVEL_OWNER_HASH (same digest format),
HIGHLEVEL_OWNER_USER and HIGHLEVEL_OWNER_EMAIL (the CRM login). This requires
the verified platform owner in their own admin session, never a preview.
The two accounts have separate cookies. Each must use a single-location grant,
the pinned CRM account and explicit HighLevel location access. Green Energy
searches include other users' and unassigned contacts only if the authenticated
HighLevel profile explicitly returns permissions.assignedDataOnly = false.
Missing or restricted permissions retain the assignment filter, as does Jimmy's.
The businessSearch flag on open is a UI hint only. Search and preview each
check current permissions, not a browser-supplied scope. The selected contact ID is checked
again along with the saved quote, contact details and total before preview and
download. Starting a quote from a contact uses the existing calculator controls.
The connection has no CRM write or send operation. No existing quote is migrated.

Green Energy only: when HIGHLEVEL_GREEN_OWNER_CONTACTS_TOKEN is configured in
sensitive production settings, the pinned platform owner uses a dedicated
Green Energy sub-account private integration with contacts.readonly instead of
OAuth. The calculator checks access with a non-customer search on explicit open.
The owner may search and preview any active contact in that exact location,
regardless of assignment. No integration credential is sent to a browser or stored in a cookie.
Revoke in the Green Energy private integration settings to stop access, then
remove the variable and redeploy to restore the previous OAuth-only behaviour.
Salesperson and Jimmy's sessions never use this connection.

When the selected search result lacks a street or postcode, fetch only that
contact through the same authorised reader. A postcode is enough for a draft.
New quotes keep optional installation details on the option, bound to the
business and contact ID, never in the calculator's shared address input.
Preview and download recheck the contact, quote and every priced postcode;
manual details are not saved to HighLevel or accepted as won-job verification.

Before enabling customer delivery, verify the specific template version,
deposit, acceptance terms, installation scope, selected contact and opportunity,
actual rendered total and GST in a test account, automation behaviour and
duplicate-send protection. The document send-template endpoint alone does not
supply a price table. Do not substitute an estimate or change a live template
without approval.
