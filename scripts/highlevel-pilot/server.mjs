import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startCalculatorQa } from "../qa-calculator-server.mjs";
import { DraftError, prepareDraft, searchContacts } from "../../lib/highlevel-draft.mjs";

// Synthetic identities only. Never use CRM location IDs, real customers or credentials here.
const contact = (id, name, phone, address, postcode) => ({
  id, name, phone, address: address + " NSW " + postcode, postcode, email: id + "@example.test"
});
export const installers = {
  green: {
    key: "green", name: "Green Energy Climate Control", id: "11111111-1111-4111-8111-111111111111",
    prefix: "GE", suffix: "", folder: "Invoice Info", pipeline: "Alyx Pipeline",
    contacts: [
      contact("ge-alex", "Alex Morgan", "0491 570 006", "12 Sample Street, Liverpool", "2170"),
      contact("ge-casey", "Casey Patel", "0491 570 007", "21 Example Road, Blacktown", "2148"),
      contact("ge-mia", "Mia Shaw", "0491 570 008", "30 Sample Street, Sydney", "2000")
    ]
  },
  jimmy: {
    key: "jimmy", name: "Jimmy's Air Conditioning and Electrical", id: "22222222-2222-4222-8222-222222222222",
    prefix: "JA", suffix: " - Jimmy's", folder: "Additional Info", pipeline: "New Lead Pipeline",
    contacts: [
      contact("ja-sam", "Sam Rivera", "0491 570 009", "24 Example Road, Liverpool", "2170"),
      contact("ja-alex", "Alex Morgan", "0491 570 010", "9 Sample Street, Blacktown", "2148"),
      contact("ja-riley", "Riley Lewis", "0491 570 011", "7 Sample Road, Sydney", "2000")
    ]
  }
};

function sample(business) {
  const now = Date.now();
  const option = { id: business.key + "_sample", name: business.contacts[0].name, syncUpdatedAt: now };
  const brand = "Fujitsu General", model = "AOTG09KMTC/ASTG09KMTC", postcode = "2170";
  const row = {
    id: business.key + "_row", timestamp: now, syncUpdatedAt: now, optionId: option.id, optionName: option.name,
    brand, model, series: "Lifestyle", size: "2.5kW", type: "Split", install: "New", postcode,
    unitInc: 810, finalInc: 1895, rebate: 423.34, labour: 500, materialsInc: 150, miscInc: 0,
    powerCost: 0, installerRetainsLabour: true, installAddons: [],
    state: {
      businessId: business.id, businessName: business.name, businessOperatingState: "NSW",
      rebatesEnabled: true, rebateScheme: "nsw_ess", brand, model, series: "Lifestyle", size: "2.5kW",
      systemType: "split", installType: "new", unitPriceInc: "810.00", finalInc: "1895.00",
      rebate: "423.34", postcode, ess: { postcode, climateZone: "auto", escRate: 23, prcRate: 2.6 },
      labour: "500", materials: "150", misc: "0", electrician: "0", installAddons: [],
      commissionModelOn: false, installerRetainsLabour: true
    }
  };
  return { options: [option], rows: [row] };
}

function insert(source, marker, replacement) {
  if (source.split(marker).length !== 2) throw new Error("Calculator pilot anchor changed: " + marker);
  return source.replace(marker, () => replacement);
}

export function createPilot(key, { example = true, otherOrigin = () => null } = {}) {
  const business = installers[key];
  if (!Object.hasOwn(installers, key)) throw new Error("Unknown pilot");
  return {
    business,
    example: example ? sample(business) : null,
    decorate(html) {
      const other = otherOrigin();
      const switcher = other ? '<a href="' + other + '" target="_blank" rel="noopener">' +
        (key === "green" ? "Open Jimmy's" : "Open Green Energy") + '</a>' : "";
      const banner = `<div id="pilot-bar">
        <strong>${business.name}</strong><span>Local demo &middot; Sample contacts &middot; Sending off</span>
        <button type="button" onclick="openLocalQuote(this)">New quote from contact</button>
        <a href="#standardCurrentOptionSection">Current quote</a>${switcher}</div>`;
      // Only the local QA response contains these controls. The live app never imports them.
      html = insert(html, "\n<body>", `\n<body><style>
        #pilot-bar{display:flex;align-items:center;justify-content:center;gap:8px 18px;flex-wrap:wrap;padding:12px;background:#10223b;color:#fff;font:14px system-ui;text-align:center}
        #pilot-bar span{color:#c9e0ee;font-size:13px} #pilot-bar a{color:#fff}
        #pilot-bar button,.quoteChoiceFooter .pilot-preview{background:#076e68;color:white;font-weight:650;border-radius:8px;padding:11px 14px}
        @media(max-width:620px){#pilot-bar strong,#pilot-bar span{width:100%}}
        </style>${banner}<script>
        async function openLocalQuote(button,id){
          button.disabled=true;
          const label=button.textContent;
          button.textContent='Opening...';
          try{const pilot=await import('/local-quote/ui.mjs');await pilot.openQuotePreview(id);}
          catch(e){showQuoteActionNotice('Local preview could not open. Please try again.');console.error(e);}
          finally{button.disabled=false;button.textContent=label;}
        }
        </script>`);
      const anchor = 'Copy option info</button>';
      return insert(html, anchor, anchor +
        `\${!locked&&rows.length?\`<button type="button" class="pilot-preview" onclick="openLocalQuote(this,this.closest('section').dataset.optionId)"\${disabled?' disabled':''}>Preview full quote</button>\`:''}`);
    },
    async handle(request, readWorkspace) {
      const { pathname } = new URL(request.url);
      const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
      if (request.method === "GET" && ["/local-quote/ui.mjs", "/local-quote/quote.css"].includes(pathname)) {
        const js = pathname.endsWith(".mjs");
        return new Response(await readFile(new URL(js ? "../../public/quote-preview.mjs" : "../../public/quote-preview.css", import.meta.url)),
          { headers: { ...headers, "Content-Type": js ? "text/javascript" : "text/css" } });
      }
      if (request.method !== "POST" || !["/local-quote/search", "/local-quote/preview"].includes(pathname))
        return new Response(null, { status: 404 });
      if (request.headers.get("content-type") !== "application/json" ||
        request.headers.get("origin") !== new URL(request.url).origin) return new Response(null, { status: 403 });
      try {
        const input = await request.json();
        if (input.businessId !== business.id) return new Response(null, { status: 403 });
        if (pathname.endsWith("/search"))
          return Response.json(searchContacts(business, String(input.query || "")), { headers });
        const data = readWorkspace();
        const rows = JSON.parse(data?.installerMasterQuoteLogV1 || "[]");
        const options = JSON.parse(data?.installerQuoteOptionDefsV1 || "[]");
        return Response.json(prepareDraft(business, { rows, options }, input), { headers });
      } catch (error) {
        return Response.json({ error: error instanceof DraftError ? error.message : "Cannot verify this saved quote." },
          { headers, status: 409 });
      }
    }
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const green = await startCalculatorQa({ port: Number(process.env.GREEN_PORT || 0),
    pilot: createPilot("green", { otherOrigin: () => jimmy.origin }) });
  const jimmy = await startCalculatorQa({ port: Number(process.env.JIMMY_PORT || 0),
    pilot: createPilot("jimmy", { otherOrigin: () => green.origin }) });
  console.log("Local only, simulated contacts and no sending.\nGreen Energy:", green.origin, "\nJimmy's:", jimmy.origin);
}
