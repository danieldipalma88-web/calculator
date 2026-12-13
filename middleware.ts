import { NextResponse, type NextRequest } from "next/server";
import { updateSession } from "./lib/supabase/middleware";

export async function middleware(request: NextRequest) {
  if (
    request.nextUrl.pathname === "/calculator/raw" ||
    request.nextUrl.pathname === "/api/calculator-data" ||
    request.nextUrl.pathname === "/quote-preview.mjs" ||
    request.nextUrl.pathname === "/quote-preview.css" ||
    // The integration verifies its own signed-in user and membership for every request.
    request.nextUrl.pathname.startsWith("/api/quote-crm/") ||
    request.nextUrl.pathname === "/api/calculator-version" ||
    request.nextUrl.pathname === "/api/gems-model-metadata" ||
    request.nextUrl.pathname === "/api/business-won-jobs" ||
    request.nextUrl.pathname === "/business-won-jobs"
  ) {
    return NextResponse.next();
  }
  return updateSession(request);
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
