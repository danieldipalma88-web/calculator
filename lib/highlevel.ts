import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export const calculatorOrigin = "https://calculator.rebateportal.com.au";
export const callbackUrl = calculatorOrigin + "/api/quote-crm/callback";
export const businesses = [
  { key: "green", id: "435d5752-6a8c-4b07-a162-5935f0a6d091", location: "ivjUraNt7a2ZNBD7YjD7",
    name: "Green Energy Climate Control", title: "Green Energy Climate Control", businessSearch: true,
    prefix: "GE", suffix: "", folder: "Invoice Info", pipeline: "Alyx Pipeline" },
  { key: "jimmy", id: "8bf8a4e5-1e65-4655-b311-4234afddddab", location: "eG4EsKEN0N9bGnUfWNLh",
    name: "Jimmys Air Conditioning & Electrical", title: "Jimmy's Air Conditioning and Electrical", businessSearch: false,
    prefix: "JA", suffix: " - Jimmy's", folder: "Additional Info", pipeline: "New Lead Pipeline" },
] as const;
export type Business = (typeof businesses)[number];
const identifier = /^[a-zA-Z0-9_-]{8,80}$/;
const scopes = "contacts.readonly users.readonly";
const exactScopes = (value: unknown) => typeof value === "string" && value.trim().split(/\s+/).sort().join(" ") === scopes;

// The platform owner signs into HighLevel under a different address. Bind each
// calculator identity to exactly one CRM identity, never just to an admin role.
export function pilotAccount(id: string, email: string, platformOwner: boolean) {
  if (!id || !email) return null;
  const hash = createHash("sha256").update(id + ":" + email.toLowerCase()).digest("hex");
  const salesUser = process.env.HIGHLEVEL_PILOT_USER;
  if (!platformOwner && hash === process.env.HIGHLEVEL_PILOT_HASH && salesUser && identifier.test(salesUser)) {
    return { id, email, role: "salesperson", subject: salesUser, crmEmail: email, prefix: "" } as const;
  }
  const subject = process.env.HIGHLEVEL_OWNER_USER;
  const crmEmail = process.env.HIGHLEVEL_OWNER_EMAIL?.trim().toLowerCase();
  if (!platformOwner || hash !== process.env.HIGHLEVEL_OWNER_HASH || hash === process.env.HIGHLEVEL_PILOT_HASH ||
      !subject || subject === salesUser || !identifier.test(subject) || !crmEmail ||
      !/^[a-z0-9._%+-]+@[a-z0-9.-]+$/.test(crmEmail)) return null;
  return { id, email, role: "admin", subject, crmEmail, prefix: "owner-" } as const;
}
type PilotAccount = NonNullable<ReturnType<typeof pilotAccount>>;

export function configuration() {
  if (!/^[a-f0-9]{64}$/.test(process.env.HIGHLEVEL_PILOT_HASH || "") ||
      !identifier.test(process.env.HIGHLEVEL_PILOT_USER || "")) return null;
  const { HIGHLEVEL_INSTALL_URL, HIGHLEVEL_CLIENT_SECRET, HIGHLEVEL_COOKIE_KEY, HIGHLEVEL_ENABLED } = process.env;
  if (HIGHLEVEL_ENABLED !== "1" || !HIGHLEVEL_CLIENT_SECRET || !HIGHLEVEL_INSTALL_URL ||
      !HIGHLEVEL_COOKIE_KEY || !/^[a-f0-9]{64}$/i.test(HIGHLEVEL_COOKIE_KEY)) return null;
  try {
    const url = new URL(HIGHLEVEL_INSTALL_URL);
    const clientId = url.searchParams.get("client_id");
    if (url.origin !== "https://marketplace.gohighlevel.com" || !/^\/(v2\/)?oauth\/chooselocation$/.test(url.pathname)
      || !clientId || !/^[a-zA-Z0-9_.-]{10,128}$/.test(clientId)
      || url.searchParams.get("redirect_uri") !== callbackUrl || !exactScopes(url.searchParams.get("scope"))) return null;
    const install = new URL(url.pathname, url.origin);
    install.search = new URLSearchParams({ client_id: clientId, redirect_uri: callbackUrl, scope: scopes, response_type: "code" }).toString();
    return { install, clientId, secret: HIGHLEVEL_CLIENT_SECRET, key: Buffer.from(HIGHLEVEL_COOKIE_KEY, "hex") };
  } catch { return null; }
}
export type Configuration = NonNullable<ReturnType<typeof configuration>>;

