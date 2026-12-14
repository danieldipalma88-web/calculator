// Loaded on explicit action only. No listeners on calculator edits or saves.
const escape = value => String(value ?? "").replace(/[&<>"']/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const format = value => money(value / 100);
const trailingPostcode = value => value.trim().match(/\b(\d{4})(?:,? Australia)?$/i)?.[1];
const siteLine = ({address, postcode}) => !address ? postcode :
  trailingPostcode(address) ? address : address + " " + postcode;
const contactCard = contact => `<strong>${escape(contact.name)}</strong>
  <span>${escape(contact.address || contact.postcode)}</span>
  <span>${escape([contact.email, contact.phone].filter(Boolean).join(" \u00b7 "))}</span>`;
let active = false;

async function load(path, body, signal) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.addEventListener("abort", cancel, { once: true });
  const timeout = setTimeout(cancel, 15000);
  try {
    const response = await fetch(path, {
      signal: controller.signal, cache: "no-store", mode: "same-origin", redirect: "error",
      ...(body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
    });
    if (!response.ok) {
      const detail = await response.json().catch(() => null);
      if (detail?.reconnect) throw new Error("Reconnect HighLevel to continue.");
      throw new Error(detail?.error || "Could not verify this workspace. Reopen the calculator.");
    }
    return await (body ? response.json() : response.text());
  } catch (error) {
    if (controller.signal.aborted || error instanceof TypeError) throw new Error("Quote preview unavailable. Try again.");
    throw error;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", cancel);
  }
}

function current(id) {
  const user = calculatorUserContext();
  const tone = window.__calculatorCloudSaveState?.tone;
  if (user.isPreviewMode || quoteArrangeBusy || quoteArrangePending || quoteArrangeConflict ||
    currentQuoteTotalsEditing || window.__calculatorHasPendingQuoteRequest?.() ||
    !["saved", "idle"].includes(tone)) throw new Error("Finish saving the quote or resolve any pending changes first.");
  if (!id) return { businessId: user.businessId };
  const def = optionDefById(id);
  if (!def || quoteFamilyIsLocked(id)) throw new Error("Only open quotes can be previewed.");
  const rows = quoteChoiceRows(id);
  if (!rows.length || quoteRowsMissingPriceModels(rows).length) throw new Error("Check the equipment prices first.");
  const totals = groupTotals(rows);
  const panel = [...document.querySelectorAll("#currentOptionBody section.quoteChoice")].find(el => el.dataset.optionId === id);
  const displayedTotal = panel?.querySelector(".quoteChoiceTotal strong")?.textContent;
  if (displayedTotal !== money(totals.customer)) throw new Error("Reopen this option to check its total.");
  return {
    businessId: user.businessId, name: def.name, optionId: id, optionName: quoteChoiceName(def),
    displayedTotal, displayedRebate: money(totals.rebate),
    lines: rows.map(row => ({
      id: row.id, version: row.syncUpdatedAt, model: row.model, install: row.install,
      price: row.finalInc, rebate: row.rebate, extras: quoteInfoExtras(row)
    }))
  };
}

function documentMarkup(draft) {
  const { business, reference, template, contact, lines, total, deposit, rebate } = draft;
  return `<article class="sheet">
    <header class="letter"><div><small>Installation quote</small><h2>${escape(business)}</h2></div>
      <div class="ref"><b>Local draft</b><span>${escape(reference)}</span></div></header>
    <div class="who"><div><small>Prepared for</small><strong>${escape(contact.name)}</strong>
      <span>${escape(contact.email)}</span><span>${escape(contact.phone)}</span></div>
      <div><small>${contact.address ? "Installation address" : "Installation postcode"}</small><strong>${escape(contact.address || contact.postcode)}</strong></div></div>
    <h3>${escape(template)}</h3>
    ${lines.map(line => `<div class="item">
      <div><strong>1 &times; ${escape([line.brand, line.size, line.series].filter(Boolean).join(" "))}</strong>
        <div class="model">${escape(line.model)}</div>
        <div>${escape(line.install)} &middot; ${escape(line.support.warranty)}</div>
        <div>${/wi-fi/i.test(line.support.wifi) ? "" : "Wi-Fi: "}${escape(line.support.wifi)}</div>
        ${line.extras.length ? "<div>Included: " + escape(line.extras.join(", ")) + "</div>" : ""}
        ${line.estimatedRegistration ? "<div>Estimated rebate based on a conservative registration match.</div>" : ""}
      </div>${draft.bundled ? "" : "<strong>" + format(line.price) + "</strong>"}</div>`).join("")}
    ${draft.bundled ? '<div class="pair"><b>Installed package</b><b>' + format(total) + '</b></div>' : ""}
    ${rebate ? `<div class="rebate">Estimated government rebate of <b>${format(rebate)}</b> already included, subject to eligibility and confirmation.</div>` : ""}
    <div class="amount"><b>Total including GST</b><strong>${format(total)}</strong></div>
    ${deposit === null ? "" : `<div class="deposit">10% deposit after signing <b>${format(deposit)}</b></div>`}
    <footer>${draft.sample ? "Sample document only. " : "Draft only. "}Not issued for acceptance or payment.</footer>
  </article>`;
}

function mapping(draft) {
  const entries = Object.entries(draft.fields);
  return `<details><summary>HighLevel field preview</summary>
    <p>${escape(draft.folder)} &middot; ${escape(draft.pipeline)} &middot; No changes made</p>
    <div class="pair"><span>contact.name</span><b>${escape(draft.contact.name)}</b></div>
    <div class="pair"><span>${draft.contact.address ? "Installation address" : "Installation postcode"}</span><b>${escape(draft.contact.address || draft.contact.postcode)}</b></div>
    ${entries.length ? entries.map(([key, value]) =>
      `<div class="pair"><span>${escape(key)}</span><b>${escape(value)}</b></div>`).join("") :
      "<p>This option needs more than one brand or three model slots. All systems stay on the draft only.</p>"}
    <p>Job details &middot; Local only</p>
    <div class="pair"><span>Selected option</span><b>${escape(draft.optionName)}</b></div>
    <div class="pair"><span>Rebate included</span><b>${format(draft.rebate)}</b></div>
    <div class="pair"><span>Total including GST</span><b>${format(draft.total)}</b></div>
    </details>`;
}

function download(draft, styles) {
  const content = `<!doctype html><html lang="en-AU"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Local draft ${escape(draft.reference)}</title><style>${styles}</style></head>
    <body>${documentMarkup(draft)}</body></html>`;
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([content], { type: "text/html;charset=utf-8" }));
  link.download = "Local-draft-" + draft.reference + ".html";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export async function openQuotePreview(id, connected = false, loginEmail = "") {
  if (active) return;
  active = true;
  const lifetime = new AbortController();
  const host = document.createElement("div");
  const root = host.attachShadow({ mode: "open" });
  const get = key => root.getElementById(key);
  const close = () => {
    lifetime.abort();
    host.remove();
    active = false;
  };
  try {
    const styles = await load(connected ? "/quote-preview.css" : "/local-quote/quote.css", null, lifetime.signal);
    root.innerHTML = `<style>${styles}</style><dialog aria-labelledby="title">
      <header class="top"><div><small>HighLevel &middot; ${connected ? "Draft only" : "Local preview"}</small>
        <h2 id="title">${id ? "Full quote" : "New quote from contact"}</h2></div>
        <button id="close">Close</button></header>
      <main></main><p id="message" role="status" hidden></p>
      <div class="actions" hidden></div></dialog>`;
    document.body.append(host);
    const dialog = root.querySelector("dialog");
    const main = root.querySelector("main");
    const actions = root.querySelector(".actions");
    const status = get("message");
    const message = text => { status.hidden = !text; status.textContent = text; };
    dialog.addEventListener("close", close, { once: true });
    get("close").onclick = () => dialog.close();
    dialog.showModal();
    const snapshot = current(id);
    const business = activeBusinessName();
    const verify = () => {
      if (JSON.stringify(snapshot) !== JSON.stringify(current(id))) throw new Error("The quote has changed. Close and reopen the preview.");
    };
    const user = calculatorUserContext();
    const api = (path, body) => load((connected ? "/api/quote-crm/" : "/local-quote/") + path, {
      ...(connected && { account: user.email, viewing: user.viewingEmail }),
      businessId: snapshot.businessId, ...body
    }, lifetime.signal);
    const action = (label, run) => {
      const button = document.createElement("button");
      button.className = "primary";
      button.textContent = label;
      actions.replaceChildren(button);
      actions.hidden = false;
      button.onclick = async () => {
        if (button.disabled) return;
        button.disabled = true;
        button.textContent = "Checking...";
        message("");
        try { verify(); await run(); }
        catch (error) { message(error.message); }
        finally { button.disabled = false; button.textContent = label; }
      };
    };

    let selected, site;
    let managed = false;
    let searchHint = "Search sample contacts";
    if (connected) {
      main.textContent = "Checking connection...";
      try {
        const connection = await api("search", { query: "" });
        managed = connection?.managed === true;
        searchHint = connection?.businessSearch === true ? "Search business contacts" : "Search assigned contacts";
      } catch (error) {
        if (error.message !== "Reconnect HighLevel to continue.") throw error;
        get("title").textContent = "Connect GoHighLevel";
        main.innerHTML = `<strong>${escape(business)}</strong><p>${escape(loginEmail || user.email)}</p>`;
        action("Sign in to GoHighLevel", async () => {
          // Open on the user gesture, before awaiting the server, including on mobile Safari.
          const tab = window.open("about:blank", "_blank");
          if (!tab) throw new Error("Allow a new tab for GoHighLevel and try again.");
          tab.opener = null;
          tab.document.title = "Opening GoHighLevel";
          tab.document.body.textContent = "Opening GoHighLevel...";
          try {
            const { url } = await api("connect", {});
            if (new URL(url).origin !== "https://marketplace.gohighlevel.com") throw new Error("Check the HighLevel installation.");
            if (tab.closed) throw new Error("The sign-in tab was closed. Try again.");
            tab.location.replace(url);
          } catch (error) {
            tab.close();
            throw error;
          }
          main.append("Return here after signing in.");
          action("Continue", async () => {
            await api("search", { query: "" });
            dialog.addEventListener("close", () => openQuotePreview(id, true, loginEmail), { once: true });
            dialog.close();
          });
        });
        return;
      }
    }
    if (!id || connected) {
      main.innerHTML = `<b>${escape(business)}</b>
        <label for="search">Name, email or phone</label>
        <input id="search" type="search" maxlength="75" autocomplete="off" placeholder="${searchHint}">
        <div id="results" aria-live="polite"></div>
        ${connected ? `<div id="location" hidden>
          <label for="sitePostcode">Installation postcode</label>
          <input id="sitePostcode" inputmode="numeric" maxlength="4" autocomplete="off" required>
          <label for="siteAddress">Installation address <span>(optional)</span></label>
          <input id="siteAddress" maxlength="240" autocomplete="off" placeholder="Street and suburb">
        </div>` : ""}
        ${connected && !managed ? '<button id="disconnect">Disconnect HighLevel</button>' : ""}`;
      if (connected && !managed) get("disconnect").onclick = async () => {
        try { await api("disconnect", {}); dialog.close(); }
        catch (error) { message(error.message); }
      };
      const search = get("search");
      const location = get("location");
      const address = get("siteAddress");
      const postcode = get("sitePostcode");
      if (connected) address.oninput = () => {
        const pasted = trailingPostcode(address.value);
        if (pasted && !postcode.readOnly && address.value.trim() !== pasted) postcode.value = pasted;
      };
      let revision = 0, timer;
      const find = async version => {
        const results = get("results");
        if (connected && search.value.trim().length < 3) {
          results.textContent = "Enter at least three characters.";
          return;
        }
        results.textContent = "Searching...";
        try {
          const contacts = await api("search", { query: search.value });
          if (version !== revision || !dialog.open) return;
          results.textContent = contacts.length ? "" : "No matching contacts in this business.";
          for (const result of contacts) {
            const item = document.createElement("button");
            item.className = "contact";
            item.innerHTML = contactCard(result);
            item.onclick = async () => {
              const selection = ++revision;
              const saved = id && optionDefById(id)?.highLevelSite;
              if (id && (result.name !== snapshot.name || (saved &&
                  (saved.businessId !== snapshot.businessId || saved.contactId !== result.id)))) {
                message("Choose the matching contact for this quote.");
                return;
              }
              let contact = result;
              message("");
              if (connected && !result.outsideNSW && (!result.address || result.hasStreet === false || !result.postcode)) {
                item.disabled = true;
                item.textContent = "Checking contact...";
                try {
                  contact = await api("contact", { contactId: result.id });
                  if (selection !== revision || !dialog.open) return;
                  if (contact.id !== result.id || contact.name !== result.name)
                    throw new Error("The contact changed. Search again.");
                } catch (error) {
                  if (selection === revision) message(error.message);
                  return;
                } finally {
                  item.disabled = false;
                  item.innerHTML = contactCard(result);
                }
              }
              if (connected) {
                const row = id && quoteChoiceRows(id)[0];
                postcode.value = row ? row.postcode : contact.postcode;
                postcode.readOnly = !!row;
                const different = contact.postcode && contact.postcode !== postcode.value;
                if (different) {
                  message("The HighLevel postcode differs from this quote. Check the saved installation postcode.");
                  return;
                }
                const original = row?.state?.address || (saved?.postcode === postcode.value ? saved.address : contact.address);
                address.readOnly = !!row?.state?.address;
                address.value = original || "";
                const summary = document.createElement("div");
                summary.className = "person";
                summary.innerHTML = contactCard({ ...contact, address:"", postcode:"" });
                results.replaceChildren(summary);
                location.hidden = false;
                if (contact.outsideNSW) message("This contact has a non-NSW address. Enter the NSW installation postcode.");
                if (!postcode.value) postcode.focus();
                else address.scrollIntoView({ block:"nearest" });
              }
              action(id ? "Confirm contact" : (connected ? "Create quote" : "Create local quote"), () => {
                if (connected) {
                  const code = postcode.value.trim();
                  if (!/^(?!0000)\d{4}$/.test(code)) {
                    postcode.focus();
                    throw new Error("Enter a four-digit installation postcode.");
                  }
                  if (contact.postcode && code !== contact.postcode)
                    throw new Error("The installation postcode differs from the HighLevel contact.");
                  const pasted = trailingPostcode(address.value);
                  if ((pasted && pasted !== code) || address.value.length > 240 || /[<>]/.test(address.value))
                    throw new Error("Check the installation address or leave it blank.");
                  site = { postcode: code, address: address.value.trim() === code ? "" : address.value.trim() };
                }
                if (id) { selected = contact; settings(); return; }
                if (multiSplitViewActive() || !["split", "ducted"].includes(systemType))
                  throw new Error("Open Split System or Ducted to start a full quote.");
                // Never put an installation address in the legacy fields shared by other customers.
                for (const key of ["customer", "address", "date"]) document.getElementById(key).value = "";
                createNewOptionNow(contact.name, true, site && { ...site, businessId: snapshot.businessId, contactId: contact.id });
                const input = document.getElementById("essPostcode");
                input.value = site?.postcode || contact.postcode;
                input.dispatchEvent(new Event("input", { bubbles: true }));
                dialog.close();
              });
            };
            results.append(item);
          }
        } catch (error) { if (version === revision) results.textContent = error.message; }
      };
      search.oninput = () => {
        clearTimeout(timer);
        message("");
        if (location) location.hidden = true;
        site = undefined;
        actions.hidden = true;
        get("results").replaceChildren();
        const version = ++revision;
        timer = setTimeout(() => find(version), 220);
      };
      lifetime.signal.addEventListener("abort", () => clearTimeout(timer));
      if (id) search.placeholder = snapshot.name;
      search.focus();
      await find(revision);
      if (!id) return;
    } else {
      main.textContent = "Checking customer...";
      const contacts = (await api("search", { query: snapshot.name })).filter(c => c.name === snapshot.name);
      if (contacts.length !== 1) throw new Error("No unique matching sample contact in this business. Start a new quote from a contact.");
      selected = contacts[0];
    }
    if (!dialog.open) return;
    verify();
    const rows = quoteChoiceRows(id);
    const split = rows.every(row => row.state?.systemType === "split");
    const ducted = rows.every(row => row.state?.systemType === "ducted");
    if (!split && !ducted) throw new Error("This pilot supports separate split or ducted options only.");
    const extended = rows.some(row => quoteInfoExtras(row).some(extra => /pipe run|roof or ceiling/i.test(extra)));
    const settings = () => {
      const contact = selected;
      dialog.classList.remove("wide");
      main.innerHTML = `<p class="company">${escape(business)}</p>
        <div class="person"><strong>${escape(contact.name)}</strong><span>${escape(site ? siteLine(site) : contact.address)}</span>
          <span>${escape([contact.email, contact.phone].filter(Boolean).join(" \u00b7 "))}</span></div>
        <div class="pair"><strong>${escape(snapshot.optionName)}</strong><span>${rows.length} system${rows.length === 1 ? "" : "s"}</span></div>
        ${rows.map(row => `<div class="pair"><span>${escape(row.brand)}</span><b>${escape(row.model)}</b></div>`).join("")}
        <div class="pair sum"><b>Total including GST</b><b>${snapshot.displayedTotal}</b></div>
        <label for="template">Installation template</label>
        ${split ? `<select id="template">${extended ? "" : '<option value="">Select installation layout</option><option value="back">Split system: Back to back</option>'}
        <option value="extended">Split system: Extended run</option></select>` :
        `<strong>Ducted: ${rows[0].install === "New" ? "New install" : "Replacement"}</strong>`}`;
      action("Review draft", async () => {
        const template = get("template")?.value;
        if (split && !template) throw new Error("Choose the installation layout.");
        const build = async () => {
          const draft = await api("preview", { ...snapshot, contactId: contact.id, template,
            ...(connected && { site, confirmedPostcode: contact.postcode, confirmedAddress: contact.address,
              confirmedEmail: contact.email, confirmedPhone: contact.phone })
          });
          draft.sample = !connected;
          verify();
          if (format(draft.total) !== snapshot.displayedTotal || draft.lines.length !== rows.length)
            throw new Error("The saved total does not match this quote.");
          draft.lines.forEach((line, i) => { line.support = quoteInfoSupport(quoteInfoProduct(rows[i])); });
          return draft;
        };
        const draft = await build();
        if (!dialog.open) return;
        dialog.classList.add("wide");
        main.innerHTML = documentMarkup(draft) + mapping(draft);
        main.scrollTop = 0;
        action("Download draft", async () => {
          const latest = await build();
          if (JSON.stringify(latest) !== JSON.stringify(draft)) throw new Error("The saved quote changed. Reopen its preview.");
          if (dialog.open) download(latest, styles);
        });
        const back = document.createElement("button");
        back.textContent = "Back";
        back.onclick = () => { message(""); settings(); if (template) get("template").value = template; };
        actions.prepend(back);
      });
    };
    if (selected) settings();
  } catch (error) {
    const dialog = root.querySelector("dialog");
    if (!dialog) { close(); throw error; }
    root.querySelector("main").textContent = error.message;
  }
}
