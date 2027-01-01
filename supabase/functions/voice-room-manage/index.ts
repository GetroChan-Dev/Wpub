import { createClient } from "npm:@supabase/supabase-js@2";
import { RoomServiceClient, TrackSource } from "npm:livekit-server-sdk@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-api-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const roomIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;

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

function getBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return jsonResponse({ error: "Method not allowed." }, 405);

  const authorization = request.headers.get("Authorization");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const livekitUrl = Deno.env.get("LIVEKIT_URL");
  const livekitApiKey = Deno.env.get("LIVEKIT_API_KEY");
  const livekitApiSecret = Deno.env.get("LIVEKIT_API_SECRET");
  if (!authorization) return jsonResponse({ error: "Sign in before managing voice rooms." }, 401);
  if (!supabaseUrl || !anonKey || !serviceRoleKey || !livekitUrl || !livekitApiKey || !livekitApiSecret) {
    return jsonResponse({ error: "The voice room management service is not configured." }, 500);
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

  const action = typeof body.action === "string" ? body.action : "";
  const channelId = typeof body.channelId === "string" ? body.channelId : "";
  const roomId = typeof body.roomId === "string" ? body.roomId : "";
  if (!["save", "delete"].includes(action) || !uuidPattern.test(channelId)) {
    return jsonResponse({ error: "Choose a valid voice room action and channel." }, 400);
  }
  if (action === "delete" && !roomIdPattern.test(roomId)) {
    return jsonResponse({ error: "Choose a valid voice room." }, 400);
  }
  if (action === "save" && roomId && !roomIdPattern.test(roomId)) {
    return jsonResponse({ error: "Choose a valid voice room." }, 400);
  }

  const caller = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const service = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: userData, error: userError } = await caller.auth.getUser();
  if (userError || !userData.user) {
    return jsonResponse({ error: "Your session is invalid. Sign in again." }, 401);
  }

  const { data: profile, error: profileError } = await caller.from("profiles")
    .select("user_id, role")
    .eq("user_id", userData.user.id)
    .maybeSingle();
  if (profileError) return jsonResponse({ error: "Could not verify your room-management permission." }, 500);
  if (!profile || !["admin", "moderator"].includes(profile.role)) {
    return jsonResponse({ error: "Only active admins and moderators can manage voice rooms." }, 403);
  }
  const { data: ban, error: banError } = await service.from("user_bans")
    .select("user_id")
    .eq("user_id", userData.user.id)
    .maybeSingle();
  if (banError) return jsonResponse({ error: "Could not verify your account status." }, 500);
  if (ban) return jsonResponse({ error: "Banned accounts cannot manage voice rooms." }, 403);

  const { data: channel, error: channelError } = await service.from("channels")
    .select("id")
    .eq("id", channelId)
    .maybeSingle();
  if (channelError) return jsonResponse({ error: "Could not verify the selected channel." }, 500);
  if (!channel) return jsonResponse({ error: "The selected channel is unavailable." }, 404);

  const roomName = `gather-${channelId}-${roomId}`;
  const roomService = new RoomServiceClient(livekitUrl, livekitApiKey, livekitApiSecret);

  if (action === "delete") {
    const { data: existing, error: lookupError } = await service.from("voice_rooms")
      .select("channel_id, room_id")
      .eq("channel_id", channelId)
      .eq("room_id", roomId)
      .maybeSingle();
    if (lookupError) return jsonResponse({ error: "Could not load the selected voice room." }, 500);
    if (!existing) return jsonResponse({ error: "The selected voice room does not exist." }, 404);
    try {
      const liveRooms = await roomService.listRooms([roomName]);
      if (liveRooms.some((room) => room.name === roomName)) {
        const participants = await roomService.listParticipants(roomName);
        if (participants.length) {
          return jsonResponse({ error: "The voice room cannot be deleted while participants are connected." }, 409);
        }
        await roomService.deleteRoom(roomName);
      }
    } catch (error) {
      console.error("Could not remove the LiveKit voice room.", error);
      return jsonResponse({ error: "Could not clean up the unused voice room in LiveKit." }, 502);
    }
    const { error: deleteError } = await service.from("voice_rooms")
      .delete()
      .eq("channel_id", channelId)
      .eq("room_id", roomId);
    if (deleteError) {
      return jsonResponse({
        error: `The unused LiveKit room was removed, but its database record could not be deleted: ${deleteError.message}`,
      }, 502);
    }
    return jsonResponse({ ok: true });
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  const description = typeof body.description === "string" ? body.description.trim() : "";
  const visibility = body.visibility;
  const participantLimit = body.participantLimit;
  const isLocked = body.isLocked;
  const canPublishAudio = body.canPublishAudio;
  const canPublishVideo = body.canPublishVideo;
  const canPublishScreen = body.canPublishScreen;
  const memberUserIds = Array.isArray(body.memberUserIds) ? body.memberUserIds : [];
  if (name.length < 2 || name.length > 60 || description.length > 300) {
    return jsonResponse({ error: "Room names must be 2–60 characters and descriptions at most 300 characters." }, 400);
  }
  if (visibility !== "public" && visibility !== "private") {
    return jsonResponse({ error: "Choose public or private room visibility." }, 400);
  }
  if (
    participantLimit !== null
    && (!Number.isInteger(participantLimit) || participantLimit < 1 || participantLimit > 1000)
  ) {
    return jsonResponse({ error: "Participant limits must be blank or between 1 and 1000." }, 400);
  }
  if (
    !getBoolean(isLocked)
    || !getBoolean(canPublishAudio)
    || !getBoolean(canPublishVideo)
    || !getBoolean(canPublishScreen)
  ) {
    return jsonResponse({ error: "Room lock and publishing permissions must be explicit boolean values." }, 400);
  }
  if (memberUserIds.length > 1000 || memberUserIds.some((id) => typeof id !== "string" || !uuidPattern.test(id))) {
    return jsonResponse({ error: "Private room access contains an invalid member." }, 400);
  }

  const uniqueMemberIds = [...new Set(memberUserIds as string[])];
  const allowedMemberIds = visibility === "private" ? uniqueMemberIds : [];
  if (allowedMemberIds.length) {
    const { data: profiles, error: membersError } = await service.from("profiles")
      .select("user_id")
      .in("user_id", allowedMemberIds);
    if (membersError) return jsonResponse({ error: "Could not verify private room members." }, 500);
    if (profiles.length !== allowedMemberIds.length) {
      return jsonResponse({ error: "Private room access includes an unavailable member." }, 400);
    }
  }

  const { data: previousRoom, error: previousError } = roomId
    ? await service.from("voice_rooms")
      .select("*")
      .eq("channel_id", channelId)
      .eq("room_id", roomId)
      .maybeSingle()
    : { data: null, error: null };
  if (previousError) return jsonResponse({ error: "Could not load the existing voice room." }, 500);
  if (roomId && !previousRoom) return jsonResponse({ error: "The selected voice room does not exist." }, 404);

  const savedRoomId = roomId || crypto.randomUUID();
  const now = new Date().toISOString();
  const roomRecord = {
    channel_id: channelId,
    room_id: savedRoomId,
    name,
    description,
    visibility: "private",
    is_locked: isLocked,
    participant_limit: participantLimit,
    can_publish_audio: canPublishAudio,
    can_publish_video: canPublishVideo,
    can_publish_screen: canPublishScreen,
    created_by: previousRoom?.created_by || userData.user.id,
    updated_by: userData.user.id,
    updated_at: now,
  };
  let { data: savedRoom, error: saveError } = await service.from("voice_rooms")
    .upsert(roomRecord, { onConflict: "channel_id,room_id" })
    .select("channel_id, room_id, name, description, visibility, is_locked, participant_limit, can_publish_audio, can_publish_video, can_publish_screen")
    .single();
  if (saveError) return jsonResponse({ error: `Could not save the voice room: ${saveError.message}` }, 500);

  const { error: clearMembersError } = await service.from("voice_room_members")
    .delete()
    .eq("channel_id", channelId)
    .eq("room_id", savedRoomId);
  if (clearMembersError) {
    return jsonResponse({ error: `Room settings were saved, but private-room access could not be updated; the room remains private: ${clearMembersError.message}` }, 502);
  }
  if (allowedMemberIds.length) {
    const { error: memberInsertError } = await service.from("voice_room_members").insert(
      allowedMemberIds.map((userId) => ({
        channel_id: channelId,
        room_id: savedRoomId,
        user_id: userId,
        granted_by: userData.user.id,
      })),
    );
    if (memberInsertError) {
      return jsonResponse({ error: `Room settings were saved, but private-room access could not be updated; the room remains private: ${memberInsertError.message}` }, 502);
    }
  }
  const { data: updatedRoom, error: visibilityError } = await service.from("voice_rooms")
    .update({ visibility })
    .eq("channel_id", channelId)
    .eq("room_id", savedRoomId)
    .select("channel_id, room_id, name, description, visibility, is_locked, participant_limit, can_publish_audio, can_publish_video, can_publish_screen")
    .single();
  if (visibilityError) {
    return jsonResponse({
      error: `Room settings were saved, but visibility could not be finalized; the room remains private: ${visibilityError.message}`,
    }, 502);
  }
  savedRoom = updatedRoom;

  try {
    const liveRooms = await roomService.listRooms([roomName]);
    const liveRoomExists = liveRooms.some((room) => room.name === roomName);
    if (!liveRoomExists) {
      await roomService.createRoom({
        name: roomName,
        ...(participantLimit ? { maxParticipants: participantLimit } : {}),
        emptyTimeout: 300,
      });
    } else {
      const participants = await roomService.listParticipants(roomName);
      if (!participants.length && previousRoom?.participant_limit !== participantLimit) {
        await roomService.deleteRoom(roomName);
        await roomService.createRoom({
          name: roomName,
          ...(participantLimit ? { maxParticipants: participantLimit } : {}),
          emptyTimeout: 300,
        });
      } else if (participants.length) {
        const participantIds = participants.map((participant) => participant.identity);
        const [profilesResult, accountMutesResult, roomMutesResult] = await Promise.all([
          service.from("profiles").select("user_id, role").in("user_id", participantIds),
          service.from("user_mutes").select("user_id").in("user_id", participantIds)
            .gt("muted_until", now),
          service.from("voice_room_mutes").select("user_id")
            .eq("room_name", roomName)
            .in("user_id", participantIds),
        ]);
        if (profilesResult.error || accountMutesResult.error || roomMutesResult.error) {
          throw new Error("Could not load active participants' voice permissions.");
        }
        const roles = new Map(profilesResult.data.map((entry) => [entry.user_id, entry.role]));
        const accountMutes = new Set(accountMutesResult.data.map((entry) => entry.user_id));
        const roomMutes = new Set(roomMutesResult.data.map((entry) => entry.user_id));
        const privateMembers = new Set(allowedMemberIds);
        const failures: string[] = [];
        for (const participant of participants) {
          const role = roles.get(participant.identity);
          const isParticipantStaff = role === "admin" || role === "moderator";
          if (
            visibility === "private"
            && !isParticipantStaff
            && !privateMembers.has(participant.identity)
          ) {
            try {
              await roomService.removeParticipant(roomName, participant.identity);
            } catch (error) {
              failures.push(`Could not remove unauthorized participant ${participant.identity}: ${error instanceof Error ? error.message : "unknown error"}`);
            }
            continue;
          }
          const canPublishParticipantAudio = canPublishAudio
            && !accountMutes.has(participant.identity)
            && !roomMutes.has(participant.identity);
          const sources = [
            ...(canPublishParticipantAudio ? [TrackSource.MICROPHONE] : []),
            ...(canPublishVideo ? [TrackSource.CAMERA] : []),
            ...(canPublishScreen ? [TrackSource.SCREEN_SHARE] : []),
          ];
          try {
            await roomService.updateParticipant(roomName, participant.identity, {
              permission: {
                canPublish: true,
                canPublishSources: sources,
                canPublishData: false,
                canSubscribe: true,
              },
            });
            for (const track of participant.tracks || []) {
              const shouldMute = (
                track.source === TrackSource.MICROPHONE && !canPublishParticipantAudio
              ) || (
                track.source === TrackSource.CAMERA && !canPublishVideo
              ) || (
                track.source === TrackSource.SCREEN_SHARE && !canPublishScreen
              );
              if (shouldMute && track.sid) {
                await roomService.mutePublishedTrack(roomName, participant.identity, track.sid, true);
              }
            }
          } catch (error) {
            failures.push(`Could not update ${participant.identity}: ${error instanceof Error ? error.message : "unknown error"}`);
          }
        }
        if (failures.length) {
          return jsonResponse({
            error: `Room settings were saved, but LiveKit could not update ${failures.length} participant(s): ${failures.join("; ")}`,
            room: savedRoom,
          }, 502);
        }
      }
    }
  } catch (error) {
    console.error("Could not synchronize voice room settings with LiveKit.", error);
    let rollbackError: string | null = null;
    if (!previousRoom) {
      const { error: cleanupError } = await service.from("voice_rooms")
        .delete()
        .eq("channel_id", channelId)
        .eq("room_id", savedRoomId);
      if (cleanupError) rollbackError = cleanupError.message;
    }
    return jsonResponse({
      error: previousRoom
        ? `Room settings were saved, but LiveKit could not be synchronized: ${error instanceof Error ? error.message : "unknown error"}`
        : rollbackError
          ? `LiveKit could not create the room, and database cleanup failed: ${rollbackError}`
          : "LiveKit could not create the room; the database record was removed.",
      room: previousRoom || rollbackError ? savedRoom : undefined,
    }, 502);
  }

  return jsonResponse({ ok: true, room: savedRoom });
});
