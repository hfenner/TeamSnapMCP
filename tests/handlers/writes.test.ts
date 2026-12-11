import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { _setTeamSnapClient, TeamSnapClient } from "../../src/api/client.js";
import { TeamSnapCore } from "../../src/api/core.js";
import { handleUpdateEvent } from "../../src/tools/handlers/events.js";
import { handleSendTeamMessage } from "../../src/tools/handlers/announcements.js";
import { handleGetForumPosts } from "../../src/tools/handlers/forum.js";
import { __clearIdempotencyCache } from "../../src/utils/writeSafety.js";

const originalFetch = globalThis.fetch;

function collection(items: Array<Record<string, unknown>>) {
  return new Response(
    JSON.stringify({
      collection: {
        version: "1.0",
        href: "",
        items: items.map((obj) => ({
          href: "",
          data: Object.entries(obj).map(([name, value]) => ({ name, value })),
          links: [],
        })),
      },
    }),
    { status: 200 }
  );
}

type Call = { url: string; method: string; body: Record<string, unknown> | null };

function templateFields(body: string | undefined): Record<string, unknown> | null {
  if (!body) return null;
  const parsed = JSON.parse(body) as { template: { data: Array<{ name: string; value: unknown }> } };
  return Object.fromEntries(parsed.template.data.map((d) => [d.name, d.value]));
}

function parse(result: { content: Array<{ type: string; text?: string }> }) {
  const first = result.content[0];
  return JSON.parse(first.type === "text" ? first.text ?? "" : "");
}

/** A signed-in client backed by the real TeamSnapCore, with fetch mocked. */
function installClient(event: Record<string, unknown> | null) {
  const core = new TeamSnapCore({
    getCredentials: () => ({ accessToken: "test", clientId: "id", clientSecret: "secret" }),
    onRefresh: async () => null,
  });
  const fake = {
    isAuthenticated: () => true,
    reloadCredentials: () => {},
    getCore: () => core,
    getMe: async () => ({ id: 555 }),
    getEvent: async () => {
      if (!event) throw new Error("not found");
      return event;
    },
    getTeam: async () => ({ id: 10 }),
  };
  _setTeamSnapClient(fake as unknown as TeamSnapClient);
}

describe("teamsnap_update_event on repeating events", () => {
  let calls: Call[];

  beforeEach(() => {
    calls = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ url: String(url), method, body: templateFields(init?.body as string | undefined) });
      return collection([{ id: 42, name: "Practice", is_canceled: true }]);
    }) as typeof globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    _setTeamSnapClient(new TeamSnapClient());
  });

  it("cancels only the one occurrence by default", async () => {
    installClient({ id: 42, repeating_uuid: "abc-123", repeating_type: "weekly" });
    const result = await handleUpdateEvent({
      event_id: "42",
      patch: { is_canceled: true },
      preview: false,
      confirm: true,
    });
    expect(result.isError).toBeFalsy();
    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch?.url).toMatch(/\/events\/42$/);
    expect(patch?.body).toEqual({ is_canceled: true, repeating_include: "none" });
  });

  it("passes a requested series scope through", async () => {
    installClient({ id: 42, repeating_uuid: "abc-123" });
    await handleUpdateEvent({
      event_id: "42",
      patch: { notes: "Bring water" },
      preview: false,
      repeating_include: "future",
    });
    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch?.body).toEqual({ notes: "Bring water", repeating_include: "future" });
  });

  it("sends no series scope for a one-off event", async () => {
    installClient({ id: 42, repeating_uuid: null, repeating_type: null });
    await handleUpdateEvent({ event_id: "42", patch: { notes: "x" }, preview: false, repeating_include: "all" });
    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch?.body).toEqual({ notes: "x" });
  });

  it("rejects an unknown series scope without calling TeamSnap", async () => {
    installClient({ id: 42, repeating_uuid: "abc-123" });
    const result = await handleUpdateEvent({
      event_id: "42",
      patch: { notes: "x" },
      preview: false,
      repeating_include: "everything",
    });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("explains the series scope in a preview without calling TeamSnap", async () => {
    installClient({ id: 42, repeating_uuid: "abc-123" });
    const result = await handleUpdateEvent({ event_id: "42", patch: { is_canceled: true } });
    const body = parse(result);
    expect(body.preview).toBe(true);
    expect(body.series_scope).toContain("this occurrence only");
    expect(calls).toHaveLength(0);
  });
});

describe("teamsnap_send_team_message", () => {
  let calls: Call[];

  beforeEach(() => {
    calls = [];
    __clearIdempotencyCache();
    globalThis.fetch = vi.fn(async (url, init) => {
      const u = String(url);
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ url: u, method, body: templateFields(init?.body as string | undefined) });
      if (u.includes("/members/search")) {
        return collection([{ id: 777, team_id: 10, user_id: 555 }]);
      }
      if (u.endsWith("/forum_posts") && method === "POST") {
        return collection([{ id: 9001, forum_topic_id: 33, member_id: 777, message: "See you Saturday" }]);
      }
      throw new Error(`Unexpected ${method} ${u}`);
    }) as typeof globalThis.fetch;
    installClient(null);
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    _setTeamSnapClient(new TeamSnapClient());
  });

  it("previews a message board post without calling TeamSnap", async () => {
    const result = await handleSendTeamMessage({ team_id: "10", forum_topic_id: "33", body: "See you Saturday" });
    const body = parse(result);
    expect(body.preview).toBe(true);
    expect(body.would_post).toBe("forum_posts");
    expect(calls).toHaveLength(0);
  });

  it("posts to the forum topic as the signed-in user's member, not to /messages", async () => {
    const result = await handleSendTeamMessage({
      team_id: "10",
      forum_topic_id: "33",
      body: "See you Saturday",
      preview: false,
    });
    expect(result.isError).toBeFalsy();
    expect(calls.some((c) => /\/messages(\?|$)/.test(c.url))).toBe(false);
    const lookup = calls.find((c) => c.url.includes("/members/search"));
    expect(lookup?.url).toContain("team_id=10");
    expect(lookup?.url).toContain("user_id=555");
    const post = calls.find((c) => c.method === "POST");
    expect(post?.body).toEqual({ forum_topic_id: "33", member_id: 777, message: "See you Saturday" });
    expect(parse(result).id).toBe(9001);
  });

  it("requires a forum topic", async () => {
    await expect(handleSendTeamMessage({ team_id: "10", body: "Hi", preview: false })).rejects.toThrow(
      /forum_topic_id is required/
    );
    expect(calls).toHaveLength(0);
  });
});

describe("teamsnap_get_forum_posts", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
    _setTeamSnapClient(new TeamSnapClient());
  });

  it("reads a post's text from TeamSnap's message field", async () => {
    globalThis.fetch = vi.fn(async () =>
      collection([{ id: 1, member_id: 777, message: "Practice moved", created_at: "2026-12-01T00:00:00Z" }])
    ) as typeof globalThis.fetch;
    installClient(null);
    const result = await handleGetForumPosts({ topic_id: "33" });
    expect(parse(result).posts[0].body).toBe("Practice moved");
  });
});