export function withHighLevelControls(currentHtml: string, business: { id: string, name: string }, uid: string, email: string,
  role: string, platformOwner: boolean) {
  const account = pilotAccount(uid, email, platformOwner);
  if (!account || role !== account.role || !configuration() ||
      !businesses.some(item => item.id === business.id && item.name === business.name)) return currentHtml;
  // If the calculator markup changes, omit both actions rather than shipping a partial launcher.
  const markers = ["<h1>Master Quote Calculator</h1>", "Copy option info</button>", "</head>"];
  if (!markers.every(marker => currentHtml.includes(marker))) return currentHtml;
  return currentHtml.replace(markers[0], `<div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px">
        ${markers[0]}<button type="button" class="secondary" aria-haspopup="dialog"
        onclick="openHighLevel(this)">GoHighLevel</button></div>`)
        .replace("Copy option info</button>", () => `Copy option info</button>\${!locked&&rows.length?\`<button type="button"
        onclick="openHighLevel(this,this.closest('section').dataset.optionId)"\${disabled?' disabled':''}>Preview full quote</button>\`:''}`)
        .replace("</head>", `<script>
          async function openHighLevel(button,optionId){
            const label=button.textContent;
            button.disabled=true;button.textContent='Opening...';
            try{const module=await import('/quote-preview.mjs');await module.openQuotePreview(optionId,true,${JSON.stringify(account.role === "admin" ? account.crmEmail : "")});}
            catch{showQuoteActionNotice('Unable to load HighLevel. Try again.');}
            finally{button.textContent=label;button.disabled=false;}
          }
        </script></head>`);
}

export class AccessError extends Error {}
type Ticket = { uid: string; business: string; expires: number; subject: string; token?: string };

// Separate short-lived, path-limited cookies. A state cookie is not a session.
export function seal(key: Buffer, kind: "state" | "session", payload: Ticket) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(kind));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
  const encoded = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
  if (encoded.length > 3800) throw new AccessError();
  return encoded;
}
export function unseal(key: Buffer, kind: "state" | "session", cookie?: string): Ticket | null {
  if (!cookie || cookie.length > 3800) return null;
  try {
    const bytes = Buffer.from(cookie, "base64url");
    const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    cipher.setAuthTag(bytes.subarray(12, 28));
    cipher.setAAD(Buffer.from(kind));
    const payload = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8"));
    return payload.expires > Date.now() ? payload : null;
  } catch { return null; }
}

async function request(path: string, init: RequestInit) {
  const response = await fetch("https://services.leadconnectorhq.com" + path, {
    ...init, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(4500),
    headers: { Accept: "application/json", Version: "v3", ...init.headers }
  });
  if (response.status === 401 || response.status === 403) throw new AccessError();
  if (!response.ok) throw new Error("HighLevel unavailable");
  return response.json();
}

export async function exchange(config: Configuration, business: Business, code: string, account: PilotAccount) {
  const token = await request("/oauth/token", { method: "POST", body: new URLSearchParams({
    code, grant_type: "authorization_code", user_type: "Location", client_id: config.clientId,
    client_secret: config.secret, redirect_uri: callbackUrl
  }) });
  // HighLevel may offer agency bulk installs even on a private app. Never accept one.
  if ((token.isBulkInstallation !== undefined && token.isBulkInstallation !== false) ||
    token.locationId !== business.location || token.userType !== "Location" || token.userId !== account.subject
    || (token.approvedLocations !== undefined && (!Array.isArray(token.approvedLocations) ||
      token.approvedLocations.length > 1 || (token.approvedLocations.length === 1 && token.approvedLocations[0] !== business.location)))
    || !identifier.test(token.userId || "")
    || !exactScopes(token.scope) || typeof token.access_token !== "string" || !token.access_token
    || !Number.isSafeInteger(token.expires_in) || token.expires_in < 120) throw new AccessError();
  // No stored refresh token and no calls in the background.
  return { business: business.id, uid: account.id, subject: account.subject, token: String(token.access_token),
    expires: Date.now() + Math.min(8 * 3600, token.expires_in - 60) * 1000 };
}

