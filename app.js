import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { SUPABASE_ANON_KEY, SUPABASE_URL } from "./supabase-config.js";

const CHAT_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;
const VOICE_TOKEN_REFRESH_MARGIN_MS = 60 * 1000;
const VOICE_TOKEN_RETRY_MS = 30 * 1000;

class VoiceTokenError extends Error {
  constructor(message, status = null) {
    super(message);
    this.name = "VoiceTokenError";
    this.status = status;
  }
}

function getVoiceTokenExpiry(token) {
  const payloadSegment = token.split(".")[1];
  if (!payloadSegment) throw new Error("The voice token has no expiration information.");

  try {
    const base64 = payloadSegment.replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")));
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
      throw new Error("The voice token has no valid expiration.");
    }
    return payload.exp * 1000;
  } catch {
    throw new Error("The voice token has invalid expiration information.");
  }
}

class AuthService {
  constructor(client) {
    this.client = client;
  }

  async getSession() {
    const { data, error } = await this.client.auth.getSession();
    if (error) throw error;
    return data.session;
  }

  async signIn(email, password) {
    const { data, error } = await this.client.auth.signInWithPassword({ email, password });
    if (error) throw error;
    return data.user;
  }

  async signUp(name, email, password) {
    const { data, error } = await this.client.auth.signUp({
      email,
      password,
      options: { data: { username: name.trim() } },
    });
    if (error) throw error;
    return data;
  }

  async getVoiceRoomMutes(roomName) {
    const { data, error } = await this.client.from("voice_room_mutes")
      .select("user_id")
      .eq("room_name", roomName);
    if (error) throw error;
    return data;
  }

  async signOut() {
    const { error } = await this.client.auth.signOut();
    if (error) throw error;
  }

  async updatePassword(password) {
    const { error } = await this.client.auth.updateUser({ password });
    if (error) throw error;
  }

  async refreshSession() {
    const { data, error } = await this.client.auth.refreshSession();
    if (error) throw error;
    return data.session;
  }

  onAuthStateChange(callback) {
    return this.client.auth.onAuthStateChange((_event, session) => callback(session));
  }
}

class ChatService {
  constructor(client) {
    this.client = client;
    this.subscription = null;
    this.currentUserId = null;
    this.currentUsername = "";
    this.currentChannelId = null;
    this.isTyping = false;
    this.lastTypingSentAt = 0;
    this.typingUsers = new Map();
  }

  async invokeVoiceModeration(body) {
    const { data, error } = await this.client.functions.invoke("voice-moderate", {
      body,
    });
    if (error) {
      const response = error.context;
      if (response && typeof response.json === "function") {
        const result = await response.json();
        if (result.error) throw new Error(result.error);
      }
      throw error;
    }
    if (data?.error) throw new Error(data.error);
    return data;
  }

  async moderateVoiceParticipant(channelId, voiceRoomId, targetUserId, action) {
    return this.invokeVoiceModeration({ channelId, voiceRoomId, targetUserId, action });
  }

  async syncVoiceAccountModeration(targetUserId, action) {
    const voiceAction = {
      ban: "disconnect-all",
      mute: "mute-account",
      unmute: "unmute-account",
    }[action];
    if (!voiceAction) throw new Error("Choose a valid account moderation action.");
    return this.invokeVoiceModeration({ targetUserId, action: voiceAction });
  }

  async getProfiles() {
    const { data, error } = await this.client
      .from("profiles")
      .select("user_id, username, role, bio, avatar_path, custom_status, last_active_at, created_at")
      .order("username", { ascending: true });
    if (error) throw error;
    return data;
  }

  async getChannels() {
    const { data, error } = await this.client
      .from("channels")
      .select("id, name, description, logo_path")
      .order("name", { ascending: true });
    if (error) throw error;
    return data;
  }

  async getVoiceRooms(channelId) {
    const { data, error } = await this.client.from("voice_rooms")
      .select("channel_id, room_id, name, description, visibility, is_locked, participant_limit, can_publish_audio, can_publish_video, can_publish_screen")
      .eq("channel_id", channelId)
      .order("created_at", { ascending: true });
    if (error) throw error;
    return data;
  }

  async getVoiceRoomMembers(channelId, roomId) {
    const { data, error } = await this.client.from("voice_room_members")
      .select("user_id")
      .eq("channel_id", channelId)
      .eq("room_id", roomId);
    if (error) throw error;
    return data.map((member) => member.user_id);
  }

  async manageVoiceRoom(body) {
    const { data, error } = await this.client.functions.invoke("voice-room-manage", { body });
    if (error) {
      const response = error.context;
      if (response && typeof response.json === "function") {
        const result = await response.json();
        if (result.error) throw new Error(result.error);
      }
      throw error;
    }
    if (data?.error) throw new Error(data.error);
    return data;
  }

  async getModerationStatus(userId) {
    const [banResult, muteResult] = await Promise.all([
      this.client.from("user_bans").select("reason").eq("user_id", userId).maybeSingle(),
      this.client.from("user_mutes").select("reason, muted_until").eq("user_id", userId)
        .gt("muted_until", new Date().toISOString()).maybeSingle(),
    ]);
    if (banResult.error) throw banResult.error;
    if (muteResult.error) throw muteResult.error;
    return { ban: banResult.data, mute: muteResult.data };
  }

  async getMessages(channelId, limit = 50, before = null) {
    let query = this.client
      .from("messages")
      .select("id, content, created_at, user_id, channel_id, parent_message_id, attachment_path, attachment_name, attachment_mime_type, is_pinned, pinned_at, pinned_by, profiles!messages_user_id_fkey(username, avatar_path, custom_status)")
      .eq("channel_id", channelId)
      .is("parent_message_id", null)
      .order("created_at", { ascending: false });
    if (before) query = query.lt("created_at", before);
    const { data, error } = await query.limit(limit);
    if (error) throw error;
    return data;
  }

  async sendMessage(content, channelId, parentMessageId = null, attachment = null) {
    const { data: userData, error: userError } = await this.client.auth.getUser();
    if (userError) throw userError;
    if (!userData.user) throw new Error("Please sign in before sending a message.");

    const { data, error } = await this.client
      .from("messages")
      .insert({
        content: content || null,
        user_id: userData.user.id,
        channel_id: channelId,
        parent_message_id: parentMessageId,
        attachment_path: attachment?.path || null,
        attachment_name: attachment?.name || null,
        attachment_mime_type: attachment?.mimeType || null,
      })
      .select("id, content, created_at, user_id, channel_id, parent_message_id, attachment_path, attachment_name, attachment_mime_type, is_pinned, pinned_at, pinned_by, profiles!messages_user_id_fkey(username, avatar_path, custom_status)")
      .single();
    if (error) throw error;
    return data;
  }

  subscribe(user, onInsert, onChannelsChange, onProfilesChange, onPresenceChange, onTypingChange, onModerationChange, onError, onReady, onReactionChange, onNotificationChange, onDirectMessageChange, onSocialChange, onVoiceRoomMuteChange, onVoiceRoomsChange) {
    this.currentUserId = user.id;
    this.currentUsername = user.username;
    this.subscriptionArgs = arguments;
    this.subscription = this.client
      .channel("group-chat-messages", {
        config: {
          broadcast: { self: false },
          presence: { key: user.id },
        },
      })
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "messages", filter: `channel_id=eq.${this.currentChannelId}` }, (payload) => {
        this.getMessage(payload.new.id).then(onInsert).catch(onError);
      })
      .on("postgres_changes", { event: "UPDATE", schema: "public", table: "messages", filter: `channel_id=eq.${this.currentChannelId}` }, (payload) => {
        this.getMessage(payload.new.id).then(onInsert).catch(onError);
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "channels" }, onChannelsChange)
      .on("postgres_changes", { event: "*", schema: "public", table: "profiles" }, onProfilesChange)
      .on("postgres_changes", { event: "*", schema: "public", table: "message_reactions" }, onReactionChange)
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "direct_messages" }, (payload) => {
        this.getDirectMessage(payload.new.id).then(onDirectMessageChange).catch(onError);
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "notifications", filter: `user_id=eq.${user.id}` }, onNotificationChange)
      .on("postgres_changes", { event: "*", schema: "public", table: "friendships" }, onSocialChange)
      .on("postgres_changes", { event: "*", schema: "public", table: "user_blocks" }, onSocialChange)
      .on("postgres_changes", { event: "*", schema: "public", table: "voice_room_mutes" }, onVoiceRoomMuteChange)
      .on("postgres_changes", { event: "*", schema: "public", table: "voice_rooms" }, onVoiceRoomsChange)
      .on("postgres_changes", { event: "*", schema: "public", table: "voice_room_members" }, onVoiceRoomsChange)
      .on("postgres_changes", { event: "*", schema: "public", table: "user_bans", filter: `user_id=eq.${user.id}` }, onModerationChange)
      .on("postgres_changes", { event: "*", schema: "public", table: "user_mutes", filter: `user_id=eq.${user.id}` }, onModerationChange)
      .on("presence", { event: "sync" }, () => onPresenceChange(this.getPresentUserIds()))
      .on("presence", { event: "join" }, () => onPresenceChange(this.getPresentUserIds()))
      .on("presence", { event: "leave" }, () => onPresenceChange(this.getPresentUserIds()))
      .on("broadcast", { event: "typing" }, ({ payload }) => {
        this.handleTypingUpdate(payload, onTypingChange);
      });

    this.subscription.subscribe(async (status) => {
      if (status === "SUBSCRIBED") {
        try {
          const trackStatus = await this.subscription.track({
            user_id: this.currentUserId,
            username: this.currentUsername,
          });
          if (trackStatus !== "ok") throw new Error(`Could not publish your active status (${trackStatus}).`);
          onPresenceChange(this.getPresentUserIds());
          onReady();
        } catch (error) {
          onError(error);
        }
      }
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        onError(new Error("Could not connect to live chat updates. Check your Supabase Realtime setup."));
      }
    });
  }

  getPresentUserIds() {
    if (!this.subscription) return new Set();
    const presence = this.subscription.presenceState();
    const ids = Object.values(presence)
      .flat()
      .map((entry) => entry.user_id)
      .filter((id) => typeof id === "string");
    return new Set(ids);
  }

  getPresenceStatuses() {
    if (!this.subscription) return new Map();
    const statuses = new Map();
    for (const entry of Object.values(this.subscription.presenceState()).flat()) {
      if (typeof entry.user_id === "string") {
        statuses.set(entry.user_id, {
          state: entry.activity_state === "idle" ? "idle" : "online",
          lastActiveAt: entry.last_active_at || null,
        });
      }
    }
    return statuses;
  }

  async updatePresence(activityState, lastActiveAt = new Date().toISOString()) {
    if (!this.subscription) return;
    const status = await this.subscription.track({
      user_id: this.currentUserId,
      username: this.currentUsername,
      activity_state: activityState,
      last_active_at: lastActiveAt,
    });
    if (status !== "ok") throw new Error(`Could not update your presence (${status}).`);
  }

  handleTypingUpdate(payload, onTypingChange) {
    if (
      !payload
      || typeof payload.user_id !== "string"
      || payload.user_id === this.currentUserId
      || payload.channel_id !== this.currentChannelId
    ) return;
    const { user_id: userId, username } = payload;
    const previous = this.typingUsers.get(userId);
    if (previous) window.clearTimeout(previous.timeout);

    if (payload.is_typing !== true) {
      this.typingUsers.delete(userId);
      onTypingChange(Array.from(this.typingUsers.values(), (entry) => entry.username));
      return;
    }

    const timeout = window.setTimeout(() => {
      this.typingUsers.delete(userId);
      onTypingChange(Array.from(this.typingUsers.values(), (entry) => entry.username));
    }, 2500);
    this.typingUsers.set(userId, {
      username: typeof username === "string" ? username : "Someone",
      timeout,
    });
    onTypingChange(Array.from(this.typingUsers.values(), (entry) => entry.username));
  }

  async setTyping(isTyping) {
    if (!this.subscription || (isTyping && Date.now() - this.lastTypingSentAt < 900) || (!isTyping && !this.isTyping)) return;

    const sentAt = Date.now();
    const previousTyping = this.isTyping;
    this.lastTypingSentAt = sentAt;
    this.isTyping = isTyping;
    try {
      const status = await this.subscription.send({
        type: "broadcast",
        event: "typing",
        payload: {
          user_id: this.currentUserId,
          username: this.currentUsername,
          channel_id: this.currentChannelId,
          is_typing: isTyping,
        },
      });
      if (status !== "ok") throw new Error(`Could not update typing status (${status}).`);
    } catch (error) {
      if (this.lastTypingSentAt === sentAt) this.lastTypingSentAt = 0;
      if (this.lastTypingSentAt === 0) this.isTyping = previousTyping;
      throw error;
    }
  }

  setActiveChannel(channelId) {
    const changed = this.currentChannelId !== channelId;
    if (!changed) return;
    this.currentChannelId = channelId;
    for (const entry of this.typingUsers.values()) window.clearTimeout(entry.timeout);
    this.typingUsers.clear();
    if (this.subscription && this.subscriptionArgs) {
      this.unsubscribe().then(() => {
        this.currentChannelId = channelId;
        this.subscribe(...this.subscriptionArgs);
      }).catch((error) => {
        if (typeof this.subscriptionArgs[6] === "function") {
          this.subscriptionArgs[6](error);
        }
      });
    }
  }

  async getMessage(id) {
    const { data, error } = await this.client
      .from("messages")
      .select("id, content, created_at, user_id, channel_id, parent_message_id, attachment_path, attachment_name, attachment_mime_type, is_pinned, pinned_at, pinned_by, profiles!messages_user_id_fkey(username, avatar_path, custom_status)")
      .eq("id", id)
      .single();
    if (error) throw error;
    return data;
  }

  async getReplies(parentMessageId) {
    const { data, error } = await this.client
      .from("messages")
      .select("id, content, created_at, user_id, channel_id, attachment_path, attachment_name, attachment_mime_type, profiles!messages_user_id_fkey(username, avatar_path)")
      .eq("parent_message_id", parentMessageId)
      .order("created_at", { ascending: true });
    if (error) throw error;
    return data;
  }

  async getRecentReplies(messageIds) {
    if (!messageIds.length) return [];
    const { data, error } = await this.client.from("messages")
      .select("id, parent_message_id, user_id, content, created_at, profiles!messages_user_id_fkey(username)")
      .in("parent_message_id", messageIds)
      .order("created_at", { ascending: false })
      .limit(300);
    if (error) throw error;
    return data;
  }

  async getPinnedMessages(channelId) {
    const { data, error } = await this.client
      .from("messages")
      .select("id, content, created_at, user_id, channel_id, attachment_path, attachment_name, profiles!messages_user_id_fkey(username)")
      .eq("channel_id", channelId)
      .eq("is_pinned", true)
      .is("parent_message_id", null)
      .order("pinned_at", { ascending: false })
      .limit(5);
    if (error) throw error;
    return data;
  }

  async setPinned(messageId, pinned) {
    const { error } = await this.client.rpc("set_message_pinned", {
      p_message_id: messageId,
      p_pinned: pinned,
    });
    if (error) throw error;
  }

  async getReactions(messageIds) {
    if (messageIds.length === 0) return [];
    const { data, error } = await this.client
      .from("message_reactions")
      .select("message_id, user_id, emoji")
      .in("message_id", messageIds);
    if (error) throw error;
    return data;
  }

  async toggleReaction(messageId, emoji, userId) {
    const existing = await this.client.from("message_reactions")
      .select("message_id").eq("message_id", messageId).eq("user_id", userId).eq("emoji", emoji).maybeSingle();
    if (existing.error) throw existing.error;
    const result = existing.data
      ? await this.client.from("message_reactions").delete().eq("message_id", messageId).eq("user_id", userId).eq("emoji", emoji)
      : await this.client.from("message_reactions").insert({ message_id: messageId, user_id: userId, emoji });
    if (result.error) throw result.error;
  }

  async uploadChatAttachment(file, scope, targetId) {
    if (file.size > CHAT_UPLOAD_MAX_BYTES) throw new Error("Files must be 25 MB or smaller.");
    const supportedTypes = new Set([
      "image/jpeg", "image/png", "image/gif", "image/webp",
      "application/pdf", "text/plain", "text/csv", "application/msword",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.ms-excel", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.ms-powerpoint", "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "video/mp4", "video/webm", "video/quicktime",
    ]);
    if (!supportedTypes.has(file.type)) throw new Error("Choose an image, document, or MP4/WebM/MOV video.");
    const { data: userData, error: userError } = await this.client.auth.getUser();
    if (userError) throw userError;
    if (!userData.user) throw new Error("Sign in before uploading files.");
    const safeName = file.name.replace(/[^\w.-]+/g, "_").slice(0, 120) || "attachment";
    const path = `${scope}/${targetId}/${userData.user.id}/${Date.now()}-${safeName}`;
    const { error } = await this.client.storage.from("chat-uploads").upload(path, file, {
      contentType: file.type,
      upsert: false,
    });
    if (error) throw error;
    return { path, name: file.name, mimeType: file.type };
  }

  async getAttachmentUrl(path) {
    const { data, error } = await this.client.storage.from("chat-uploads").createSignedUrl(path, 3600);
    if (error) throw error;
    return data.signedUrl;
  }

  async removeChatAttachment(path) {
    const { error } = await this.client.storage.from("chat-uploads").remove([path]);
    if (error) throw error;
  }

  async uploadAvatar(file) {
    if (file.size > 5 * 1024 * 1024) throw new Error("Avatars must be 5 MB or smaller.");
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
      throw new Error("Choose a JPG, PNG, or WebP avatar.");
    }
    if (!this.currentUserId) throw new Error("Sign in before uploading an avatar.");
    const extension = file.type === "image/png" ? "png" : file.type === "image/webp" ? "webp" : "jpg";
    const path = `${this.currentUserId}/${Date.now()}.${extension}`;
    const { error } = await this.client.storage.from("avatars").upload(path, file, { contentType: file.type, upsert: false });
    if (error) throw error;
    return path;
  }

  getAvatarUrl(path) {
    if (!path) return null;
    return this.client.storage.from("avatars").getPublicUrl(path).data.publicUrl;
  }

  async removeAvatar(path) {
    if (!path) return;
    const { error } = await this.client.storage.from("avatars").remove([path]);
    if (error) throw error;
  }

  async saveProfile(username, bio, avatarPath, customStatus) {
    const { error } = await this.client.rpc("update_own_profile", {
      p_username: username,
      p_bio: bio,
      p_avatar_path: avatarPath,
      p_custom_status: customStatus,
    });
    if (error) throw error;
  }

  async touchLastActive() {
    const { error } = await this.client.rpc("touch_own_last_active");
    if (error) throw error;
  }

  async getSocialState(userId) {
    const [friends, blocks] = await Promise.all([
      this.client.from("friendships").select("user_a, user_b").or(`user_a.eq.${userId},user_b.eq.${userId}`),
      this.client.from("user_blocks").select("blocked_id").eq("blocker_id", userId),
    ]);
    if (friends.error) throw friends.error;
    if (blocks.error) throw blocks.error;
    return {
      friendIds: new Set(friends.data.map((row) => row.user_a === userId ? row.user_b : row.user_a)),
      blockedIds: new Set(blocks.data.map((row) => row.blocked_id)),
    };
  }

  async setFriend(targetUserId, isFriend) {
    const { error } = await this.client.rpc("set_friendship", {
      p_target_user_id: targetUserId,
      p_add: isFriend,
    });
    if (error) throw error;
  }

  async setBlocked(targetUserId, blocked) {
    const { error } = await this.client.rpc("set_user_blocked", {
      p_target_user_id: targetUserId,
      p_blocked: blocked,
    });
    if (error) throw error;
  }

  async getOrCreateDirectConversation(targetUserId) {
    const { data, error } = await this.client.rpc("get_or_create_direct_conversation", {
      p_target_user_id: targetUserId,
    });
    if (error) throw error;
    return data;
  }

  async getDirectConversations() {
    const { data, error } = await this.client.from("direct_conversations")
      .select("id, user_a, user_b, created_at, updated_at")
      .order("updated_at", { ascending: false });
    if (error) throw error;
    return data;
  }

  async getDirectMessages(conversationId) {
    const { data, error } = await this.client.from("direct_messages")
      .select("id, conversation_id, sender_id, content, attachment_path, attachment_name, attachment_mime_type, created_at, profiles!direct_messages_sender_id_fkey(username, avatar_path)")
      .eq("conversation_id", conversationId)
      .order("created_at", { ascending: true })
      .limit(100);
    if (error) throw error;
    return data;
  }

  async getDirectMessage(id) {
    const { data, error } = await this.client.from("direct_messages")
      .select("id, conversation_id, sender_id, content, attachment_path, attachment_name, attachment_mime_type, created_at, profiles!direct_messages_sender_id_fkey(username, avatar_path)")
      .eq("id", id)
      .single();
    if (error) throw error;
    return data;
  }

  async sendDirectMessage(content, conversationId, attachment = null) {
    const { data, error } = await this.client.from("direct_messages").insert({
      conversation_id: conversationId,
      sender_id: this.currentUserId,
      content: content || null,
      attachment_path: attachment?.path || null,
      attachment_name: attachment?.name || null,
      attachment_mime_type: attachment?.mimeType || null,
    }).select("id, conversation_id, sender_id, content, attachment_path, attachment_name, attachment_mime_type, created_at, profiles!direct_messages_sender_id_fkey(username, avatar_path)").single();
    if (error) throw error;
    return data;
  }

  async getNotifications() {
    const { data, error } = await this.client.from("notifications")
      .select("id, actor_id, kind, message_id, direct_message_id, content, created_at, read_at, profiles!notifications_actor_id_fkey(username), messages!notifications_message_id_fkey(channel_id)")
      .order("created_at", { ascending: false }).limit(50);
    if (error) throw error;
    return data;
  }

  async markNotificationsRead(ids) {
    if (!ids.length) return;
    const { error } = await this.client.rpc("mark_notifications_read", { p_notification_ids: ids });
    if (error) throw error;
  }

  async searchChannelMessages(channelId, keyword) {
    const { data, error } = await this.client.from("messages")
      .select("id, content, created_at, user_id, channel_id, parent_message_id, attachment_path, attachment_name, attachment_mime_type, is_pinned, pinned_at, pinned_by, profiles!messages_user_id_fkey(username, avatar_path, custom_status), channels!messages_channel_id_fkey(name)")
      .eq("channel_id", channelId)
      .is("parent_message_id", null)
      .ilike("content", `%${keyword}%`)
      .order("created_at", { ascending: false })
      .limit(50);
    if (error) throw error;
    return data;
  }

  async createChannel(name, description) {
    const { data, error } = await this.client.rpc("admin_create_channel", {
      p_name: name,
      p_description: description,
    });
    if (error) throw error;
    return data;
  }

  async updateChannel(channelId, name, description, logoPath) {
    const { error } = await this.client.rpc("admin_update_channel", {
      p_channel_id: channelId,
      p_name: name,
      p_description: description,
      p_logo_path: logoPath,
    });
    if (error) throw error;
  }

  async uploadChannelLogo(channelId, file) {
    if (file.size > 5 * 1024 * 1024) throw new Error("Channel pictures must be 5 MB or smaller.");
    const extensions = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
    const extension = extensions[file.type];
    if (!extension) throw new Error("Choose a JPG, PNG, or WebP channel picture.");
    const path = `${channelId}/${Date.now()}.${extension}`;
    const { error } = await this.client.storage.from("channel-avatars").upload(path, file, {
      contentType: file.type,
      upsert: false,
    });
    if (error) throw error;
    return path;
  }

  getChannelLogoUrl(path) {
    if (!path) return null;
    return this.client.storage.from("channel-avatars").getPublicUrl(path).data.publicUrl;
  }

  async removeChannelLogo(path) {
    if (!path) return;
    const { error } = await this.client.storage.from("channel-avatars").remove([path]);
    if (error) throw error;
  }

  async deleteChannel(channelId) {
    const { data, error } = await this.client.rpc("admin_delete_channel", {
      p_channel_id: channelId,
    });
    if (error) throw error;
    return data;
  }

  async removeChatAttachments(paths) {
    for (let start = 0; start < paths.length; start += 100) {
      const { error } = await this.client.storage.from("chat-uploads").remove(paths.slice(start, start + 100));
      if (error) throw error;
    }
  }

  async moderate(action, targetUserId, reason, durationMinutes) {
    const args = action === "mute"
      ? { p_target_user_id: targetUserId, p_reason: reason, p_duration_minutes: durationMinutes }
      : { p_target_user_id: targetUserId, p_reason: reason };
    const { error } = await this.client.rpc(`moderate_${action}`, args);
    if (error) throw error;
  }

  async setUserRole(targetUserId, role) {
    const { error } = await this.client.rpc("admin_set_user_role", {
      p_target_user_id: targetUserId,
      p_role: role,
    });
    if (error) throw error;
  }

  async createUser(email, username) {
    const { data, error } = await this.client.functions.invoke("admin-create-user", {
      body: { email, username },
    });
    if (error) {
      const response = error.context;
      if (response && typeof response.json === "function") {
        const result = await response.json();
        if (result.error) throw new Error(result.error);
      }
      throw error;
    }
    if (data.error) throw new Error(data.error);
    return data;
  }

  async completeAccountSetup(password) {
    const { data, error } = await this.client.functions.invoke("complete-account-setup", {
      body: { password },
    });
    if (error) {
      const response = error.context;
      if (response && typeof response.json === "function") {
        const result = await response.json();
        if (result.error) throw new Error(result.error);
      }
      throw error;
    }
    if (data.error) throw new Error(data.error);
  }

  async getVoiceToken(channelId, voiceRoomId, options = {}) {
    const { data, error } = await this.client.functions.invoke("voice-token", {
      body: { channelId, voiceRoomId, ...(options.renewal ? { renewal: true } : {}) },
      signal: options.signal,
    });
    if (error) {
      const response = error.context;
      if (response && typeof response.json === "function") {
        const result = await response.json();
        if (result?.error) throw new VoiceTokenError(result.error, response.status);
        if (response.status === 404 || result?.code === "NOT_FOUND") {
          throw new VoiceTokenError(
            "The automatic voice service is not deployed. Please contact your app administrator.",
            response.status,
          );
        }
        if (typeof result?.message === "string") throw new VoiceTokenError(result.message, response.status);
      }
      if (error.name === "FunctionsFetchError") {
        throw new VoiceTokenError(`Could not reach the automatic voice service. Check your connection and try again. ${error.message}`);
      }
      throw error;
    }
    if (data?.error) throw new VoiceTokenError(data.error);
    const responseShape = data && typeof data === "object" && !Array.isArray(data)
      ? Object.entries(data).map(([key, value]) => `${key}: ${typeof value}`).join(", ")
      : `${data === null ? "null" : typeof data}${Array.isArray(data) ? " array" : ""}`;
    if (
      !data
      || typeof data.serverUrl !== "string"
      || typeof data.token !== "string"
      || typeof data.canPublishAudio !== "boolean"
      || typeof data.canPublishVideo !== "boolean"
      || typeof data.canPublishScreen !== "boolean"
    ) {
      throw new VoiceTokenError(
        `The deployed voice-token response is incompatible. Expected serverUrl/token strings and canPublishAudio/canPublishVideo/canPublishScreen booleans; received ${responseShape || "an empty object"}.`,
      );
    }
    getVoiceTokenExpiry(data.token);
    return data;
  }

  async getStaffBacklog() {
    const [messages, bans, logs] = await Promise.all([
      this.client.from("messages")
        .select("id, content, created_at, user_id, channel_id, profiles!messages_user_id_fkey(username), channels!messages_channel_id_fkey(name)")
        .order("created_at", { ascending: false }).limit(100),
      this.client.from("user_bans").select("user_id, reason, created_at").order("created_at", { ascending: false }),
      this.client.from("moderation_logs")
        .select("id, actor_id, target_user_id, action, details, created_at")
        .order("created_at", { ascending: false }).limit(100),
    ]);
    for (const result of [messages, bans, logs]) {
      if (result.error) throw result.error;
    }
    return { messages: messages.data, bans: bans.data, logs: logs.data };
  }

  async unsubscribe() {
    if (this.subscription) {
      const status = await this.client.removeChannel(this.subscription);
      if (status !== "ok") throw new Error(`Could not close the live chat subscription (${status}).`);
      this.subscription = null;
    }
    this.currentUserId = null;
    this.currentUsername = "";
    this.currentChannelId = null;
    this.isTyping = false;
    this.lastTypingSentAt = 0;
    for (const entry of this.typingUsers.values()) window.clearTimeout(entry.timeout);
    this.typingUsers.clear();
  }
}

