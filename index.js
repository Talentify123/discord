import "dotenv/config";
import {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  EmbedBuilder,
  PermissionFlagsBits,
} from "discord.js";

const cfg = {
  token: process.env.DISCORD_TOKEN,
  logChannelId: process.env.LOG_CHANNEL_ID || "",
  ignoreRoles: (process.env.IGNORE_ROLE_IDS || "").split(",").map((s) => s.trim()).filter(Boolean),
  allowedDomains: (process.env.ALLOWED_DOMAINS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
  spamLimit: Number(process.env.SPAM_LIMIT || 5),
  spamWindow: Number(process.env.SPAM_WINDOW_MS || 3000),
  duplicateWindow: Number(process.env.DUPLICATE_WINDOW_MS || 1500),
  timeoutSeconds: Number(process.env.TIMEOUT_SECONDS || 10),
  maxMentions: Number(process.env.MAX_MENTIONS || 5),
  deleteLinks: (process.env.DELETE_LINKS || "true") === "true",
  antiSpam: (process.env.ANTI_SPAM || "true") === "true",
  antiMention: (process.env.ANTI_MENTION_SPAM || "true") === "true",
};

if (!cfg.token) {
  console.error("DISCORD_TOKEN is missing. Copy .env.example to .env and fill it in.");
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Message, Partials.Channel, Partials.User, Partials.GuildMember],
});

// userId -> { stamps: number[], lastContent: string, lastAt: number, strikes: number }
const trackers = new Map();

const URL_RE = /(?:https?:\/\/|www\.)[^\s<>]+/gi;
const INVITE_RE = /(?:discord\.gg|discord(?:app)?\.com\/invite)\/[a-z0-9-]+/gi;

function isImmune(message) {
  if (!message.member) return false;
  return cfg.ignoreRoles.some((id) => message.member.roles.cache.has(id));
}

function hasAllowedDomain(text) {
  if (cfg.allowedDomains.length === 0) return false;
  const lower = text.toLowerCase();
  return cfg.allowedDomains.some((d) => lower.includes(d));
}

function findLinks(text) {
  const found = new Set();
  let m;
  while ((m = URL_RE.exec(text)) !== null) found.add(m[0]);
  URL_RE.lastIndex = 0;
  while ((m = INVITE_RE.exec(text)) !== null) found.add(m[0]);
  INVITE_RE.lastIndex = 0;
  return [...found];
}

async function logAction(message, title, detail, color) {
  if (!cfg.logChannelId) return;
  try {
    const ch = await client.channels.fetch(cfg.logChannelId);
    if (!ch || !ch.isTextBased()) return;
    const embed = new EmbedBuilder()
      .setTitle(title)
      .setColor(color)
      .addFields(
        { name: "User", value: `${message.author.tag} (${message.author.id})` },
        { name: "Channel", value: `<#${message.channelId}>` },
        { name: "Reason", value: detail.slice(0, 900) || "none" }
      )
      .setTimestamp();
    await ch.send({ embeds: [embed] });
  } catch (err) {
    console.error("log failed:", err.message);
  }
}

async function warnAndDelete(message, reason) {
  try {
    await message.delete();
  } catch {
    return false;
  }
  try {
    const dm = await message.author.send(
      `Your message in **${message.guild?.name || "a server"}** was removed: ${reason}`
    );
    setTimeout(() => dm.delete().catch(() => {}), 15000);
  } catch {
    // DMs disabled, that's fine.
  }
  await logAction(message, "Guard: message removed", reason, 0xffaa33);
  return true;
}

async function timeoutUser(message, reason) {
  if (!message.member) return;
  const perms = message.guild?.members?.me;
  if (!perms || !perms.permissions.has(PermissionFlagsBits.ModerateMembers)) return;
  try {
    await message.member.timeout(cfg.timeoutSeconds * 1000, reason);
    await logAction(message, "Guard: timeout", `${reason} (${cfg.timeoutSeconds}s)`, 0xff5544);
  } catch (err) {
    console.error("timeout failed:", err.message);
  }
}

client.once(Events.ClientReady, (c) => {
  console.log(`[Guard] logged in as ${c.user.tag}`);
  console.log(`[Guard] spam ${cfg.spamLimit}/${cfg.spamWindow}ms | links=${cfg.deleteLinks} | mentions=${cfg.antiMention}`);
});

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || message.system || !message.guild) return;
  if (message.content.startsWith("!guard")) {
    await message.reply(
      `Guard active. limits: ${cfg.spamLimit} msgs / ${cfg.spamWindow}ms, ` +
      `links=${cfg.deleteLinks}, mentions<=${cfg.maxMentions}, timeout=${cfg.timeoutSeconds}s`
    );
    return;
  }
  if (isImmune(message)) return;

  const now = Date.now();
  const text = message.content;
  const tracker = trackers.get(message.author.id) || { stamps: [], lastContent: "", lastAt: 0, strikes: 0 };

  // Link filter
  if (cfg.deleteLinks) {
    const links = findLinks(text);
    if (links.length && !hasAllowedDomain(text)) {
      if (await warnAndDelete(message, "Links are not allowed here.")) {
        tracker.strikes += 1;
        if (tracker.strikes >= 3) await timeoutUser(message, "Repeated link posting");
      }
      trackers.set(message.author.id, tracker);
      return;
    }
  }

  // Mention spam
  if (cfg.antiMention && message.mentions.users.size >= cfg.maxMentions) {
    if (await warnAndDelete(message, `Mass mention (${message.mentions.users.size} users).`)) {
      await timeoutUser(message, "Mass mention");
    }
    trackers.set(message.author.id, tracker);
    return;
  }

  // Anti-spam: sliding window + duplicate detection
  if (cfg.antiSpam) {
    tracker.stamps = tracker.stamps.filter((t) => now - t < cfg.spamWindow);
    const duplicate =
      tracker.lastContent === text && text.length > 0 && now - tracker.lastAt < cfg.duplicateWindow;

    if (duplicate || tracker.stamps.length >= cfg.spamLimit) {
      const reason = duplicate ? "Repeated message" : `Spam (${tracker.stamps.length + 1} in ${cfg.spamWindow}ms)`;
      if (await warnAndDelete(message, reason)) {
        tracker.stamps = [];
        tracker.strikes += 1;
        if (tracker.strikes >= 3) await timeoutUser(message, "Repeated spam");
      }
      tracker.lastContent = text;
      tracker.lastAt = now;
      trackers.set(message.author.id, tracker);
      return;
    }

    tracker.stamps.push(now);
    tracker.lastContent = text;
    tracker.lastAt = now;
  }

  tracker.strikes = Math.max(0, tracker.strikes - 1);
  trackers.set(message.author.id, tracker);
});

// Keep the tracker map from growing forever.
setInterval(() => {
  const cutoff = Date.now() - Math.max(cfg.spamWindow, cfg.duplicateWindow) * 5;
  for (const [id, t] of trackers) {
    if (t.stamps.length === 0 && nowSafe(t.lastAt) < cutoff) trackers.delete(id);
  }
}, 60000);
function nowSafe(t) { return t || 0; }

client.login(cfg.token);
