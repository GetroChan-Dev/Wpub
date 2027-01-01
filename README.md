# JellyFish group chat

A small, responsive group chat built with browser JavaScript classes and Supabase Auth, Postgres, and Realtime.

## Deploy to GitHub Pages

The workflow in `.github/workflows/deploy-pages.yml` publishes the static website to GitHub Pages whenever you push to `main` or `master`. It can also be run manually from the repository’s **Actions** tab. It publishes `index.html`, `app.js`, `styles.css`, `supabase-config.js`, and the JellyFish icon; database scripts and Edge Function source are not included in the public site.

In **Settings → Pages**, set the build and deployment source to **GitHub Actions**. After the first successful workflow run, GitHub Pages shows the site URL in the workflow run and the Pages settings. Add that URL under Supabase **Authentication → URL Configuration** as the Site URL and as a Redirect URL, for example `https://YOUR_GITHUB_USERNAME.github.io/YOUR_REPOSITORY/`.

This app uses Supabase for authentication, data, and Edge Functions; GitHub Pages only hosts the static frontend. The Supabase anon key in `supabase-config.js` is intended to be public and must be protected by database policies. Never put a Supabase service-role key or LiveKit API secret in the frontend or Pages artifact.

## Set up Supabase

1. Create a Supabase project.
2. In the project SQL Editor, run `supabase.sql`. It creates the profile, channel, message, moderation, social, notification, and audit tables; configures row-level security and Storage buckets; and migrates existing messages into `the-commons`. Rerun this script after pulling database changes so updated policies and functions are applied.
3. In **Project Settings → API**, copy the Project URL and the `anon` / publishable key. Put them in `supabase-config.js`:

   ```js
   export const SUPABASE_URL = "https://YOUR_PROJECT.supabase.co";
   export const SUPABASE_ANON_KEY = "YOUR_PUBLIC_ANON_KEY";
   ```

   The browser anon key is expected to be public; row-level security protects the data. Never put a service-role key in this file.
4. To prevent self-registration confirmation emails, disable **Authentication → Providers → Email → Confirm email**. This does not disable password-reset emails. Keep Supabase Auth for passwords; do not add passwords to app tables.
5. Add the local app URL (for example, `http://localhost:8000`) under **Authentication → URL Configuration → Redirect URLs**. Serve this folder over HTTP using `python -m http.server 8000`, open `http://localhost:8000`, and register your own account.
6. Promote your account to the first admin in the SQL Editor. Replace the email and verify that exactly your profile is returned:

   ```sql
   update public.profiles
   set role = 'admin'
   where user_id = (select id from auth.users where email = 'your-admin@example.com')
   returning user_id, username, role;
   ```

   Only a trusted project owner should run this bootstrap query. The last admin cannot be demoted.
7. Install and authenticate the Supabase CLI, link this project, then deploy both account functions:

   ```text
   supabase login
   supabase link --project-ref YOUR_PROJECT_REF
   supabase functions deploy admin-create-user
   supabase functions deploy complete-account-setup
   ```

   These functions use Supabase's server-side service-role secret; it must never be placed in `supabase-config.js`. Admin-created accounts are confirmed without sending email. The generated password is returned once to the admin, and the user must set a new password before the app allows them to read or send chat messages.
8. Create a LiveKit Cloud project or configure a compatible self-hosted LiveKit server. In **Supabase Dashboard → Edge Functions → Secrets**, set `LIVEKIT_URL` to its secure `wss://` address and add `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET`. Keep these credentials server-side and never commit them. Supabase provides `SUPABASE_URL` and `SUPABASE_ANON_KEY` to the Edge Function runtime; the browser uses the public project URL and anon key in `supabase-config.js`.
9. Add `SUPABASE_SERVICE_ROLE_KEY` to the Edge Function secrets for the room-management function. Never put it in `supabase-config.js` or the static site. Deploy all three voice functions to the linked project:

   ```text
   supabase functions deploy voice-token
   supabase functions deploy voice-moderate
   supabase functions deploy voice-room-manage
   ```

Running `supabase.sql` creates `voice_rooms` and `voice_room_members`, seeds the General Voice, Gaming, and Music Lounge rooms for existing and future channels, configures their row-level security, and adds them to Realtime. Repeat the SQL migration before deploying these functions. The UI loads rooms from the database. Authenticated, eligible members can join public rooms; private rooms are visible and joinable only to approved members and staff. Admins and moderators can create, rename, describe, lock, and delete unused rooms, change visibility, capacity, private-room membership, and microphone/camera/screen-share permissions. The backend enforces those settings and synchronizes active LiveKit permissions; private-room access changes fail closed.

On each join, the browser authenticates through Supabase and requests a fresh five-minute LiveKit token from `voice-token`; the function derives the LiveKit room and participant identity from the selected room and authenticated account, then signs the token using server-side credentials. Users never generate or paste tokens, and no PowerShell command is needed during normal use. Token responses are marked non-cacheable. During a call, the client renews the token one minute before expiration after rechecking authentication, room access, lock status, bans, capacity, and mute permissions. Renewal updates the reconnect credential without dropping the active room; transient failures show a notification and retry after 30 seconds, while rejected authentication or access ends the call. Timers and in-flight requests are cancelled on leave or disconnect.