class VoiceService {
  constructor(chatService, audioOutput, callbacks) {
    this.chatService = chatService;
    this.audioOutput = audioOutput;
    this.callbacks = callbacks;
    this.room = null;
    this.channelId = null;
    this.isJoining = false;
    this.isLeaving = false;
    this.leavePromise = null;
    this.generation = 0;
    this.isReady = false;
    this.canPublishAudio = false;
    this.canPublishVideo = false;
    this.canPublishScreen = false;
    this.cameraTrackSource = null;
    this.microphoneTrackSource = null;
    this.screenShareTrackSource = null;
    this.videoAttachments = new Map();
    this.microphoneDeviceId = "default";
    this.speakerDeviceId = "default";
    this.inputGain = 1;
    this.inputGainProcessor = null;
    this.audioDevices = { audioInputs: [], audioOutputs: [] };
    this.deviceChangePromise = null;
    this.micMutedUntil = null;
    this.micMutedReason = null;
    this.isDeafened = false;
    this.tokenRefreshTimer = null;
    this.tokenRefreshController = null;
    this.tokenRefreshPromise = null;
    this.tokenRefreshWarningShown = false;
  }

  get isInRoom() {
    return this.room !== null;
  }

  get isMicrophoneEnabled() {
    return this.room?.localParticipant.isMicrophoneEnabled === true;
  }

  get isCameraEnabled() {
    return this.room?.localParticipant.isCameraEnabled === true;
  }

  get isScreenSharing() {
    return this.room?.localParticipant.isScreenShareEnabled === true;
  }

  get selectedMicrophoneDeviceId() {
    return this.isMicrophoneEnabled
      ? this.room?.getActiveDevice("audioinput") || this.microphoneDeviceId
      : this.microphoneDeviceId;
  }

  get selectedSpeakerDeviceId() {
    return this.room?.getActiveDevice("audiooutput") || this.speakerDeviceId;
  }

  get supportsSpeakerSelection() {
    return typeof HTMLMediaElement !== "undefined"
      && typeof HTMLMediaElement.prototype.setSinkId === "function";
  }

  get supportsInputGain() {
    return typeof AudioContext !== "undefined"
      || typeof window.webkitAudioContext !== "undefined";
  }

  get supportsScreenSharing() {
    return window.isSecureContext
      && typeof navigator.mediaDevices?.getDisplayMedia === "function";
  }

  async join(channelId, voiceRoomId, canContinue) {
    if (this.room || this.isJoining || this.isLeaving) throw new Error("Wait for the current voice connection to finish.");
    const generation = ++this.generation;
    const isCurrentRequest = () => generation === this.generation;
    this.isJoining = true;
    let room = null;

    try {
      const { DefaultReconnectPolicy, Room, RoomEvent, Track } = await import("https://esm.sh/livekit-client@2");
      if (!isCurrentRequest() || !canContinue()) throw new Error("Voice join cancelled because your channel or session changed.");
      const credentials = await this.chatService.getVoiceToken(channelId, voiceRoomId);
      if (!isCurrentRequest() || !canContinue()) throw new Error("Voice join cancelled because your channel or session changed.");

      room = new Room({
        disconnectOnPageLeave: true,
        reconnectPolicy: new DefaultReconnectPolicy([1000, 2000, 5000, 10000, 20000]),
      });
      this.room = room;
      this.channelId = channelId;
      this.voiceRoomId = voiceRoomId;
      this.cameraTrackSource = Track.Source.Camera;
      this.canPublishAudio = credentials.canPublishAudio;
      this.canPublishVideo = credentials.canPublishVideo;
      this.canPublishScreen = credentials.canPublishScreen;
      this.micMutedUntil = credentials.micMutedUntil || null;
      this.micMutedReason = credentials.micMutedReason || null;
      this.microphoneTrackSource = Track.Source.Microphone;
      this.screenShareTrackSource = Track.Source.ScreenShare;
      room.on(RoomEvent.ParticipantConnected, () => this.publishParticipants());
      room.on(RoomEvent.ParticipantDisconnected, () => this.publishParticipants());
      room.on(RoomEvent.ParticipantNameChanged, () => this.publishParticipants());
      room.on(RoomEvent.TrackMuted, () => {
        this.publishParticipants();
        this.callbacks.onVoiceStatusChanged();
      });
      room.on(RoomEvent.TrackUnmuted, () => {
        this.publishParticipants();
        this.callbacks.onVoiceStatusChanged();
      });
      room.on(RoomEvent.ActiveSpeakersChanged, () => this.publishParticipants());
      room.on(RoomEvent.ConnectionQualityChanged, () => this.publishParticipants());
      room.on(RoomEvent.LocalTrackPublished, () => {
        this.publishParticipants();
        this.callbacks.onVoiceStatusChanged();
      });
      room.on(RoomEvent.LocalTrackUnpublished, () => {
        this.publishParticipants();
        this.callbacks.onVoiceStatusChanged();
      });
      room.on(RoomEvent.ParticipantPermissionsChanged, (_previous, participant) => {
        if (participant.isLocal && Array.isArray(participant.permissions?.canPublishSources)) {
          const sources = participant.permissions.canPublishSources;
          this.canPublishAudio = sources.includes(Track.Source.Microphone);
          this.canPublishVideo = sources.includes(Track.Source.Camera);
          this.canPublishScreen = sources.includes(Track.Source.ScreenShare);
          if (!this.canPublishAudio && participant.isMicrophoneEnabled) {
            participant.setMicrophoneEnabled(false).catch((error) => {
              this.callbacks.onAudioWarning(`The microphone could not be stopped after a permission change: ${error.message}`);
            });
          }
          if (!this.canPublishVideo && participant.isCameraEnabled) {
            participant.setCameraEnabled(false).catch((error) => {
              this.callbacks.onAudioWarning(`The camera could not be stopped after a permission change: ${error.message}`);
            });
          }
          if (!this.canPublishScreen && participant.isScreenShareEnabled) {
            participant.setScreenShareEnabled(false).catch((error) => {
              this.callbacks.onAudioWarning(`Screen sharing could not be stopped after a permission change: ${error.message}`);
            });
          }
        }
        this.publishParticipants();
        this.callbacks.onVoiceStatusChanged();
      });
      room.on(RoomEvent.MediaDevicesChanged, () => {
        this.handleAudioDevicesChanged(room).catch((error) => {
          this.callbacks.onAudioWarning(`Could not refresh audio devices: ${error.message}`);
        });
      });
      room.on(RoomEvent.ActiveDeviceChanged, (kind, deviceId) => {
        const previousDeviceId = kind === "audioinput"
          ? this.microphoneDeviceId
          : kind === "audiooutput" ? this.speakerDeviceId : "default";
        if (kind === "audioinput") this.microphoneDeviceId = deviceId || "default";
        if (kind === "audiooutput") this.speakerDeviceId = deviceId || "default";
        this.callbacks.onAudioPreferencesChanged();
        this.refreshAudioDevices().then((devices) => {
          if (previousDeviceId === "default" || previousDeviceId === deviceId) return;
          const availableDevices = kind === "audioinput" ? devices.audioInputs : devices.audioOutputs;
          if (!availableDevices.some((device) => device.deviceId === previousDeviceId)) {
            const label = kind === "audioinput" ? "Microphone" : "Speaker";
            this.callbacks.onAudioWarning(`${label} disconnected. Switched to another available device.`);
          }
        }).catch((error) => {
          this.callbacks.onAudioWarning(`Could not refresh audio devices: ${error.message}`);
        });
      });
      room.on(RoomEvent.MediaDevicesError, (error) => {
        this.callbacks.onAudioWarning(this.formatMicrophoneError(error));
      });
      room.on(RoomEvent.LocalAudioSilenceDetected, () => {
        this.callbacks.onAudioWarning("No microphone audio is being detected. Check your selected input device.");
      });
      room.on(RoomEvent.TrackSubscribed, (track, _publication, participant) => {
        if (track.kind === "audio") {
          const audioElement = track.attach();
          audioElement.className = "voice-audio-track";
          audioElement.autoplay = true;
          audioElement.setAttribute("playsinline", "");
          audioElement.dataset.participantId = participant.identity;
          audioElement.muted = this.isDeafened;
          this.audioOutput.append(audioElement);
          audioElement.play().catch(() => this.callbacks.onPlaybackBlocked(true));
        }
        this.publishParticipants();
      });
      room.on(RoomEvent.TrackUnsubscribed, (track) => {
        track.detach().forEach((element) => element.remove());
        this.publishParticipants();
      });
      room.on(RoomEvent.AudioPlaybackStatusChanged, () => {
        this.callbacks.onPlaybackBlocked(!room.canPlaybackAudio);
      });
      room.on(RoomEvent.ConnectionStateChanged, (state) => {
        if (this.room !== room) return;
        if (state === "reconnecting" || state === "signalReconnecting") {
          this.callbacks.onState("reconnecting");
        }
        if (state === "connected" && this.isReady) {
          this.callbacks.onState("connected");
          this.callbacks.onVoiceStatusChanged();
        }
      });
      room.on(RoomEvent.SignalReconnecting, () => {
        if (this.room === room) this.callbacks.onState("reconnecting");
      });
      room.on(RoomEvent.Reconnecting, () => {
        if (this.room === room) this.callbacks.onState("reconnecting");
      });
      room.on(RoomEvent.Reconnected, () => {
        if (this.room !== room) return;
        this.callbacks.onState("connected");
        this.callbacks.onVoiceStatusChanged();
        this.publishParticipants();
      });
      room.on(RoomEvent.Disconnected, (reason) => this.handleUnexpectedDisconnect(room, reason));

      await room.connect(credentials.serverUrl, credentials.token);
      if (!isCurrentRequest() || !canContinue()) throw new Error("Voice join cancelled because your channel or session changed.");
      await room.localParticipant.setMicrophoneEnabled(false);
      this.isReady = true;
      this.scheduleTokenRefresh(room, channelId, voiceRoomId, generation, canContinue, credentials.token);
      await this.refreshAudioDevices().catch((error) => {
        this.callbacks.onAudioWarning(`Voice connected, but audio devices could not be listed: ${error.message}`);
      });
      if (this.speakerDeviceId !== "default" && this.supportsSpeakerSelection) {
        try {
          const switched = await room.switchActiveDevice("audiooutput", this.speakerDeviceId);
          if (!switched) throw new Error("The saved speaker is no longer available.");
        } catch (error) {
          this.speakerDeviceId = "default";
          this.callbacks.onAudioPreferencesChanged();
          this.callbacks.onAudioWarning(`Could not use the saved speaker. Using the system default. ${error.message}`);
        }
      } else if (this.speakerDeviceId !== "default") {
        this.speakerDeviceId = "default";
        this.callbacks.onAudioPreferencesChanged();
        this.callbacks.onAudioWarning("This browser cannot apply the saved speaker preference. Using the system default.");
      }
      this.callbacks.onPlaybackBlocked(!room.canPlaybackAudio);
      this.callbacks.onState("connected");
      this.publishParticipants();
      this.callbacks.onVoiceStatusChanged();
    } catch (error) {
      let failure = error;
      if (isCurrentRequest()) this.clearTokenRefresh();
      if (room && this.room === room) {
        this.room = null;
        this.channelId = null;
        this.voiceRoomId = null;
        try {
          await room.disconnect();
        } catch (cleanupError) {
          const cleanupMessage = cleanupError instanceof Error ? cleanupError.message : "unknown error";
          const errorMessage = error instanceof Error ? error.message : "Could not join the voice room.";
          failure = new Error(`${errorMessage} Voice cleanup also failed: ${cleanupMessage}`);
        } finally {
          room.removeAllListeners();
        }
      }
      if (isCurrentRequest()) {
        this.isReady = false;
        this.canPublishAudio = false;
        this.canPublishVideo = false;
        this.canPublishScreen = false;
        this.cameraTrackSource = null;
        this.microphoneTrackSource = null;
        this.screenShareTrackSource = null;
        this.micMutedUntil = null;
        this.micMutedReason = null;
        this.isDeafened = false;
        this.inputGainProcessor = null;
        this.clearAudio();
        this.clearVideo();
        this.callbacks.onParticipants([]);
        this.callbacks.onPlaybackBlocked(false);
        this.callbacks.onState("disconnected");
        this.callbacks.onAudioDevicesChanged([], [], this.supportsSpeakerSelection);
      }
      throw failure;
    } finally {
      if (isCurrentRequest()) this.isJoining = false;
    }
  }

  scheduleTokenRefresh(
    room,
    channelId,
    voiceRoomId,
    generation,
    canContinue,
    token,
    retryDelay = null,
  ) {
    if (this.tokenRefreshTimer !== null) window.clearTimeout(this.tokenRefreshTimer);
    const delay = retryDelay === null
      ? Math.max(1000, getVoiceTokenExpiry(token) - Date.now() - VOICE_TOKEN_REFRESH_MARGIN_MS)
      : retryDelay;
    this.tokenRefreshTimer = window.setTimeout(() => {
      this.tokenRefreshTimer = null;
      this.refreshVoiceToken(room, channelId, voiceRoomId, generation, canContinue).catch((error) => {
        const message = error instanceof Error ? error.message : "Unknown renewal failure.";
        this.callbacks.onTokenRenewalError(`Voice token renewal stopped unexpectedly: ${message}`);
      });
    }, delay);
  }

  refreshVoiceToken(room, channelId, voiceRoomId, generation, canContinue) {
    if (this.tokenRefreshPromise) return this.tokenRefreshPromise;
    if (!this.isCurrentVoiceSession(room, generation, canContinue)) return Promise.resolve();

    const controller = new AbortController();
    this.tokenRefreshController = controller;
    let refreshPromise;
    refreshPromise = (async () => {
      try {
        const credentials = await this.chatService.getVoiceToken(channelId, voiceRoomId, {
          renewal: true,
          signal: controller.signal,
        });
        if (!this.isCurrentVoiceSession(room, generation, canContinue)) return;

        getVoiceTokenExpiry(credentials.token);
        const refreshTokenHandler = room.engine?.client?.onTokenRefresh;
        if (typeof refreshTokenHandler !== "function") {
          throw new Error("The LiveKit client cannot update reconnect credentials without reconnecting.");
        }
        // LiveKit v2 uses this handler for server-issued refreshes without replacing the room.
        refreshTokenHandler(credentials.token);

        this.canPublishAudio = credentials.canPublishAudio;
        this.canPublishVideo = credentials.canPublishVideo;
        this.canPublishScreen = credentials.canPublishScreen;
        this.micMutedUntil = credentials.micMutedUntil || null;
        this.micMutedReason = credentials.micMutedReason || null;
        if (!this.canPublishAudio && room.localParticipant.isMicrophoneEnabled) {
          await room.localParticipant.setMicrophoneEnabled(false);
        }
        if (!this.canPublishVideo && room.localParticipant.isCameraEnabled) {
          await room.localParticipant.setCameraEnabled(false);
        }
        if (!this.canPublishScreen && room.localParticipant.isScreenShareEnabled) {
          await room.localParticipant.setScreenShareEnabled(false);
        }
        if (!this.isCurrentVoiceSession(room, generation, canContinue)) return;

        this.publishParticipants();
        this.tokenRefreshWarningShown = false;
        this.scheduleTokenRefresh(room, channelId, voiceRoomId, generation, canContinue, credentials.token);
      } catch (error) {
        if (!this.isCurrentVoiceSession(room, generation, canContinue)) return;
        const message = error instanceof Error ? error.message : "The voice service could not renew access.";
        if (error instanceof VoiceTokenError && [401, 403].includes(error.status)) {
          this.callbacks.onTokenRenewalError(`Voice access was denied during renewal: ${message}`);
          await this.leave();
          return;
        }
        if (!this.tokenRefreshWarningShown) {
          this.tokenRefreshWarningShown = true;
          this.callbacks.onTokenRenewalError(`Could not renew voice access; your current call will stay connected while we retry. ${message}`);
        }
        this.scheduleTokenRefresh(
          room,
          channelId,
          voiceRoomId,
          generation,
          canContinue,
          "",
          VOICE_TOKEN_RETRY_MS,
        );
      } finally {
        if (this.tokenRefreshController === controller) this.tokenRefreshController = null;
        if (this.tokenRefreshPromise === refreshPromise) this.tokenRefreshPromise = null;
      }
    })();
    this.tokenRefreshPromise = refreshPromise;
    return refreshPromise;
  }

  isCurrentVoiceSession(room, generation, canContinue) {
    return this.room === room
      && generation === this.generation
      && !this.isLeaving
      && canContinue();
  }

  clearTokenRefresh() {
    if (this.tokenRefreshTimer !== null) window.clearTimeout(this.tokenRefreshTimer);
    this.tokenRefreshTimer = null;
    this.tokenRefreshController?.abort();
    this.tokenRefreshController = null;
    this.tokenRefreshPromise = null;
    this.tokenRefreshWarningShown = false;
  }

  async setMicrophoneEnabled(enabled) {
    if (!this.room || !this.isReady) throw new Error("Join a voice room first.");
    if (enabled && this.isDeafened) throw new Error("Undeafen before turning on your microphone.");
    if (enabled && !this.canPublishAudio) {
      throw new Error(this.micMutedReason || "Your microphone is disabled by a moderator.");
    }
    const participant = this.room.localParticipant;
    const existingTrack = this.microphoneTrackSource
      ? participant.getTrackPublication(this.microphoneTrackSource)?.track
      : null;
    const audioOptions = {};
    if (enabled && this.microphoneDeviceId !== "default") {
      audioOptions.deviceId = this.microphoneDeviceId;
    }
    if (enabled && (!existingTrack || existingTrack.isStopped)) {
      this.inputGainProcessor = this.createMicrophoneGainProcessor();
      audioOptions.processor = this.inputGainProcessor;
    }
    try {
      await participant.setMicrophoneEnabled(enabled, enabled ? audioOptions : undefined);
    } catch (error) {
      if (audioOptions.processor) {
        try {
          await audioOptions.processor.destroy();
        } catch (cleanupError) {
          this.callbacks.onAudioWarning(`Microphone setup cleanup failed: ${cleanupError.message}`);
        }
      }
      const message = this.formatMicrophoneError(error);
      throw new Error(message);
    }
    this.publishParticipants();
    this.callbacks.onVoiceStatusChanged();
    if (enabled) {
      this.refreshAudioDevices().catch((error) => {
        this.callbacks.onAudioWarning(`The microphone is on, but device names could not be refreshed: ${error.message}`);
      });
    }
    return participant.isMicrophoneEnabled === true;
  }

  async setCameraEnabled(enabled) {
    if (!this.room || !this.isReady) throw new Error("Join a voice room first.");
    if (enabled && !this.canPublishVideo) {
      throw new Error("Your camera is disabled by a moderator.");
    }
    await this.room.localParticipant.setCameraEnabled(enabled);
    this.publishParticipants();
    this.callbacks.onVoiceStatusChanged();
    return this.isCameraEnabled;
  }

  async setScreenShareEnabled(enabled) {
    if (!this.room || !this.isReady) throw new Error("Join a voice room first.");
    if (enabled && !this.canPublishScreen) {
      throw new Error("Screen sharing is disabled for this room or your account.");
    }
    if (enabled && !this.supportsScreenSharing) {
      throw new Error("Screen sharing is not supported by this browser or page.");
    }
    await this.room.localParticipant.setScreenShareEnabled(enabled, {
      audio: false,
      contentHint: "detail",
    });
    this.publishParticipants();
    this.callbacks.onVoiceStatusChanged();
    return this.isScreenSharing;
  }

  async applyRoomMute(muted) {
    if (!this.room || !this.isReady) return;
    this.canPublishAudio = !muted && !this.micMutedUntil;
    this.micMutedReason = this.micMutedUntil
      ? this.micMutedReason
      : muted ? "A moderator muted you in this voice room." : null;
    if (muted && this.isMicrophoneEnabled) {
      await this.room.localParticipant.setMicrophoneEnabled(false);
    }
    this.publishParticipants();
  }

  async setDeafened(deafened) {
    if (!this.room || !this.isReady) throw new Error("Join a voice room first.");
    if (deafened && this.isMicrophoneEnabled) {
      await this.room.localParticipant.setMicrophoneEnabled(false);
    }
    this.isDeafened = deafened;
    this.audioOutput.querySelectorAll("audio").forEach((audio) => { audio.muted = deafened; });
    this.publishParticipants();
    this.callbacks.onVoiceStatusChanged();
    return this.isDeafened;
  }

  setAudioPreferences(preferences) {
    this.microphoneDeviceId = preferences.microphoneDeviceId || "default";
    this.speakerDeviceId = preferences.speakerDeviceId || "default";
    const inputGain = Number(preferences.inputGain);
    this.inputGain = Number.isFinite(inputGain) ? Math.max(0, Math.min(2, inputGain)) : 1;
    this.inputGainProcessor?.setGain(this.inputGain);
  }

  async setMicrophoneDevice(deviceId) {
    if (deviceId !== "default" && !this.audioDevices?.audioInputs?.some((device) => device.deviceId === deviceId)) {
      throw new Error("That microphone is no longer available. Refresh the device list and try again.");
    }
    if (this.room && this.isReady && this.isMicrophoneEnabled) {
      const switched = await this.room.switchActiveDevice("audioinput", deviceId, deviceId !== "default");
      if (!switched) throw new Error("The browser could not switch to that microphone.");
    }
    this.microphoneDeviceId = deviceId;
    this.callbacks.onAudioPreferencesChanged();
    await this.refreshAudioDevices();
  }

  async setSpeakerDevice(deviceId) {
    if (!this.supportsSpeakerSelection) {
      throw new Error("This browser does not support choosing a speaker output.");
    }
    if (deviceId !== "default" && !this.audioDevices?.audioOutputs?.some((device) => device.deviceId === deviceId)) {
      throw new Error("That speaker is no longer available. Refresh the device list and try again.");
    }
    if (this.room && this.isReady) {
      const switched = await this.room.switchActiveDevice("audiooutput", deviceId, deviceId !== "default");
      if (!switched) throw new Error("The browser could not switch to that speaker.");
    }
    this.speakerDeviceId = deviceId;
    this.callbacks.onAudioPreferencesChanged();
    await this.refreshAudioDevices();
  }

  setInputGain(percent) {
    this.inputGain = Math.max(0, Math.min(2, Number(percent) / 100));
    this.inputGainProcessor?.setGain(this.inputGain);
    this.callbacks.onAudioPreferencesChanged();
  }

  async refreshAudioDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) {
      this.audioDevices = { audioInputs: [], audioOutputs: [] };
      this.callbacks.onAudioDevicesChanged([], [], this.supportsSpeakerSelection);
      return this.audioDevices;
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    let inputNumber = 0;
    let outputNumber = 0;
    this.audioDevices = {
      audioInputs: devices.filter((device) => device.kind === "audioinput").map((device) => ({
        deviceId: device.deviceId,
        label: device.label || `Microphone ${++inputNumber}`,
      })),
      audioOutputs: devices.filter((device) => device.kind === "audiooutput").map((device) => ({
        deviceId: device.deviceId,
        label: device.label || `Speaker ${++outputNumber}`,
      })),
    };
    this.callbacks.onAudioDevicesChanged(
      this.audioDevices.audioInputs,
      this.audioDevices.audioOutputs,
      this.supportsSpeakerSelection,
    );
    return this.audioDevices;
  }

  async handleAudioDevicesChanged(room) {
    if (this.deviceChangePromise) return this.deviceChangePromise;
    let pending;
    pending = (async () => {
      const devices = await this.refreshAudioDevices();
      if (this.room !== room) return;
      const inputIds = new Set(devices.audioInputs.map((device) => device.deviceId));
      if (this.microphoneDeviceId !== "default" && !inputIds.has(this.microphoneDeviceId)) {
        this.microphoneDeviceId = "default";
        this.callbacks.onAudioPreferencesChanged();
        if (this.isMicrophoneEnabled) {
          const switched = await room.switchActiveDevice("audioinput", "default", false);
          if (!switched) await room.localParticipant.setMicrophoneEnabled(false);
        }
        this.callbacks.onAudioWarning("Your microphone disconnected. Switched to the system default; check your microphone before speaking.");
        this.callbacks.onVoiceStatusChanged();
      }
      const outputIds = new Set(devices.audioOutputs.map((device) => device.deviceId));
      if (this.speakerDeviceId !== "default" && !outputIds.has(this.speakerDeviceId)) {
        this.speakerDeviceId = "default";
        this.callbacks.onAudioPreferencesChanged();
        if (this.supportsSpeakerSelection) {
          const switched = await room.switchActiveDevice("audiooutput", "default", false);
          if (!switched) this.callbacks.onAudioWarning("Your selected speaker disconnected. Check the system audio output.");
        }
        this.callbacks.onAudioWarning("Your speaker disconnected. Using the system default output.");
      }
    })();
    this.deviceChangePromise = pending;
    try {
      await pending;
    } finally {
      if (this.deviceChangePromise === pending) this.deviceChangePromise = null;
    }
  }

  createMicrophoneGainProcessor() {
    const thisService = this;
    let processor;
    let source = null;
    let gainNode = null;
    let destination = null;
    let audioContext = null;
    const disconnect = () => {
      source?.disconnect();
      gainNode?.disconnect();
      destination?.stream.getTracks().forEach((track) => track.stop());
      source = null;
      gainNode = null;
      destination = null;
      audioContext = null;
      processor.processedTrack = undefined;
    };
    processor = {
      name: "jellyfish-input-gain",
      processedTrack: undefined,
      async init(options) {
        audioContext = options.audioContext;
        source = audioContext.createMediaStreamSource(new MediaStream([options.track]));
        gainNode = audioContext.createGain();
        gainNode.gain.value = thisService.inputGain;
        destination = audioContext.createMediaStreamDestination();
        source.connect(gainNode);
        gainNode.connect(destination);
        processor.processedTrack = destination.stream.getAudioTracks()[0];
      },
      async restart(options) {
        disconnect();
        await processor.init(options);
      },
      async destroy() {
        disconnect();
        if (thisService.inputGainProcessor === processor) thisService.inputGainProcessor = null;
      },
      setGain(value) {
        if (!gainNode || !audioContext) return;
        gainNode.gain.setTargetAtTime(value, audioContext.currentTime, 0.015);
      },
    };
    return processor;
  }

  formatMicrophoneError(error) {
    if (["NotAllowedError", "PermissionDeniedError", "SecurityError"].includes(error?.name)) {
      return "Microphone permission was denied. Allow microphone access in your browser's site settings, then try again.";
    }
    if (["NotFoundError", "DevicesNotFoundError"].includes(error?.name)) {
      return "No microphone was found. Connect a microphone or choose another input device.";
    }
    if (["NotReadableError", "TrackStartError"].includes(error?.name)) {
      return "The microphone is unavailable or being used by another application.";
    }
    return error instanceof Error ? error.message : "The microphone could not be started.";
  }

  async enableAudioPlayback() {
    if (!this.room) throw new Error("Join a voice room first.");
    await this.room.startAudio();
    this.callbacks.onPlaybackBlocked(false);
  }

  async leave() {
    if (this.leavePromise) return this.leavePromise;
    this.generation += 1;
    this.isJoining = false;
    this.isLeaving = true;
    this.clearTokenRefresh();
    const room = this.room;
    this.room = null;
    this.channelId = null;
    this.isReady = false;
    this.canPublishAudio = false;
    this.canPublishVideo = false;
    this.canPublishScreen = false;
    this.cameraTrackSource = null;
    this.microphoneTrackSource = null;
    this.screenShareTrackSource = null;
    this.micMutedUntil = null;
    this.micMutedReason = null;
    this.voiceRoomId = null;
    this.isDeafened = false;
    this.inputGainProcessor = null;
    this.leavePromise = (async () => {
      try {
        if (room) await room.disconnect();
      } finally {
        room?.removeAllListeners();
        this.clearAudio();
        this.clearVideo();
        this.callbacks.onParticipants([]);
        this.callbacks.onPlaybackBlocked(false);
        this.callbacks.onState("disconnected");
        this.callbacks.onVoiceStatusChanged();
        this.isLeaving = false;
        this.leavePromise = null;
      }
    })();
    return this.leavePromise;
  }

  publishParticipants() {
    if (!this.room) return this.callbacks.onParticipants([]);
    const local = this.room.localParticipant;
    const cameraTrackFor = (participant) => (
      this.cameraTrackSource
        ? participant.getTrackPublication(this.cameraTrackSource)?.track || null
        : null
    );
    const screenShareTrackFor = (participant) => (
      this.screenShareTrackSource
        ? participant.getTrackPublication(this.screenShareTrackSource)?.track || null
        : null
    );
    const participants = [{
      identity: local.identity,
      name: local.name || "You",
      isLocal: true,
      isSpeaking: local.isSpeaking,
      microphoneEnabled: local.isMicrophoneEnabled,
      connectionQuality: local.connectionQuality,
      cameraTrack: cameraTrackFor(local),
      screenShareTrack: screenShareTrackFor(local),
      isScreenSharing: local.isScreenShareEnabled,
    }];
    for (const participant of this.room.remoteParticipants.values()) {
      participants.push({
        identity: participant.identity,
        name: participant.name || "Member",
        isLocal: false,
        isSpeaking: participant.isSpeaking,
        microphoneEnabled: participant.isMicrophoneEnabled,
        connectionQuality: participant.connectionQuality,
        cameraTrack: cameraTrackFor(participant),
        screenShareTrack: screenShareTrackFor(participant),
        isScreenSharing: participant.isScreenShareEnabled,
      });
    }
    this.callbacks.onParticipants(participants);
  }

  handleUnexpectedDisconnect(room, reason) {
    if (this.room !== room) return;
    this.generation += 1;
    this.isJoining = false;
    this.clearTokenRefresh();
    this.room = null;
    this.channelId = null;
    this.isReady = false;
    this.canPublishAudio = false;
    this.canPublishVideo = false;
    this.canPublishScreen = false;
    this.cameraTrackSource = null;
    this.microphoneTrackSource = null;
    this.screenShareTrackSource = null;
    this.micMutedUntil = null;
    this.micMutedReason = null;
    this.voiceRoomId = null;
    this.isDeafened = false;
    this.inputGainProcessor = null;
    this.clearAudio();
    this.clearVideo();
    this.callbacks.onParticipants([]);
    this.callbacks.onPlaybackBlocked(false);
    this.callbacks.onState("disconnected");
    this.callbacks.onDisconnectNotice(reason);
    this.callbacks.onVoiceStatusChanged();
    room.removeAllListeners();
  }

  clearAudio() {
    this.audioOutput.replaceChildren();
  }

  attachVideo(track, isLocal) {
    const video = track.attach();
    video.className = "voice-video";
    video.autoplay = true;
    video.setAttribute("playsinline", "");
    video.muted = isLocal;
    this.videoAttachments.set(video, track);
    return video;
  }

  detachVideo(video) {
    const track = this.videoAttachments.get(video);
    if (!track) return;
    track.detach(video);
    this.videoAttachments.delete(video);
  }

  clearVideo() {
    for (const [video, track] of this.videoAttachments) {
      track.detach(video);
      video.remove();
    }
    this.videoAttachments.clear();
  }
}

