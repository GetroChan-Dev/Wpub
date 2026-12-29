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

function createPassword() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return jsonResponse({ error: "Method not allowed." }, 405);

  const authorization = request.headers.get("Authorization");
  if (!authorization) return jsonResponse({ error: "Sign in as an admin first." }, 401);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    return jsonResponse({ error: "The account-creation function is not configured." }, 500);
  }

  try {
    const caller = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authorization } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: userData, error: userError } = await caller.auth.getUser();
    if (userError || !userData.user) return jsonResponse({ error: "Your session is invalid. Sign in again." }, 401);

    const { data: profile, error: profileError } = await caller
      .from("profiles")
      .select("role")
      .eq("user_id", userData.user.id)
      .single();
    if (profileError) return jsonResponse({ error: "Could not verify your account role." }, 403);
    if (profile.role !== "admin") return jsonResponse({ error: "Only admins can create accounts." }, 403);

    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "Request body must be valid JSON." }, 400);
    }
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const username = typeof body.username === "string" ? body.username.trim() : "";
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return jsonResponse({ error: "Enter a valid email address." }, 400);
    }
    if (!username || username.length > 40) {
      return jsonResponse({ error: "Usernames must be between 1 and 40 characters." }, 400);
    }

    const temporaryPassword = createPassword();
    const serviceClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: created, error: createError } = await serviceClient.auth.admin.createUser({
      email,
      password: temporaryPassword,
      email_confirm: true,
      user_metadata: { username },
      app_metadata: { must_change_password: true },
    });
    if (createError) return jsonResponse({ error: createError.message }, 400);
    if (!created.user) return jsonResponse({ error: "Supabase did not return the created account." }, 500);

    const { error: auditError } = await serviceClient.from("moderation_logs").insert({
      actor_id: userData.user.id,
      target_user_id: created.user.id,
      action: "user_created",
      details: { email, username },
    });
    if (auditError) {
      const { error: rollbackError } = await serviceClient.auth.admin.deleteUser(created.user.id);
      if (rollbackError) {
        return jsonResponse({
          error: `Account creation could not be audited or rolled back: ${rollbackError.message}`,
        }, 500);
      }
      return jsonResponse({ error: "Account creation could not be audited, so the new account was removed." }, 500);
    }

    return jsonResponse({
      userId: created.user.id,
      email: created.user.email,
      username,
      temporaryPassword,
    });
  } catch (error) {
    return jsonResponse({ error: error instanceof Error ? error.message : "Account creation failed." }, 500);
  }
});
