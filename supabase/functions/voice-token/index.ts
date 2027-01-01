import { createClient } from "npm:@supabase/supabase-js@2";
import { AccessToken, TrackSource } from "npm:livekit-server-sdk@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-api-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Cache-Control": "no-store",
      "Pragma": "no-cache",
      "Content-Type": "application/json",
    },
  });
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return jsonResponse({ error: "Method not allowed." }, 405);

  const authorization = request.headers.get("Authorization");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const livekitUrl = Deno.env.get("LIVEKIT_URL");
  const livekitApiKey = Deno.env.get("LIVEKIT_API_KEY");
  const livekitApiSecret = Deno.env.get("LIVEKIT_API_SECRET");
  if (!authorization) return jsonResponse({ error: "Sign in before joining voice." }, 401);
  if (!supabaseUrl || !anonKey || !livekitUrl || !livekitApiKey || !livekitApiSecret) {
    return jsonResponse({ error: "The voice service is not configured." }, 500);
  }

  let serverUrl: URL;
  try {
    serverUrl = new URL(livekitUrl);
  } catch {
    return jsonResponse({ error: "The voice service URL is invalid." }, 500);
  }
  if (serverUrl.protocol !== "wss:") {
    return jsonResponse({ error: "LIVEKIT_URL must use a secure wss:// address." }, 500);
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Request body must be valid JSON." }, 400);
  }
  const channelId = typeof body.channelId === "string" ? body.channelId : "";
  const voiceRoomId = typeof body.voiceRoomId === "string" ? body.voiceRoomId : "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(channelId)) {
    return jsonResponse({ error: "Choose a valid chat channel." }, 400);
  }
  if (!["general", "gaming", "music"].includes(voiceRoomId)) {
    return jsonResponse({ error: "Choose a valid voice room." }, 400);
  }

  try {
    const caller = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authorization } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: userData, error: userError } = await caller.auth.getUser();
    if (userError || !userData.user) {
      return jsonResponse({ error: "Your session is invalid. Sign in again." }, 401);
    }

    const { data: ban, error: banError } = await caller
      .from("user_bans")
      .select("user_id")
      .eq("user_id", userData.user.id)
      .maybeSingle();
    if (banError) return jsonResponse({ error: "Could not verify your voice access." }, 403);
    if (ban) return jsonResponse({ error: "Banned accounts cannot join voice." }, 403);

    const { data: profile, error: profileError } = await caller
      .from("profiles")
      .select("user_id")
      .eq("user_id", userData.user.id)
      .maybeSingle();
    if (profileError || !profile) {
      return jsonResponse({ error: "This account is not allowed to join voice." }, 403);
    }

    const { data: channel, error: channelError } = await caller
      .from("channels")
      .select("id")
      .eq("id", channelId)
      .maybeSingle();
    if (channelError || !channel) {
      return jsonResponse({ error: "This voice channel is not available to your account." }, 403);
    }

    const { data: mute, error: muteError } = await caller
      .from("user_mutes")
      .select("muted_until")
      .eq("user_id", userData.user.id)
      .gt("muted_until", new Date().toISOString())
      .maybeSingle();
    if (muteError) return jsonResponse({ error: "Could not verify your voice permissions." }, 403);

    const roomName = `gather-${channelId}-${voiceRoomId}`;
    const { data: roomMute, error: roomMuteError } = await caller
      .from("voice_room_mutes")
      .select("user_id")
      .eq("room_name", roomName)
      .eq("user_id", userData.user.id)
      .maybeSingle();
    if (roomMuteError) return jsonResponse({ error: "Could not verify your voice room permissions." }, 403);

    const canPublishAudio = !mute && !roomMute;
    const canPublishVideo = true;
    const token = new AccessToken(livekitApiKey, livekitApiSecret, {
      identity: userData.user.id,
      ttl: "5m",
    });
    token.addGrant({
      roomJoin: true,
      room: roomName,
      canPublish: true,
      canPublishSources: [
        ...(canPublishAudio ? [TrackSource.MICROPHONE] : []),
        TrackSource.CAMERA,
      ],
      canPublishData: false,
      canSubscribe: true,
    });

    return jsonResponse({
      serverUrl: livekitUrl,
      token: await token.toJwt(),
      canPublishAudio,
      canPublishVideo,
      micMutedUntil: mute?.muted_until || null,
      micMutedReason: roomMute
        ? "A moderator muted you in this voice room."
        : mute ? "A moderator muted your account." : null,
    });
  } catch (error) {
    console.error("Could not create a voice token.", error);
    return jsonResponse({ error: "Could not create a voice token. Please try joining again." }, 500);
  }
});