class ChatApp {
  constructor(authService, chatService) {
    this.authService = authService;
    this.chatService = chatService;
    this.currentUserId = null;
    this.currentUserRole = "user";
    this.passwordSetupRequired = false;
    this.currentChannelId = null;
    this.activeView = "chat";
    this.voiceJoinRequestId = 0;
    this.voiceState = "disconnected";
    this.voicePlaybackBlocked = false;
    this.currentVoiceRoomId = "general";
    this.voiceRooms = [];
    this.voiceRoomEditingId = null;
    this.isCreatingVoiceRoom = false;
    this.voiceRoomsRequestId = 0;
    this.voiceAudioPreferences = {
      microphoneDeviceId: "default",
      speakerDeviceId: "default",
      inputGain: 1,
    };
    this.voiceMutedUserIds = new Set();
    this.voiceParticipantCards = new Map();
    this.voiceVideoTiles = new Map();
    this.messageLoadId = 0;
    this.oldestLoadedMessageAt = null;
    this.loadingOlderMessages = false;
    this.hasOlderMessages = true;
    this.authMode = "login";
    this.messageIds = new Set();
    this.profiles = [];
    this.channels = [];
    this.auditLogs = [];
    this.auditFilter = "all";
    this.auditSearchTerm = "";
    this.auditOnlyMine = false;
    this.auditPage = 1;
    this.auditReturnView = "admin";
    this.currentAvatarPath = null;
    this.channelLogoPreviewUrl = null;
    this.profileReturnFocus = null;
    this.socialState = { friendIds: new Set(), blockedIds: new Set() };
    this.currentThreadMessage = null;
    this.currentConversationId = null;
    this.currentConversationOtherUserId = null;
    this.selectedAttachment = null;
    this.selectedDirectAttachment = null;
    this.activityStatus = "online";
    this.lastActivityAt = Date.now();
    this.notificationIds = new Set();
    this.elements = {
      overlay: document.querySelector("#auth-overlay"),
      passwordSetupOverlay: document.querySelector("#password-setup-overlay"),
      passwordSetupForm: document.querySelector("#password-setup-form"),
      passwordSetupPassword: document.querySelector("#password-setup-password"),
      passwordSetupConfirm: document.querySelector("#password-setup-confirm"),
      passwordSetupFeedback: document.querySelector("#password-setup-feedback"),
      passwordSetupSubmit: document.querySelector("#password-setup-submit"),
      authForm: document.querySelector("#auth-form"),
      nameField: document.querySelector("#name-field"),
      nameInput: document.querySelector("#name-input"),
      emailInput: document.querySelector("#email-input"),
      passwordInput: document.querySelector("#password-input"),
      authFeedback: document.querySelector("#auth-feedback"),
      authSubmit: document.querySelector("#auth-submit"),
      loginTab: document.querySelector("#login-tab"),
      registerTab: document.querySelector("#register-tab"),
      authTitle: document.querySelector("#auth-title"),
      authDescription: document.querySelector(".auth-description"),
      signOut: document.querySelector("#sign-out-button"),
      changePasswordButton: document.querySelector("#change-password-button"),
      passwordChangeOverlay: document.querySelector("#password-change-overlay"),
      passwordChangeForm: document.querySelector("#password-change-form"),
      passwordChangePassword: document.querySelector("#password-change-password"),
      passwordChangeConfirm: document.querySelector("#password-change-confirm"),
      passwordChangeFeedback: document.querySelector("#password-change-feedback"),
      passwordChangeSubmit: document.querySelector("#password-change-submit"),
      sidebarName: document.querySelector("#sidebar-name"),
      sidebarAvatar: document.querySelector("#sidebar-avatar"),
      connectionState: document.querySelector("#connection-state"),
      currentRoleSummary: document.querySelector("#current-role-summary"),
      navItems: document.querySelectorAll(".nav-item[data-view-target]"),
      views: document.querySelectorAll(".workspace-view"),
      auditToggle: document.querySelector('[data-view-target="audit"]'),
      auditView: document.querySelector("#audit-view"),
      closeAuditButton: document.querySelector("#close-audit-button"),
      voiceAudioOutput: document.querySelector("#voice-audio-output"),
      voiceChannelName: document.querySelector("#voice-channel-name"),
      voiceRoomName: document.querySelector("#voice-room-name"),
      voiceRoomDescription: document.querySelector("#voice-room-description"),
      voiceRoomSelect: document.querySelector("#voice-room-select"),
      voiceCapacity: document.querySelector("#voice-capacity"),
      voiceParticipantCount: document.querySelector("#voice-participant-count"),
      voiceStatus: document.querySelector("#voice-status"),
      voiceParticipants: document.querySelector("#voice-participants"),
      voiceVideoGrid: document.querySelector("#voice-video-grid"),
      voiceHint: document.querySelector("#voice-hint"),
      voiceMicrophoneSelect: document.querySelector("#voice-microphone-select"),
      voiceSpeakerSelect: document.querySelector("#voice-speaker-select"),
      voiceInputVolume: document.querySelector("#voice-input-volume"),
      voiceInputVolumeValue: document.querySelector("#voice-input-volume-value"),
      voiceDeviceHint: document.querySelector("#voice-device-hint"),
      voiceJoinButton: document.querySelector("#voice-join-button"),
      voiceMuteButton: document.querySelector("#voice-mute-button"),
      voiceCameraButton: document.querySelector("#voice-camera-button"),
      voiceScreenShareButton: document.querySelector("#voice-screen-share-button"),
      voiceDeafenButton: document.querySelector("#voice-deafen-button"),
      voiceLeaveButton: document.querySelector("#voice-leave-button"),
      voiceEnableAudio: document.querySelector("#voice-enable-audio"),
      voiceRoomManagement: document.querySelector("#voice-room-management"),
      voiceRoomCreate: document.querySelector("#voice-room-create"),
      voiceRoomForm: document.querySelector("#voice-room-form"),
      voiceRoomEditName: document.querySelector("#voice-room-edit-name"),
      voiceRoomEditDescription: document.querySelector("#voice-room-edit-description"),
      voiceRoomVisibility: document.querySelector("#voice-room-visibility"),
      voiceRoomLimit: document.querySelector("#voice-room-limit"),
      voiceRoomAllowMic: document.querySelector("#voice-room-allow-mic"),
      voiceRoomAllowCamera: document.querySelector("#voice-room-allow-camera"),
      voiceRoomAllowScreen: document.querySelector("#voice-room-allow-screen"),
      voiceRoomMembers: document.querySelector("#voice-room-members"),
      voiceRoomLocked: document.querySelector("#voice-room-locked"),
      voiceRoomSave: document.querySelector("#voice-room-save"),
      voiceRoomDelete: document.querySelector("#voice-room-delete"),
      voiceRoomManageStatus: document.querySelector("#voice-room-manage-status"),
      messageForm: document.querySelector("#message-form"),
      messageInput: document.querySelector("#message-input"),
      sendButton: document.querySelector(".send-button"),
      composerHint: document.querySelector("#composer-hint"),
      messages: document.querySelector("#messages"),
      pinnedMessages: document.querySelector("#pinned-messages"),
      messageAttachmentInput: document.querySelector("#message-attachment-input"),
      messageAttachmentButton: document.querySelector("#message-attachment-button"),
      attachmentSelection: document.querySelector("#attachment-selection"),
      attachmentSelectionName: document.querySelector("#attachment-selection-name"),
      clearAttachmentButton: document.querySelector("#clear-attachment-button"),
      channelSelect: document.querySelector("#channel-select"),
      channelDescription: document.querySelector("#channel-description"),
      channelAvatarFallback: document.querySelector("#channel-avatar-fallback"),
      channelAvatarImage: document.querySelector("#channel-avatar-image"),
      channelMemberCount: document.querySelector("#channel-member-count"),
      channelSearchButton: document.querySelector("#channel-search-button"),
      channelNotificationsButton: document.querySelector("#channel-notifications-button"),
      channelSearchOverlay: document.querySelector("#channel-search-overlay"),
      channelSearchTitle: document.querySelector("#channel-search-title"),
      channelSearchClose: document.querySelector("#channel-search-close"),
      channelSearchForm: document.querySelector("#channel-search-form"),
      channelSearchInput: document.querySelector("#channel-search-input"),
      channelSearchResults: document.querySelector("#channel-search-results"),
      memberProfileOverlay: document.querySelector("#member-profile-overlay"),
      memberProfileClose: document.querySelector("#member-profile-close"),
      memberProfileAvatar: document.querySelector("#member-profile-avatar"),
      memberProfileName: document.querySelector("#member-profile-name"),
      memberProfileStatus: document.querySelector("#member-profile-status"),
      memberProfileRole: document.querySelector("#member-profile-role"),
      memberProfileBio: document.querySelector("#member-profile-bio"),
      memberProfileJoined: document.querySelector("#member-profile-joined"),
      memberProfilePermissions: document.querySelector("#member-profile-permissions"),
      memberProfileMessage: document.querySelector("#member-profile-message"),
      membersList: document.querySelector("#members-list"),
      memberCount: document.querySelector("#member-count"),
      profileForm: document.querySelector("#profile-form"),
      profileUsername: document.querySelector("#profile-username"),
      profileBio: document.querySelector("#profile-bio"),
      profileStatus: document.querySelector("#profile-status"),
      profileAvatarInput: document.querySelector("#profile-avatar-input"),
      directMessageTarget: document.querySelector("#direct-message-target"),
      startDirectMessage: document.querySelector("#start-direct-message"),
      conversationList: document.querySelector("#conversation-list"),
      directMessageTitle: document.querySelector("#direct-message-title"),
      directMessageSubtitle: document.querySelector("#direct-message-subtitle"),
      directMessages: document.querySelector("#direct-messages"),
      directMessageForm: document.querySelector("#direct-message-form"),
      directMessageInput: document.querySelector("#direct-message-input"),
      directSendButton: document.querySelector("#direct-message-form .send-button"),
      directAttachmentInput: document.querySelector("#direct-attachment-input"),
      directAttachmentButton: document.querySelector("#direct-attachment-button"),
      directAttachmentSelection: document.querySelector("#direct-attachment-selection"),
      directAttachmentSelectionName: document.querySelector("#direct-attachment-selection-name"),
      clearDirectAttachment: document.querySelector("#clear-direct-attachment"),
      notificationCount: document.querySelector("#notification-count"),
      notificationList: document.querySelector("#notification-list"),
      notificationPermissionBanner: document.querySelector("#notification-permission-banner"),
      enableBrowserNotifications: document.querySelector("#enable-browser-notifications"),
      dismissNotificationPermission: document.querySelector("#dismiss-notification-permission"),
      notificationPreferenceStatus: document.querySelector("#notification-preference-status"),
      notificationPreferenceButton: document.querySelector("#notification-preference-button"),
      markNotificationsRead: document.querySelector("#mark-notifications-read"),
      threadOverlay: document.querySelector("#thread-overlay"),
      threadTitle: document.querySelector("#thread-title"),
      threadParentPreview: document.querySelector("#thread-parent-preview"),
      threadMessages: document.querySelector("#thread-messages"),
      threadForm: document.querySelector("#thread-form"),
      threadInput: document.querySelector("#thread-input"),
      typingIndicator: document.querySelector("#typing-indicator"),
      accountNotice: document.querySelector("#account-notice"),
      composerNotice: document.querySelector("#composer-notice"),
      adminTools: document.querySelectorAll(".admin-only"),
      moderationTarget: document.querySelector("#moderation-target"),
      moderationReason: document.querySelector("#moderation-reason"),
      muteDuration: document.querySelector("#mute-duration"),
      roleTarget: document.querySelector("#role-target"),
      roleSelect: document.querySelector("#role-select"),
      adminChannelRenameForm: document.querySelector("#admin-channel-rename-form"),
      adminChannelRenameTarget: document.querySelector("#admin-channel-rename-target"),
      adminChannelRenameName: document.querySelector("#admin-channel-rename-name"),
      createChannelForm: document.querySelector("#create-channel-form"),
      newChannelName: document.querySelector("#new-channel-name"),
      newChannelDescription: document.querySelector("#new-channel-description"),
      editChannelForm: document.querySelector("#edit-channel-form"),
      editChannelTarget: document.querySelector("#edit-channel-target"),
      editChannelName: document.querySelector("#edit-channel-name"),
      editChannelDescription: document.querySelector("#edit-channel-description"),
      editChannelLogo: document.querySelector("#edit-channel-logo"),
      editChannelLogoPreview: document.querySelector("#edit-channel-logo-preview"),
      editChannelLogoPlaceholder: document.querySelector("#edit-channel-logo-placeholder"),
      removeChannelLogo: document.querySelector("#remove-channel-logo"),
      removeChannelLogoRow: document.querySelector("#remove-channel-logo-row"),
      deleteChannelButton: document.querySelector("#delete-channel-button"),
      createUserForm: document.querySelector("#create-user-form"),
      newUserName: document.querySelector("#new-user-name"),
      newUserEmail: document.querySelector("#new-user-email"),
      createdUserCredentials: document.querySelector("#created-user-credentials"),
      backlogMessages: document.querySelector("#backlog-messages"),
      backlogBans: document.querySelector("#backlog-bans"),
      auditFilters: document.querySelector("#audit-filters"),
      auditSearch: document.querySelector("#audit-search"),
      auditMineOnly: document.querySelector("#audit-mine-only"),
      auditRows: document.querySelector("#audit-rows"),
      auditEmpty: document.querySelector("#audit-empty"),
      auditSummary: document.querySelector("#audit-summary"),
      auditPageLabel: document.querySelector("#audit-page-label"),
      auditPrevious: document.querySelector("#audit-previous"),
      auditNext: document.querySelector("#audit-next"),
      toast: document.querySelector("#toast"),
    };
    this.voiceService = new VoiceService(chatService, this.elements.voiceAudioOutput, {
      onState: (state) => this.updateVoiceControls(state),
      onParticipants: (participants) => {
        this.renderVoiceParticipants(participants);
        this.renderVoiceVideoTiles(participants);
      },
      onVoiceStatusChanged: () => this.updateVoiceControls(this.voiceState),
      onAudioDevicesChanged: (inputs, outputs, speakerSupported) => {
        this.renderVoiceAudioDevices(inputs, outputs, speakerSupported);
      },
      onAudioPreferencesChanged: () => this.saveVoiceAudioPreferences(),
      onAudioWarning: (message) => this.showToast(message, true),
      onDisconnectNotice: (reason) => this.showVoiceDisconnectNotice(reason),
      onPlaybackBlocked: (blocked) => {
        this.voicePlaybackBlocked = blocked;
        this.elements.voiceEnableAudio.hidden = !blocked || this.voiceState !== "connected";
      },
      onTokenRenewalError: (message) => this.showToast(message, true),
    });
  }

  async start() {
    this.bindEvents();
    this.authService.onAuthStateChange((session) => {
      window.setTimeout(() => this.handleSession(session).catch((error) => this.showToast(error.message, true)), 0);
    });

    try {
      const session = await this.authService.getSession();
      await this.handleSession(session);
    } catch (error) {
      this.showAuthError(`Could not connect to Supabase: ${error.message}`);
    }
  }