export async function highLevelClient(ticket: Ticket, business: Business, account: PilotAccount) {
  if (ticket.subject !== account.subject ||
      ticket.business !== business.id || account.id !== ticket.uid || !ticket.token ||
      ticket.expires <= Date.now() || !identifier.test(ticket.subject)) throw new AccessError();
  const headers = { Authorization: "Bearer " + ticket.token };
  const profile = await request("/users/" + ticket.subject, { headers });
  if (profile.id !== ticket.subject || profile.email?.toLowerCase() !== account.crmEmail ||
      profile.permissions?.contactsEnabled !== true || profile.deleted === true ||
      !Array.isArray(profile.roles?.locationIds) || !profile.roles.locationIds.includes(business.location)) throw new AccessError();
  // The location grant alone does not prove that the user can see other staff's contacts.
  return contactReader(headers, business, ticket.subject, profile.permissions.assignedDataOnly === false);
}

// A location credential belongs to the business, not a browser session. Only
// the authenticated, pinned platform owner can use it, never an OAuth grant.
export function greenOwnerReader(business: Business, account: PilotAccount) {
  if (business.key !== "green" || account.role !== "admin" || account.prefix !== "owner-") return null;
  const token = process.env.HIGHLEVEL_GREEN_OWNER_CONTACTS_TOKEN;
  if (token === undefined) return null;
  if (!/^pit-[a-zA-Z0-9_-]{20,256}$/.test(token)) throw new AccessError();
  return contactReader({ Authorization: "Bearer " + token }, business, account.subject, true);
}

function contactReader(headers: { Authorization: string }, business: Business, subject: string, unrestricted: boolean) {
  type RecordData = Record<string, unknown>;
  const businessWide = business.businessSearch && unrestricted;
  const allowed = (c: RecordData) => c && c.locationId === business.location && (businessWide || c.assignedTo === subject)
    && typeof c.id === "string" && identifier.test(c.id) && !c.deleted;
  const clean = (value: unknown) => typeof value === "string" ? value.trim() : "";
  const project = (c: RecordData) => {
    // Search v3 calls this "address"; the single-contact endpoint uses "address1".
    const street = clean(c.address1) || clean(c.address);
    const city = clean(c.city);
    const state = clean(c.state);
    const country = clean(c.country);
    const outsideNSW = (!!state && !/^(NSW|New South Wales)$/i.test(state)) ||
      (!!country && !/^(AU|Australia)$/i.test(country));
    const postal = clean(c.postalCode);
    const embedded = street.match(/\b(?:NSW|New South Wales)[, ]+(\d{4})(?:,? Australia)?$/i)?.[1];
    const postcode = outsideNSW ? "" : /^\d{4}$/.test(postal) ? postal : embedded || "";
    let address = street;
    if (city && !street.toLowerCase().includes(city.toLowerCase())) address = [street, city].filter(Boolean).join(", ");
    if (address && state && !/\b(?:NSW|New South Wales)\b/i.test(address)) address += " NSW";
    if (address && postcode && !embedded) address += " " + postcode;
    return { id: clean(c.id), name: [clean(c.firstName), clean(c.lastName)].filter(Boolean).join(" "),
      email: clean(c.email), phone: clean(c.phone), postcode,
      address: outsideNSW ? "" : address, outsideNSW, hasStreet: !!street && !outsideNSW };
  };
  return {
    async search(query: string) {
      if (query.length < 3 || query.length > 75 || !/[a-z\d]{2}/i.test(query)) return [];
      const data = await request("/contacts/search", {
        method: "POST", headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ locationId: business.location, query, page: 1, pageLimit: 10,
          filters: businessWide ? undefined : [{ field: "assignedTo", operator: "eq", value: subject }] })
      });
      if (!Array.isArray(data.contacts)) throw new Error("Invalid contacts");
      return (data.contacts as RecordData[]).filter(allowed).map(project).filter(c => c.name).slice(0, 10);
    },
    async contact(id: string) {
      if (!identifier.test(id)) throw new AccessError();
      const { contact } = await request("/contacts/" + id, { headers });
      if (!allowed(contact) || contact.id !== id) throw new AccessError();
      return project(contact);
    }
  };
}
