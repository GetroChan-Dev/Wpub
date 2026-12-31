import { createClient } from "npm:@supabase/supabase-js@2";
import { RoomServiceClient, TrackSource } from "npm:livekit-server-sdk@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-api-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const voiceRoomIds = ["general", "gaming", "music"];
const voiceRoomNamePattern = /^gather-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-(general|gaming|music)$/i;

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
  const livekitUrl = Deno.env.get("LIVEKIT_URL");
  const livekitApiKey = Deno.env.get("LIVEKIT_API_KEY");
  const livekitApiSecret = Deno.env.get("LIVEKIT_API_SECRET");
  if (!authorization) return jsonResponse({ error: "Sign in before moderating voice." }, 401);
  if (!supabaseUrl || !anonKey || !livekitUrl || !livekitApiKey || !livekitApiSecret) {
    return jsonResponse({ error: "The voice moderation service is not configured." }, 500);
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
  const targetUserId = typeof body.targetUserId === "string" ? body.targetUserId : "";
  const action = typeof body.action === "string" ? body.action : "";
  const roomAction = ["mute", "unmute", "disconnect"].includes(action);
  const accountAction = ["disconnect-all", "mute-account", "unmute-account"].includes(action);
  if (!uuidPattern.test(targetUserId)) return jsonResponse({ error: "Choose a valid participant." }, 400);
  if (!roomAction && !accountAction) {
    return jsonResponse({ error: "Choose a valid voice moderation action." }, 400);
  }
  if (roomAction && (!uuidPattern.test(channelId) || !voiceRoomIds.includes(voiceRoomId))) {
    return jsonResponse({ error: "Choose a valid channel and voice room." }, 400);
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
    if (userData.user.id === targetUserId) {
      return jsonResponse({ error: "You cannot moderate your own voice connection." }, 403);
    }

    const [actorResult, targetResult] = await Promise.all([
      caller.from("profiles").select("role").eq("user_id", userData.user.id).maybeSingle(),
      caller.from("profiles").select("role").eq("user_id", targetUserId).maybeSingle(),
    ]);
    if (actorResult.error) return jsonResponse({ error: "Could not verify your voice moderation role." }, 500);
    if (!actorResult.data || !["admin", "moderator"].includes(actorResult.data.role)) {
      return jsonResponse({ error: "Only admins and moderators can manage voice participants." }, 403);
    }
    if (targetResult.error) return jsonResponse({ error: "Could not verify the participant role." }, 500);
    if (!targetResult.data) {
      return jsonResponse({ error: "Participant profile not found." }, 404);
    }
    if (roomAction) {
      const { data: channel, error: channelError } = await caller.from("channels")
        .select("id").eq("id", channelId).maybeSingle();
      if (channelError) return jsonResponse({ error: "Could not verify the selected chat channel." }, 500);
      if (!channel) return jsonResponse({ error: "The selected chat channel is unavailable." }, 404);
    }
    if (
      targetResult.data.role === "admin"
      || (actorResult.data.role === "moderator" && targetResult.data.role !== "user")
    ) {
      return jsonResponse({ error: "You do not have permission to moderate this participant." }, 403);
    }

    const roomName = `gather-${channelId}-${voiceRoomId}`;
    const roomService = new RoomServiceClient(livekitUrl, livekitApiKey, livekitApiSecret);
    if (accountAction) {
      if (action === "disconnect-all") {
        const { data: isBanned, error: banError } = await caller.rpc("staff_user_is_banned", {
          p_target_user_id: targetUserId,
        });
        if (banError) return jsonResponse({ error: "Could not verify the member's ban status." }, 500);
        if (!isBanned) return jsonResponse({ error: "The member must be banned before all voice sessions are disconnected." }, 409);
      }

      let mute: { user_id: string } | null = null;
      if (action !== "disconnect-all") {
        const { data, error } = await caller.from("user_mutes")
          .select("user_id").eq("user_id", targetUserId)
          .gt("muted_until", new Date().toISOString()).maybeSingle();
        if (error) return jsonResponse({ error: "Could not verify the member's mute status." }, 500);
        mute = data;
      }
      if (action === "mute-account" && !mute) {
        return jsonResponse({ error: "The member must have an active account mute before voice is muted." }, 409);
      }

      const rooms = (await roomService.listRooms()).filter((room) => voiceRoomNamePattern.test(room.name));
      let affectedRooms = 0;
      const failures: string[] = [];
      for (const room of rooms) {
        try {
          const participants = await roomService.listParticipants(room.name);
          if (!participants.some((participant) => participant.identity === targetUserId)) continue;
          if (action === "disconnect-all") {
            await roomService.removeParticipant(room.name, targetUserId);
            affectedRooms += 1;
            continue;
          }

          const { data: roomMute, error: roomMuteError } = await caller.from("voice_room_mutes")
            .select("user_id")
            .eq("room_name", room.name)
            .eq("user_id", targetUserId)
            .maybeSingle();
          if (roomMuteError) throw new Error(`Could not verify room mute status: ${roomMuteError.message}`);
          const canPublishAudio = !mute && !roomMute;
          await roomService.updateParticipant(room.name, targetUserId, {
            permission: {
              canPublish: true,
              canPublishSources: [
                ...(canPublishAudio ? [TrackSource.MICROPHONE] : []),
                TrackSource.CAMERA,
              ],
              canSubscribe: true,
              canPublishData: false,
            },
          });
          for (const participant of participants) {
            if (participant.identity !== targetUserId) continue;
            for (const track of participant.tracks || []) {
              if (track.source === TrackSource.MICROPHONE && track.sid) {
                await roomService.mutePublishedTrack(room.name, targetUserId, track.sid, !canPublishAudio);
              }
            }
          }
          affectedRooms += 1;
        } catch (error) {
          const message = error instanceof Error ? error.message : "unknown error";
          failures.push(`${room.name}: ${message}`);
        }
      }
      if (failures.length) {
        return jsonResponse({
          error: `Voice permissions were updated in ${affectedRooms} room(s), but failed in ${failures.length}: ${failures.join("; ")}`,
          affectedRooms,
        }, 502);
      }
      return jsonResponse({ ok: true, affectedRooms });
    }

    const participants = await roomService.listParticipants(roomName);
    const participant = participants.find((entry) => entry.identity === targetUserId);
    if (action === "disconnect") {
      if (!participant) return jsonResponse({ error: "That member is no longer in this voice room." }, 404);
      await roomService.removeParticipant(roomName, targetUserId);
      const { error: logError } = await caller.rpc("log_voice_disconnect", {
        p_room_name: roomName,
        p_target_user_id: targetUserId,
      });
      if (logError) {
        return jsonResponse({
          error: `Member was disconnected, but moderation history could not be updated: ${logError.message}`,
        }, 500);
      }
      return jsonResponse({ ok: true, participantConnected: true });
    }

    const muted = action === "mute";
    const { error: muteError } = await caller.rpc("set_voice_room_mute", {
      p_room_name: roomName,
      p_target_user_id: targetUserId,
      p_muted: muted,
    });
    if (muteError) return jsonResponse({ error: muteError.message }, 403);
    if (!participant) return jsonResponse({ ok: true, participantConnected: false });

    let accountMuted = false;
    if (!muted) {
      const { data: accountMute, error: accountMuteError } = await caller.from("user_mutes")
        .select("user_id")
        .eq("user_id", targetUserId)
        .gt("muted_until", new Date().toISOString())
        .maybeSingle();
      if (accountMuteError) {
        return jsonResponse({ error: "The room mute was removed, but account microphone permissions could not be checked." }, 403);
      }
      accountMuted = Boolean(accountMute);
    }
    const canPublishAudio = !muted && !accountMuted;
    try {
      await roomService.updateParticipant(roomName, targetUserId, {
        permission: {
          canPublish: true,
          canPublishSources: [
            ...(canPublishAudio ? [TrackSource.MICROPHONE] : []),
            TrackSource.CAMERA,
          ],
          canSubscribe: true,
          canPublishData: false,
        },
      });
      for (const track of participant.tracks || []) {
        if (track.source === TrackSource.MICROPHONE && track.sid) {
          await roomService.mutePublishedTrack(roomName, targetUserId, track.sid, !canPublishAudio);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not update the LiveKit participant.";
      return jsonResponse({ error: `Voice mute state was saved, but could not be applied to the active call: ${message}` }, 502);
    }
    return jsonResponse({ ok: true, participantConnected: true });
  } catch (error) {
    return jsonResponse({ error: error instanceof Error ? error.message : "Could not moderate the voice participant." }, 500);
  }
});