  bindEvents() {
    document.querySelectorAll(".password-visibility-toggle").forEach((button) => {
      const input = document.getElementById(button.dataset.passwordTarget);
      if (!(input instanceof HTMLInputElement)) {
        throw new Error("A password visibility control is missing its password field.");
      }
      const passwordLabel = input.labels?.[0]?.textContent.trim().toLowerCase() || "password";
      const updateVisibility = (isVisible) => {
        input.type = isVisible ? "text" : "password";
        const action = isVisible ? "Hide" : "Show";
        button.setAttribute("aria-pressed", String(isVisible));
        button.setAttribute("aria-label", `${action} ${passwordLabel}`);
        button.title = `${action} ${passwordLabel}`;
      };
      button.addEventListener("click", () => updateVisibility(input.type === "password"));
      input.form?.addEventListener("reset", () => updateVisibility(false));
    });
    this.elements.navItems.forEach((item) => {
      item.addEventListener("click", () => {
        if (item.dataset.viewTarget === "audit") {
          if (window.innerWidth > 640) {
            this.toggleAuditDropdown();
          } else {
            if (this.activeView === "audit") {
              this.showView(this.auditReturnView);
              return;
            }
            this.auditReturnView = this.activeView;
            this.showView("audit");
          }
          return;
        }
        this.closeAuditDropdown();
        this.showView(item.dataset.viewTarget);
      });
    });
    this.elements.voiceJoinButton.addEventListener("click", () => this.joinVoiceRoom());
    this.elements.voiceRoomSelect.addEventListener("change", () => this.changeVoiceRoom());
    this.elements.voiceParticipants.addEventListener("click", (event) => this.handleVoiceParticipantAction(event));
    this.elements.voiceMuteButton.addEventListener("click", () => this.toggleVoiceMicrophone());
    this.elements.voiceCameraButton.addEventListener("click", () => this.toggleVoiceCamera());
    this.elements.voiceScreenShareButton.addEventListener("click", () => this.toggleVoiceScreenShare());
    this.elements.voiceDeafenButton.addEventListener("click", () => this.toggleVoiceDeafened());
    this.elements.voiceLeaveButton.addEventListener("click", () => this.leaveVoiceRoom());
    this.elements.voiceEnableAudio.addEventListener("click", () => this.enableVoiceAudio());
    this.elements.voiceMicrophoneSelect.addEventListener("change", () => this.changeVoiceMicrophone());
    this.elements.voiceSpeakerSelect.addEventListener("change", () => this.changeVoiceSpeaker());
    this.elements.voiceInputVolume.addEventListener("input", () => {
      const volume = Number(this.elements.voiceInputVolume.value);
      this.voiceService.setInputGain(volume);
      this.elements.voiceInputVolumeValue.value = `${volume}%`;
      this.elements.voiceInputVolumeValue.textContent = `${volume}%`;
    });
    this.elements.voiceRoomCreate.addEventListener("click", () => this.startCreatingVoiceRoom());
    this.elements.voiceRoomForm.addEventListener("submit", (event) => this.saveVoiceRoom(event));
    this.elements.voiceRoomDelete.addEventListener("click", () => this.deleteVoiceRoom());
    this.elements.voiceRoomVisibility.addEventListener("change", () => this.updateVoiceRoomMemberAccess());
    this.elements.loginTab.addEventListener("click", () => this.setAuthMode("login"));
    this.elements.registerTab.addEventListener("click", () => this.setAuthMode("register"));
    this.elements.authForm.addEventListener("submit", (event) => this.handleAuthSubmit(event));
    this.elements.passwordSetupForm.addEventListener("submit", (event) => this.handlePasswordSetup(event));
    this.elements.changePasswordButton.addEventListener("click", () => this.openPasswordChange());
    this.elements.passwordChangeForm.addEventListener("submit", (event) => this.handlePasswordChange(event));
    document.querySelector("#password-change-cancel").addEventListener("click", () => {
      this.elements.passwordChangeOverlay.hidden = true;
      this.elements.passwordChangeForm.reset();
      this.elements.passwordChangeFeedback.textContent = "";
    });
    document.querySelector("#password-setup-sign-out").addEventListener("click", () => this.handleSignOut());
    this.elements.signOut.addEventListener("click", () => this.handleSignOut());
    this.elements.messageForm.addEventListener("submit", (event) => this.handleMessageSubmit(event));
    this.elements.messageAttachmentButton.addEventListener("click", () => this.elements.messageAttachmentInput.click());
    this.elements.messageAttachmentInput.addEventListener("change", () => this.selectAttachment("channel"));
    this.elements.clearAttachmentButton.addEventListener("click", () => this.clearSelectedAttachment("channel"));
    this.elements.membersList.addEventListener("click", (event) => this.handleMemberAction(event));
    this.elements.conversationList.addEventListener("click", (event) => this.handleConversationAction(event));
    this.elements.pinnedMessages.addEventListener("click", (event) => this.handlePinnedMessageAction(event));
    this.elements.notificationList.addEventListener("click", (event) => this.handleNotificationAction(event));
    this.elements.profileForm.addEventListener("submit", (event) => this.handleProfileUpdate(event));
    this.elements.profileAvatarInput.addEventListener("change", () => {
      const file = this.elements.profileAvatarInput.files[0];
      if (file) this.showToast(`Selected avatar: ${file.name}`);
    });
    this.elements.startDirectMessage.addEventListener("click", () => this.startDirectMessage());
    this.elements.directMessageForm.addEventListener("submit", (event) => this.handleDirectMessageSubmit(event));
    this.elements.directAttachmentButton.addEventListener("click", () => this.elements.directAttachmentInput.click());
    this.elements.directAttachmentInput.addEventListener("change", () => this.selectAttachment("direct"));
    this.elements.clearDirectAttachment.addEventListener("click", () => this.clearSelectedAttachment("direct"));
    this.elements.markNotificationsRead.addEventListener("click", () => this.markAllNotificationsRead());
    this.elements.enableBrowserNotifications.addEventListener("click", () => {
      this.enableBrowserNotifications().catch((error) => this.showToast(error.message, true));
    });
    this.elements.dismissNotificationPermission.addEventListener("click", () => this.dismissNotificationPermission());
    this.elements.notificationPreferenceButton.addEventListener("click", () => {
      this.toggleBrowserNotificationPreference().catch((error) => this.showToast(error.message, true));
    });
    this.updateNotificationPermissionBanner();
    this.elements.threadForm.addEventListener("submit", (event) => this.handleThreadSubmit(event));
    document.querySelector("#thread-close").addEventListener("click", () => {
      this.elements.threadOverlay.hidden = true;
      this.elements.threadForm.reset();
    });
    this.elements.directMessageInput.addEventListener("input", () => {
      this.elements.directSendButton.disabled = !this.currentConversationId
        || (!this.elements.directMessageInput.value.trim() && !this.selectedDirectAttachment);
    });
    for (const eventName of ["pointerdown", "keydown", "input", "focusin"]) {
      document.addEventListener(eventName, () => this.recordActivity(), { passive: true });
    }
    this.elements.roleTarget.addEventListener("change", () => {
      const profile = this.profiles.find((entry) => entry.user_id === this.elements.roleTarget.value);
      if (profile) this.elements.roleSelect.value = profile.role;
    });
    this.elements.channelSelect.addEventListener("change", () => {
      const url = new URL(window.location.href);
      url.searchParams.set("channel", this.elements.channelSelect.value);
      url.hash = "";
      window.history.replaceState(window.history.state, "", url);
      this.chatService.setTyping(false).catch((error) => this.showToast(error.message, true));
      this.setCurrentChannel(this.elements.channelSelect.value);
      this.updateTypingIndicator([]);
      this.loadMessages();
    });
    this.elements.channelSearchButton.addEventListener("click", () => this.openChannelSearch());
    this.elements.channelNotificationsButton.addEventListener("click", () => this.toggleChannelNotifications());
    this.elements.channelSearchClose.addEventListener("click", () => this.closeChannelSearch());
    this.elements.channelSearchOverlay.addEventListener("click", (event) => {
      if (event.target === this.elements.channelSearchOverlay) this.closeChannelSearch();
    });
    this.elements.channelSearchForm.addEventListener("submit", (event) => this.handleChannelSearch(event));
    this.elements.channelSearchResults.addEventListener("click", (event) => this.handleChannelSearchResult(event));
    this.elements.memberProfileClose.addEventListener("click", () => this.closeMemberProfile());
    this.elements.memberProfileOverlay.addEventListener("click", (event) => {
      if (event.target === this.elements.memberProfileOverlay) this.closeMemberProfile();
    });
    this.elements.memberProfileMessage.addEventListener("click", () => this.messageFromMemberProfile());
    this.elements.sidebarAvatar.addEventListener("click", () => {
      if (this.currentUserId) this.openMemberProfile(this.currentUserId, this.elements.sidebarAvatar);
    });
    this.elements.sidebarName.addEventListener("click", () => {
      if (this.currentUserId) this.openMemberProfile(this.currentUserId, this.elements.sidebarName);
    });
    for (const container of [this.elements.messages, this.elements.directMessages, this.elements.threadMessages]) {
      container.addEventListener("click", (event) => this.handleProfileTrigger(event));
    }
    this.elements.messages.addEventListener("scroll", () => {
      if (this.elements.messages.scrollTop < 40) this.loadOlderMessages();
    }, { passive: true });
    document.querySelector("#mute-button").addEventListener("click", () => this.handleModeration("mute"));
    document.querySelector("#unmute-button").addEventListener("click", () => this.handleModeration("unmute"));
    document.querySelector("#ban-button").addEventListener("click", () => this.handleModeration("ban"));
    document.querySelector("#unban-button").addEventListener("click", () => this.handleModeration("unban"));
    document.querySelector("#assign-role-button").addEventListener("click", () => this.handleRoleAssignment());
    document.querySelector("#load-backlog-button").addEventListener("click", () => this.loadStaffBacklog());
    document.querySelector("#refresh-audit-button").addEventListener("click", () => this.loadStaffBacklog());
    this.elements.closeAuditButton.addEventListener("click", () => {
      if (this.elements.auditView.classList.contains("is-dropdown")) {
        this.closeAuditDropdown(true);
      } else {
        this.showView(this.auditReturnView);
      }
    });
    document.addEventListener("pointerdown", (event) => {
      if (!this.elements.auditView.classList.contains("is-dropdown")) return;
      if (
        event.target instanceof Node
        && (this.elements.auditView.contains(event.target) || this.elements.auditToggle.contains(event.target))
      ) return;
      this.closeAuditDropdown();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        this.closeAuditDropdown(true);
        this.closeChannelSearch();
        this.closeMemberProfile();
      }
    });
    window.addEventListener("resize", () => {
      if (window.innerWidth <= 640) this.closeAuditDropdown();
      else if (this.activeView === "audit") {
        this.showView(this.auditReturnView);
        this.toggleAuditDropdown(false);
      }
    });
    this.elements.auditFilters.addEventListener("click", (event) => {
      if (!(event.target instanceof Element)) return;
      const button = event.target.closest("button[data-audit-filter]");
      const filter = button?.dataset.auditFilter;
      if (!filter || !["all", "access", "voice", "workspace"].includes(filter)) return;
      this.auditFilter = filter;
      this.auditPage = 1;
      this.renderAuditLogs();
    });
    this.elements.auditSearch.addEventListener("input", () => {
      this.auditSearchTerm = this.elements.auditSearch.value.trim().toLowerCase();
      this.auditPage = 1;
      this.renderAuditLogs();
    });
    this.elements.auditMineOnly.addEventListener("change", () => {
      this.auditOnlyMine = this.elements.auditMineOnly.checked;
      this.auditPage = 1;
      this.renderAuditLogs();
    });
    this.elements.auditPrevious.addEventListener("click", () => {
      this.auditPage -= 1;
      this.renderAuditLogs();
    });
    this.elements.auditNext.addEventListener("click", () => {
      this.auditPage += 1;
      this.renderAuditLogs();
    });
    this.elements.createChannelForm.addEventListener("submit", (event) => this.handleCreateChannel(event));
    this.elements.adminChannelRenameForm.addEventListener("submit", (event) => this.handleAdminChannelRename(event));
    this.elements.adminChannelRenameTarget.addEventListener("change", () => this.populateAdminChannelRenameForm());
    this.elements.editChannelForm.addEventListener("submit", (event) => this.handleChannelEdit(event));
    this.elements.editChannelTarget.addEventListener("change", () => this.populateChannelEditForm());
    this.elements.editChannelLogo.addEventListener("change", () => this.handleChannelLogoChange());
    this.elements.removeChannelLogo.addEventListener("change", () => {
      if (this.elements.editChannelLogo.files?.length) this.elements.removeChannelLogo.checked = false;
      this.updateChannelLogoPreview();
    });
    this.elements.deleteChannelButton.addEventListener("click", () => this.handleChannelDelete());
    this.elements.createUserForm.addEventListener("submit", (event) => this.handleCreateUser(event));
    this.elements.messageInput.addEventListener("input", () => {
      this.elements.messageInput.style.height = "auto";
      this.elements.messageInput.style.height = `${Math.min(this.elements.messageInput.scrollHeight, 120)}px`;
      this.elements.sendButton.disabled = this.elements.messageInput.disabled
        || (!this.elements.messageInput.value.trim() && !this.selectedAttachment);
      this.chatService.setTyping(true).catch((error) => this.showToast(error.message, true));
      window.clearTimeout(this.typingTimeout);
      this.typingTimeout = window.setTimeout(() => {
        this.chatService.setTyping(false).catch((error) => this.showToast(error.message, true));
      }, 1400);
    });
    this.elements.messageInput.addEventListener("blur", () => {
      window.clearTimeout(this.typingTimeout);
      this.chatService.setTyping(false).catch((error) => this.showToast(error.message, true));
    });
    this.elements.messageInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        this.elements.messageForm.requestSubmit();
      }
    });
  }

  async handleSession(session) {
    if (!session) {
      this.voiceJoinRequestId += 1;
      try {
        await this.leaveVoiceRoom();
      } catch (error) {
        this.showToast(`Could not disconnect from voice: ${error.message}`, true);
      }
      this.currentUserId = null;
      this.currentUserRole = "user";
      this.passwordSetupRequired = false;
      window.clearTimeout(this.muteTimeout);
      this.messageLoadId += 1;
      this.profiles = [];
      this.elements.overlay.hidden = false;
      this.elements.passwordSetupOverlay.hidden = true;
      this.elements.passwordChangeOverlay.hidden = true;
      this.elements.changePasswordButton.hidden = true;
      this.elements.messageInput.disabled = true;
      this.elements.sendButton.disabled = true;
      this.elements.messageAttachmentButton.disabled = true;
      this.elements.directMessageInput.disabled = true;
      this.elements.directSendButton.disabled = true;
      this.elements.directAttachmentButton.disabled = true;
      window.clearInterval(this.activityTimer);
      this.currentAvatarPath = null;
      this.socialState = { friendIds: new Set(), blockedIds: new Set() };
      this.currentConversationId = null;
      this.currentConversationOtherUserId = null;
      this.currentThreadMessage = null;
      this.activityStatus = "online";
      this.clearSelectedAttachment("channel");
      this.clearSelectedAttachment("direct");
      this.elements.messageInput.value = "";
      this.elements.directMessageInput.value = "";
      this.elements.directMessageTitle.textContent = "Choose a conversation";
      this.elements.directMessageSubtitle.textContent = "Direct messages are private to their participants.";
      this.elements.directMessages.replaceChildren();
      this.elements.conversationList.replaceChildren();
      this.elements.pinnedMessages.replaceChildren();
      this.elements.pinnedMessages.hidden = true;
      this.elements.threadOverlay.hidden = true;
      this.notificationIds.clear();
      this.renderNotifications([]);
      this.elements.channelSelect.disabled = false;
      this.elements.signOut.hidden = true;
      this.elements.changePasswordButton.hidden = true;
      this.elements.passwordChangeOverlay.hidden = true;
      this.elements.sidebarName.textContent = "Guest";
      this.elements.sidebarAvatar.textContent = "?";
      this.elements.connectionState.textContent = "Not signed in";
      this.elements.currentRoleSummary.textContent = "Guest";
      this.elements.composerHint.textContent = "Sign in to join the conversation";
      this.elements.accountNotice.hidden = true;
      this.elements.composerNotice.hidden = true;
      this.updateStaffControls();
      this.showView("chat");
      this.renderMembers([], new Set());
      this.updateTypingIndicator([]);
      this.clearMessages();
      await this.chatService.unsubscribe();
      return;
    }

    const isSameUser = session.user.id === this.currentUserId;
    const mustChangePassword = session.user.app_metadata?.must_change_password === true;
    if (isSameUser && this.passwordSetupRequired === mustChangePassword) return;
    if (!isSameUser && (this.voiceService.isInRoom || this.voiceService.isJoining)) {
      this.voiceJoinRequestId += 1;
      try {
        await this.leaveVoiceRoom();
      } catch (error) {
        this.showToast(`Could not disconnect from voice: ${error.message}`, true);
      }
    }
    if (!isSameUser && this.currentUserId) {
      this.currentConversationId = null;
      this.currentConversationOtherUserId = null;
      this.currentThreadMessage = null;
      this.socialState = { friendIds: new Set(), blockedIds: new Set() };
      this.activityStatus = "online";
      this.lastActivityAt = Date.now();
      this.notificationIds.clear();
      this.clearSelectedAttachment("channel");
      this.clearSelectedAttachment("direct");
      this.elements.messageInput.value = "";
      this.elements.directMessageInput.value = "";
      this.elements.directMessages.replaceChildren();
      this.elements.conversationList.replaceChildren();
      this.elements.pinnedMessages.replaceChildren();
      this.elements.pinnedMessages.hidden = true;
      this.elements.threadOverlay.hidden = true;
    }
    this.currentUserId = session.user.id;
    if (mustChangePassword) this.passwordSetupRequired = true;
    const username = session.user.user_metadata?.username || session.user.email?.split("@")[0] || "Friend";
    this.elements.overlay.hidden = true;
    this.elements.messageInput.disabled = false;
    this.elements.sendButton.disabled = !this.elements.messageInput.value.trim() && !this.selectedAttachment;
    this.elements.messageAttachmentButton.disabled = false;
    this.elements.channelSelect.disabled = false;
    this.elements.signOut.hidden = false;
    this.elements.changePasswordButton.hidden = mustChangePassword;
    this.elements.sidebarName.textContent = username;
    this.elements.sidebarAvatar.textContent = this.initials(username);
    this.elements.connectionState.textContent = "Here with you";
    this.elements.composerHint.textContent = "Press Enter to send";
    this.elements.accountNotice.hidden = true;
    this.elements.composerNotice.hidden = true;

    await this.chatService.unsubscribe();
    const moderationStatus = await this.chatService.getModerationStatus(session.user.id);
    if (moderationStatus.ban) {
      this.showBannedState(moderationStatus.ban.reason);
      return;
    }

    if (mustChangePassword) {
      this.passwordSetupRequired = true;
      this.currentUserRole = "user";
      this.profiles = [];
      this.voiceJoinRequestId += 1;
      try {
        await this.leaveVoiceRoom();
      } catch (error) {
        this.showToast(`Could not disconnect from voice: ${error.message}`, true);
      }
      this.updateStaffControls();
      this.showView("chat");
      this.elements.overlay.hidden = true;
      this.elements.passwordSetupOverlay.hidden = false;
      this.elements.changePasswordButton.hidden = true;
      this.elements.connectionState.textContent = "Password update required";
      this.elements.messageInput.disabled = true;
      this.elements.sendButton.disabled = true;
      this.elements.messageAttachmentButton.disabled = true;
      this.renderMembers([], new Set());
      this.updateTypingIndicator([]);
      this.clearMessages();
      return;
    }

    this.passwordSetupRequired = false;
    this.elements.passwordSetupOverlay.hidden = true;
    this.applyMuteStatus(moderationStatus.mute);
    this.profiles = await this.chatService.getProfiles();
    this.currentUserRole = this.profiles.find((profile) => profile.user_id === session.user.id)?.role || "user";
    const currentProfile = this.profiles.find((profile) => profile.user_id === session.user.id);
    this.currentAvatarPath = currentProfile?.avatar_path || null;
    this.loadVoiceAudioPreferences();
    this.voiceService.refreshAudioDevices().catch((error) => {
      this.showToast(`Could not list audio devices: ${error.message}`, true);
    });
    this.elements.profileUsername.value = currentProfile?.username || username;
    this.elements.profileBio.value = currentProfile?.bio || "";
    this.elements.profileStatus.value = currentProfile?.custom_status || "";
    this.updateStaffControls();
    this.elements.sidebarName.textContent = currentProfile?.username || username;
    this.elements.sidebarAvatar.textContent = this.initials(currentProfile?.username || username);
    this.setAvatar(this.elements.sidebarAvatar, currentProfile?.avatar_path);
    this.elements.connectionState.textContent = `Active · ${this.currentUserRole}`;
    this.renderMembers(this.profiles, new Set());
    await this.loadChannels();
    this.chatService.subscribe(
      { id: session.user.id, username: currentProfile?.username || username },
      (message) => this.handleIncomingMessage(message),
      () => this.loadChannels(this.currentChannelId).catch((error) => this.showToast(error.message, true)),
      () => this.refreshProfiles().catch((error) => this.showToast(error.message, true)),
      () => this.renderMembers(this.profiles, this.chatService.getPresenceStatuses()),
      (typingUsers) => this.updateTypingIndicator(typingUsers),
      () => this.refreshModerationStatus().catch((error) => this.showToast(error.message, true)),
      (error) => this.showToast(error.message, true),
      () => {
        this.loadMessages();
        this.chatService.updatePresence(this.activityStatus).catch((error) => this.showToast(error.message, true));
      },
      () => this.refreshMessageReactions().catch((error) => this.showToast(error.message, true)),
      () => this.loadNotifications(true).catch((error) => this.showToast(error.message, true)),
      (message) => this.handleIncomingDirectMessage(message),
      () => this.refreshSocialFeatures().catch((error) => this.showToast(error.message, true)),
      () => this.refreshVoiceRoomMutes().catch((error) => this.showToast(error.message, true)),
      () => this.loadVoiceRooms(this.currentChannelId).catch((error) => this.showToast(error.message, true)),
    );
    this.chatService.touchLastActive().catch((error) => this.showToast(error.message, true));
    this.startActivityTracking();
    this.refreshSocialFeatures().catch((error) => this.showToast(error.message, true));
    this.loadNotifications().catch((error) => this.showToast(error.message, true));
    this.loadDirectConversations().catch((error) => this.showToast(error.message, true));
    this.loadPinnedMessages().catch((error) => this.showToast(error.message, true));
  }

  showBannedState(reason) {
    this.voiceJoinRequestId += 1;
    window.clearInterval(this.activityTimer);
    this.leaveVoiceRoom().catch((error) => this.showToast(`Could not disconnect from voice: ${error.message}`, true));
    this.passwordSetupRequired = false;
    this.currentUserRole = "user";
    this.updateStaffControls();
    this.showView("chat");
    this.elements.passwordSetupOverlay.hidden = true;
    this.elements.messageInput.disabled = true;
    this.elements.sendButton.disabled = true;
    this.elements.messageAttachmentButton.disabled = true;
    this.elements.directMessageInput.disabled = true;
    this.elements.directSendButton.disabled = true;
    this.elements.directAttachmentButton.disabled = true;
    this.elements.channelSelect.disabled = true;
    this.elements.connectionState.textContent = "Banned";
    this.elements.accountNotice.textContent = reason
      ? `This account is permanently banned. Reason: ${reason}`
      : "This account is permanently banned.";
    this.elements.accountNotice.hidden = false;
    this.clearMessages();
    this.elements.directMessages.replaceChildren();
    this.elements.threadOverlay.hidden = true;
  }

  applyMuteStatus(mute) {
    window.clearTimeout(this.muteTimeout);
    if (!mute) {
      this.elements.composerNotice.hidden = true;
      this.elements.messageInput.disabled = false;
      this.elements.sendButton.disabled = !this.elements.messageInput.value.trim() && !this.selectedAttachment;
      this.elements.messageAttachmentButton.disabled = false;
      this.elements.channelSelect.disabled = false;
      return;
    }

    const mutedUntil = new Date(mute.muted_until);
    this.elements.messageInput.disabled = true;
    this.elements.sendButton.disabled = true;
    this.elements.messageAttachmentButton.disabled = true;
    this.elements.channelSelect.disabled = false;
    this.elements.composerNotice.textContent = `You are muted until ${mutedUntil.toLocaleString()}.${mute.reason ? ` Reason: ${mute.reason}` : ""}`;
    this.elements.composerNotice.hidden = false;
    this.muteTimeout = window.setTimeout(
      () => this.refreshModerationStatus().catch((error) => this.showToast(error.message, true)),
      Math.max(0, mutedUntil.getTime() - Date.now() + 250),
    );
  }

  async refreshModerationStatus() {
    if (!this.currentUserId) return;
    const status = await this.chatService.getModerationStatus(this.currentUserId);
    if (status.ban) {
      this.showBannedState(status.ban.reason);
      await this.chatService.unsubscribe();
      return;
    }
    this.elements.accountNotice.hidden = true;
    this.applyMuteStatus(status.mute);
    if (status.mute && this.voiceService.isInRoom && this.voiceService.canPublishAudio) {
      this.voiceJoinRequestId += 1;
      try {
        await this.leaveVoiceRoom();
      } catch (error) {
        this.showToast(`Could not disconnect from voice: ${error.message}`, true);
      }
      const mutedUntil = new Date(status.mute.muted_until);
      this.elements.voiceHint.textContent =
        `Your microphone is muted until ${mutedUntil.toLocaleString()}. You can listen, but cannot speak.`;
    } else if (!status.mute && this.voiceService.isInRoom && this.voiceService.micMutedUntil) {
      this.voiceJoinRequestId += 1;
      try {
        await this.leaveVoiceRoom();
      } catch (error) {
        this.showToast(`Could not refresh voice permissions: ${error.message}`, true);
      }
      this.elements.voiceHint.textContent = "Your mute has ended. Rejoin voice to refresh microphone access.";
    } else if (!status.mute && !this.voiceService.isInRoom && this.voiceState === "disconnected") {
      this.elements.voiceHint.textContent =
        "Your microphone starts muted and your camera stays off. Enable either one when you are ready.";
    }
  }

  setCurrentChannel(channelId) {
    const changed = this.currentChannelId !== channelId;
    if (changed) {
      this.elements.pinnedMessages.hidden = true;
      if (this.currentThreadMessage) {
        this.currentThreadMessage = null;
        this.elements.threadOverlay.hidden = true;
        this.elements.threadForm.reset();
      }
      this.voiceJoinRequestId += 1;
      if (this.voiceService.isInRoom || this.voiceService.isJoining) {
        const notice = this.voiceService.isInRoom
          ? "You left voice because you switched chat channels."
          : null;
        this.leaveVoiceRoom(notice).catch((error) => {
          this.showToast(`Could not disconnect from voice: ${error.message}`, true);
        });
      }
      this.voiceMutedUserIds.clear();
      this.voiceRooms = [];
      this.currentVoiceRoomId = "";
    }
    this.currentChannelId = channelId;
    this.chatService.setActiveChannel(channelId);
    const channel = this.channels.find((entry) => entry.id === channelId);
    this.elements.channelDescription.textContent = channel?.description || "Public channel";
    this.updateChannelNotificationsButton(channel);
    this.updateChannelNotificationsButton(channel);
    if (channel?.logo_path) {
      const logoUrl = this.chatService.getChannelLogoUrl(channel.logo_path);
      this.elements.channelAvatarImage.onerror = () => {
        if (this.elements.channelAvatarImage.getAttribute("src") !== logoUrl) return;
        this.elements.channelAvatarImage.hidden = true;
        this.elements.channelAvatarImage.removeAttribute("src");
        this.elements.channelAvatarFallback.hidden = false;
        this.showToast("Could not load the channel picture.", true);
      };
      this.elements.channelAvatarFallback.hidden = true;
      this.elements.channelAvatarImage.hidden = false;
      this.elements.channelAvatarImage.src = logoUrl;
    } else {
      this.elements.channelAvatarImage.onerror = null;
      this.elements.channelAvatarImage.hidden = true;
      this.elements.channelAvatarImage.removeAttribute("src");
      this.elements.channelAvatarFallback.hidden = false;
    }
    this.elements.voiceChannelName.textContent = channel?.name || "Select a channel";
    this.updateVoiceRoomHeading();
    this.loadVoiceRooms(channelId).catch((error) => {
      if (this.currentChannelId !== channelId) return;
      this.voiceRooms = [];
      this.currentVoiceRoomId = "";
      this.elements.voiceRoomSelect.replaceChildren();
      this.updateVoiceRoomHeading();
      this.showToast(`Could not load voice rooms: ${error.message}`, true);
    });
  }

  isChannelNotificationsMuted(channelId) {
    return localStorage.getItem(`jellyfish-channel-notifications-muted:${channelId}`) === "true";
  }

  updateChannelNotificationsButton(channel) {
    const muted = channel ? this.isChannelNotificationsMuted(channel.id) : false;
    const action = muted ? "Unmute" : "Mute";
    this.elements.channelNotificationsButton.textContent = muted ? "🔕" : "🔔";
    this.elements.channelNotificationsButton.setAttribute("aria-pressed", String(muted));
    this.elements.channelNotificationsButton.setAttribute("aria-label", `${action} browser alerts for #${channel?.name || "channel"}`);
    this.elements.channelNotificationsButton.title = `${action} browser alerts for #${channel?.name || "channel"}`;
    this.elements.channelNotificationsButton.disabled = !channel;
  }

  toggleChannelNotifications() {
    const channel = this.channels.find((entry) => entry.id === this.currentChannelId);
    if (!channel) return;
    const muted = !this.isChannelNotificationsMuted(channel.id);
    localStorage.setItem(`jellyfish-channel-notifications-muted:${channel.id}`, String(muted));
    this.updateChannelNotificationsButton(channel);
    this.showToast(muted ? `Muted browser alerts for #${channel.name}.` : `Browser alerts enabled for #${channel.name}.`);
  }

  getActiveVoiceRoomName() {
    const channelId = this.voiceService?.isInRoom ? this.voiceService.channelId : this.currentChannelId;
    const voiceRoomId = this.voiceService?.voiceRoomId || this.currentVoiceRoomId;
    return channelId
      ? `gather-${channelId}-${voiceRoomId}`
      : null;
  }

  updateVoiceRoomHeading() {
    const voiceRoom = this.voiceRooms.find((room) => room.room_id === this.currentVoiceRoomId);
    this.elements.voiceRoomName.textContent = voiceRoom?.name || "Voice room";
    this.elements.voiceRoomDescription.textContent = voiceRoom?.description
      || (voiceRoom?.visibility === "private" ? "Private voice room." : "Open to JellyFish members.");
    this.elements.voiceChannelName.textContent =
      this.channels.find((channel) => channel.id === this.currentChannelId)?.name || "Select a channel";
    const visibility = voiceRoom?.visibility === "private" ? "Private" : "Public";
    const capacity = voiceRoom?.participant_limit
      ? `${voiceRoom.participant_limit} participant limit`
      : "Unlimited capacity";
    this.elements.voiceCapacity.textContent = voiceRoom
      ? `${voiceRoom.is_locked ? "Locked · " : ""}${visibility} · ${capacity}`
      : "No voice rooms available";
    this.elements.voiceRoomManagement.hidden = !["admin", "moderator"].includes(this.currentUserRole);
    this.elements.voiceRoomCreate.disabled = !this.currentChannelId;
    this.updateVoiceControls(this.voiceState);
  }

  async loadVoiceRooms(channelId, preferredRoomId = null) {
    const requestId = ++this.voiceRoomsRequestId;
    const rooms = await this.chatService.getVoiceRooms(channelId);
    if (requestId !== this.voiceRoomsRequestId || channelId !== this.currentChannelId) return;
    this.voiceRooms = rooms;
    let savedRoomId = null;
    try {
      savedRoomId = sessionStorage.getItem(`jellyfish-last-voice-room:${this.currentUserId}:${channelId}`);
    } catch (error) {
      this.showToast(`Could not restore the last selected voice room: ${error.message}`, true);
    }
    const selected = rooms.find((room) => room.room_id === preferredRoomId)
      || rooms.find((room) => room.room_id === savedRoomId)
      || rooms.find((room) => room.room_id === this.currentVoiceRoomId)
      || rooms.find((room) => room.room_id === "general")
      || rooms[0]
      || null;
    this.currentVoiceRoomId = selected?.room_id || "";
    this.elements.voiceRoomSelect.replaceChildren();
    if (!rooms.length) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "No rooms available";
      this.elements.voiceRoomSelect.append(option);
      this.elements.voiceRoomSelect.disabled = true;
    } else {
      for (const room of rooms) {
        const option = document.createElement("option");
        option.value = room.room_id;
        const tags = [
          room.visibility === "private" ? "Private" : null,
          room.is_locked ? "Locked" : null,
        ].filter(Boolean);
        option.textContent = tags.length ? `${room.name} · ${tags.join(" · ")}` : room.name;
        this.elements.voiceRoomSelect.append(option);
      }
      this.elements.voiceRoomSelect.value = this.currentVoiceRoomId;
      this.elements.voiceRoomSelect.disabled = false;
    }
    this.isCreatingVoiceRoom = false;
    this.voiceRoomEditingId = selected?.room_id || null;
    this.updateVoiceRoomHeading();
    this.populateVoiceRoomEditor(selected);
    if (selected && savedRoomId === selected.room_id && this.voiceState === "disconnected") {
      this.elements.voiceHint.textContent = "Your last voice room was restored. Press Join to reconnect; your microphone stays off.";
    }
  }

  persistVoiceRoomSelection() {
    if (!this.currentUserId || !this.currentChannelId || !this.currentVoiceRoomId) return;
    try {
      sessionStorage.setItem(
        `jellyfish-last-voice-room:${this.currentUserId}:${this.currentChannelId}`,
        this.currentVoiceRoomId,
      );
    } catch (error) {
      this.showToast(`Could not save the selected voice room: ${error.message}`, true);
    }
  }

  populateVoiceRoomEditor(room) {
    if (this.elements.voiceRoomManagement.hidden || this.isCreatingVoiceRoom) return;
    this.elements.voiceRoomManageStatus.textContent = "";
    this.elements.voiceRoomEditName.value = room?.name || "";
    this.elements.voiceRoomEditDescription.value = room?.description || "";
    this.elements.voiceRoomVisibility.value = room?.visibility || "public";
    this.elements.voiceRoomLimit.value = room?.participant_limit || "";
    this.elements.voiceRoomAllowMic.checked = room?.can_publish_audio !== false;
    this.elements.voiceRoomAllowCamera.checked = room?.can_publish_video !== false;
    this.elements.voiceRoomAllowScreen.checked = room?.can_publish_screen !== false;
    this.elements.voiceRoomLocked.checked = room?.is_locked === true;
    this.elements.voiceRoomDelete.hidden = !room;
    this.elements.voiceRoomSave.textContent = room ? "Save changes" : "Create room";
    this.elements.voiceRoomMembers.replaceChildren();
    for (const profile of this.profiles) {
      const option = document.createElement("option");
      option.value = profile.user_id;
      option.textContent = profile.username;
      this.elements.voiceRoomMembers.append(option);
    }
    this.updateVoiceRoomMemberAccess();
    if (!room) return;
    const roomId = room.room_id;
    this.chatService.getVoiceRoomMembers(room.channel_id, roomId).then((memberIds) => {
      if (this.isCreatingVoiceRoom || this.voiceRoomEditingId !== roomId) return;
      const selectedIds = new Set(memberIds);
      [...this.elements.voiceRoomMembers.options].forEach((option) => {
        option.selected = selectedIds.has(option.value);
      });
    }).catch((error) => {
      this.elements.voiceRoomManageStatus.textContent = `Could not load private-room access: ${error.message}`;
    });
  }

  updateVoiceRoomMemberAccess() {
    this.elements.voiceRoomMembers.disabled = this.elements.voiceRoomVisibility.value !== "private";
  }

  startCreatingVoiceRoom() {
    if (!["admin", "moderator"].includes(this.currentUserRole)) return;
    this.isCreatingVoiceRoom = true;
    this.voiceRoomEditingId = null;
    this.elements.voiceRoomManageStatus.textContent = "";
    this.elements.voiceRoomEditName.value = "";
    this.elements.voiceRoomEditDescription.value = "";
    this.elements.voiceRoomVisibility.value = "public";
    this.elements.voiceRoomLimit.value = "";
    this.elements.voiceRoomAllowMic.checked = true;
    this.elements.voiceRoomAllowCamera.checked = true;
    this.elements.voiceRoomAllowScreen.checked = true;
    this.elements.voiceRoomLocked.checked = false;
    this.elements.voiceRoomMembers.replaceChildren();
    for (const profile of this.profiles) {
      const option = document.createElement("option");
      option.value = profile.user_id;
      option.textContent = profile.username;
      this.elements.voiceRoomMembers.append(option);
    }
    this.elements.voiceRoomDelete.hidden = true;
    this.elements.voiceRoomSave.textContent = "Create room";
    this.updateVoiceRoomMemberAccess();
    this.elements.voiceRoomEditName.focus();
  }

  async saveVoiceRoom(event) {
    event.preventDefault();
    if (!["admin", "moderator"].includes(this.currentUserRole) || !this.currentChannelId) return;
    const roomId = this.isCreatingVoiceRoom ? null : this.voiceRoomEditingId;
    const participantLimit = this.elements.voiceRoomLimit.value.trim();
    const selectedMembers = [...this.elements.voiceRoomMembers.selectedOptions].map((option) => option.value);
    this.elements.voiceRoomSave.disabled = true;
    this.elements.voiceRoomManageStatus.textContent = "Saving room settings…";
    try {
      const result = await this.chatService.manageVoiceRoom({
        action: "save",
        channelId: this.currentChannelId,
        roomId,
        name: this.elements.voiceRoomEditName.value.trim(),
        description: this.elements.voiceRoomEditDescription.value.trim(),
        visibility: this.elements.voiceRoomVisibility.value,
        participantLimit: participantLimit ? Number(participantLimit) : null,
        isLocked: this.elements.voiceRoomLocked.checked,
        canPublishAudio: this.elements.voiceRoomAllowMic.checked,
        canPublishVideo: this.elements.voiceRoomAllowCamera.checked,
        canPublishScreen: this.elements.voiceRoomAllowScreen.checked,
        memberUserIds: selectedMembers,
      });
      this.isCreatingVoiceRoom = false;
      this.showToast(roomId ? "Voice room settings saved." : "Voice room created.");
      await this.loadVoiceRooms(this.currentChannelId, result.room.room_id);
    } catch (error) {
      this.elements.voiceRoomManageStatus.textContent = `Could not save voice room: ${error.message}`;
      this.showToast(`Could not save voice room: ${error.message}`, true);
    } finally {
      this.elements.voiceRoomSave.disabled = false;
    }
  }

  async deleteVoiceRoom() {
    const room = this.voiceRooms.find((entry) => entry.room_id === this.voiceRoomEditingId);
    if (!room || !["admin", "moderator"].includes(this.currentUserRole)) return;
    if (!window.confirm(`Delete "${room.name}"? It can only be deleted when nobody is connected.`)) return;
    this.elements.voiceRoomDelete.disabled = true;
    this.elements.voiceRoomManageStatus.textContent = "Deleting unused room…";
    try {
      await this.chatService.manageVoiceRoom({
        action: "delete",
        channelId: this.currentChannelId,
        roomId: room.room_id,
      });
      this.showToast("Voice room deleted.");
      await this.loadVoiceRooms(this.currentChannelId);
    } catch (error) {
      this.elements.voiceRoomManageStatus.textContent = `Could not delete voice room: ${error.message}`;
      this.showToast(`Could not delete voice room: ${error.message}`, true);
    } finally {
      this.elements.voiceRoomDelete.disabled = false;
    }
  }

  async changeVoiceRoom() {
    const nextRoomId = this.elements.voiceRoomSelect.value;
    if (!this.voiceRooms.some((room) => room.room_id === nextRoomId) || nextRoomId === this.currentVoiceRoomId) return;
    if (this.voiceService.isInRoom || this.voiceService.isJoining) {
      try {
        await this.leaveVoiceRoom("You left voice because you switched rooms.");
      } catch (error) {
        this.showToast(`Could not leave the previous voice room: ${error.message}`, true);
        this.elements.voiceRoomSelect.value = this.currentVoiceRoomId;
        return;
      }
    }
    this.currentVoiceRoomId = nextRoomId;
    this.isCreatingVoiceRoom = false;
    this.voiceRoomEditingId = nextRoomId;
    this.voiceMutedUserIds.clear();
    this.renderVoiceParticipants([]);
    this.persistVoiceRoomSelection();
    this.updateVoiceRoomHeading();
    this.populateVoiceRoomEditor(this.voiceRooms.find((room) => room.room_id === nextRoomId));
    this.elements.voiceHint.textContent = "Join the selected voice room to start talking.";
  }

  async joinVoiceRoom() {
    if (!this.currentUserId || this.passwordSetupRequired) {
      this.showToast("Sign in and finish account setup before joining voice.", true);
      return;
    }
    if (!this.currentChannelId) {
      this.showToast("Choose a chat channel first.", true);
      return;
    }
    const selectedRoom = this.voiceRooms.find((room) => room.room_id === this.currentVoiceRoomId);
    if (!selectedRoom) {
      this.showToast("There are no voice rooms available in this channel.", true);
      return;
    }
    if (selectedRoom.is_locked && !["admin", "moderator"].includes(this.currentUserRole)) {
      this.showToast("This voice room is locked to new participants.", true);
      return;
    }

    const channelId = this.currentChannelId;
    const voiceRoomId = this.currentVoiceRoomId;
    const userId = this.currentUserId;
    const requestId = ++this.voiceJoinRequestId;
    this.elements.voiceHint.textContent = "Connecting to voice. Your microphone and camera will remain off.";
    this.updateVoiceControls("connecting");
    try {
      await this.voiceService.join(channelId, voiceRoomId, () => (
        requestId === this.voiceJoinRequestId
        && userId === this.currentUserId
        && channelId === this.currentChannelId
        && voiceRoomId === this.currentVoiceRoomId
        && !this.passwordSetupRequired
      ));
      if (requestId !== this.voiceJoinRequestId) return;
      await this.refreshVoiceRoomMutes().catch((error) => {
        this.showToast(`Could not load voice moderation state: ${error.message}`, true);
      });
      if (!this.voiceService.canPublishAudio) {
        const until = this.voiceService.micMutedUntil
          ? ` until ${new Date(this.voiceService.micMutedUntil).toLocaleString()}`
          : "";
        this.elements.voiceHint.textContent = `${this.voiceService.micMutedReason || "A moderator has disabled your microphone"}${until}. You can listen and turn on your camera.`;
      } else {
        this.elements.voiceHint.textContent = "You joined with your microphone and camera off. Turn either on when ready.";
      }
    } catch (error) {
      if (requestId !== this.voiceJoinRequestId) return;
      this.elements.voiceHint.textContent = "Could not join this voice room. Check your connection and try again.";
      this.showToast(`Could not join voice: ${error.message}`, true);
    }
  }

  async toggleVoiceMicrophone() {
    try {
      const enabled = await this.voiceService.setMicrophoneEnabled(!this.voiceService.isMicrophoneEnabled);
      this.updateVoiceControls(this.voiceState);
      this.elements.voiceHint.textContent = enabled
        ? "Your microphone is live in this voice room."
        : "Your microphone is off. Turn it on again whenever you are ready.";
    } catch (error) {
      this.updateVoiceControls(this.voiceState);
      this.showToast(`Could not change microphone state: ${error.message}`, true);
    }
  }

  async changeVoiceMicrophone() {
    const select = this.elements.voiceMicrophoneSelect;
    select.disabled = true;
    try {
      await this.voiceService.setMicrophoneDevice(select.value);
    } catch (error) {
      select.value = this.voiceService.selectedMicrophoneDeviceId;
      this.showToast(`Could not change microphone: ${error.message}`, true);
    } finally {
      select.disabled = !navigator.mediaDevices?.enumerateDevices;
    }
  }

  async changeVoiceSpeaker() {
    const select = this.elements.voiceSpeakerSelect;
    select.disabled = true;
    try {
      await this.voiceService.setSpeakerDevice(select.value);
    } catch (error) {
      select.value = this.voiceService.selectedSpeakerDeviceId;
      this.showToast(`Could not change speaker: ${error.message}`, true);
    } finally {
      select.disabled = !this.voiceService.supportsSpeakerSelection;
    }
  }

  renderVoiceAudioDevices(inputs, outputs, speakerSupported) {
    const populate = (select, devices, selectedId, label) => {
      select.replaceChildren();
      const defaultOption = document.createElement("option");
      defaultOption.value = "default";
      defaultOption.textContent = "System default";
      select.append(defaultOption);
      for (const device of devices) {
        if (!device.deviceId || device.deviceId === "default") continue;
        const option = document.createElement("option");
        option.value = device.deviceId;
        option.textContent = device.label || label;
        select.append(option);
      }
      if (selectedId !== "default" && ![...select.options].some((option) => option.value === selectedId)) {
        const unavailable = document.createElement("option");
        unavailable.value = selectedId;
        unavailable.textContent = `Saved ${label.toLowerCase()} unavailable`;
        unavailable.disabled = true;
        select.append(unavailable);
      }
      select.value = selectedId || "default";
    };
    populate(
      this.elements.voiceMicrophoneSelect,
      inputs,
      this.voiceService.selectedMicrophoneDeviceId,
      "Microphone",
    );
    populate(
      this.elements.voiceSpeakerSelect,
      outputs,
      this.voiceService.selectedSpeakerDeviceId,
      "Speaker",
    );
    const canEnumerate = Boolean(navigator.mediaDevices?.enumerateDevices);
    this.elements.voiceMicrophoneSelect.disabled = !canEnumerate;
    this.elements.voiceSpeakerSelect.disabled = !speakerSupported;
    this.elements.voiceInputVolume.disabled = !this.voiceService.supportsInputGain;
    const volume = Math.round(this.voiceService.inputGain * 100);
    this.elements.voiceInputVolume.value = String(volume);
    this.elements.voiceInputVolumeValue.value = `${volume}%`;
    this.elements.voiceInputVolumeValue.textContent = `${volume}%`;
    const notes = [];
    if (!canEnumerate) notes.push("Audio device selection is unavailable in this browser.");
    if (!speakerSupported) notes.push("Choosing a separate speaker is not supported by this browser.");
    if (!this.voiceService.supportsInputGain) notes.push("Input volume adjustment is not supported by this browser.");
    if (!inputs.length) notes.push("No microphone is currently listed; browser permission is requested only when you turn the mic on.");
    this.elements.voiceDeviceHint.textContent = notes.join(" ");
  }

  loadVoiceAudioPreferences() {
    const defaults = {
      microphoneDeviceId: "default",
      speakerDeviceId: "default",
      inputGain: 1,
    };
    const key = `jellyfish-voice-audio:${this.currentUserId}`;
    try {
      const saved = localStorage.getItem(key);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === "object") {
          if (typeof parsed.microphoneDeviceId === "string") defaults.microphoneDeviceId = parsed.microphoneDeviceId;
          if (typeof parsed.speakerDeviceId === "string") defaults.speakerDeviceId = parsed.speakerDeviceId;
          if (Number.isFinite(parsed.inputGain) && parsed.inputGain >= 0 && parsed.inputGain <= 2) {
            defaults.inputGain = parsed.inputGain;
          }
        }
      }
    } catch (error) {
      this.showToast(`Could not load saved voice audio preferences: ${error.message}`, true);
    }
    this.voiceAudioPreferences = defaults;
    this.voiceService.setAudioPreferences(defaults);
  }

  saveVoiceAudioPreferences() {
    if (!this.currentUserId) return;
    this.voiceAudioPreferences = {
      microphoneDeviceId: this.voiceService.microphoneDeviceId,
      speakerDeviceId: this.voiceService.speakerDeviceId,
      inputGain: this.voiceService.inputGain,
    };
    try {
      localStorage.setItem(
        `jellyfish-voice-audio:${this.currentUserId}`,
        JSON.stringify(this.voiceAudioPreferences),
      );
    } catch (error) {
      this.showToast(`Could not save voice audio preferences: ${error.message}`, true);
    }
  }

  async toggleVoiceCamera() {
    try {
      const enabled = await this.voiceService.setCameraEnabled(!this.voiceService.isCameraEnabled);
      this.updateVoiceControls(this.voiceState);
      this.elements.voiceHint.textContent = enabled
        ? "Your camera is on. Everyone in this voice room can see your video."
        : "Your camera is off.";
    } catch (error) {
      this.updateVoiceControls(this.voiceState);
      this.showToast(`Could not change camera state: ${error.message}`, true);
    }
  }

  async toggleVoiceScreenShare() {
    try {
      const sharing = await this.voiceService.setScreenShareEnabled(!this.voiceService.isScreenSharing);
      this.updateVoiceControls(this.voiceState);
      this.elements.voiceHint.textContent = sharing
        ? "You are sharing your screen with participants in this voice room."
        : "Screen sharing stopped.";
    } catch (error) {
      const message = error?.name === "NotAllowedError"
        ? "Screen sharing was cancelled or blocked by your browser."
        : error instanceof Error ? error.message : "Could not start screen sharing.";
      this.showToast(message, true);
      this.updateVoiceControls(this.voiceState);
    }
  }

  async toggleVoiceDeafened() {
    try {
      const deafened = await this.voiceService.setDeafened(!this.voiceService.isDeafened);
      this.updateVoiceControls(this.voiceState);
      this.elements.voiceHint.textContent = deafened
        ? "You are deafened and your microphone is off."
        : "You can hear the group call. Your microphone remains off until you turn it on.";
    } catch (error) {
      this.showToast(`Could not change voice audio: ${error.message}`, true);
    }
  }

  async enableVoiceAudio() {
    try {
      await this.voiceService.enableAudioPlayback();
    } catch (error) {
      this.showToast(`Could not enable voice audio: ${error.message}`, true);
    }
  }

  async leaveVoiceRoom(notice = null) {
    const wasInRoom = this.voiceService.isInRoom;
    this.voiceJoinRequestId += 1;
    await this.voiceService.leave();
    this.voiceMutedUserIds.clear();
    this.elements.voiceHint.textContent =
      "Your microphone starts muted and your camera stays off. Enable either one when you are ready.";
    if (notice && wasInRoom) this.showToast(notice);
  }

  updateVoiceControls(state) {
    const previousState = this.voiceState;
    this.voiceState = state;
    const connected = state === "connected";
    const active = connected || state === "reconnecting";
    const labels = {
      connecting: "Connecting",
      connected: "Connected",
      reconnecting: "Reconnecting",
      disconnected: "Not connected",
    };
    this.elements.voiceStatus.textContent = labels[state] || "Not connected";
    this.elements.voiceStatus.className = `voice-status${state === "disconnected" ? "" : ` is-${state}`}`;
    this.elements.voiceJoinButton.hidden = active;
    const selectedRoom = this.voiceRooms.find((room) => room.room_id === this.currentVoiceRoomId);
    const isStaff = ["admin", "moderator"].includes(this.currentUserRole);
    this.elements.voiceJoinButton.disabled = state === "connecting"
      || !selectedRoom
      || (selectedRoom.is_locked && !isStaff);
    this.elements.voiceJoinButton.textContent = state === "connecting" ? "Joining…" : "Join voice";
    this.elements.voiceMuteButton.hidden = !active;
    this.elements.voiceMuteButton.disabled = !connected || !this.voiceService.canPublishAudio || this.voiceService.isDeafened;
    this.elements.voiceMuteButton.textContent = this.voiceService.isMicrophoneEnabled ? "Mute mic" : "Turn mic on";
    this.elements.voiceMuteButton.setAttribute("aria-pressed", String(this.voiceService.isMicrophoneEnabled));
    this.elements.voiceCameraButton.hidden = !active;
    this.elements.voiceCameraButton.disabled = !connected || !this.voiceService.canPublishVideo;
    this.elements.voiceCameraButton.textContent = this.voiceService.isCameraEnabled ? "Turn camera off" : "Turn camera on";
    this.elements.voiceCameraButton.setAttribute("aria-pressed", String(this.voiceService.isCameraEnabled));
    this.elements.voiceScreenShareButton.hidden = !active;
    this.elements.voiceScreenShareButton.disabled = !connected
      || !this.voiceService.canPublishScreen
      || !this.voiceService.supportsScreenSharing;
    this.elements.voiceScreenShareButton.textContent = this.voiceService.isScreenSharing
      ? "Stop sharing"
      : this.voiceService.supportsScreenSharing ? "Share screen" : "Screen sharing unavailable";
    this.elements.voiceScreenShareButton.title = !this.voiceService.supportsScreenSharing
      ? "Screen sharing requires a supported browser on a secure page."
      : !this.voiceService.canPublishScreen ? "Screen sharing is disabled for this room." : "";
    this.elements.voiceScreenShareButton.setAttribute("aria-pressed", String(this.voiceService.isScreenSharing));
    this.elements.voiceDeafenButton.hidden = !active;
    this.elements.voiceDeafenButton.textContent = this.voiceService.isDeafened ? "Undeafen" : "Deafen";
    this.elements.voiceDeafenButton.setAttribute("aria-pressed", String(this.voiceService.isDeafened));
    this.elements.voiceLeaveButton.hidden = !active;
    this.elements.voiceEnableAudio.hidden = !this.voicePlaybackBlocked || !connected;
    if (state === "reconnecting") this.elements.voiceHint.textContent = "Voice connection interrupted. Reconnecting…";
    if (state === "disconnected" && previousState !== "disconnected") {
      this.elements.voiceHint.textContent = "Voice connection ended. Join again to reconnect.";
    }
  }

  showVoiceDisconnectNotice(reason) {
    const messages = {
      DUPLICATE_IDENTITY: "This voice session was replaced by another connection using your account.",
      PARTICIPANT_REMOVED: "You were disconnected from this voice room by a moderator.",
      ROOM_DELETED: "This voice room was closed.",
    };
    const message = messages[String(reason || "").toUpperCase()]
      || "The voice connection ended. Your room selection is saved; press Join to reconnect.";
    this.showToast(message, true);
  }

  renderVoiceParticipants(participants) {
    const roster = Array.isArray(participants) ? participants : [];
    const activeIdentities = new Set(roster.map((participant) => participant.identity));
    this.elements.voiceParticipantCount.textContent = roster.length
      ? `${roster.length} ${roster.length === 1 ? "person" : "people"} in voice`
      : "No one connected";
    this.elements.voiceParticipantCount.setAttribute("aria-live", "polite");

    for (const [identity, card] of this.voiceParticipantCards) {
      if (activeIdentities.has(identity)) continue;
      this.voiceParticipantCards.delete(identity);
      card.element.classList.add("is-leaving");
      window.setTimeout(() => card.element.remove(), 200);
    }

    const emptyState = this.elements.voiceParticipants.querySelector(".voice-empty");
    if (roster.length) {
      emptyState?.remove();
    } else if (!emptyState) {
      const empty = document.createElement("p");
      empty.className = "voice-empty";
      empty.textContent = "No one is in voice. Join to start the conversation.";
      this.elements.voiceParticipants.append(empty);
    }

    const profilesById = new Map(this.profiles.map((profile) => [profile.user_id, profile]));
    const canModerate = this.currentUserRole === "admin" || this.currentUserRole === "moderator";
    for (const participant of roster) {
      const identity = participant.identity;
      const profile = profilesById.get(identity);
      const username = profile?.username || participant.name || "Member";
      const name = participant.isLocal ? `${username} (you)` : username;
      let card = this.voiceParticipantCards.get(identity);
      if (!card) {
        card = this.createVoiceParticipantCard();
        this.voiceParticipantCards.set(identity, card);
        this.elements.voiceParticipants.append(card.element);
        window.setTimeout(() => card.element.classList.remove("is-entering"), 260);
      }

      const isServerMuted = this.voiceMutedUserIds.has(identity);
      const microphoneEnabled = participant.microphoneEnabled === true && !isServerMuted;
      const isDeafened = participant.isLocal && this.voiceService.isDeafened;
      const quality = String(participant.connectionQuality || "unknown").toLowerCase();
      const qualityLabel = {
        excellent: "Excellent",
        good: "Good",
        poor: "Poor",
        lost: "Lost",
        unknown: "Unknown",
      }[quality] || "Unknown";

      const cardClasses = ["voice-person"];
      if (participant.isSpeaking) cardClasses.push("is-speaking");
      if (card.element.classList.contains("is-entering")) cardClasses.push("is-entering");
      card.element.className = cardClasses.join(" ");
      card.element.setAttribute("aria-label", `${name}, connected to voice`);
      card.name.textContent = name;
      card.presence.setAttribute("aria-label", `${name} is online in voice`);
      const avatarPath = participant.isLocal ? this.currentAvatarPath : profile?.avatar_path || null;
      if (card.avatarPath !== avatarPath) {
        card.avatar.textContent = this.initials(name);
        this.setAvatar(card.avatar, avatarPath);
        card.avatarPath = avatarPath;
      } else if (!card.avatar.querySelector("img")) {
        card.avatar.textContent = this.initials(name);
      }

      card.speaking.hidden = !participant.isSpeaking;
      card.mic.textContent = isServerMuted ? "Mic locked" : microphoneEnabled ? "Mic on" : "Mic muted";
      card.mic.className = `voice-indicator voice-mic${microphoneEnabled ? " is-active" : " is-muted"}`;
      card.mic.setAttribute("aria-label", isServerMuted
        ? "Microphone locked by a moderator"
        : microphoneEnabled ? "Microphone on" : "Microphone muted");
      card.deafen.hidden = !isDeafened;
      card.quality.textContent = `Connection ${qualityLabel.toLowerCase()}`;
      card.quality.className = `voice-indicator voice-quality is-${quality}`;
      card.quality.setAttribute("aria-label", `Connection quality: ${qualityLabel}`);

      card.actions.hidden = !canModerate || participant.isLocal;
      if (!card.actions.hidden) {
        if (!card.muteButton) {
          card.muteButton = document.createElement("button");
          card.muteButton.type = "button";
          card.muteButton.className = "secondary-button";
          card.disconnectButton = document.createElement("button");
          card.disconnectButton.type = "button";
          card.disconnectButton.className = "danger-button";
          card.disconnectButton.dataset.voiceAction = "disconnect";
          card.disconnectButton.textContent = "Disconnect";
          card.actions.append(card.muteButton, card.disconnectButton);
        }
        card.muteButton.dataset.voiceAction = isServerMuted ? "unmute" : "mute";
        card.muteButton.dataset.voiceUserId = identity;
        card.muteButton.textContent = isServerMuted ? "Unmute" : "Mute";
        card.disconnectButton.dataset.voiceUserId = identity;
      }
    }
  }

  createVoiceParticipantCard() {
    const element = document.createElement("article");
    element.className = "voice-person is-entering";
    const main = document.createElement("div");
    main.className = "voice-person-main";
    const avatar = document.createElement("span");
    avatar.className = "voice-person-icon";
    avatar.setAttribute("aria-hidden", "true");
    const copy = document.createElement("span");
    copy.className = "voice-person-copy";
    const name = document.createElement("strong");
    const presence = document.createElement("span");
    presence.className = "voice-person-presence";
    const presenceDot = document.createElement("span");
    presenceDot.className = "voice-person-presence-dot";
    presenceDot.setAttribute("aria-hidden", "true");
    presence.append(presenceDot, document.createTextNode("Online"));
    copy.append(name, presence);
    main.append(avatar, copy);

    const indicators = document.createElement("div");
    indicators.className = "voice-person-indicators";
    const speaking = document.createElement("span");
    speaking.className = "voice-indicator voice-speaking";
    speaking.textContent = "Speaking";
    const mic = document.createElement("span");
    mic.className = "voice-indicator voice-mic";
    const deafen = document.createElement("span");
    deafen.className = "voice-indicator voice-deafen";
    deafen.textContent = "Deafened";
    deafen.setAttribute("aria-label", "This participant is deafened");
    const quality = document.createElement("span");
    quality.className = "voice-indicator voice-quality is-unknown";
    indicators.append(speaking, mic, deafen, quality);

    const actions = document.createElement("div");
    actions.className = "voice-person-actions";
    actions.hidden = true;
    element.append(main, indicators, actions);
    return {
      element,
      avatar,
      avatarPath: null,
      name,
      presence,
      speaking,
      mic,
      deafen,
      quality,
      actions,
      muteButton: null,
      disconnectButton: null,
    };
  }

  renderVoiceVideoTiles(participants) {
    const profilesById = new Map(this.profiles.map((profile) => [profile.user_id, profile]));
    const activeVideos = [];
    for (const participant of participants) {
      const profileName = profilesById.get(participant.identity)?.username;
      const username = profileName || participant.name || "Member";
      const name = participant.isLocal ? `${username} (you)` : username;
      if (participant.cameraTrack && !participant.cameraTrack.isMuted) {
        activeVideos.push({
          key: `${participant.identity}:camera`,
          identity: participant.identity,
          name,
          isLocal: participant.isLocal,
          isScreenShare: false,
          track: participant.cameraTrack,
        });
      }
      if (participant.screenShareTrack && !participant.screenShareTrack.isMuted) {
        activeVideos.push({
          key: `${participant.identity}:screen`,
          identity: participant.identity,
          name,
          isLocal: participant.isLocal,
          isScreenShare: true,
          track: participant.screenShareTrack,
        });
      }
    }
    const activeById = new Map(activeVideos.map((video) => [video.key, video]));

    for (const [key, tile] of this.voiceVideoTiles) {
      const video = activeById.get(key);
      if (video && video.track === tile.track) {
        tile.label.textContent = video.isScreenShare ? `${video.name} is sharing` : video.name;
        continue;
      }
      this.voiceService.detachVideo(tile.video);
      tile.element.remove();
      this.voiceVideoTiles.delete(key);
    }

    for (const video of activeVideos) {
      if (this.voiceVideoTiles.has(video.key)) continue;

      const tile = document.createElement("div");
      tile.className = `voice-video-tile${video.isLocal && !video.isScreenShare ? " is-local" : ""}${video.isScreenShare ? " is-screen-share" : ""}`;
      tile.dataset.participantId = video.identity;
      tile.dataset.trackType = video.isScreenShare ? "screen" : "camera";
      const videoElement = this.voiceService.attachVideo(video.track, video.isLocal);
      videoElement.setAttribute("aria-label", video.isScreenShare
        ? `${video.name}'s shared screen`
        : `${video.name}'s camera video`);
      const label = document.createElement("span");
      label.className = "voice-video-label";
      label.textContent = video.isScreenShare ? `${video.name} is sharing` : video.name;
      tile.append(videoElement, label);
      this.elements.voiceVideoGrid.append(tile);
      this.voiceVideoTiles.set(video.key, {
        track: video.track,
        element: tile,
        video: videoElement,
        label,
      });
    }
    this.elements.voiceVideoGrid.hidden = this.voiceVideoTiles.size === 0;
  }

  async refreshVoiceRoomMutes() {
    const roomName = this.getActiveVoiceRoomName();
    if (!roomName || !this.voiceService.isInRoom) return;
    const mutedRows = await this.chatService.getVoiceRoomMutes(roomName);
    if (roomName !== this.getActiveVoiceRoomName()) return;
    const wasMuted = this.voiceMutedUserIds.has(this.currentUserId);
    this.voiceMutedUserIds = new Set(mutedRows.map((row) => row.user_id));
    const isMuted = this.voiceMutedUserIds.has(this.currentUserId);
    await this.voiceService.applyRoomMute(isMuted);
    this.updateVoiceControls(this.voiceState);
    if (isMuted && !wasMuted) {
      this.elements.voiceHint.textContent = "A moderator muted your microphone in this voice room.";
    } else if (!isMuted && wasMuted && this.voiceService.canPublishAudio) {
      this.elements.voiceHint.textContent = "Your voice-room mute has ended. Turn on your microphone when ready.";
    }
    this.voiceService.publishParticipants();
  }

  async handleVoiceParticipantAction(event) {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest("button[data-voice-action]");
    if (!button || !this.currentChannelId || !this.voiceService.isInRoom) return;
    const targetUserId = button.dataset.voiceUserId;
    const action = button.dataset.voiceAction;
    if (!targetUserId || !["mute", "unmute", "disconnect"].includes(action)) return;
    if (action === "disconnect" && !window.confirm("Disconnect this member from voice?")) return;
    const actionButtons = [...(button.closest(".voice-person-actions")?.querySelectorAll("button") || [])];
    actionButtons.forEach((actionButton) => { actionButton.disabled = true; });
    try {
      await this.chatService.moderateVoiceParticipant(
        this.voiceService.channelId,
        this.voiceService.voiceRoomId,
        targetUserId,
        action,
      );
      if (action !== "disconnect") await this.refreshVoiceRoomMutes();
      this.showToast(action === "disconnect"
        ? "Member disconnected from voice."
        : `Member ${action === "mute" ? "muted" : "unmuted"} in this room.`);
    } catch (error) {
      this.showToast(error.message, true);
    } finally {
      actionButtons.forEach((actionButton) => { actionButton.disabled = false; });
    }
  }

  async loadChannels(selectedId = this.currentChannelId) {
    this.channels = await this.chatService.getChannels();
    this.elements.channelSelect.replaceChildren();
    for (const channel of this.channels) {
      const option = document.createElement("option");
      option.value = channel.id;
      option.textContent = channel.name;
      this.elements.channelSelect.append(option);
    }
    const editSelectedId = this.elements.editChannelTarget.value;
    this.elements.editChannelTarget.replaceChildren();
    for (const channel of this.channels) {
      const option = document.createElement("option");
      option.value = channel.id;
      option.textContent = `#${channel.name}`;
      this.elements.editChannelTarget.append(option);
    }
    if (this.channels.some((channel) => channel.id === editSelectedId)) {
      this.elements.editChannelTarget.value = editSelectedId;
    } else if (this.channels.length > 0) {
      this.elements.editChannelTarget.value = this.channels[0].id;
    }
    this.populateChannelEditForm();
    const renameSelectedId = this.elements.adminChannelRenameTarget.value;
    this.elements.adminChannelRenameTarget.replaceChildren();
    for (const channel of this.channels) {
      const option = document.createElement("option");
      option.value = channel.id;
      option.textContent = `#${channel.name}`;
      this.elements.adminChannelRenameTarget.append(option);
    }
    if (this.channels.some((channel) => channel.id === renameSelectedId)) {
      this.elements.adminChannelRenameTarget.value = renameSelectedId;
    } else if (this.channels.some((channel) => channel.id === selectedId)) {
      this.elements.adminChannelRenameTarget.value = selectedId;
    } else if (this.channels.length > 0) {
      this.elements.adminChannelRenameTarget.value = this.channels[0].id;
    }
    this.populateAdminChannelRenameForm();
    const requestedChannelId = this.currentChannelId
      ? null
      : new URLSearchParams(window.location.search).get("channel");
    const selected = this.channels.find((channel) => channel.id === requestedChannelId)
      || this.channels.find((channel) => channel.id === selectedId)
      || this.channels.find((channel) => channel.name === "the-commons")
      || this.channels[0];
    if (!selected) throw new Error("No chat channels are available.");
    const changed = this.currentChannelId !== selected.id;
    this.elements.channelSelect.value = selected.id;
    this.setCurrentChannel(selected.id);
    if (changed) this.updateTypingIndicator([]);
    if (changed && this.chatService.subscription) await this.loadMessages();
  }

  setAuthMode(mode) {
    this.authMode = mode;
    const isRegister = mode === "register";
    this.elements.nameField.hidden = !isRegister;
    this.elements.nameInput.required = isRegister;
    this.elements.passwordInput.autocomplete = isRegister ? "new-password" : "current-password";
    this.elements.loginTab.classList.toggle("is-active", !isRegister);
    this.elements.registerTab.classList.toggle("is-active", isRegister);
    this.elements.loginTab.setAttribute("aria-selected", String(!isRegister));
    this.elements.registerTab.setAttribute("aria-selected", String(isRegister));
    this.elements.authTitle.innerHTML = isRegister
      ? "Create your account"
      : "Welcome back";
    this.elements.authDescription.textContent = isRegister
      ? "Create an account to join the conversation."
      : "Sign in to join the conversation.";
    this.elements.authSubmit.innerHTML = `${isRegister ? "Create account" : "Log in"} <span aria-hidden="true">→</span>`;
    this.elements.authFeedback.textContent = "";
    this.elements.authFeedback.classList.remove("is-success");
  }

  async handleAuthSubmit(event) {
    event.preventDefault();
    const { emailInput, passwordInput, nameInput, authFeedback, authSubmit } = this.elements;
    authFeedback.textContent = "";
    authFeedback.classList.remove("is-success");
    authSubmit.disabled = true;

    try {
      if (this.authMode === "register") {
        const result = await this.authService.signUp(nameInput.value, emailInput.value.trim(), passwordInput.value);
        if (!result.session) {
          authFeedback.classList.add("is-success");
          authFeedback.textContent = "Account created. Check your email to confirm, then log in.";
        }
      } else {
        await this.authService.signIn(emailInput.value.trim(), passwordInput.value);
      }
    } catch (error) {
      authFeedback.textContent = error.message || "Something went wrong. Please try again.";
    } finally {
      authSubmit.disabled = false;
    }
  }

  async handlePasswordSetup(event) {
    event.preventDefault();
    const password = this.elements.passwordSetupPassword.value;
    const confirmation = this.elements.passwordSetupConfirm.value;
    if (password !== confirmation) {
      this.elements.passwordSetupFeedback.textContent = "Passwords do not match.";
      return;
    }

    this.elements.passwordSetupFeedback.textContent = "";
    this.elements.passwordSetupSubmit.disabled = true;
    try {
      await this.chatService.completeAccountSetup(password);
      this.elements.passwordSetupForm.reset();
      const session = await this.authService.refreshSession();
      if (!session) throw new Error("Your session expired. Sign in again.");
      await this.handleSession(session);
    } catch (error) {
      this.elements.passwordSetupFeedback.textContent = error.message || "Could not update your password.";
    } finally {
      this.elements.passwordSetupSubmit.disabled = false;
    }
  }

  openPasswordChange() {
    this.elements.passwordChangeFeedback.textContent = "";
    this.elements.passwordChangeForm.reset();
    this.elements.passwordChangeOverlay.hidden = false;
    this.elements.passwordChangePassword.focus();
  }

  async handlePasswordChange(event) {
    event.preventDefault();
    const password = this.elements.passwordChangePassword.value;
    const confirmation = this.elements.passwordChangeConfirm.value;
    if (password !== confirmation) {
      this.elements.passwordChangeFeedback.textContent = "Passwords do not match.";
      return;
    }

    this.elements.passwordChangeFeedback.textContent = "";
    this.elements.passwordChangeSubmit.disabled = true;
    try {
      await this.authService.updatePassword(password);
      this.elements.passwordChangeOverlay.hidden = true;
      this.elements.passwordChangeForm.reset();
      this.showToast("Your password has been updated.");
    } catch (error) {
      this.elements.passwordChangeFeedback.textContent = error.message || "Could not update your password.";
    } finally {
      this.elements.passwordChangeSubmit.disabled = false;
    }
  }

  async handleSignOut() {
    try {
      await this.leaveVoiceRoom();
    } catch (error) {
      this.showToast(`Could not disconnect from voice: ${error.message}`, true);
    }
    try {
      await this.authService.signOut();
    } catch (error) {
      this.showToast(error.message, true);
    }
  }

  async handleMessageSubmit(event) {
    event.preventDefault();
    const content = this.elements.messageInput.value.trim();
    const file = this.selectedAttachment;
    if ((!content && !file) || !this.currentChannelId) return;
    window.clearTimeout(this.typingTimeout);
    this.chatService.setTyping(false).catch((error) => this.showToast(error.message, true));
    this.elements.sendButton.disabled = true;
    let uploadedAttachment = null;
    let failureStage = "sending the message";
    try {
      if (file) {
        failureStage = "uploading the attachment";
        uploadedAttachment = await this.chatService.uploadChatAttachment(file, "channel", this.currentChannelId);
      }
      failureStage = "saving the message";
      const message = await this.chatService.sendMessage(content, this.currentChannelId, null, uploadedAttachment);
      uploadedAttachment = null;
      if (message.channel_id === this.currentChannelId) this.renderMessage(message);
      this.elements.messageInput.value = "";
      this.elements.messageInput.style.height = "auto";
      this.clearSelectedAttachment("channel");
      this.elements.messageInput.focus();
    } catch (error) {
      let failureMessage = `${failureStage}: ${error.message || "Message could not be sent."}`;
      if (uploadedAttachment) {
        try {
          await this.chatService.removeChatAttachment(uploadedAttachment.path);
        } catch (cleanupError) {
          failureMessage += ` The uploaded file could not be removed: ${cleanupError.message}`;
        }
      }
      this.showToast(failureMessage, true);
    } finally {
      this.elements.sendButton.disabled = this.elements.messageInput.disabled
        || (!this.elements.messageInput.value.trim() && !this.selectedAttachment);
    }
  }

  async loadMessages() {
    if (!this.currentChannelId) return;
    const requestId = ++this.messageLoadId;
    this.oldestLoadedMessageAt = null;
    this.hasOlderMessages = true;
    this.loadingOlderMessages = false;
    this.clearMessages();
    this.elements.messages.innerHTML = '<div class="loading-state"><span class="loading-spinner" aria-hidden="true"></span><span>Getting the conversation started…</span></div>';
    try {
      const messages = await this.chatService.getMessages(this.currentChannelId);
      if (requestId !== this.messageLoadId) return;
      this.elements.messages.querySelector(".loading-state")?.remove();
      if (messages.length === 0 && this.messageIds.size === 0) {
        this.showEmptyState();
        this.loadPinnedMessages().catch((error) => this.showToast(error.message, true));
        return;
      }
      this.hasOlderMessages = messages.length === 50;
      this.oldestLoadedMessageAt = messages.length ? messages[messages.length - 1].created_at : null;
      if (this.hasOlderMessages) this.addLoadOlderButton();
      messages.reverse().forEach((message) => this.renderMessage(message));
      this.refreshMessageReactions().catch((error) => this.showToast(error.message, true));
      this.refreshMessageReplyPreviews().catch((error) => this.showToast(error.message, true));
      this.loadPinnedMessages().catch((error) => this.showToast(error.message, true));
      await this.focusMessageFromLocation(requestId, this.currentChannelId)
        .catch((error) => this.showToast(`Could not open the linked message: ${error.message}`, true));
    } catch (error) {
      if (requestId !== this.messageLoadId) return;
      this.elements.messages.innerHTML = "";
      this.showToast(`Could not load messages: ${error.message}`, true);
    }
  }

  addLoadOlderButton() {
    if (this.elements.messages.querySelector("[data-load-older]")) return;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary-button load-older-button";
    button.dataset.loadOlder = "true";
    button.textContent = "Load older messages";
    button.addEventListener("click", () => this.loadOlderMessages());
    this.elements.messages.prepend(button);
  }

  async focusMessageFromLocation(requestId, channelId) {
    const prefix = "#message-";
    if (!window.location.hash.startsWith(prefix)) return;
    const messageId = window.location.hash.slice(prefix.length);
    if (!messageId) return;
    let target = this.elements.messages.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
    if (!target) {
      const message = await this.chatService.getMessage(messageId);
      if (requestId !== this.messageLoadId || channelId !== this.currentChannelId || message.channel_id !== channelId) return;
      const before = new Date(new Date(message.created_at).getTime() + 1).toISOString();
      const windowMessages = await this.chatService.getMessages(channelId, 50, before);
      if (requestId !== this.messageLoadId || channelId !== this.currentChannelId) return;
      if (!windowMessages.some((entry) => String(entry.id) === messageId)) {
        throw new Error("The linked message is no longer available in this channel.");
      }
      this.clearMessages();
      const orderedMessages = windowMessages.reverse();
      this.hasOlderMessages = windowMessages.length === 50;
      this.oldestLoadedMessageAt = orderedMessages[0]?.created_at || null;
      if (this.hasOlderMessages) this.addLoadOlderButton();
      orderedMessages.forEach((entry) => this.renderMessage(entry));
      this.refreshMessageReactions().catch((error) => this.showToast(error.message, true));
      this.refreshMessageReplyPreviews().catch((error) => this.showToast(error.message, true));
      target = this.elements.messages.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
    }
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "center" });
      target.classList.add("is-highlighted");
      window.setTimeout(() => target.classList.remove("is-highlighted"), 1600);
    }
  }

  async loadOlderMessages() {
    if (!this.currentChannelId || !this.oldestLoadedMessageAt || this.loadingOlderMessages || !this.hasOlderMessages) return;
    this.loadingOlderMessages = true;
    const button = this.elements.messages.querySelector("[data-load-older]");
    if (button) button.disabled = true;
    const previousHeight = this.elements.messages.scrollHeight;
    try {
      const messages = await this.chatService.getMessages(this.currentChannelId, 50, this.oldestLoadedMessageAt);
      if (messages.length === 0) {
        this.hasOlderMessages = false;
        button?.remove();
        return;
      }
      this.hasOlderMessages = messages.length === 50;
      this.oldestLoadedMessageAt = messages[messages.length - 1].created_at;
      messages.reverse().forEach((message) => this.renderMessage(message, true));
      if (!this.hasOlderMessages) button?.remove();
      else if (button) button.disabled = false;
      this.elements.messages.scrollTop += this.elements.messages.scrollHeight - previousHeight;
      await this.focusMessageFromLocation(this.messageLoadId, this.currentChannelId);
    } catch (error) {
      if (button) button.disabled = false;
      this.showToast(`Could not load older messages: ${error.message}`, true);
    } finally {
      this.loadingOlderMessages = false;
    }
  }

  renderMessage(message, prepend = false) {
    if (
      !message
      || message.channel_id !== this.currentChannelId
      || message.parent_message_id
      || this.messageIds.has(String(message.id))
    ) return;
    const emptyState = this.elements.messages.querySelector(".empty-state");
    if (emptyState) emptyState.remove();
    this.messageIds.add(String(message.id));

    const username = message.profiles?.username || "Group member";
    const article = document.createElement("article");
    article.className = "message";
    article.dataset.messageId = String(message.id);
    article.dataset.channelId = message.channel_id;
    article.dataset.messageContent = message.content || this.getAttachmentCaption(message);
    const avatar = document.createElement("button");
    avatar.type = "button";
    avatar.className = "avatar profile-trigger";
    avatar.dataset.profileUserId = message.user_id;
    avatar.setAttribute("aria-label", `View ${username}'s profile`);
    avatar.textContent = this.initials(username);
    this.setAvatar(avatar, message.profiles?.avatar_path);
    const content = document.createElement("div");
    content.className = "message-main";
    const meta = document.createElement("div");
    meta.className = "message-meta";
    const name = document.createElement("button");
    name.type = "button";
    name.className = "message-name profile-trigger";
    name.dataset.profileUserId = message.user_id;
    name.setAttribute("aria-label", `View ${username}'s profile`);
    name.textContent = username;
    const time = document.createElement("time");
    time.className = "message-time";
    time.dateTime = message.created_at;
    time.textContent = this.formatTime(message.created_at);
    const text = document.createElement("p");
    text.className = "message-text";
    const visualType = this.getVisualAttachmentType(message);
    const isMediaOnly = visualType && (
      !message.content
      || message.content === message.attachment_name
      || /^shared (a )?(image|video|file)$/i.test(message.content)
    );
    if (!isMediaOnly) this.appendMessageLinks(text, message.content || "");
    meta.append(name, time);
    content.append(meta, text);
    if (message.profiles?.custom_status) {
      const status = document.createElement("span");
      status.className = "message-custom-status";
      status.textContent = message.profiles.custom_status;
      meta.append(status);
    }
    if (message.attachment_path) this.renderAttachment(content, message);
    const reactions = document.createElement("div");
    reactions.className = "message-reactions";
    reactions.setAttribute("aria-label", "Message reactions");
    const reactionList = document.createElement("div");
    reactionList.className = "reaction-list";
    const reactionToggle = document.createElement("button");
    reactionToggle.type = "button";
    reactionToggle.className = "message-toolbar-button reaction-picker-toggle";
    reactionToggle.dataset.reactionPickerToggle = "true";
    reactionToggle.setAttribute("aria-label", "React to message");
    reactionToggle.setAttribute("aria-expanded", "false");
    reactionToggle.title = "React";
    reactionToggle.textContent = "☺ React";
    const picker = document.createElement("div");
    picker.className = "emoji-picker";
    picker.id = `reaction-picker-${message.id}`;
    reactionToggle.setAttribute("aria-controls", picker.id);
    picker.hidden = true;
    picker.setAttribute("role", "group");
    picker.setAttribute("aria-label", "Choose a reaction");
    for (const emoji of ["😂", "❤️", "👍", "🔥"]) {
      const option = document.createElement("button");
      option.type = "button";
      option.className = "reaction-button";
      option.dataset.reaction = emoji;
      option.setAttribute("aria-label", `React with ${emoji}`);
      option.textContent = emoji;
      picker.append(option);
    }
    reactions.append(reactionList, picker);
    const replyPreview = document.createElement("div");
    replyPreview.className = "reply-preview";
    const toolbar = document.createElement("div");
    toolbar.className = "message-toolbar";
    toolbar.append(reactionToggle);
    const reply = document.createElement("button");
    reply.type = "button";
    reply.className = "message-toolbar-button";
    reply.dataset.messageAction = "reply";
    reply.textContent = "Reply";
    toolbar.append(reply);
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "message-toolbar-button";
    copy.dataset.messageAction = "copy";
    copy.textContent = "Copy";
    toolbar.append(copy);
    if (this.currentUserRole === "admin" || this.currentUserRole === "moderator") {
      const pin = document.createElement("button");
      pin.type = "button";
      pin.className = "message-toolbar-button";
      pin.dataset.messageAction = "pin";
      pin.textContent = message.is_pinned ? "Unpin" : "Pin";
      toolbar.append(pin);
    }
    const more = document.createElement("button");
    more.type = "button";
    more.className = "message-toolbar-button message-more-toggle";
    more.dataset.messageAction = "more";
    more.setAttribute("aria-label", "More message options");
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-expanded", "false");
    more.textContent = "•••";
    const moreMenu = document.createElement("div");
    moreMenu.className = "message-more-menu";
    moreMenu.setAttribute("role", "menu");
    moreMenu.hidden = true;
    const copyLink = document.createElement("button");
    copyLink.type = "button";
    copyLink.className = "message-more-item";
    copyLink.dataset.messageAction = "copy-link";
    copyLink.setAttribute("role", "menuitem");
    copyLink.textContent = "Copy message link";
    moreMenu.append(copyLink);
    toolbar.append(more, moreMenu);
    article.addEventListener("click", (event) => this.handleMessageAction(event));
    content.append(reactions, replyPreview);
    article.append(avatar, content, toolbar);
    if (prepend) {
      const oldestArticle = this.elements.messages.querySelector("article[data-message-id]");
      if (oldestArticle) oldestArticle.before(article);
      else this.elements.messages.append(article);
    } else {
      this.elements.messages.append(article);
      this.elements.messages.scrollTop = this.elements.messages.scrollHeight;
    }
    this.renderReactionButtons(article, []);
  }

  appendMessageLinks(element, content) {
    const text = String(content || "");
    const urlPattern = /https?:\/\/[^\s<>]+/gi;
    let offset = 0;
    let match;
    while ((match = urlPattern.exec(text))) {
      const rawUrl = match[0];
      const url = rawUrl.replace(/[),.!?;:]+$/, "");
      const punctuation = rawUrl.slice(url.length);
      if (!url) continue;
      element.append(document.createTextNode(text.slice(offset, match.index)));
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("Unsupported link protocol.");
        const anchor = document.createElement("a");
        anchor.href = parsed.href;
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
        anchor.textContent = url;
        element.append(anchor, document.createTextNode(punctuation));
        const preview = document.createElement("a");
        preview.className = "link-preview";
        preview.href = parsed.href;
        preview.target = "_blank";
        preview.rel = "noopener noreferrer";
        const host = document.createElement("strong");
        host.textContent = parsed.hostname;
        const address = document.createElement("span");
        address.textContent = url;
        preview.append(host, address);
        element.append(document.createElement("br"), preview);
      } catch {
        element.append(document.createTextNode(rawUrl));
      }
      offset = match.index + rawUrl.length;
    }
    element.append(document.createTextNode(text.slice(offset)));
  }

  setAvatar(element, path) {
    const url = path ? this.chatService.getAvatarUrl(path) : null;
    if (!url) return;
    const image = document.createElement("img");
    image.src = url;
    image.alt = "";
    image.loading = "lazy";
    element.replaceChildren(image);
  }

  getVisualAttachmentType(item) {
    const mimeType = item?.attachment_mime_type || "";
    const name = (item?.attachment_name || "").toLowerCase();
    if (mimeType.startsWith("video/") || /\.(mp4|webm|mov|m4v|avi|mkv)$/.test(name)) return "Video";
    if (mimeType.startsWith("image/") || /\.(webp|png|jpe?g|gif|bmp|avif|heic)$/.test(name)) return "Image";
    return null;
  }

  getAttachmentCaption(item) {
    const visualType = this.getVisualAttachmentType(item);
    if (!visualType) return item?.content || item?.attachment_name || "Shared a file";
    const content = (item?.content || "").trim();
    const name = (item?.attachment_name || "").trim();
    if (!content || content === name || /^shared (a )?(image|video|file)$/i.test(content)) {
      return visualType;
    }
    return content;
  }

  formatFileSize(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return "";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  renderAttachment(container, item) {
    const wrapper = document.createElement("div");
    wrapper.className = "message-attachment";
    const loading = document.createElement("span");
    loading.className = "attachment-loading";
    const visualType = this.getVisualAttachmentType(item);
    loading.textContent = visualType ? `Loading ${visualType.toLowerCase()}…` : `Loading ${item.attachment_name || "attachment"}…`;
    wrapper.append(loading);
    container.append(wrapper);
    this.chatService.getAttachmentUrl(item.attachment_path).then((url) => {
      const mimeType = item.attachment_mime_type || "";
      if (mimeType.startsWith("image/")) {
        const link = document.createElement("a");
        link.href = url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        const image = document.createElement("img");
        image.src = url;
        image.alt = visualType ? `${visualType} attachment` : (item.attachment_name || "Shared image");
        image.loading = "lazy";
        link.append(image);
        wrapper.replaceChildren(link);
      } else if (mimeType.startsWith("video/")) {
        const video = document.createElement("video");
        video.src = url;
        video.controls = true;
        video.preload = "metadata";
        video.setAttribute("aria-label", visualType ? "Shared video" : (item.attachment_name || "Shared video"));
        wrapper.replaceChildren(video);
      } else {
        const link = document.createElement("a");
        link.href = url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = item.attachment_name || "Download shared file";
        wrapper.replaceChildren(link);
      }
    }).catch((error) => {
      loading.textContent = visualType
        ? `Could not load ${visualType.toLowerCase()}.`
        : `Could not load ${item.attachment_name || "attachment"}.`;
      this.showToast(`Could not load attachment: ${error.message}`, true);
    });
  }

  renderReactionButtons(article, reactions) {
    const container = article.querySelector(".reaction-list");
    if (!container) return;
    const reactionMap = new Map();
    for (const reaction of reactions) {
      const value = reactionMap.get(reaction.emoji) || { count: 0, mine: false };
      value.count += 1;
      value.mine ||= reaction.user_id === this.currentUserId;
      reactionMap.set(reaction.emoji, value);
    }
    container.replaceChildren();
    for (const emoji of ["😂", "❤️", "👍", "🔥"]) {
      const value = reactionMap.get(emoji) || { count: 0, mine: false };
      if (value.count === 0) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.className = `reaction-button${value.mine ? " is-selected" : ""}`;
      button.dataset.reaction = emoji;
      button.setAttribute("aria-pressed", String(value.mine));
      button.setAttribute("aria-label", `${emoji}, ${value.count} reactions`);
      button.textContent = `${emoji} ${value.count || ""}`.trim();
      container.append(button);
    }
  }

  async refreshMessageReactions() {
    const articles = [...this.elements.messages.querySelectorAll("article[data-message-id]")];
    if (articles.length === 0) return;
    const ids = articles.map((article) => article.dataset.messageId);
    const reactions = await this.chatService.getReactions(ids);
    const grouped = new Map();
    for (const reaction of reactions) {
      const key = String(reaction.message_id);
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(reaction);
    }
    for (const article of articles) {
      this.renderReactionButtons(article, grouped.get(article.dataset.messageId) || []);
    }
  }

  async refreshMessageReplyPreviews() {
    const articles = [...this.elements.messages.querySelectorAll("article[data-message-id]")];
    if (articles.length === 0) return;
    const replies = await this.chatService.getRecentReplies(articles.map((article) => article.dataset.messageId));
    const grouped = new Map();
    for (const reply of replies) {
      const key = String(reply.parent_message_id);
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(reply);
    }
    for (const article of articles) {
      const parentId = article.dataset.messageId;
      const childReplies = grouped.get(parentId) || [];
      const button = article.querySelector("[data-message-action='reply']");
      const preview = article.querySelector(".reply-preview");
      if (button) button.textContent = childReplies.length ? `Replies (${childReplies.length})` : "Reply";
      if (!preview) continue;
      preview.replaceChildren();
      for (const reply of childReplies.slice(0, 2).reverse()) {
        const line = document.createElement("p");
        const author = document.createElement("button");
        author.type = "button";
        author.className = "profile-name profile-trigger";
        author.dataset.profileUserId = reply.user_id;
        author.setAttribute("aria-label", `View ${reply.profiles?.username || "Member"}'s profile`);
        author.textContent = reply.profiles?.username || "Member";
        const text = document.createElement("span");
        text.textContent = reply.content || "Shared a file";
        line.append(author, text);
        preview.append(line);
      }
    }
  }

  async copyToClipboard(text) {
    if (!window.isSecureContext || !navigator.clipboard?.writeText) {
      throw new Error("Clipboard access requires a secure page and browser support.");
    }
    await navigator.clipboard.writeText(text);
  }

  async handleMessageAction(event) {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest("button[data-message-action], button[data-reaction], button[data-reaction-picker-toggle]");
    if (!button) return;
    const article = button.closest("article[data-message-id]");
    const messageId = article?.dataset.messageId;
    if (!messageId) return;
    try {
      if (button.dataset.messageAction === "more") {
        const menu = article.querySelector(".message-more-menu");
        const shouldOpen = menu.hidden;
        this.elements.messages.querySelectorAll(".message-more-menu").forEach((entry) => { entry.hidden = true; });
        this.elements.messages.querySelectorAll(".message-more-toggle").forEach((entry) => entry.setAttribute("aria-expanded", "false"));
        menu.hidden = !shouldOpen;
        button.setAttribute("aria-expanded", String(shouldOpen));
      } else if (button.dataset.messageAction === "copy") {
        if (!article.dataset.messageContent) throw new Error("This message has no text to copy.");
        await this.copyToClipboard(article.dataset.messageContent);
        this.showToast("Message text copied.");
      } else if (button.dataset.messageAction === "copy-link") {
        const url = new URL(window.location.href);
        url.searchParams.set("channel", article.dataset.channelId);
        url.hash = `message-${messageId}`;
        await this.copyToClipboard(url.toString());
        article.querySelector(".message-more-menu").hidden = true;
        article.querySelector(".message-more-toggle").setAttribute("aria-expanded", "false");
        this.showToast("Message link copied.");
      } else if (button.dataset.messageAction === "reply") {
        await this.openThread(messageId);
      } else if (button.dataset.messageAction === "pin") {
        await this.chatService.setPinned(messageId, button.textContent === "Pin");
        await Promise.all([this.loadMessages(), this.loadPinnedMessages()]);
        this.showToast(button.textContent === "Pin" ? "Message pinned." : "Message unpinned.");
      } else if (button.dataset.reactionPickerToggle) {
        const picker = article.querySelector(".emoji-picker");
        picker.hidden = !picker.hidden;
        button.setAttribute("aria-expanded", String(!picker.hidden));
      } else if (button.dataset.reaction) {
        await this.chatService.toggleReaction(messageId, button.dataset.reaction, this.currentUserId);
        article.querySelector(".emoji-picker").hidden = true;
        article.querySelector(".reaction-picker-toggle").setAttribute("aria-expanded", "false");
        await this.refreshMessageReactions();
      }
    } catch (error) {
      this.showToast(error.message, true);
    }
  }

  async handleChannelSearch(event) {
    event.preventDefault();
    const keyword = this.elements.channelSearchInput.value.trim();
    if (!keyword || !this.currentChannelId) return;
    const submit = this.elements.channelSearchForm.querySelector('button[type="submit"]');
    submit.disabled = true;
    this.elements.channelSearchResults.replaceChildren();
    const loading = document.createElement("p");
    loading.className = "channel-search-empty";
    loading.textContent = "Searching this channel…";
    this.elements.channelSearchResults.append(loading);
    try {
      const results = await this.chatService.searchChannelMessages(this.currentChannelId, keyword);
      this.renderChannelSearchResults(results);
    } catch (error) {
      this.elements.channelSearchResults.replaceChildren();
      this.showToast(`Could not search this channel: ${error.message}`, true);
    } finally {
      submit.disabled = false;
    }
  }

  renderChannelSearchResults(results) {
    this.elements.channelSearchResults.replaceChildren();
    if (!results.length) {
      const empty = document.createElement("p");
      empty.className = "channel-search-empty";
      empty.textContent = "No messages found in this channel.";
      this.elements.channelSearchResults.append(empty);
      return;
    }
    for (const result of results) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "channel-search-result";
      button.dataset.searchMessageId = String(result.id);
      button.dataset.searchChannelId = result.channel_id;
      const meta = document.createElement("span");
      meta.textContent = `${result.profiles?.username || "Member"} · ${this.formatDateTime(result.created_at)}`;
      const content = document.createElement("p");
      content.textContent = this.getAttachmentCaption(result);
      button.append(meta, content);
      this.elements.channelSearchResults.append(button);
    }
  }

  async handleChannelSearchResult(event) {
    if (!(event.target instanceof Element)) return;
    const result = event.target.closest("button[data-search-message-id]");
    if (!result) return;
    try {
      const url = new URL(window.location.href);
      url.searchParams.set("channel", result.dataset.searchChannelId);
      url.hash = `message-${result.dataset.searchMessageId}`;
      window.history.replaceState(window.history.state, "", url);
      this.closeChannelSearch();
      this.showView("chat");
      this.elements.channelSelect.value = result.dataset.searchChannelId;
      this.setCurrentChannel(result.dataset.searchChannelId);
      await this.loadMessages();
    } catch (error) {
      this.showToast(`Could not open the search result: ${error.message}`, true);
    }
  }

  openChannelSearch() {
    if (!this.currentChannelId) {
      this.showToast("Choose a channel before searching.", true);
      return;
    }
    const channel = this.channels.find((entry) => entry.id === this.currentChannelId);
    this.elements.channelSearchTitle.textContent = `Search #${channel?.name || "channel"}`;
    this.elements.channelSearchInput.value = "";
    this.elements.channelSearchResults.replaceChildren();
    this.elements.channelSearchOverlay.hidden = false;
    this.elements.channelSearchInput.focus();
  }

  closeChannelSearch() {
    if (this.elements.channelSearchOverlay.hidden) return;
    this.elements.channelSearchOverlay.hidden = true;
    this.elements.channelSearchButton.focus();
  }

  async handleIncomingMessage(message) {
    if (!message) return;
    if (message.parent_message_id) {
      if (String(message.parent_message_id) === String(this.currentThreadMessage?.id)) {
        await this.loadThreadReplies();
      }
      if (message.channel_id === this.currentChannelId) await this.refreshMessageReplyPreviews();
      return;
    }
    if (message.channel_id !== this.currentChannelId) return;
    const existing = [...this.elements.messages.querySelectorAll("[data-message-id]")]
      .find((entry) => entry.dataset.messageId === String(message.id));
    const pinButton = existing?.querySelector("[data-message-action='pin']");
    if (pinButton) pinButton.textContent = message.is_pinned ? "Unpin" : "Pin";
    this.renderMessage(message);
    await Promise.all([
      this.refreshMessageReactions(),
      this.refreshMessageReplyPreviews(),
      this.loadPinnedMessages(),
    ]);
  }

  async loadPinnedMessages() {
    const channelId = this.currentChannelId;
    if (!channelId) return;
    const messages = await this.chatService.getPinnedMessages(channelId);
    if (channelId !== this.currentChannelId) return;
    this.elements.pinnedMessages.replaceChildren();
    this.elements.pinnedMessages.hidden = messages.length === 0;
    if (!messages.length) return;
    const heading = document.createElement("strong");
    heading.textContent = "Pinned messages";
    this.elements.pinnedMessages.append(heading);
    for (const message of messages) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "pinned-message";
      button.dataset.pinnedMessageId = String(message.id);
      const title = document.createElement("span");
      title.textContent = message.profiles?.username || "Member";
      const preview = document.createElement("span");
      preview.textContent = this.getAttachmentCaption(message);
      button.append(title, preview);
      this.elements.pinnedMessages.append(button);
    }
  }

  async handlePinnedMessageAction(event) {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest("button[data-pinned-message-id]");
    if (!button) return;
    const message = [...this.elements.messages.querySelectorAll("[data-message-id]")]
      .find((entry) => entry.dataset.messageId === button.dataset.pinnedMessageId);
    if (message) {
      message.scrollIntoView({ behavior: "smooth", block: "center" });
      message.classList.add("is-highlighted");
      window.setTimeout(() => message.classList.remove("is-highlighted"), 1600);
    } else {
      this.showToast("This pinned message is not in the latest 100 messages. Scroll back through the channel to find it.");
    }
  }

  async openThread(messageId) {
    const message = await this.chatService.getMessage(messageId);
    this.currentThreadMessage = message;
    this.elements.threadTitle.textContent = `Replies to ${message.profiles?.username || "member"}`;
    this.elements.threadParentPreview.replaceChildren();
    const parentText = document.createElement("p");
    const parentCaption = this.getVisualAttachmentType(message)
      ? this.getAttachmentCaption(message)
      : (message.content || message.attachment_name || "Shared a file");
    this.appendMessageLinks(parentText, parentCaption);
    this.elements.threadParentPreview.append(parentText);
    if (message.attachment_path) this.renderAttachment(this.elements.threadParentPreview, message);
    this.elements.threadOverlay.hidden = false;
    await this.loadThreadReplies();
    this.elements.threadInput.focus();
  }

  async loadThreadReplies() {
    if (!this.currentThreadMessage) return;
    const parentId = this.currentThreadMessage.id;
    const replies = await this.chatService.getReplies(parentId);
    if (String(parentId) !== String(this.currentThreadMessage?.id)) return;
    this.elements.threadMessages.replaceChildren();
    if (replies.length === 0) {
      const empty = document.createElement("p");
      empty.className = "thread-empty";
      empty.textContent = "No replies yet. Start the thread.";
      this.elements.threadMessages.append(empty);
      return;
    }
    for (const reply of replies) {
      const item = document.createElement("article");
      item.className = "thread-reply";
      const author = document.createElement("button");
      author.type = "button";
      author.className = "profile-name profile-trigger";
      author.dataset.profileUserId = reply.user_id;
      author.setAttribute("aria-label", `View ${reply.profiles?.username || "Member"}'s profile`);
      author.textContent = reply.profiles?.username || "Member";
      const body = document.createElement("p");
      this.appendMessageLinks(body, reply.content || "");
      const time = document.createElement("time");
      time.dateTime = reply.created_at;
      time.textContent = this.formatTime(reply.created_at);
      item.append(author, time, body);
      if (reply.attachment_path) this.renderAttachment(item, reply);
      this.elements.threadMessages.append(item);
    }
    this.elements.threadMessages.scrollTop = this.elements.threadMessages.scrollHeight;
  }

  async handleThreadSubmit(event) {
    event.preventDefault();
    const message = this.currentThreadMessage;
    const content = this.elements.threadInput.value.trim();
    if (!message || !content) return;
    const submit = this.elements.threadForm.querySelector("button[type='submit']");
    submit.disabled = true;
    try {
      await this.chatService.sendMessage(content, message.channel_id, message.id);
      this.elements.threadInput.value = "";
      await this.loadThreadReplies();
    } catch (error) {
      this.showToast(error.message, true);
    } finally {
      submit.disabled = false;
    }
  }

  showEmptyState() {
    const state = document.createElement("div");
    state.className = "empty-state";
    state.innerHTML = '<span class="empty-state-mark" aria-hidden="true">✳</span><h2>It’s a little quiet in here.</h2><p>Every great conversation starts somewhere. Say hello and make yourself at home.</p>';
    this.elements.messages.append(state);
  }

  renderMembers(profiles, presenceData) {
    const visibleProfiles = this.currentUserRole === "user"
      ? profiles.filter((profile) => profile.role === "user")
      : profiles;
    const presenceStatuses = presenceData instanceof Map
      ? presenceData
      : new Map(Array.from(presenceData || [], (userId) => [userId, { state: "online" }]));
    this.elements.memberCount.textContent = String(visibleProfiles.length);
    this.elements.channelMemberCount.textContent = String(profiles.length);
    this.elements.membersList.replaceChildren();
    const targets = profiles.filter((profile) => profile.user_id !== this.currentUserId);
    for (const select of [this.elements.moderationTarget, this.elements.roleTarget]) {
      const selectedTarget = select.value;
      select.replaceChildren();
      const placeholder = document.createElement("option");
      placeholder.value = "";
      placeholder.textContent = "Choose a member";
      select.append(placeholder);
      for (const profile of targets) {
        const option = document.createElement("option");
        option.value = profile.user_id;
        option.textContent = `${profile.username} (${profile.role})`;
        select.append(option);
      }
      if (targets.some((profile) => profile.user_id === selectedTarget)) select.value = selectedTarget;
    }
    const selectedDirectTarget = this.elements.directMessageTarget.value;
    this.elements.directMessageTarget.replaceChildren();
    const directPlaceholder = document.createElement("option");
    directPlaceholder.value = "";
    directPlaceholder.textContent = "Choose a member";
    this.elements.directMessageTarget.append(directPlaceholder);
    for (const profile of visibleProfiles.filter((entry) => entry.user_id !== this.currentUserId)) {
      const option = document.createElement("option");
      option.value = profile.user_id;
      option.textContent = profile.username;
      this.elements.directMessageTarget.append(option);
    }
    if (visibleProfiles.some((profile) => profile.user_id === selectedDirectTarget)) {
      this.elements.directMessageTarget.value = selectedDirectTarget;
    }
    const selectedRoleProfile = targets.find((profile) => profile.user_id === this.elements.roleTarget.value);
    if (selectedRoleProfile) this.elements.roleSelect.value = selectedRoleProfile.role;
    if (visibleProfiles.length === 0) {
      const empty = document.createElement("span");
      empty.className = "members-empty";
      empty.textContent = this.currentUserId ? "No members with the user role" : "Sign in to see members";
      this.elements.membersList.append(empty);
      return;
    }

    for (const profile of visibleProfiles) {
      const presence = presenceStatuses.get(profile.user_id);
      const isOnline = presence?.state === "online";
      const isIdle = presence?.state === "idle";
      const member = document.createElement("article");
      member.className = "member member-card";
      member.dataset.memberId = profile.user_id;
      member.setAttribute("aria-label", `${profile.username}: ${isOnline ? "online" : isIdle ? "idle" : "offline"}`);
      const identity = document.createElement("div");
      identity.className = "member-identity";
      const avatar = document.createElement("button");
      avatar.type = "button";
      avatar.className = "avatar profile-trigger";
      avatar.dataset.profileUserId = profile.user_id;
      avatar.setAttribute("aria-label", `View ${profile.username}'s profile`);
      avatar.textContent = this.initials(profile.username);
      this.setAvatar(avatar, profile.avatar_path);
      const dot = document.createElement("span");
      dot.className = `status-dot${isOnline ? " is-online" : isIdle ? " is-idle" : ""}`;
      dot.setAttribute("aria-hidden", "true");
      const name = document.createElement("button");
      name.type = "button";
      name.className = "member-name profile-trigger";
      name.dataset.profileUserId = profile.user_id;
      name.setAttribute("aria-label", `View ${profile.username}'s profile`);
      name.textContent = profile.username;
      const memberCopy = document.createElement("div");
      memberCopy.className = "member-copy";
      const nameLine = document.createElement("div");
      nameLine.className = "member-name-line";
      nameLine.append(dot, name);
      memberCopy.append(nameLine);
      if (profile.role !== "user") {
        const role = document.createElement("span");
        role.className = "member-role";
        role.textContent = profile.role;
        memberCopy.append(role);
      }
      if (profile.bio) {
        const bio = document.createElement("span");
        bio.className = "member-bio";
        bio.textContent = profile.bio;
        memberCopy.append(bio);
      }
      if (profile.custom_status) {
        const customStatus = document.createElement("span");
        customStatus.className = "member-custom-status";
        customStatus.textContent = profile.custom_status;
        memberCopy.append(customStatus);
      }
      const lastActiveAt = presence?.lastActiveAt || profile.last_active_at;
      const activity = document.createElement("span");
      activity.className = "member-activity";
      activity.textContent = isOnline
        ? "Online"
        : isIdle
          ? "Idle"
          : lastActiveAt
            ? `Last active ${this.formatDateTime(lastActiveAt)}`
            : "Offline";
      memberCopy.append(activity);
      identity.append(avatar, memberCopy);
      member.append(identity);
      if (profile.user_id !== this.currentUserId) {
        const actions = document.createElement("div");
        actions.className = "member-actions";
        const dmButton = document.createElement("button");
        dmButton.type = "button";
        dmButton.className = "secondary-button";
        dmButton.dataset.memberAction = "dm";
        dmButton.textContent = "Message";
        dmButton.disabled = this.socialState.blockedIds.has(profile.user_id);
        const friendButton = document.createElement("button");
        friendButton.type = "button";
        friendButton.className = "secondary-button";
        friendButton.dataset.memberAction = "friend";
        friendButton.textContent = this.socialState.friendIds.has(profile.user_id) ? "Remove friend" : "Add friend";
        const blockButton = document.createElement("button");
        blockButton.type = "button";
        blockButton.className = "secondary-button";
        blockButton.dataset.memberAction = "block";
        blockButton.textContent = this.socialState.blockedIds.has(profile.user_id) ? "Unblock" : "Block";
        actions.append(dmButton, friendButton, blockButton);
        member.append(actions);
      }
      this.elements.membersList.append(member);
    }
  }

  handleProfileTrigger(event) {
    if (!(event.target instanceof Element)) return;
    const trigger = event.target.closest("button[data-profile-user-id]");
    if (trigger) this.openMemberProfile(trigger.dataset.profileUserId, trigger);
  }

  openMemberProfile(userId, trigger = null) {
    const profile = this.profiles.find((entry) => entry.user_id === userId);
    if (!profile) {
      this.showToast("This member's profile is unavailable.", true);
      return;
    }
    const statuses = this.chatService.getPresenceStatuses();
    const presence = statuses instanceof Map
      ? statuses.get(userId)
      : statuses?.has(userId)
        ? { state: "online" }
        : null;
    const activity = presence?.state === "online" ? "Online" : presence?.state === "idle" ? "Idle" : "Offline";
    const permissions = {
      admin: "Manage channels, accounts, roles, and workspace moderation.",
      moderator: "Edit or delete channels, pin messages, and moderate members.",
      user: "Chat, join voice, and send private messages.",
    }[profile.role] || "Workspace member.";
    this.profileReturnFocus = trigger;
    this.elements.memberProfileAvatar.textContent = this.initials(profile.username);
    this.setAvatar(this.elements.memberProfileAvatar, profile.avatar_path);
    this.elements.memberProfileName.textContent = profile.username;
    this.elements.memberProfileStatus.textContent = profile.custom_status
      ? `${activity} · ${profile.custom_status}`
      : activity;
    this.elements.memberProfileRole.textContent = profile.role === "user" ? "Member" : profile.role;
    this.elements.memberProfileBio.textContent = profile.bio || "No bio added.";
    this.elements.memberProfileJoined.textContent = profile.created_at
      ? new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(profile.created_at))
      : "Unknown";
    this.elements.memberProfilePermissions.textContent = permissions;
    this.elements.memberProfileMessage.dataset.profileUserId = userId;
    this.elements.memberProfileMessage.hidden = userId === this.currentUserId;
    this.elements.memberProfileMessage.disabled = this.socialState.blockedIds.has(userId);
    this.elements.memberProfileOverlay.hidden = false;
    this.elements.memberProfileClose.focus();
  }

  closeMemberProfile() {
    if (this.elements.memberProfileOverlay.hidden) return;
    this.elements.memberProfileOverlay.hidden = true;
    if (this.profileReturnFocus?.isConnected) this.profileReturnFocus.focus();
    this.profileReturnFocus = null;
  }

  async messageFromMemberProfile() {
    const targetUserId = this.elements.memberProfileMessage.dataset.profileUserId;
    if (!targetUserId) return;
    this.closeMemberProfile();
    try {
      await this.startDirectConversation(targetUserId);
    } catch (error) {
      this.showToast(error.message, true);
    }
  }

  async startDirectConversation(targetUserId) {
    const conversationId = await this.chatService.getOrCreateDirectConversation(targetUserId);
    await this.openDirectConversation(conversationId, targetUserId);
    this.showView("inbox");
    await this.loadDirectConversations();
  }

  updateTypingIndicator(usernames) {
    const indicator = this.elements.typingIndicator;
    if (usernames.length === 0) {
      indicator.hidden = true;
      indicator.textContent = "";
      return;
    }

    indicator.hidden = false;
    indicator.textContent = `${usernames.join(", ")} ${usernames.length === 1 ? "is" : "are"} typing…`;
  }

  async handleMemberAction(event) {
    if (!(event.target instanceof Element)) return;
    const profileTrigger = event.target.closest("button[data-profile-user-id]");
    if (profileTrigger) {
      this.openMemberProfile(profileTrigger.dataset.profileUserId, profileTrigger);
      return;
    }
    const button = event.target.closest("button[data-member-action]");
    const member = button?.closest("[data-member-id]");
    const targetUserId = member?.dataset.memberId;
    if (!button || !targetUserId) return;
    try {
      if (button.dataset.memberAction === "dm") {
        await this.startDirectConversation(targetUserId);
      } else if (button.dataset.memberAction === "friend") {
        const adding = !this.socialState.friendIds.has(targetUserId);
        await this.chatService.setFriend(targetUserId, adding);
        await this.refreshSocialFeatures();
        this.showToast(adding ? "Friend added." : "Friend removed.");
      } else if (button.dataset.memberAction === "block") {
        const blocking = !this.socialState.blockedIds.has(targetUserId);
        if (blocking && !window.confirm("Block this member? You will no longer be able to message each other.")) return;
        await this.chatService.setBlocked(targetUserId, blocking);
        if (blocking && this.currentConversationOtherUserId === targetUserId) {
          this.currentConversationId = null;
          this.currentConversationOtherUserId = null;
          this.clearSelectedAttachment("direct");
          this.elements.directMessageInput.disabled = true;
          this.elements.directAttachmentButton.disabled = true;
          this.elements.directSendButton.disabled = true;
          this.elements.directMessages.replaceChildren();
          this.elements.directMessageTitle.textContent = "Choose a conversation";
          this.elements.directMessageSubtitle.textContent = "Direct messages are private to their participants.";
        }
        await this.refreshSocialFeatures();
        await this.loadDirectConversations();
        this.showToast(blocking ? "Member blocked." : "Member unblocked.");
      }
    } catch (error) {
      this.showToast(error.message, true);
    }
  }

  async refreshSocialFeatures() {
    if (!this.currentUserId) return;
    this.socialState = await this.chatService.getSocialState(this.currentUserId);
    this.renderMembers(this.profiles, this.chatService.getPresenceStatuses());
  }

  async handleProfileUpdate(event) {
    event.preventDefault();
    const username = this.elements.profileUsername.value.trim();
    const bio = this.elements.profileBio.value.trim();
    const customStatus = this.elements.profileStatus.value.trim();
    const avatarFile = this.elements.profileAvatarInput.files[0];
    const submit = this.elements.profileForm.querySelector("button[type='submit']");
    let uploadedAvatarPath = null;
    submit.disabled = true;
    try {
      if (avatarFile) uploadedAvatarPath = await this.chatService.uploadAvatar(avatarFile);
      const previousAvatarPath = this.currentAvatarPath;
      await this.chatService.saveProfile(
        username,
        bio,
        uploadedAvatarPath || this.currentAvatarPath,
        customStatus,
      );
      if (uploadedAvatarPath) {
        this.currentAvatarPath = uploadedAvatarPath;
        uploadedAvatarPath = null;
      }
      this.chatService.currentUsername = username;
      await this.chatService.updatePresence(this.activityStatus);
      await this.refreshProfiles();
      this.elements.sidebarName.textContent = username;
      this.elements.sidebarAvatar.textContent = this.initials(username);
      this.setAvatar(this.elements.sidebarAvatar, this.currentAvatarPath);
      this.elements.profileAvatarInput.value = "";
      if (this.currentAvatarPath !== previousAvatarPath && previousAvatarPath) {
        try {
          await this.chatService.removeAvatar(previousAvatarPath);
        } catch (error) {
          this.showToast(`Profile saved, but the previous avatar could not be removed: ${error.message}`, true);
          return;
        }
      }
      this.showToast("Profile updated.");
    } catch (error) {
      let failureMessage = error.message;
      if (uploadedAvatarPath) {
        try {
          await this.chatService.removeAvatar(uploadedAvatarPath);
        } catch (cleanupError) {
          failureMessage += ` The uploaded avatar could not be removed: ${cleanupError.message}`;
        }
      }
      this.showToast(failureMessage, true);
    } finally {
      submit.disabled = false;
    }
  }

  async loadDirectConversations() {
    if (!this.currentUserId) return;
    const conversations = await this.chatService.getDirectConversations();
    this.elements.conversationList.replaceChildren();
    const available = conversations.filter((conversation) => {
      const otherId = conversation.user_a === this.currentUserId ? conversation.user_b : conversation.user_a;
      return !this.socialState.blockedIds.has(otherId);
    });
    if (!available.length) {
      const empty = document.createElement("p");
      empty.className = "conversation-empty";
      empty.textContent = "No conversations yet.";
      this.elements.conversationList.append(empty);
      return;
    }
    for (const conversation of available) {
      const otherId = conversation.user_a === this.currentUserId ? conversation.user_b : conversation.user_a;
      const profile = this.profiles.find((entry) => entry.user_id === otherId);
      const button = document.createElement("button");
      button.type = "button";
      button.className = "conversation-item";
      button.dataset.conversationId = conversation.id;
      button.dataset.otherUserId = otherId;
      const title = document.createElement("strong");
      title.textContent = profile?.username || "Member";
      const timestamp = document.createElement("span");
      timestamp.textContent = this.formatDateTime(conversation.updated_at || conversation.created_at);
      button.append(title, timestamp);
      this.elements.conversationList.append(button);
    }
  }

  async handleConversationAction(event) {
    if (!(event.target instanceof Element)) return;
    const conversation = event.target.closest("button[data-conversation-id]");
    if (!conversation) return;
    try {
      await this.openDirectConversation(conversation.dataset.conversationId, conversation.dataset.otherUserId);
    } catch (error) {
      this.showToast(error.message, true);
    }
  }

  async startDirectMessage() {
    const targetUserId = this.elements.directMessageTarget.value;
    if (!targetUserId) {
      this.showToast("Choose a member first.", true);
      return;
    }
    try {
      const conversationId = await this.chatService.getOrCreateDirectConversation(targetUserId);
      await this.openDirectConversation(conversationId, targetUserId);
      await this.loadDirectConversations();
    } catch (error) {
      this.showToast(error.message, true);
    }
  }

  async openDirectConversation(conversationId, otherUserId) {
    this.currentConversationId = conversationId;
    this.currentConversationOtherUserId = otherUserId;
    const profile = this.profiles.find((entry) => entry.user_id === otherUserId);
    this.elements.directMessageTitle.textContent = profile?.username || "Direct message";
    this.elements.directMessageSubtitle.textContent = profile?.custom_status || "Private conversation";
    this.elements.directMessageInput.disabled = false;
    this.elements.directAttachmentButton.disabled = false;
    this.elements.directSendButton.disabled = !this.elements.directMessageInput.value.trim()
      && !this.selectedDirectAttachment;
    await this.loadDirectMessages(conversationId);
  }

  async loadDirectMessages(conversationId) {
    const messages = await this.chatService.getDirectMessages(conversationId);
    if (conversationId !== this.currentConversationId) return;
    this.elements.directMessages.replaceChildren();
    if (!messages.length) {
      const empty = document.createElement("p");
      empty.className = "conversation-empty";
      empty.textContent = "This is the beginning of your conversation.";
      this.elements.directMessages.append(empty);
      return;
    }
    for (const message of messages) this.renderDirectMessage(message);
    this.elements.directMessages.scrollTop = this.elements.directMessages.scrollHeight;
  }

  renderDirectMessage(message) {
    if (
      !message
      || message.conversation_id !== this.currentConversationId
      || this.elements.directMessages.querySelector(`[data-direct-message-id="${message.id}"]`)
    ) return;
    const item = document.createElement("article");
    item.className = `direct-message${message.sender_id === this.currentUserId ? " is-own-message" : ""}`;
    item.dataset.directMessageId = String(message.id);
    const meta = document.createElement("div");
    meta.className = "direct-message-meta";
    const author = document.createElement("button");
    author.type = "button";
    author.className = "profile-name profile-trigger";
    author.dataset.profileUserId = message.sender_id;
    author.setAttribute("aria-label", `View ${message.profiles?.username || "Member"}'s profile`);
    author.textContent = message.profiles?.username || "Member";
    const time = document.createElement("time");
    time.dateTime = message.created_at;
    time.textContent = this.formatTime(message.created_at);
    meta.append(author, time);
    const body = document.createElement("p");
    const visualType = this.getVisualAttachmentType(message);
    const isMediaOnly = visualType && (
      !message.content
      || message.content === message.attachment_name
      || /^shared (a )?(image|video|file)$/i.test(message.content)
    );
    if (!isMediaOnly) this.appendMessageLinks(body, message.content || "");
    item.append(meta, body);
    if (message.attachment_path) this.renderAttachment(item, message);
    this.elements.directMessages.append(item);
    this.elements.directMessages.scrollTop = this.elements.directMessages.scrollHeight;
  }

  async handleIncomingDirectMessage(message) {
    if (!message) return;
    if (message.conversation_id === this.currentConversationId) this.renderDirectMessage(message);
    else await this.loadDirectConversations();
  }

  async handleDirectMessageSubmit(event) {
    event.preventDefault();
    const content = this.elements.directMessageInput.value.trim();
    const file = this.selectedDirectAttachment;
    if (!this.currentConversationId || (!content && !file)) return;
    this.elements.directSendButton.disabled = true;
    let uploadedAttachment = null;
    try {
      if (file) uploadedAttachment = await this.chatService.uploadChatAttachment(file, "direct", this.currentConversationId);
      const message = await this.chatService.sendDirectMessage(content, this.currentConversationId, uploadedAttachment);
      uploadedAttachment = null;
      this.renderDirectMessage(message);
      this.elements.directMessageInput.value = "";
      this.clearSelectedAttachment("direct");
      this.loadDirectConversations().catch((error) => this.showToast(`Could not refresh conversations: ${error.message}`, true));
    } catch (error) {
      let failureMessage = error.message || "Direct message could not be sent.";
      if (uploadedAttachment) {
        try {
          await this.chatService.removeChatAttachment(uploadedAttachment.path);
        } catch (cleanupError) {
          failureMessage += ` The uploaded file could not be removed: ${cleanupError.message}`;
        }
      }
      this.showToast(failureMessage, true);
    } finally {
      this.elements.directSendButton.disabled = !this.currentConversationId
        || (!this.elements.directMessageInput.value.trim() && !this.selectedDirectAttachment);
    }
  }

  async loadNotifications(notifyNew = false) {
    if (!this.currentUserId) return;
    const notifications = await this.chatService.getNotifications();
    if (notifyNew) {
      const newItems = notifications.filter((item) => !this.notificationIds.has(String(item.id)));
      if (localStorage.getItem("gather-desktop-notifications") === "true"
        && "Notification" in window
        && Notification.permission === "granted") {
        for (const item of newItems) {
          const messageChannelId = item.messages?.channel_id;
          if (messageChannelId && this.isChannelNotificationsMuted(messageChannelId)) continue;
          new Notification(item.profiles?.username || "JellyFish", {
            body: `${item.kind === "reply" ? "Replied to your message" : "Mentioned you"}: ${item.content || ""}`,
          });
        }
      }
    }
    this.notificationIds = new Set(notifications.map((item) => String(item.id)));
    this.renderNotifications(notifications);
  }

  renderNotifications(notifications) {
    this.elements.notificationList.replaceChildren();
    const unreadCount = notifications.filter((item) => !item.read_at).length;
    this.elements.notificationCount.textContent = unreadCount > 99 ? "99+" : String(unreadCount);
    this.elements.notificationCount.hidden = unreadCount === 0;
    this.elements.markNotificationsRead.disabled = unreadCount === 0;
    if (!notifications.length) {
      const empty = document.createElement("p");
      empty.className = "notification-empty";
      empty.textContent = "You’re all caught up.";
      this.elements.notificationList.append(empty);
      return;
    }
    for (const notification of notifications) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `notification-item${notification.read_at ? "" : " is-unread"}`;
      button.dataset.notificationId = String(notification.id);
      button.dataset.messageId = notification.message_id ? String(notification.message_id) : "";
      button.dataset.directMessageId = notification.direct_message_id ? String(notification.direct_message_id) : "";
      const title = document.createElement("strong");
      title.textContent = `${notification.profiles?.username || "A member"} ${notification.kind === "reply" ? "replied to your message" : "mentioned you"}`;
      const content = document.createElement("span");
      content.textContent = notification.content || "";
      const time = document.createElement("time");
      time.dateTime = notification.created_at;
      time.textContent = this.formatDateTime(notification.created_at);
      button.append(title, content, time);
      this.elements.notificationList.append(button);
    }
  }

  async markAllNotificationsRead() {
    const ids = [...this.notificationIds];
    try {
      await this.chatService.markNotificationsRead(ids);
      await this.loadNotifications();
    } catch (error) {
      this.showToast(error.message, true);
    }
  }

  async handleNotificationAction(event) {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest("button[data-notification-id]");
    if (!button) return;
    try {
      await this.chatService.markNotificationsRead([button.dataset.notificationId]);
      if (button.dataset.messageId) {
        const message = await this.chatService.getMessage(button.dataset.messageId);
        this.showView("chat");
        this.elements.channelSelect.value = message.channel_id;
        this.setCurrentChannel(message.channel_id);
        await this.loadMessages();
      } else if (button.dataset.directMessageId) {
        const message = await this.chatService.getDirectMessage(button.dataset.directMessageId);
        const conversation = (await this.chatService.getDirectConversations())
          .find((entry) => entry.id === message.conversation_id);
        if (!conversation) throw new Error("This conversation is no longer available.");
        const otherId = conversation.user_a === this.currentUserId ? conversation.user_b : conversation.user_a;
        await this.openDirectConversation(message.conversation_id, otherId);
        this.showView("inbox");
      }
      await this.loadNotifications();
    } catch (error) {
      this.showToast(error.message, true);
    }
  }

  updateNotificationPermissionBanner() {
    const canUseNotifications = "Notification" in window && Notification.permission !== "denied";
    const alreadyEnabled = localStorage.getItem("gather-desktop-notifications") === "true"
      && "Notification" in window
      && Notification.permission === "granted";
    const dismissed = localStorage.getItem("jellyfish-notification-prompt-dismissed") === "true";
    this.elements.notificationPermissionBanner.hidden = !canUseNotifications || alreadyEnabled || dismissed;
    this.updateBrowserNotificationControls();
  }

  updateBrowserNotificationControls() {
    const supported = "Notification" in window;
    const enabled = supported
      && Notification.permission === "granted"
      && localStorage.getItem("gather-desktop-notifications") === "true";
    const blocked = supported && Notification.permission === "denied";
    this.elements.notificationPreferenceStatus.textContent = enabled
      ? "Browser alerts are on."
      : blocked
        ? "Browser alerts are blocked. Change this site's permission in browser settings."
        : supported
          ? "Browser alerts are off."
          : "This browser does not support desktop alerts.";
    this.elements.notificationPreferenceButton.textContent = enabled
      ? "Turn off browser alerts"
      : blocked
        ? "Blocked in browser settings"
        : "Enable browser alerts";
    this.elements.notificationPreferenceButton.disabled = !supported || blocked;
  }

  async enableBrowserNotifications() {
    if (!("Notification" in window)) throw new Error("This browser does not support desktop notifications.");
    if (!window.isSecureContext) throw new Error("Browser notifications require a secure page (HTTPS or localhost).");

    const permission = Notification.permission === "default"
      ? await Notification.requestPermission()
      : Notification.permission;
    localStorage.setItem("jellyfish-notification-prompt-dismissed", "true");
    localStorage.setItem("gather-desktop-notifications", String(permission === "granted"));
    this.updateNotificationPermissionBanner();
    if (permission !== "granted") {
      this.showToast("Browser alerts were not enabled. You can change this site's notification permission in browser settings.", true);
      return;
    }
    this.showToast("Browser alerts enabled. Your browser will remember this permission.");
  }

  dismissNotificationPermission() {
    localStorage.setItem("jellyfish-notification-prompt-dismissed", "true");
    localStorage.setItem("gather-desktop-notifications", "false");
    this.updateNotificationPermissionBanner();
  }

  async toggleBrowserNotificationPreference() {
    const enabled = "Notification" in window
      && Notification.permission === "granted"
      && localStorage.getItem("gather-desktop-notifications") === "true";
    if (enabled) {
      localStorage.setItem("gather-desktop-notifications", "false");
      localStorage.setItem("jellyfish-notification-prompt-dismissed", "true");
      this.updateNotificationPermissionBanner();
      this.showToast("Browser alerts turned off.");
      return;
    }
    localStorage.removeItem("jellyfish-notification-prompt-dismissed");
    await this.enableBrowserNotifications();
  }

  selectAttachment(scope) {
    const direct = scope === "direct";
    const input = direct ? this.elements.directAttachmentInput : this.elements.messageAttachmentInput;
    const file = input.files[0] || null;
    if (file && file.size > CHAT_UPLOAD_MAX_BYTES) {
      input.value = "";
      this.showToast("Files must be 25 MB or smaller.", true);
      return;
    }
    if (direct) {
      this.selectedDirectAttachment = file;
      this.elements.directAttachmentSelection.hidden = !file;
      const visualType = this.getVisualAttachmentType({ attachment_name: file?.name, attachment_mime_type: file?.type });
      this.elements.directAttachmentSelectionName.textContent = visualType
        ? `${visualType}${file?.size ? ` · ${this.formatFileSize(file.size)}` : ""}`
        : (file?.name || "");
      this.elements.directSendButton.disabled = !this.currentConversationId
        || (!this.elements.directMessageInput.value.trim() && !file);
    } else {
      this.selectedAttachment = file;
      this.elements.attachmentSelection.hidden = !file;
      const visualType = this.getVisualAttachmentType({ attachment_name: file?.name, attachment_mime_type: file?.type });
      this.elements.attachmentSelectionName.textContent = visualType
        ? `${visualType}${file?.size ? ` · ${this.formatFileSize(file.size)}` : ""}`
        : (file?.name || "");
      this.elements.sendButton.disabled = this.elements.messageInput.disabled
        || (!this.elements.messageInput.value.trim() && !file);
    }
  }

  clearSelectedAttachment(scope) {
    if (scope === "direct") {
      this.selectedDirectAttachment = null;
      this.elements.directAttachmentInput.value = "";
      this.elements.directAttachmentSelection.hidden = true;
      this.elements.directAttachmentSelectionName.textContent = "";
      this.elements.directSendButton.disabled = !this.currentConversationId
        || !this.elements.directMessageInput.value.trim();
      return;
    }
    this.selectedAttachment = null;
    this.elements.messageAttachmentInput.value = "";
    this.elements.attachmentSelection.hidden = true;
    this.elements.attachmentSelectionName.textContent = "";
    this.elements.sendButton.disabled = this.elements.messageInput.disabled
      || !this.elements.messageInput.value.trim();
  }

  recordActivity() {
    this.lastActivityAt = Date.now();
    if (this.activityStatus !== "online") {
      this.activityStatus = "online";
      this.chatService.updatePresence("online").catch((error) => this.showToast(error.message, true));
    }
  }

  startActivityTracking() {
    window.clearInterval(this.activityTimer);
    this.activityTimer = window.setInterval(() => {
      if (!this.currentUserId) return;
      const nextStatus = Date.now() - this.lastActivityAt >= 5 * 60 * 1000 ? "idle" : "online";
      if (nextStatus !== this.activityStatus) {
        this.activityStatus = nextStatus;
        this.chatService.updatePresence(nextStatus).catch((error) => this.showToast(error.message, true));
        this.renderMembers(this.profiles, this.chatService.getPresenceStatuses());
      } else if (nextStatus === "online") {
        this.chatService.touchLastActive().catch((error) => this.showToast(error.message, true));
      }
    }, 60 * 1000);
  }

  async handleModeration(action) {
    const targetUserId = this.elements.moderationTarget.value;
    if (!targetUserId) {
      this.showToast("Choose a member first.", true);
      return;
    }
    if (action === "ban" && !window.confirm("This ban is permanent. Ban this member?")) return;

    try {
      await this.chatService.moderate(
        action,
        targetUserId,
        this.elements.moderationReason.value.trim(),
        Number(this.elements.muteDuration.value),
      );
      const pastTense = { mute: "muted", unmute: "unmuted", ban: "banned", unban: "unbanned" }[action];
      let voiceSyncError = null;
      if (["mute", "unmute", "ban"].includes(action)) {
        try {
          await this.chatService.syncVoiceAccountModeration(targetUserId, action);
        } catch (error) {
          voiceSyncError = error.message;
        }
      }
      this.showToast(
        voiceSyncError
          ? `Member ${pastTense}, but voice access could not be fully updated: ${voiceSyncError}`
          : `Member ${pastTense}.`,
        Boolean(voiceSyncError),
      );
      await this.refreshProfiles();
      if (this.currentUserRole === "admin") await this.loadStaffBacklog();
    } catch (error) {
      this.showToast(error.message, true);
    }
  }

  async handleRoleAssignment() {
    const targetUserId = this.elements.roleTarget.value;
    if (!targetUserId) {
      this.showToast("Choose a member first.", true);
      return;
    }
    try {
      await this.chatService.setUserRole(targetUserId, this.elements.roleSelect.value);
      this.showToast("Role updated.");
      await this.refreshProfiles();
      if (this.currentUserRole === "admin") await this.loadStaffBacklog();
    } catch (error) {
      this.showToast(error.message, true);
    }
  }

  async handleCreateChannel(event) {
    event.preventDefault();
    try {
      const channelId = await this.chatService.createChannel(
        this.elements.newChannelName.value,
        this.elements.newChannelDescription.value,
      );
      this.elements.createChannelForm.reset();
      await this.loadChannels(channelId);
      this.showToast("Channel created.");
    } catch (error) {
      this.showToast(error.message, true);
    }
  }

  async handleAdminChannelRename(event) {
    event.preventDefault();
    if (this.currentUserRole !== "admin") {
      this.showToast("Only admins can rename channels here.", true);
      return;
    }
    const channelId = this.elements.adminChannelRenameTarget.value;
    const channel = this.channels.find((entry) => entry.id === channelId);
    if (!channel) {
      this.showToast("Choose a channel first.", true);
      return;
    }
    const name = this.elements.adminChannelRenameName.value.trim();
    if (name.toLowerCase() === channel.name) {
      this.showToast("That channel already has this name.");
      return;
    }
    const submitButton = this.elements.adminChannelRenameForm.querySelector('button[type="submit"]');
    submitButton.disabled = true;
    let renamed = false;
    try {
      await this.chatService.updateChannel(channelId, name, channel.description || "", channel.logo_path || null);
      renamed = true;
      await this.loadChannels(this.currentChannelId);
      this.elements.adminChannelRenameTarget.value = channelId;
      this.populateAdminChannelRenameForm();
      this.showToast(`Channel renamed to #${name.toLowerCase()}.`);
    } catch (error) {
      this.showToast(
        renamed
          ? `Channel was renamed, but the channel list could not refresh: ${error.message}`
          : error.message,
        true,
      );
    } finally {
      submitButton.disabled = false;
    }
  }

  populateAdminChannelRenameForm() {
    const channel = this.channels.find((entry) => entry.id === this.elements.adminChannelRenameTarget.value);
    this.elements.adminChannelRenameName.value = channel?.name || "";
  }

  async handleChannelEdit(event) {
    event.preventDefault();
    const channelId = this.elements.editChannelTarget.value;
    const channel = this.channels.find((entry) => entry.id === channelId);
    if (!channel) {
      this.showToast("Choose a channel first.", true);
      return;
    }
    const previousLogoPath = channel.logo_path || null;
    let logoPath = previousLogoPath;
    let uploadedLogoPath = null;
    const selectedFile = this.elements.editChannelLogo.files?.[0];
    const submitButton = this.elements.editChannelForm.querySelector('button[type="submit"]');
    submitButton.disabled = true;
    try {
      if (selectedFile) {
        uploadedLogoPath = await this.chatService.uploadChannelLogo(channelId, selectedFile);
        logoPath = uploadedLogoPath;
      } else if (this.elements.removeChannelLogo.checked) {
        logoPath = null;
      }
      try {
        await this.chatService.updateChannel(
          channelId,
          this.elements.editChannelName.value,
          this.elements.editChannelDescription.value,
          logoPath,
        );
      } catch (error) {
        if (uploadedLogoPath) {
          try {
            await this.chatService.removeChannelLogo(uploadedLogoPath);
          } catch (cleanupError) {
            throw new Error(`${error.message} The new channel picture could not be cleaned up: ${cleanupError.message}`);
          }
        }
        throw error;
      }
      let cleanupWarning = "";
      if (previousLogoPath && previousLogoPath !== logoPath) {
        try {
          await this.chatService.removeChannelLogo(previousLogoPath);
        } catch (error) {
          cleanupWarning = `Channel details were saved, but the previous picture could not be removed: ${error.message}`;
        }
      }
      const editChannelId = channelId;
      try {
        await this.loadChannels(this.currentChannelId);
      } catch (error) {
        this.showToast(`Channel details were saved, but the channel list could not refresh: ${error.message}`, true);
        return;
      }
      this.elements.editChannelTarget.value = editChannelId;
      this.populateChannelEditForm();
      this.showToast(cleanupWarning || "Channel details and picture updated.", Boolean(cleanupWarning));
    } catch (error) {
      this.showToast(error.message, true);
    } finally {
      submitButton.disabled = false;
    }
  }

  populateChannelEditForm() {
    const channel = this.channels.find((entry) => entry.id === this.elements.editChannelTarget.value);
    this.elements.editChannelName.value = channel?.name || "";
    this.elements.editChannelDescription.value = channel?.description || "";
    this.elements.editChannelLogo.value = "";
    this.elements.removeChannelLogo.checked = false;
    this.elements.removeChannelLogoRow.hidden = !channel?.logo_path;
    if (this.channelLogoPreviewUrl) URL.revokeObjectURL(this.channelLogoPreviewUrl);
    this.channelLogoPreviewUrl = null;
    this.updateChannelLogoPreview();
  }

  handleChannelLogoChange() {
    const file = this.elements.editChannelLogo.files?.[0];
    if (file && (file.size > 5 * 1024 * 1024 || !["image/jpeg", "image/png", "image/webp"].includes(file.type))) {
      this.elements.editChannelLogo.value = "";
      this.showToast("Choose a JPG, PNG, or WebP channel picture no larger than 5 MB.", true);
    }
    if (this.channelLogoPreviewUrl) URL.revokeObjectURL(this.channelLogoPreviewUrl);
    this.channelLogoPreviewUrl = null;
    const selectedFile = this.elements.editChannelLogo.files?.[0];
    if (selectedFile) {
      this.channelLogoPreviewUrl = URL.createObjectURL(selectedFile);
      this.elements.removeChannelLogo.checked = false;
    }
    this.updateChannelLogoPreview();
  }

  updateChannelLogoPreview() {
    const channel = this.channels.find((entry) => entry.id === this.elements.editChannelTarget.value);
    const image = this.elements.editChannelLogoPreview;
    const placeholder = this.elements.editChannelLogoPlaceholder;
    const file = this.elements.editChannelLogo.files?.[0];
    if (file && this.channelLogoPreviewUrl) {
      image.onerror = null;
      image.src = this.channelLogoPreviewUrl;
      image.hidden = false;
      placeholder.hidden = true;
      return;
    }
    if (this.elements.removeChannelLogo.checked) {
      image.onerror = null;
      image.removeAttribute("src");
      image.hidden = true;
      placeholder.textContent = "Picture will be removed on save.";
      placeholder.hidden = false;
      return;
    }
    if (channel?.logo_path) {
      const logoUrl = this.chatService.getChannelLogoUrl(channel.logo_path);
      image.onerror = () => {
        if (image.getAttribute("src") !== logoUrl) return;
        image.hidden = true;
        placeholder.textContent = "Could not load this channel picture.";
        placeholder.hidden = false;
      };
      image.src = logoUrl;
      image.hidden = false;
      placeholder.hidden = true;
      return;
    }
    image.onerror = null;
    image.removeAttribute("src");
    image.hidden = true;
    placeholder.textContent = "No channel picture";
    placeholder.hidden = false;
  }

  async handleChannelDelete() {
    const channelId = this.elements.editChannelTarget.value;
    const channel = this.channels.find((entry) => entry.id === channelId);
    if (!channel) {
      this.showToast("Choose a channel first.", true);
      return;
    }
    if (!window.confirm(`Delete #${channel.name} and permanently remove its messages, attachments, and picture? This cannot be undone.`)) return;

    this.elements.deleteChannelButton.disabled = true;
    try {
      const attachmentPaths = await this.chatService.deleteChannel(channelId);
      const channelLogoPath = channel.logo_path;
      const fallbackChannel = this.channels.find((entry) => entry.id !== channelId);
      const nextChannelId = this.currentChannelId === channelId
        ? fallbackChannel?.id
        : this.currentChannelId;
      await this.loadChannels(nextChannelId);
      const cleanupErrors = [];
      try {
        await this.chatService.removeChatAttachments(attachmentPaths);
      } catch (error) {
        cleanupErrors.push(`attachments: ${error.message}`);
      }
      try {
        await this.chatService.removeChannelLogo(channelLogoPath);
      } catch (error) {
        cleanupErrors.push(`channel picture: ${error.message}`);
      }
      if (cleanupErrors.length) {
        this.showToast(`Channel deleted, but some stored files could not be removed (${cleanupErrors.join("; ")}).`, true);
        return;
      }
      this.showToast(`Channel #${channel.name} deleted.`);
    } catch (error) {
      this.showToast(error.message, true);
    } finally {
      this.elements.deleteChannelButton.disabled = false;
    }
  }

  async handleCreateUser(event) {
    event.preventDefault();
    this.elements.createdUserCredentials.hidden = true;
    try {
      const account = await this.chatService.createUser(
        this.elements.newUserEmail.value.trim(),
        this.elements.newUserName.value.trim(),
      );
      this.elements.createdUserCredentials.textContent =
        `Created ${account.username} (${account.email}). One-time password: ${account.temporaryPassword}`;
      this.elements.createdUserCredentials.hidden = false;
      this.elements.createUserForm.reset();
      await this.refreshProfiles();
      this.showToast("Account created. Share the one-time password securely.");
    } catch (error) {
      this.showToast(error.message, true);
    }
  }

  async refreshProfiles() {
    this.profiles = await this.chatService.getProfiles();
    const ownProfile = this.profiles.find((profile) => profile.user_id === this.currentUserId);
    const previousRole = this.currentUserRole;
    this.currentUserRole = ownProfile?.role || "user";
    this.currentAvatarPath = ownProfile?.avatar_path || null;
    if (ownProfile) {
      this.elements.sidebarName.textContent = ownProfile.username;
      this.elements.sidebarAvatar.textContent = this.initials(ownProfile.username);
      this.setAvatar(this.elements.sidebarAvatar, ownProfile.avatar_path);
    }
    this.updateStaffControls();
    this.elements.connectionState.textContent = `Active · ${this.currentUserRole}`;
    this.renderMembers(this.profiles, this.chatService.getPresenceStatuses());
    if (this.voiceService.isInRoom) this.voiceService.publishParticipants();
    if (previousRole !== this.currentUserRole && this.currentChannelId) {
      this.loadVoiceRooms(this.currentChannelId).catch((error) => this.showToast(error.message, true));
    }
  }

  updateStaffControls() {
    const canModerate = this.currentUserRole === "admin" || this.currentUserRole === "moderator";
    const isAdmin = this.currentUserRole === "admin";
    const roomManagement = this.elements.voiceRoomManagement;
    const wasRoomManagementVisible = !roomManagement.hidden;
    roomManagement.hidden = !canModerate;
    if (!canModerate && wasRoomManagementVisible) {
      this.isCreatingVoiceRoom = false;
      this.voiceRoomEditingId = null;
      this.elements.voiceRoomForm.reset();
      this.elements.voiceRoomMembers.replaceChildren();
    } else if (canModerate && !wasRoomManagementVisible && this.currentVoiceRoomId) {
      const selectedRoom = this.voiceRooms.find((room) => room.room_id === this.currentVoiceRoomId);
      this.voiceRoomEditingId = selectedRoom?.room_id || null;
      this.populateVoiceRoomEditor(selectedRoom);
    }
    if (!isAdmin) this.closeAuditDropdown();
    this.elements.navItems.forEach((item) => {
      const requiredRole = item.dataset.minRole;
      item.hidden = requiredRole === "admin"
        ? !isAdmin
        : requiredRole === "moderator" && !canModerate;
    });
    this.elements.adminTools.forEach((element) => { element.hidden = !isAdmin; });
    this.elements.currentRoleSummary.textContent = this.currentUserRole;
    if (!isAdmin) {
      [
        this.elements.backlogMessages,
        this.elements.backlogBans,
      ].forEach((container) => container.replaceChildren());
      this.auditLogs = [];
      this.renderAuditLogs();
    }
    const activeItem = [...this.elements.navItems].find((item) => item.dataset.viewTarget === this.activeView);
    if (activeItem?.hidden) this.showView("chat");
  }

  toggleAuditDropdown(loadLogs = true) {
    if (this.elements.auditView.classList.contains("is-dropdown")) {
      this.closeAuditDropdown(true);
      return;
    }
    this.elements.auditView.hidden = false;
    this.elements.auditView.classList.add("is-dropdown");
    this.elements.auditToggle.classList.add("is-active");
    this.elements.auditToggle.setAttribute("aria-expanded", "true");
    if (loadLogs) this.loadStaffBacklog();
    this.elements.auditSearch.focus({ preventScroll: true });
  }

  closeAuditDropdown(restoreFocus = false) {
    if (!this.elements.auditView.classList.contains("is-dropdown")) return;
    this.elements.auditView.classList.remove("is-dropdown");
    this.elements.auditView.hidden = true;
    this.elements.auditToggle.classList.remove("is-active");
    this.elements.auditToggle.setAttribute("aria-expanded", "false");
    if (restoreFocus && !this.elements.auditToggle.hidden) this.elements.auditToggle.focus();
  }

  showView(viewName) {
    this.closeAuditDropdown();
    const selectedItem = [...this.elements.navItems].find((item) => item.dataset.viewTarget === viewName);
    if (!selectedItem || selectedItem.hidden) viewName = "chat";
    this.elements.views.forEach((view) => { view.hidden = view.id !== `${viewName}-view`; });
    this.elements.navItems.forEach((item) => {
      const isActive = item.dataset.viewTarget === viewName;
      item.classList.toggle("is-active", isActive);
      if (isActive) item.setAttribute("aria-current", "page");
      else item.removeAttribute("aria-current");
    });
    const shouldLoadAdminHistory = ["admin", "audit"].includes(viewName)
      && this.activeView !== viewName
      && this.currentUserRole === "admin";
    this.activeView = viewName;
    if (shouldLoadAdminHistory) this.loadStaffBacklog();
  }

  async loadStaffBacklog() {
    if (this.currentUserRole !== "admin") return;
    try {
      const backlog = await this.chatService.getStaffBacklog();
      if (this.currentUserRole !== "admin") return;
      this.renderBacklog(backlog);
    } catch (error) {
      this.showToast(`Could not load admin backlog: ${error.message}`, true);
    }
  }

  renderBacklog({ messages, bans, logs }) {
    const profileNames = new Map(this.profiles.map((profile) => [profile.user_id, profile.username]));
    for (const container of [this.elements.backlogMessages, this.elements.backlogBans]) {
      container.replaceChildren();
    }

    for (const message of messages) {
      this.appendBacklogItem(
        this.elements.backlogMessages,
        `#${message.channels?.name || "channel"} · ${message.profiles?.username || "member"} · ${this.formatDateTime(message.created_at)}`,
        message.content,
      );
    }
    for (const ban of bans) {
      this.appendBacklogItem(
        this.elements.backlogBans,
        `${profileNames.get(ban.user_id) || "Deleted user"} · ${this.formatDateTime(ban.created_at)}`,
        ban.reason || "No reason provided",
      );
    }
    this.auditLogs = logs;
    this.renderAuditLogs();
  }

  getAuditActionGroup(action) {
    if (action.startsWith("voice_")) return "voice";
    if (["muted", "unmuted", "banned", "unbanned", "role_changed"].includes(action)) return "access";
    return "workspace";
  }

  getAuditActionLabel(action) {
    const labels = {
      muted: "Timeout",
      unmuted: "Timeout ended",
      banned: "Ban",
      unbanned: "Unban",
      role_changed: "Role changed",
      voice_muted: "Voice mute",
      voice_unmuted: "Voice unmute",
      voice_disconnected: "Voice disconnect",
      message_pinned: "Message pinned",
      message_unpinned: "Message unpinned",
      channel_created: "Channel created",
      channel_updated: "Channel updated",
      channel_deleted: "Channel deleted",
    };
    return labels[action] || action.replace(/_/g, " ");
  }

  renderAuditLogs() {
    const profileNames = new Map(this.profiles.map((profile) => [profile.user_id, profile.username]));
    const filteredLogs = this.auditLogs.filter((log) => {
      if (this.auditFilter !== "all" && this.getAuditActionGroup(log.action) !== this.auditFilter) return false;
      if (this.auditOnlyMine && log.actor_id !== this.currentUserId) return false;
      if (!this.auditSearchTerm) return true;
      const actor = profileNames.get(log.actor_id) || "Deleted staff member";
      const target = log.target_user_id ? profileNames.get(log.target_user_id) || "Deleted user" : "Workspace";
      const searchText = [
        this.getAuditActionLabel(log.action),
        actor,
        target,
        log.details?.reason || "",
        JSON.stringify(log.details || {}),
      ].join(" ").toLowerCase();
      return searchText.includes(this.auditSearchTerm);
    });
    const pageSize = 12;
    const pageCount = Math.max(1, Math.ceil(filteredLogs.length / pageSize));
    this.auditPage = Math.min(Math.max(this.auditPage, 1), pageCount);
    const firstIndex = (this.auditPage - 1) * pageSize;
    const visibleLogs = filteredLogs.slice(firstIndex, firstIndex + pageSize);
    this.elements.auditRows.replaceChildren();
    this.elements.auditFilters.querySelectorAll("button[data-audit-filter]").forEach((button) => {
      const isActive = button.dataset.auditFilter === this.auditFilter;
      button.classList.toggle("is-active", isActive);
      button.setAttribute("aria-pressed", String(isActive));
    });

    for (const log of visibleLogs) {
      const actionGroup = this.getAuditActionGroup(log.action);
      const actor = profileNames.get(log.actor_id) || "Deleted staff member";
      const member = log.target_user_id ? profileNames.get(log.target_user_id) || "Deleted user" : "Workspace";
      const row = document.createElement("tr");

      const detailsCell = document.createElement("td");
      detailsCell.dataset.label = "Details";
      const details = document.createElement("details");
      details.className = "audit-details";
      const detailsSummary = document.createElement("summary");
      detailsSummary.textContent = "Details";
      const detailList = document.createElement("dl");
      const detailEntries = Object.entries(log.details || {});
      if (detailEntries.length === 0) detailEntries.push(["details", "No additional details"]);
      for (const [key, value] of detailEntries) {
        const term = document.createElement("dt");
        term.textContent = key.replace(/_/g, " ");
        const description = document.createElement("dd");
        description.textContent = typeof value === "string" ? value : JSON.stringify(value);
        detailList.append(term, description);
      }
      details.append(detailsSummary, detailList);
      detailsCell.append(details);

      const actionCell = document.createElement("td");
      actionCell.dataset.label = "Action";
      const action = document.createElement("span");
      action.className = `audit-action-tag is-${actionGroup}`;
      action.textContent = this.getAuditActionLabel(log.action);
      actionCell.append(action);

      const memberCell = document.createElement("td");
      memberCell.dataset.label = "Member";
      memberCell.textContent = member;
      const actorCell = document.createElement("td");
      actorCell.dataset.label = "Moderator";
      actorCell.textContent = actor;
      const reasonCell = document.createElement("td");
      reasonCell.dataset.label = "Reason";
      reasonCell.className = "audit-reason";
      reasonCell.textContent = log.details?.reason || "No reason provided";
      const dateCell = document.createElement("td");
      dateCell.dataset.label = "Date";
      const timestamp = document.createElement("time");
      timestamp.dateTime = log.created_at;
      timestamp.textContent = this.formatDateTime(log.created_at);
      dateCell.append(timestamp);
      row.append(detailsCell, actionCell, memberCell, actorCell, reasonCell, dateCell);
      this.elements.auditRows.append(row);
    }

    this.elements.auditEmpty.hidden = visibleLogs.length > 0;
    this.elements.auditEmpty.textContent = this.auditLogs.length
      ? "No moderation actions match these filters."
      : "No moderation actions recorded yet.";
    this.elements.auditSummary.textContent = filteredLogs.length
      ? `Showing ${firstIndex + 1}–${firstIndex + visibleLogs.length} of ${filteredLogs.length} matching actions · ${this.auditLogs.length} latest loaded`
      : this.auditLogs.length ? "No actions match these filters." : "No moderation actions recorded yet.";
    this.elements.auditPageLabel.textContent = `Page ${this.auditPage} of ${pageCount}`;
    this.elements.auditPrevious.disabled = this.auditPage <= 1;
    this.elements.auditNext.disabled = this.auditPage >= pageCount;
  }

  appendBacklogItem(container, title, content) {
    const item = document.createElement("article");
    item.className = "backlog-item";
    const heading = document.createElement("strong");
    heading.textContent = title;
    const body = document.createElement("div");
    body.textContent = content;
    item.append(heading, body);
    container.append(item);
  }

  clearMessages() {
    this.messageIds.clear();
    this.elements.messages.replaceChildren();
  }

  initials(name) {
    return name.trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase() || "?";
  }

  formatTime(timestamp) {
    return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(new Date(timestamp));
  }

  formatDateTime(timestamp) {
    return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(timestamp));
  }

  showAuthError(message) {
    this.elements.overlay.hidden = false;
    this.elements.authFeedback.textContent = message;
  }

  showToast(message, isError = false) {
    this.elements.toast.textContent = message;
    this.elements.toast.classList.toggle("is-error", isError);
    this.elements.toast.classList.add("is-visible");
    window.clearTimeout(this.toastTimeout);
    this.toastTimeout = window.setTimeout(() => this.elements.toast.classList.remove("is-visible"), 4500);
  }
}

