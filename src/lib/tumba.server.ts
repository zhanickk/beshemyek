import type { SupabaseClient } from "@supabase/supabase-js";
import { telegram, inlineKeyboard, buildDeepLink } from "@/lib/telegram.server";
import { moderateText } from "@/lib/moderation.server";
import { isFeatureEnabled } from "@/lib/features.server";

export type TumbaCategory = "confession" | "compliment" | "question" | "ship" | "ama";

const CATEGORY_LABELS: Record<TumbaCategory, string> = {
  confession: "🗣 Gossip",
  compliment: "🗣 Gossip",
  question: "🗣 Gossip",
  ship: "🗣 Gossip",
  ama: "🎤 Вопрос для EB (AMA)",
};

const THRESHOLD_MIN = 5;
const THRESHOLD_MAX = 8;

const DIGEST_HEADERS = [
  "🍬",
  "📰",
  "🗞",
  "✨",
  "💌",
  "🫣",
  "🔥",
  "👀",
];

function randomThreshold(): number {
  return THRESHOLD_MIN + Math.floor(Math.random() * (THRESHOLD_MAX - THRESHOLD_MIN + 1));
}

function shuffle<T>(arr: T[]): T[] {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Pending non-AMA sugar messages waiting for digest. */
export async function countPendingTumba(admin: SupabaseClient, chatId: string): Promise<number> {
  const { count } = await admin
    .from("tumba_messages")
    .select("id", { count: "exact", head: true })
    .eq("chat_id", chatId)
    .eq("status", "approved")
    .neq("category", "ama");
  return count ?? 0;
}

async function getOrInitThreshold(admin: SupabaseClient, chatId: string): Promise<number> {
  const { data: s } = await admin
    .from("bot_settings")
    .select("id, tumba_digest_threshold")
    .eq("chat_id", chatId)
    .maybeSingle();
  if (s?.tumba_digest_threshold && s.tumba_digest_threshold >= THRESHOLD_MIN) {
    return s.tumba_digest_threshold;
  }
  const t = randomThreshold();
  if (s?.id) {
    await admin.from("bot_settings").update({ tumba_digest_threshold: t }).eq("id", s.id);
  }
  return t;
}

async function resetThreshold(admin: SupabaseClient, chatId: string) {
  const t = randomThreshold();
  await admin.from("bot_settings").update({ tumba_digest_threshold: t }).eq("chat_id", chatId);
}

export async function sendTumbaGroupReminder(
  telegramChatId: number,
  chatUuid: string,
  fromName?: string,
) {
  const link = await buildDeepLink(`tumba_${chatUuid}`);
  const prefix = fromName ? `${fromName}, ` : "";
  await telegram.sendMessage(
    telegramChatId,
    `${prefix}Gossip пишем не тут, а в личке у меня 🤫`,
    link
      ? {
          reply_markup: inlineKeyboard([
            [{ text: "🗣 Написать Gossip в личке", url: link }],
          ]),
        }
      : undefined,
  );
}

export function looksLikeTumbaIntent(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (t === "тумба" || t === "сахарок" || t === "tumba") return true;
  return /\b(тумба|сахарок|tumba)\b/i.test(t) && /\b(напиш|хочу|гоу|го|кину|отправ|кинь|скинь|тумб)\b/i.test(t);
}

export async function beginTumbaDialog(
  admin: SupabaseClient,
  telegramUserId: number,
  chatId: string,
  forcedCategory?: TumbaCategory,
) {
  await admin.from("bot_dialogs").upsert({
    telegram_user_id: telegramUserId,
    kind: "tumba_compose",
    state: { chatId, category: forcedCategory ?? "confession", step: "body" },
  });
  await telegram.sendMessage(telegramUserId, forcedCategory === "ama"
    ? "🎤 Напиши анонимный вопрос для EB одним сообщением:"
    : "🗣 <b>Gossip</b>\nНапиши сообщение и отправь его. Без адресата и категорий, всё анонимно.");
}

export async function handleTumbaCategoryChoice(_admin: SupabaseClient, _telegramUserId: number, _category: TumbaCategory) {
  // Compatibility for old inline buttons already delivered to Telegram.
}

export async function postTumbaDigest(
  admin: SupabaseClient,
  chatId: string,
  telegramChatId: number,
  category: TumbaCategory | "all" = "all",
) {
  let q = admin.from("tumba_messages").select("*").eq("chat_id", chatId).eq("status", "approved");
  if (category !== "all") q = q.eq("category", category);
  else q = q.neq("category", "ama");
  const { data: messages } = await q;
  if (!messages?.length) return 0;
  const shuffled = shuffle(messages);
  await telegram.sendMessage(telegramChatId, `🗣 <b>Gossip</b> · ${shuffled.length} анонимных сообщений`);
  for (const item of shuffled) {
    const safeBody = item.body.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    await telegram.sendMessage(telegramChatId, `🗣\n${safeBody}`);
  }
  await admin.from("tumba_messages").update({ status: "posted", posted_at: new Date().toISOString() }).in("id", messages.map((m) => m.id));
  return messages.length;
}

/** After a new sugar is saved — publish digest if threshold reached. */
export async function maybePublishTumbaDigest(
  admin: SupabaseClient,
  chatId: string,
  telegramChatId: number,
) {
  if (!(await isFeatureEnabled(admin, chatId, "tumba"))) return;
  const count = await countPendingTumba(admin, chatId);
  if (count === 0) return;
  const threshold = await getOrInitThreshold(admin, chatId);
  if (count < threshold) return;
  await postTumbaDigest(admin, chatId, telegramChatId, "all");
  await resetThreshold(admin, chatId);
}

/** Cron backup: check every chat for threshold. */
export async function runTumbaAccumulationTick(admin: SupabaseClient) {
  const { data: chats } = await admin
    .from("chats")
    .select("id, telegram_chat_id")
    .eq("is_active", true);
  for (const chat of chats ?? []) {
    try {
      if (!(await isFeatureEnabled(admin, chat.id, "tumba"))) continue;
      await maybePublishTumbaDigest(admin, chat.id, chat.telegram_chat_id);
    } catch (e) {
      console.error(`tumba accumulation tick failed for ${chat.telegram_chat_id}`, e);
    }
  }
}

/** Returns true if the message was consumed by the dialog. */
export async function handleTumbaDialogMessage(
  admin: SupabaseClient,
  dialog: { telegram_user_id: number; state: any },
  text: string,
): Promise<boolean> {
  const state = dialog.state;
  if (state.step === "body") {
    const moderation = await moderateText(text);
    if (!moderation.approved) {
      await admin.from("bot_dialogs").delete().eq("telegram_user_id", dialog.telegram_user_id);
      await telegram.sendMessage(
        dialog.telegram_user_id,
        "Эм, братишка, это не пройдёт модерацию (хейт/личные данные). Попробуй переформулировать и отправь заново.",
      );
      return true;
    }
    await admin.from("tumba_messages").insert({
      chat_id: state.chatId,
      from_telegram_user_id: dialog.telegram_user_id,
      to_username: null,
      category: state.category,
      body: text.trim(),
      status: "approved",
    });
    await admin.from("bot_dialogs").delete().eq("telegram_user_id", dialog.telegram_user_id);

    const { data: chatRow } = await admin
      .from("chats")
      .select("telegram_chat_id")
      .eq("id", state.chatId)
      .maybeSingle();

    if (state.category === "ama") {
      await telegram.sendMessage(
        dialog.telegram_user_id,
        "Принято! Вопрос уйдёт в следующий батч AMA. 🎤",
      );
    } else {
      const pending = await countPendingTumba(admin, state.chatId);
      const threshold = await getOrInitThreshold(admin, state.chatId);
      await telegram.sendMessage(
        dialog.telegram_user_id,
        `Принято! 🍬 Gossip в очереди (${pending}/${threshold}). Когда наберётся — каждое сообщение появится в чате отдельно.`,
      );
      if (chatRow?.telegram_chat_id) {
        await maybePublishTumbaDigest(admin, state.chatId, chatRow.telegram_chat_id);
      }
    }
    return true;
  }
  return false;
}
