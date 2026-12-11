import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { teamsnapClient } from "../../api/registry.js";
import { ENDPOINTS } from "../../api/endpoints.js";
import { localizeTime } from "../../utils/time.js";
import { buildTemplate, checkIdempotency, storeIdempotency, requireConfirm } from "../../utils/writeSafety.js";
import { success, error, requireString, getViewerTZ, type ToolArgs } from "./common.js";

function normalize(
  item: Record<string, unknown>,
  type: "email" | "alert" | "message"
): { id: unknown; type: string; subject: unknown; body: unknown; sender_id: unknown; sent_at: string | null } {
  return {
    id: item.id,
    type,
    subject: item.subject ?? item.title ?? null,
    body: item.body ?? item.message ?? null,
    sender_id: item.member_id ?? item.sender_id ?? item.user_id ?? null,
    sent_at: (item.created_at ?? item.sent_at ?? null) as string | null,
  };
}

export async function handleGetAnnouncements(args: ToolArgs): Promise<CallToolResult> {
  const teamId = requireString(args, "team_id");
  const since = typeof args.since === "string" ? args.since : null;
  const limit = typeof args.limit === "number" && args.limit > 0 ? args.limit : 20;
  if (!teamsnapClient.isAuthenticated()) teamsnapClient.reloadCredentials();
  try {
    const core = teamsnapClient.getCore();
    const [emails, alerts, messages, members] = await Promise.all([
      core.searchMany(`${ENDPOINTS.broadcastEmails}?team_id=${teamId}`).catch(() => []),
      core.searchMany(`${ENDPOINTS.broadcastAlerts}?team_id=${teamId}`).catch(() => []),
      core.searchMany(`${ENDPOINTS.messages}?team_id=${teamId}`).catch(() => []),
      core.searchMany(`${ENDPOINTS.members}?team_id=${teamId}`).catch(() => []),
    ]);
    const memberName = new Map<string, string>();
    for (const m of members) {
      memberName.set(String(m.id), `${m.first_name ?? ""} ${m.last_name ?? ""}`.trim());
    }
    const normalized = [
      ...emails.map((e) => normalize(e, "email")),
      ...alerts.map((a) => normalize(a, "alert")),
      ...messages.map((m) => normalize(m, "message")),
    ];
    const filtered = since ? normalized.filter((n) => n.sent_at && new Date(n.sent_at) >= new Date(since)) : normalized;
    filtered.sort((a, b) => {
      const aT = a.sent_at ? new Date(a.sent_at).getTime() : 0;
      const bT = b.sent_at ? new Date(b.sent_at).getTime() : 0;
      return bT - aT;
    });
    const sliced = filtered.slice(0, limit);
    const viewerTZ = getViewerTZ();
    const team = await teamsnapClient.getTeam(teamId).catch(() => null);
    const tz = (team?.time_zone_iana_name as string | null | undefined) ?? null;
    const tzLabel = (team?.time_zone as string | null | undefined) ?? null;
    const items = sliced.map((n) => ({
      id: n.id,
      type: n.type,
      subject: n.subject,
      body_preview: typeof n.body === "string" ? n.body.slice(0, 200) : n.body,
      sender_id: n.sender_id,
      sender_name: n.sender_id ? memberName.get(String(n.sender_id)) ?? null : null,
      sent_at: localizeTime(n.sent_at, tz, tzLabel, { viewerTZ }),
    }));
    return success({
      team_id: teamId,
      count: items.length,
      total: filtered.length,
      items,
    });
  } catch (err) {
    return error(`Failed to get announcements: ${err instanceof Error ? err.message : "Unknown error"}`);
  }
}

/**
 * Posts to the team's message board (a forum topic). TeamSnap's v3 `messages`
 * collection is each member's inbox copy of broadcast emails and alerts, not a
 * board anyone can post to, and TeamSnap ONE Team Chat has no public API.
 */