if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  document.querySelector("#loading-state").innerHTML =
    '<span>Connect your Supabase project by adding its URL and anon key to <code>supabase-config.js</code>.</span>';
  document.querySelector("#auth-overlay").hidden = false;
  document.querySelector("#auth-feedback").textContent = "Supabase is not configured yet. Follow the setup steps in README.md.";
  const nameField = document.querySelector("#name-field");
  const nameInput = document.querySelector("#name-input");
  const passwordInput = document.querySelector("#password-input");
  const loginTab = document.querySelector("#login-tab");
  const registerTab = document.querySelector("#register-tab");
  const authTitle = document.querySelector("#auth-title");
  const authDescription = document.querySelector(".auth-description");
  const authSubmit = document.querySelector("#auth-submit");
  const setOfflineAuthMode = (isRegister) => {
    nameField.hidden = !isRegister;
    nameInput.required = isRegister;
    passwordInput.autocomplete = isRegister ? "new-password" : "current-password";
    loginTab.classList.toggle("is-active", !isRegister);
    registerTab.classList.toggle("is-active", isRegister);
    loginTab.setAttribute("aria-selected", String(!isRegister));
    registerTab.setAttribute("aria-selected", String(isRegister));
    authTitle.innerHTML = isRegister
      ? "Create your account"
      : "Welcome back";
    authDescription.textContent = isRegister
      ? "Create an account to join the conversation."
      : "Sign in to join the conversation.";
    authSubmit.innerHTML = `${isRegister ? "Create account" : "Log in"} <span aria-hidden="true">→</span>`;
  };
  loginTab.addEventListener("click", () => setOfflineAuthMode(false));
  registerTab.addEventListener("click", () => setOfflineAuthMode(true));
} else {
  const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  const app = new ChatApp(new AuthService(supabase), new ChatService(supabase));
  app.start();
}
