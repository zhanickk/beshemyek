import type { SupabaseClient } from "@supabase/supabase-js";
import { telegram, chatMemberTag } from "@/lib/telegram.server";
import { isFeatureEnabled } from "@/lib/features.server";
import { generateEngagementLine } from "@/lib/engagement-ai.server";

const NABROS_TEMPLATES: Array<(name: string | null) => string> = [
  (name) => (name ? `${name}, че сегодня делаем?` : "Треш, че сегодня делаем?"),
  () => "Народ, что обсуждаем? Кидайте сюда движ",
  () => "У кого какие планы на сегодня?",
  (name) =>
    name ? `${name}, есть что интересное для чата?` : "Что интересного у кого происходит?",
  () => "Давайте оживим треш: мем, история или внезапный тейк?",
  () => "Кто чем занят? Можно короткий апдейт сюда",
  () => "Закидывайте тему, которую давно хотели обсудить",
  () => "Какой у нас план на сегодня, народ?",
];

function inQuietHours(quietStart: number | null, quietEnd: number | null, hour: number): boolean {
  if (quietStart == null || quietEnd == null) return false;
  return quietStart < quietEnd
    ? hour >= quietStart && hour < quietEnd
    : hour >= quietStart || hour < quietEnd;
}

/** ~9:00–23:00 Astana (UTC+5) ≈ 04:00–18:00 UTC */
function isWorkingHours(hourUtc: number): boolean {
  return hourUtc >= 4 && hourUtc < 18;
}

function randomEngagementDelayMs(): number {
  return (2 + Math.random() * 4) * 3600 * 1000;
}

/** Silence threshold: 2–4h in working time; respects bot_settings if higher. */
function silenceThresholdMs(settingsMin: number | null | undefined): number {
  const configured = (settingsMin ?? 150) * 60 * 1000;
  const min2h = 120 * 60 * 1000;
  const max4h = 240 * 60 * 1000;
  return Math.min(max4h, Math.max(min2h, configured));
}

async function pickNudgeMember(admin: SupabaseClient, chatId: string) {
  const { data } = await admin
    .from("chat_members")
    .select("display_name, username, telegram_user_id, last_active_at")
    .eq("chat_id", chatId)
    .order("last_active_at", { ascending: true, nullsFirst: false })
    .limit(12);
  const pool = data ?? [];
  if (pool.length === 0) return null;
  return pool[Math.floor(Math.random() * Math.min(5, pool.length))];
}

export async function runEngagementTick(admin: SupabaseClient) {
  const nowHour = new Date().getUTCHours();
  const { data: chats } = await admin
    .from("chats")
    .select("id, telegram_chat_id, last_message_at, bot_settings(*)")
    .eq("is_active", true);

  for (const chat of chats ?? []) {
    try {
      await runEngagementTickForChat(admin, chat, nowHour);
    } catch (e) {
      console.error(`engagement tick failed for chat ${chat.telegram_chat_id}`, e);
    }
  }
}

async function runEngagementTickForChat(
  admin: SupabaseClient,
  chat: { id: string; telegram_chat_id: number; last_message_at: string | null },
  nowHour: number,
) {
  const s: any = Array.isArray((chat as any).bot_settings)
    ? (chat as any).bot_settings[0]
    : (chat as any).bot_settings;
  if (!s) return;
  if (s.is_paused) return;
  if (!(await isFeatureEnabled(admin, chat.id, "random_triggers"))) return;

  const quiet = inQuietHours(s.quiet_start, s.quiet_end, nowHour);
  const working = isWorkingHours(nowHour);
  const now = Date.now();

  const lastBotAt = s.last_bot_message_at ? new Date(s.last_bot_message_at).getTime() : 0;
  const lastHumanAt = chat.last_message_at ? new Date(chat.last_message_at).getTime() : 0;
  const silenceMs = silenceThresholdMs(s.silence_threshold_min);

  const botSpokeLast = lastBotAt > 0 && lastBotAt >= lastHumanAt;
  const silentFor = now - Math.max(lastBotAt, lastHumanAt);

  // Silence breaker: 2–4h no human messages during working hours
  if (!botSpokeLast && silentFor > silenceMs && !quiet && working) {
    const member = await pickNudgeMember(admin, chat.id);
    const tag = member ? chatMemberTag(member) : null;
    const useAi = Math.random() < 0.65;
    const line = useAi
      ? await generateEngagementLine("silence")
      : NABROS_TEMPLATES[Math.floor(Math.random() * NABROS_TEMPLATES.length)](tag);
    // Templates already weave the tag into their own phrasing; the AI line doesn't
    // know about the member at all, so prepend the real tg://user mention in front —
    // never just the plain display name, that doesn't notify or link anyone.
    const text = useAi && tag ? `${tag}, ${line}` : line;
    await telegram.sendChatAction(chat.telegram_chat_id, "typing");
    await telegram.sendMessage(chat.telegram_chat_id, text);
    await admin
      .from("bot_settings")
      .update({ last_bot_message_at: new Date().toISOString() })
      .eq("id", s.id);
    return;
  }

  const nextAt = s.next_engagement_at ? new Date(s.next_engagement_at).getTime() : 0;
  if (nextAt && now >= nextAt && !quiet && working) {
    const member = await pickNudgeMember(admin, chat.id);
    const tag = member ? chatMemberTag(member) : null;
    const useAi = Math.random() < 0.5;
    const line = useAi
      ? await generateEngagementLine("nabros")
      : NABROS_TEMPLATES[Math.floor(Math.random() * NABROS_TEMPLATES.length)](tag);
    const text = useAi && tag ? `${tag}, ${line}` : line;
    await telegram.sendChatAction(chat.telegram_chat_id, "typing");
    await telegram.sendMessage(chat.telegram_chat_id, text);
    await admin
      .from("bot_settings")
      .update({
        last_bot_message_at: new Date().toISOString(),
        next_engagement_at: new Date(now + randomEngagementDelayMs()).toISOString(),
      })
      .eq("id", s.id);
  } else if (!nextAt) {
    await admin
      .from("bot_settings")
      .update({ next_engagement_at: new Date(now + randomEngagementDelayMs()).toISOString() })
      .eq("id", s.id);
  }
}
