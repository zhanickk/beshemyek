import { createHmac, timingSafeEqual } from "crypto";
import { buildDmReplyKeyboard, DM_MENU } from "@/lib/keyboards.server";
import { isCreator } from "@/lib/sovereign.server";
import { getAdmin } from "@/lib/supabase-admin.server";
import {
  buildDeepLink,
  telegram,
  tgCall,
  tgDisplayName,
  tgUserMention,
} from "@/lib/telegram.server";

const CREATOR_USERNAME = "zhanickk";
const POSTER_NAMES = ["Снегурочка", "Эльфы", "Бегемотик", "От кого и кому"];
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const INIT_DATA_MAX_AGE_SEC = 24 * 60 * 60;
const COOLDOWN_MS = 20_000;

type PosterUser = {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
};

const lastSent = new Map<number, number>();

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Handles /poster (group or DM), the /start poster deep link and the creator's
 * review buttons. Returns true if the update was consumed.
 */
export async function handlePosterCommand(update: any, origin: string): Promise<boolean> {
  if (update?.callback_query?.data?.startsWith("pst:")) {
    await handleReview(update.callback_query);
    return true;
  }
  const message = update?.message;
  const text: string = message?.text ?? "";
  if (!message?.chat?.id || message.from?.is_bot) return false;
  const isPrivate = message.chat.type === "private";
  const [command, mentioned] = (text.trim().split(/\s/)[0] ?? "").toLowerCase().split("@");
  const isPoster = command === "/poster" || command === "/postcard";

  if (isPrivate) {
    const start = text.trim().match(/^\/start poster(?:_(-\d+))?$/);
    const fromMenu = text.trim() === DM_MENU.poster;
    if (!isPoster && !start && !fromMenu) return false;
    // Brings the current menu to people who have an old one or none yet.
    if (!fromMenu) {
      await telegram.sendMessage(
        message.chat.id,
        "С наступающим! 🎉 Постеры всегда под рукой в меню внизу.",
        {
          reply_markup: buildDmReplyKeyboard(),
        },
      );
    }
    const query = start?.[1] ? `?chat=${start[1]}` : "";
    await telegram.sendMessage(
      message.chat.id,
      "🎄 <b>Новогодний постер</b>\nВыбери картинку, напиши поздравление и укажи, кому его передать. Можно анонимно.",
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: "🎁 Сделать постер", web_app: { url: `${origin}/posters/${query}` } }],
          ],
        },
      },
    );
    return true;
  }

  if (!isPoster) return false;
  const link = await buildDeepLink(`poster_${message.chat.id}`);
  if (!link) return false;
  // "/poster@other_bot" is meant for someone else.
  if (mentioned && !link.toLowerCase().startsWith(`https://t.me/${mentioned}?`)) return false;
  await telegram.sendMessage(
    message.chat.id,
    "🎄 Поздравь кого-нибудь с Новым годом! Поставлю твой текст на красивый постер и передам. Можно анонимно.",
    {
      ...(message.message_thread_id ? { message_thread_id: message.message_thread_id } : {}),
      reply_markup: { inline_keyboard: [[{ text: "🎁 Сделать постер", url: link }]] },
    },
  );
  return true;
}

