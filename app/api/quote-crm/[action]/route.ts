import { randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { isOwnerEmail } from "../../../../lib/admin";
import { createSupabaseServerClient } from "../../../../lib/supabase/server";
import { AccessError, businesses, calculatorOrigin, configuration, exchange, greenOwnerReader, highLevelClient, pilotAccount, seal, unseal } from "../../../../lib/highlevel";
import { DraftError, prepareDraft } from "../../../../lib/highlevel-draft.mjs";

const headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
const cookie = { path: "/api/quote-crm", secure: true, httpOnly: true, sameSite: "lax" as const };
const cookiePrefix = "__Secure-calc-hl-";
const json = (value: unknown, status = 200) => Response.json(value, { status, headers });
type Context = { params: Promise<{ action: string }> };

async function workspace(id: unknown) {
  const business = businesses.find(item => item.id === id);
  if (!business) throw new AccessError();
  const db = await createSupabaseServerClient();
  const auth = await db.auth.getUser();
  const uid = auth.data.user?.id;
  const email = auth.data.user?.email?.toLowerCase();
  if (!uid || !email || auth.error) throw new AccessError();
  const account = pilotAccount(uid, email, isOwnerEmail(email));
  if (!account) throw new AccessError();
  const { data, error } = await db.from("approved_users").select("business_id,is_locked,role").eq("email", email).single();
  if (error || !data || data.is_locked !== false || data.role !== account.role) throw new AccessError();
  // Match the calculator's owner workspace access, narrowed to the two pinned
  // NSW businesses. This does not grant membership or change CRM permissions.
  if (account.role === "admin") {
    const result = await db.from("businesses").select("id,name,operating_state").eq("id", business.id).single();
    if (result.error || result.data?.id !== business.id || result.data.name !== business.name ||
        result.data.operating_state !== "NSW") throw new AccessError();
  } else if (data.business_id !== business.id) {
    const membership = await db.from("approved_user_businesses").select("business_id")
      .eq("email", email).eq("business_id", business.id).single();
    if (membership.error || membership.data?.business_id !== business.id) throw new AccessError();
  }
  return { db, account, business };
}

export async function POST(request: Request, context: Context) {
  const config = configuration();
  const { action } = await context.params;
  if (!config || !["connect", "disconnect", "search", "contact", "preview"].includes(action)) return json({}, 404);
  if (new URL(request.url).origin !== calculatorOrigin || request.headers.get("origin") !== calculatorOrigin ||
      request.headers.get("content-type") !== "application/json") return json({}, 403);
  try {
    const text = await request.text();
    if (text.length > 32000) return json({}, 413);
    const body = JSON.parse(text);
    const { db, account, business } = await workspace(body.businessId);
    if (account.email !== body.account || body.viewing !== account.email) throw new AccessError();
    const dedicated = greenOwnerReader(business, account);
    if (dedicated && (action === "connect" || action === "disconnect")) return json({}, 409);
    if (dedicated && action === "search" && body.query === "") {
      // Verify the actual location and read permission on opening, not on calculator load.
      await dedicated.search("connection-check@rebateportal.invalid");
      return json({ managed: true, businessSearch: business.businessSearch });
    }
    const jar = await cookies();
    const sessionKey = cookiePrefix + account.prefix + business.key;
    const stateKey = cookiePrefix + account.prefix + "state";
    if (action === "disconnect") {
      jar.set(sessionKey, "", { ...cookie, maxAge: 0 });
      jar.set(stateKey, "", { ...cookie, maxAge: 0 });
      return json({ disconnected: true });
    }
    if (action === "connect") {
      const subject = account.prefix + randomBytes(32).toString("hex");
      const value = seal(config.key, "state", { uid: account.id, business: business.id, expires: Date.now() + 600000, subject });
      jar.set(stateKey, value, { ...cookie, maxAge: 600 });
      config.install.searchParams.set("state", subject);
      return json({ url: config.install.href });
    }
    let client = dedicated;
    if (!client) {
      const ticket = unseal(config.key, "session", jar.get(sessionKey)?.value);
      if (!ticket || ticket.uid !== account.id || ticket.business !== business.id ||
          ticket.subject !== account.subject) return json({ reconnect: true }, 401);
      if (action === "search" && body.query === "") return json(business.businessSearch ? { businessSearch: true } : []);
      client = await highLevelClient(ticket, business, account);
    }
    if (action === "search") return json(await client.search(String(body.query || "").trim()));
    const contact = await client.contact(String(body.contactId || ""));
    if (action === "contact") return json(contact);
    if (contact.address !== body.confirmedAddress ||
        (body.site !== undefined && contact.postcode !== body.confirmedPostcode) ||
        contact.email !== body.confirmedEmail || contact.phone !== body.confirmedPhone) {
      return json({ error: "The HighLevel contact changed. Select the contact again." }, 409);
    }
    // Read only the user's active quote arrays, never backups or other users' records.
    const saved = await db.from("user_calculator_data")
      .select("items:data->installerMasterQuoteLogV1,options:data->installerQuoteOptionDefsV1")
      .eq("user_id", account.id).eq("email", account.email).single();
    if (saved.error || !saved.data) return json({ error: "Reopen your saved quote before previewing." }, 409);
    const rows = JSON.parse(String(saved.data.items));
    const options = JSON.parse(String(saved.data.options));
    if (!Array.isArray(rows) || !Array.isArray(options)) throw new AccessError();
    return json(prepareDraft({ ...business, contacts: [contact] }, { rows, options }, body));
  } catch (error) {
    if (error instanceof DraftError) return json({ error: error.message }, 409);
    if (error instanceof AccessError) return json({ error: "Check the connected user, business and contact permissions." }, 403);
    return json({ error: "HighLevel is unavailable. The calculator is still available." }, 503);
  }
}

export async function GET(request: Request, context: Context) {
  const config = configuration();
  const url = new URL(request.url);
  if (!config || (await context.params).action !== "callback" || url.origin !== calculatorOrigin) return json({}, 404);
  const jar = await cookies();
  const challenge = url.searchParams.get("state");
  const prefix = challenge?.startsWith("owner-") ? "owner-" : "";
  const stateKey = cookiePrefix + prefix + "state";
  const state = unseal(config.key, "state", jar.get(stateKey)?.value);
  const code = url.searchParams.get("code");
  const failure = (message = "Could not connect. Return to the calculator and sign in for the selected business only.") =>
    new Response(message, { status: 403, headers });
  if (!state) return failure();
  jar.set(stateKey, "", { ...cookie, maxAge: 0 });
  if (!code || challenge !== state.subject) return failure();
  try {
    const { account, business } = await workspace(state.business);
    if (account.id !== state.uid || account.prefix !== prefix) return failure();
    if (greenOwnerReader(business, account)) return failure();
    const ticket = await exchange(config, business, code, account);
    try { await highLevelClient(ticket, business, account); }
    catch (error) {
      if (error instanceof AccessError) return failure("HighLevel did not confirm your assigned access to this business. No connection was made.");
      throw error;
    }
    jar.set(cookiePrefix + account.prefix + business.key, seal(config.key, "session", ticket),
      { ...cookie, maxAge: Math.floor((ticket.expires - Date.now()) / 1000) });
    return new Response("Connected to " + business.name + ". Return to the calculator and continue.", { headers });
  } catch { return failure(); }
}