Voice starts with the microphone and camera off. Users can select a microphone and (where supported) speaker, adjust input gain, mute, deafen, and share their screen when the room permits it. Audio device and gain preferences are stored locally per account. Browser permission, missing-device, native screen-share stop, and unsupported-feature states are handled in the UI. LiveKit participant events drive the roster, speaking/mute/connection-quality indicators, video and screen-share tiles, and count; LiveKit's reconnect policy retries temporary interruptions with a finite backoff, while refreshing a page restores room selection but requires an explicit Join click. Moderators can mute or disconnect eligible participants. Account and room mutes prevent microphone publishing, and bans disconnect users from all app voice rooms and prevent new tokens. Voice, video, and screen sharing require a secure page (`https://` or localhost); microphone/camera use also requires browser permission and the corresponding device. LiveKit carries media; Supabase authenticates access and issues temporary room tokens. After changing voice permissions, redeploy the affected Edge Function. Edge Functions must be deployed separately from the SQL migration.

The SQL adds `profiles`, `messages`, `channels`, `user_bans`, `user_mutes`, `voice_room_mutes`, `voice_rooms`, `voice_room_members`, `message_reactions`, `direct_messages`, `notifications`, `friendships`, and `user_blocks` to `supabase_realtime`. If the publication is unavailable, enable those tables under **Database → Publications**. Presence and typing continue to use Realtime Presence and Broadcast.

## Object-oriented structure

- `AuthService` owns Supabase sign-in, registration, session, and sign-out operations.
- `ChatService` owns message, profile, channel, moderation, social, direct-message, notification, and upload operations, plus Realtime Presence and typing broadcasts.
- `VoiceService` owns LiveKit connections, token renewal, audio-device and input-gain controls, screen sharing, finite reconnection, participant updates, and media cleanup.
- `ChatApp` coordinates UI state, events, and rendering.
- `supabase/functions/admin-create-user` creates accounts after verifying the caller's admin role.
- `supabase/functions/complete-account-setup` verifies the signed-in user and replaces their initial password. The service-role key is used only in these server-side functions.
- `supabase/functions/voice-token` verifies Supabase access and room permissions, enforces room capacity/lock settings, and issues short-lived LiveKit tokens.
- `supabase/functions/voice-moderate` applies admin/moderator room actions and account-wide ban/mute enforcement to LiveKit participants.
- `supabase/functions/voice-room-manage` authorizes staff room changes, maintains private-room membership, and synchronizes room settings and active participant permissions with LiveKit.

Roles are global across channels: `user` can chat, `moderator` can pin messages, edit channel names and descriptions, change channel pictures, delete channels, permanently ban, and temporarily mute users, and `admin` can also create channels/accounts, rename channels from Admin settings, assign roles, and review recent messages and banned accounts. Channel pictures are public JPG, PNG, or WebP images up to 5 MB; staff can replace or remove them. Channel deletion removes its messages, attachments, and picture, is recorded in moderation history, and is blocked if it would leave the workspace without a channel. The admin-only Audit logs page filters and searches the latest 100 recorded moderation events, with pagination and per-event details. Staff cannot act on admins; moderators also cannot act on other moderators. The database enforces these rules and the last admin cannot be demoted. Bans are permanent; mutes can last from one minute to seven days. New admin-created accounts start as users and are forced to replace their one-time password before accessing chat. Account creation, channel creation/deletion, and voice mute and disconnect actions are included in the moderation history.

The left navigation provides Chat, Voice, Members, Inbox, and Alerts to signed-in users. The channel header shows its description and workspace member count, opens current-channel search, and can mute browser alerts for that channel. On first load, a top banner offers browser alerts for mentions and replies; the browser stores its permission choice, and dismissing the banner is remembered by the app. Browser alerts can be switched on or off from Alerts; a permission blocked in the browser must be changed in the browser's site settings. Message authors' avatars and names open a profile card with status, join date, role permissions, and a private-message action. Admins can open Audit logs as an overlay dropdown on desktop or as a full page on mobile. Standard users only see user-role accounts in the member list; moderators and admins see all members. Members can edit their own display name, avatar, bio, and custom status; presence shows online, idle, or offline and last-active time. Members can add/remove friends, block/unblock members, and start private conversations unless either participant has blocked the other. Blocking does not remove either person's public-channel messages.

Public-channel messages support hover/focus quick actions for reactions, replies, copying text, and staff pinning, with a More menu for copying a message link. Typing indicators display above the composer. Messages also support replies with previews, emoji reactions, pinning by admins/moderators, file attachments, and link preview cards. Channel search filters messages by text. Attachments support images, common documents, and MP4/WebM/MOV video up to 25 MB. Browser alerts require browser permission; in-app alerts cover mentions and replies.

Users can change their own password from the account controls. Moderation appears for moderators and admins; Admin settings appears only for admins. Role capabilities are fixed by the database rather than editable in the UI.

The room starts with `the-commons`; admins can create more public channels. Members are listed with green active and red offline indicators. Typing status is temporary and broadcast live to other members. Messages are limited to 2,000 characters, and each channel initially loads the latest 100 messages.