/** Validates Telegram Mini App initData, returns the user or null. */
export function verifyInitData(initData: string): PosterUser | null {
  const token = process.env.TELEGRAM_API_KEY;
  if (!token || !initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash") ?? "";
  params.delete("hash");
  const checkString = [...params.entries()]
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  const expected = createHmac("sha256", secret).update(checkString).digest();
  const actual = Buffer.from(hash, "hex");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  const age = Date.now() / 1000 - Number(params.get("auth_date"));
  if (!(age < INIT_DATA_MAX_AGE_SEC)) return null;
  try {
    const user = JSON.parse(params.get("user") ?? "");
    return typeof user?.id === "number" ? user : null;
  } catch {
    return null;
  }
}

/** Telegram id by username, from people who have written in the bot's chats. */
async function findUserId(username: string): Promise<number | null> {
  const { data } = await getAdmin()
    .from("chat_members")
    .select("telegram_user_id, username")
    // "_" is a wildcard in ILIKE and is common in usernames.
    .ilike("username", username.replace(/_/g, "\\_"))
    .limit(20);
  const exact = data?.find((m) => m.username?.toLowerCase() === username.toLowerCase());
  return exact?.telegram_user_id ?? null;
}

async function findGroup(telegramChatId: number) {
  if (!Number.isSafeInteger(telegramChatId) || telegramChatId >= 0) return null;
  const { data } = await getAdmin()
    .from("chats")
    .select("telegram_chat_id, title")
    .eq("telegram_chat_id", telegramChatId)
    .eq("is_active", true)
    .maybeSingle();
  return data;
}

/** The group the sender came from, otherwise an active group they are in. */
async function resolveGroup(requested: number, senderId: number) {
  const direct = await findGroup(requested);
  if (direct) return direct;
  const { data } = await getAdmin()
    .from("chat_members")
    .select("chats!inner(telegram_chat_id, title, is_active)")
    .eq("telegram_user_id", senderId)
    .eq("chats.is_active", true)
    .lt("chats.telegram_chat_id", 0)
    .limit(1);
  const chat: any = data?.[0]?.chats;
  return (Array.isArray(chat) ? chat[0] : chat) ?? null;
}

const reviewing = new Set<number>();

/**
 * Review buttons: pst:<dm|chat|no>:<sender id>:<a(non)|n(amed)>:<group id>.
 * The recipient is read from the first caption line, the image from the message itself.
 */
async function handleReview(cb: any) {
  const message = cb.message;
  if (!isCreator(cb.from) || message?.chat?.type !== "private" || !message.photo?.length) {
    await telegram.answerCallbackQuery(cb.id, "Проверять постеры может только создатель", true);
    return;
  }
  const [, action, senderId, mode, groupId] = String(cb.data).split(":");
  const caption: string = message.caption ?? "";
  const recipient = caption.match(/^Кому: @(\w+)/)?.[1];
  if (!recipient || reviewing.has(message.message_id)) {
    await telegram.answerCallbackQuery(cb.id);
    return;
  }

  reviewing.add(message.message_id);
  try {
    let verdict = "❌ Отклонено";
    let notice = `Постер для @${recipient} не прошёл проверку 🙏 Можешь сделать другой: /poster`;

    if (action !== "no") {
      let target: number | null = Number(groupId);
      if (action === "dm") {
        target = await findUserId(recipient);
        // A username may have moved to another person since we saved it.
        const owner = target ? await telegram.getChat(target).catch(() => null) : null;
        if (owner?.result?.username?.toLowerCase() !== recipient.toLowerCase()) target = null;
      }
      if (!target) {
        await telegram.answerCallbackQuery(
          cb.id,
          `Не могу написать @${recipient}: человек не запускал бота. Отправь в чат или попроси его нажать «Старт».`,
          true,
        );
        return;
      }
      let from = "Аноним 🤫";
      if (mode !== "a") {
        const sender = await telegram.getChat(Number(senderId));
        from = `${escapeHtml(tgDisplayName(sender.result))}, ${tgUserMention(sender.result)}`;
      }
      try {
        await tgCall("sendPhoto", {
          chat_id: target,
          photo: message.photo[message.photo.length - 1].file_id,
          caption: `🎄 Кому: @${recipient}\nОт: ${from}`,
          parse_mode: "HTML",
          show_caption_above_media: true,
        });
      } catch (e) {
        console.error("poster delivery failed", e);
        await telegram.answerCallbackQuery(
          cb.id,
          action === "dm"
            ? `Не получилось написать @${recipient}: человек не запускал бота или заблокировал его. Можно отправить в чат.`
            : "Не получилось отправить в чат. Проверь, что бот там есть и может слать фото.",
          true,
        );
        return;
      }
      verdict = action === "dm" ? "✅ Отправлено в личку" : "✅ Отправлено в чат";
      notice = `Твой постер для @${recipient} доставлен ${action === "dm" ? "в личку" : "в общий чат"} 🎉`;
    }

    await telegram.answerCallbackQuery(cb.id, verdict);
    await tgCall("editMessageCaption", {
      chat_id: message.chat.id,
      message_id: message.message_id,
      caption: `${caption}\n\n${verdict}`,
      show_caption_above_media: true,
    }).catch((e) => console.error("poster review edit failed", e));
    await telegram
      .sendMessage(Number(senderId), notice)
      .catch((e) => console.error("poster sender notice failed", e));
  } finally {
    reviewing.delete(message.message_id);
  }
}

const fail = (status: number, error: string) => Response.json({ ok: false, error }, { status });

export async function handlePosterUpload(request: Request): Promise<Response> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_IMAGE_BYTES + 100_000) {
    return fail(413, "Картинка слишком большая");
  }
  const form = await request.formData().catch(() => null);
  const user = verifyInitData(String(form?.get("initData") ?? ""));
  if (!form || !user) return fail(401, "Открой постеры заново через бота");

  const image = form.get("image");
  if (!(image instanceof Blob) || image.size > MAX_IMAGE_BYTES) {
    return fail(400, "Не получилось прочитать картинку");
  }
  const bytes = new Uint8Array(await image.arrayBuffer());
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    return fail(400, "Не получилось прочитать картинку");
  }

  const recipient = String(form.get("recipient") ?? "").match(/^@?(\w{4,32})$/)?.[1];
  if (!recipient) return fail(400, "Проверь username получателя");
  const anonymous = form.get("anonymous") === "1";

  const previous = lastSent.get(user.id) ?? 0;
  if (Date.now() - previous < COOLDOWN_MS) return fail(429, "Подожди немного и отправь ещё раз");
  lastSent.set(user.id, Date.now());

  try {
    const [reviewerId, group, known] = await Promise.all([
      findUserId(CREATOR_USERNAME),
      resolveGroup(Number(form.get("chat")), user.id),
      findUserId(recipient),
    ]);
    if (!reviewerId) throw new Error("creator not found in chat_members");
    const name = POSTER_NAMES[Number(form.get("poster"))] ?? "Постер";
    const data = (action: string) =>
      `pst:${action}:${user.id}:${anonymous ? "a" : "n"}:${group?.telegram_chat_id ?? 0}`;
    const out = new FormData();
    out.set("chat_id", String(reviewerId));
    out.set("parse_mode", "HTML");
    out.set("show_caption_above_media", "true");
    out.set(
      "caption",
      [
        // handleReview parses this line, keep its format.
        `Кому: @${recipient}`,
        `От: ${escapeHtml(tgDisplayName(user))}, ${tgUserMention(user)}`,
        anonymous ? "🤫 Анонимно: получатель имя не увидит" : "",
        known ? "" : "⚠️ Этого username нет среди участников чатов, проверь",
        `Постер: ${name}`,
      ]
        .filter(Boolean)
        .join("\n"),
    );
    const title = String(group?.title ?? "").slice(0, 30);
    out.set(
      "reply_markup",
      JSON.stringify({
        inline_keyboard: [
          [{ text: "✅ Отправить в личку", callback_data: data("dm") }],
          ...(group ? [[{ text: `📢 В чат «${title}»`, callback_data: data("chat") }]] : []),
          [{ text: "❌ Отклонить", callback_data: data("no") }],
        ],
      }),
    );
    out.set("photo", new Blob([bytes], { type: "image/jpeg" }), "poster.jpg");
    const res = await fetch(
      `https://api.telegram.org/bot${process.env.TELEGRAM_API_KEY}/sendPhoto`,
      { method: "POST", body: out },
    );
    if (!res.ok) throw new Error(`sendPhoto failed [${res.status}]: ${await res.text()}`);
  } catch (e) {
    lastSent.delete(user.id);
    console.error("poster upload failed", e);
    return fail(502, "Не получилось отправить, попробуй чуть позже");
  }
  return Response.json({ ok: true });
}
