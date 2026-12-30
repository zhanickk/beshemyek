import { createHmac, timingSafeEqual } from "crypto";
import { getAdmin } from "@/lib/supabase-admin.server";
import { buildDeepLink, telegram, tgDisplayName, tgUserMention } from "@/lib/telegram.server";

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
 * Handles /poster (group or DM) and the /start poster deep link.
 * Returns true if the update was consumed.
 */
export async function handlePosterCommand(update: any, origin: string): Promise<boolean> {
  const message = update?.message;
  const text: string = message?.text ?? "";
  if (!message?.chat?.id || message.from?.is_bot) return false;
  const isPrivate = message.chat.type === "private";
  const [command, mentioned] = (text.trim().split(/\s/)[0] ?? "").toLowerCase().split("@");
  const isPoster = command === "/poster" || command === "/postcard";

  if (isPrivate) {
    if (!isPoster && !/^\/start poster$/.test(text.trim())) return false;
    await telegram.sendMessage(
      message.chat.id,
      "🎄 <b>Новогодний постер</b>\nВыбери картинку, напиши поздравление и отправь. Красиво расставлю сам.",
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: "🎁 Сделать постер", web_app: { url: `${origin}/posters/index.html` } }],
          ],
        },
      },
    );
    return true;
  }

  if (!isPoster) return false;
  const link = await buildDeepLink("poster");
  if (!link) return false;
  // "/poster@other_bot" is meant for someone else.
  if (mentioned && !link.toLowerCase().startsWith(`https://t.me/${mentioned}?`)) return false;
  await telegram.sendMessage(
    message.chat.id,
    "🎄 Напиши новогоднее поздравление, а я поставлю его на красивый постер!",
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

/** POSTER_CHAT_ID if configured, otherwise the creator's DM. */
async function resolveInbox(): Promise<string | number | null> {
  if (process.env.POSTER_CHAT_ID) return process.env.POSTER_CHAT_ID;
  const { data } = await getAdmin()
    .from("chat_members")
    .select("telegram_user_id")
    .ilike("username", CREATOR_USERNAME)
    .limit(1);
  return data?.[0]?.telegram_user_id ?? null;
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

  const previous = lastSent.get(user.id) ?? 0;
  if (Date.now() - previous < COOLDOWN_MS) return fail(429, "Подожди немного и отправь ещё раз");
  lastSent.set(user.id, Date.now());

  try {
    const inbox = await resolveInbox();
    if (!inbox) throw new Error("poster inbox not found, set POSTER_CHAT_ID");
    const name = POSTER_NAMES[Number(form.get("poster"))] ?? "Постер";
    const out = new FormData();
    out.set("chat_id", String(inbox));
    out.set("parse_mode", "HTML");
    out.set(
      "caption",
      `🎄 ${name}\nОт: ${escapeHtml(tgDisplayName(user))}, ${tgUserMention(user)}`,
    );
    // As a document, so Telegram doesn't recompress it.
    out.set("document", new Blob([bytes], { type: "image/jpeg" }), `poster_${user.id}.jpg`);
    const res = await fetch(
      `https://api.telegram.org/bot${process.env.TELEGRAM_API_KEY}/sendDocument`,
      { method: "POST", body: out },
    );
    if (!res.ok) throw new Error(`sendDocument failed [${res.status}]: ${await res.text()}`);
  } catch (e) {
    lastSent.delete(user.id);
    console.error("poster upload failed", e);
    return fail(502, "Не получилось отправить, попробуй чуть позже");
  }
  return Response.json({ ok: true });
}
