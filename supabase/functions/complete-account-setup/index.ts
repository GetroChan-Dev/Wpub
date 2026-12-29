import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return jsonResponse({ error: "Method not allowed." }, 405);

  const authorization = request.headers.get("Authorization");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!authorization) return jsonResponse({ error: "Sign in first." }, 401);
  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    return jsonResponse({ error: "The account-setup function is not configured." }, 500);
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Request body must be valid JSON." }, 400);
  }
  const password = typeof body.password === "string" ? body.password : "";
  if (password.length < 12 || password.length > 128) {
    return jsonResponse({ error: "Choose a password between 12 and 128 characters." }, 400);
  }

  try {
    const caller = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authorization } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: callerData, error: callerError } = await caller.auth.getUser();
    if (callerError || !callerData.user) return jsonResponse({ error: "Your session is invalid. Sign in again." }, 401);

    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: accountData, error: accountError } = await admin.auth.admin.getUserById(callerData.user.id);
    if (accountError || !accountData.user) return jsonResponse({ error: "Could not verify your account." }, 403);
    if (accountData.user.app_metadata?.must_change_password !== true) {
      return jsonResponse({ error: "A password update is not pending for this account." }, 403);
    }

    const { error: updateError } = await admin.auth.admin.updateUserById(callerData.user.id, {
      password,
      app_metadata: { ...accountData.user.app_metadata, must_change_password: false },
    });
    if (updateError) return jsonResponse({ error: updateError.message }, 400);

    return jsonResponse({ success: true });
  } catch (error) {
    return jsonResponse({ error: error instanceof Error ? error.message : "Could not update the password." }, 500);
  }
});