export async function handleSendTeamMessage(args: ToolArgs): Promise<CallToolResult> {
  const teamId = requireString(args, "team_id");
  const topicId = requireString(args, "forum_topic_id");
  const body = requireString(args, "body");
  const idempotencyKey = typeof args.idempotency_key === "string" ? args.idempotency_key : undefined;
  const preview = args.preview !== false;

  if (preview) {
    return success({
      preview: true,
      would_post: ENDPOINTS.forumPostsBase.replace(/^\//, ""),
      template: buildTemplate({
        forum_topic_id: topicId,
        member_id: "(your member record on this team, looked up when posting)",
        message: body,
      }).template,
      note: "Posts a reply on the team's message board. This is not TeamSnap ONE Team Chat, which TeamSnap's API does not expose.",
    });
  }

  const cached = checkIdempotency(idempotencyKey);
  if (cached) {
    return success({ idempotent_replay: true, result: cached });
  }

  if (!teamsnapClient.isAuthenticated()) teamsnapClient.reloadCredentials();

  try {
    const core = teamsnapClient.getCore();
    const me = await teamsnapClient.getMe();
    const myMembers = await core.searchMany(
      `${ENDPOINTS.members}?team_id=${encodeURIComponent(teamId)}&user_id=${encodeURIComponent(String(me.id))}`
    );
    const member = myMembers.find((m) => String(m.team_id ?? teamId) === String(teamId)) ?? myMembers[0];
    if (!member?.id) {
      return error(`You don't have a member record on team ${teamId}, so TeamSnap won't accept a post there.`);
    }
    const fields: Record<string, unknown> = {
      forum_topic_id: topicId,
      member_id: member.id,
      message: body,
    };
    const created = await core.write("POST", ENDPOINTS.forumPostsBase, fields);
    const result = {
      id: created.id,
      forum_topic_id: created.forum_topic_id ?? topicId,
      author_id: created.member_id ?? member.id,
      body: created.message ?? created.body ?? body,
      sent_at: created.created_at ?? null,
    };
    storeIdempotency(idempotencyKey, result);
    return success(result);
  } catch (err) {
    return error(`Failed to post team message: ${err instanceof Error ? err.message : "Unknown error"}`);
  }
}

export async function handleSendAnnouncement(args: ToolArgs): Promise<CallToolResult> {
  const teamId = requireString(args, "team_id");
  const channel = requireString(args, "channel").toLowerCase();
  const subject = requireString(args, "subject");
  const body = requireString(args, "body");
  const recipientIds = Array.isArray(args.recipient_member_ids)
    ? (args.recipient_member_ids as unknown[]).filter((x): x is string => typeof x === "string")
    : undefined;
  const idempotencyKey = typeof args.idempotency_key === "string" ? args.idempotency_key : undefined;
  const preview = args.preview !== false;

  if (channel !== "email" && channel !== "alert") {
    return error(`channel must be "email" or "alert" (got "${channel}")`);
  }

  const endpoint = channel === "email" ? ENDPOINTS.broadcastEmailsBase : ENDPOINTS.broadcastAlertsBase;
  const fields: Record<string, unknown> = {
    team_id: teamId,
    subject,
    body,
  };
  if (recipientIds && recipientIds.length > 0) {
    fields.recipient_ids = recipientIds;
  }

  if (preview) {
    return success({
      preview: true,
      would_post: endpoint.replace(/^\//, ""),
      recipients: recipientIds ? `${recipientIds.length} specific members` : "entire team",
      template: buildTemplate(fields).template,
      warning: "This will send a real email/alert to recipients. Pass confirm: true to send.",
    });
  }

  const check = requireConfirm(args);
  if (!check.ok) {
    return success({
      preview: true,
      would_post: endpoint.replace(/^\//, ""),
      recipients: recipientIds ? `${recipientIds.length} specific members` : "entire team",
      template: buildTemplate(fields).template,
      blocked: check.reason,
    });
  }

  const cached = checkIdempotency(idempotencyKey);
  if (cached) {
    return success({ idempotent_replay: true, result: cached });
  }

  if (!teamsnapClient.isAuthenticated()) teamsnapClient.reloadCredentials();

  try {
    const core = teamsnapClient.getCore();
    const created = await core.write("POST", endpoint, fields);
    const result = {
      id: created.id,
      type: channel,
      team_id: created.team_id,
      subject: created.subject ?? subject,
      body: created.body ?? body,
      sent_at: created.created_at ?? null,
      recipient_count: recipientIds?.length ?? null,
    };
    storeIdempotency(idempotencyKey, result);
    return success(result);
  } catch (err) {
    return error(`Failed to send announcement: ${err instanceof Error ? err.message : "Unknown error"}`);
  }
}
