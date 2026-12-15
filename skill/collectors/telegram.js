// Telegram: the public web preview of channels (t.me/s/<channel>), no account.
import { isoOrNull, mentionsAny, runWalks, titleMatcher } from './common.js';
import { htmlToText, unescapeHtml } from './html.js';
import { PageError } from './http.js';

const MAX_TITLE = 150;
const POST_START = '<div class="tgme_widget_message_wrap';
const CHANNEL_PROMO = /больше вакансий|подпис|subscribe|more (?:jobs|vacancies)/i;
// Posts open with the role, sometimes below hashtags and the company. Below that it is the description.
const HEAD_LINES = 4, MAX_HEADLINE = 90;
const HASHTAGS = /^(?:#[\p{L}\p{N}_]+[\s,|]*)+$/u;
const LIST_MARK = /^[-–—•·*➡→▪]/u;
const ROLE_MARK = /^[^\p{L}\p{N}\s#]/u;
// Announcements and section names that mention the role but offer no job. A paid post may still be a vacancy.
const NOT_A_ROLE = /[?:]$|собеседовани|вебинар/iu;
// Lists of vacancies with one line per job, and posts of people who look for work.
const NOT_A_VACANCY = /^(?:подборка|дайджест|(?:лучшие\s+)?резюме|ищу\s+работу)(?![\p{L}])/iu;
// «#middle #удаленка / Company / Role / 100 000 ₽ / Опыт работы: …»
const CARD_FACTS = /₽|опыт работы|занятость/iu;
const PLACES = [/\b(?:on-?site|hybrid|office)\s*\(([^)]{2,60})\)/i, /^(?:регион|город|локация|location)\s*:\s*(.{2,60})$/imu, /^(?:🗺|📍)\s*(.{2,60}?)\.?$/mu];
const ANYWHERE = /remote|удал[её]н|worldwide|весь мир/iu;
const EMPLOYERS = [
  /^(?:компания|company)\s*:\s*(.{2,60})$/iu,
  /^([^,]{2,60}?)\s+(?:[—–-]\s.{2,120}\s[—–-]\s+)?ищет\s/iu,
  /^в\s+(.{2,60}?)\s+[—–-]\s/u,
  /^(.{2,60}?)\s+(?:is|are)\s+(?:an?|the)\s/,
  /\sв\s+([A-Za-z][^|]{1,40})$/u,
];
const NOT_A_NAME = /компани|команд|стартап|клиент|проект|(?<![\p{L}])IT(?![\p{L}])$/iu;
const TITLE_TAIL = /\s*(?:\s#[\p{L}_]|https?:\/\/|\|\s*смотреть вакансию).*$/iu;
// Pages of the channel itself, and the page with the vacancy when a post has several links.
const SOCIAL = /^https:\/\/(?:[\w-]+\.)*(?:t\.me|telegram\.(?:me|org)|vk\.(?:com|ru)|max\.ru|youtube\.com|facebook\.com|fb\.com|instagram\.com)(?:\/|$)/i;
const VACANCY_PAGE = /job|vacanc|career|hiring|apply/i;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;

function parsePost(html) {
  const id = /data-post="([A-Za-z0-9_]+)\/(\d+)"/.exec(html);
  const markup = /<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(html)?.[1];
  if (!id) return null;
  const links = [...(markup || '').matchAll(/<a\b[^>]*href="(https:\/\/[^"]+)"/g)].map(m => unescapeHtml(m[1]));
  return {
    channel: id[1].toLowerCase(), message: Number(id[2]), text: htmlToText(markup), links,
    at: isoOrNull(/<time[^>]*datetime="([^"]+)"/.exec(html)?.[1]), forwarded: html.includes('tgme_widget_message_forwarded_from'),
  };
}

export function parseChannel(html) {
  // Groups, private and renamed channels redirect to a profile page without posts.
  if (!/tgme_channel_info|tgme_channel_history/.test(html)) return /class="tgme_page[ "_]/.test(html) ? { posts: [], more: false } : null;
  const posts = html.split(POST_START).slice(1).map(parsePost).filter(Boolean).sort((a, b) => b.message - a.message);
  return { posts, more: /data-before="\d+"/.test(html) };
}

function formatOf(text) {
  const remote = /\bremote\b|удал[её]нн/i.test(text), hybrid = /\bhybrid\b|гибрид/i.test(text), office = /\bon-?site\b|\boffice\b|офис/i.test(text);
  return [remote, hybrid, office].filter(Boolean).length !== 1 ? null : remote ? 'remote' : hybrid ? 'hybrid' : 'office';
}

// The role is in the first lines or in a marked list of roles at the top («🔹 …»), never inside the description.
function headOf(raw, suits) {
  const bare = l => l.replace(/^[^\p{L}\p{N}«]+/u, '').replace(/^вакансия:?\s+/iu, '').replace(TITLE_TAIL, '');
  const body = raw.filter(l => !HASHTAGS.test(l));
  const lines = body.map(bare).filter(Boolean);
  if (HASHTAGS.test(raw[0] || '') && lines.slice(2, 4).some(l => CARD_FACTS.test(l))) return { lines, title: lines[1], company: lines[0] };
  const mark = ROLE_MARK.exec(body[0] || '')?.[0];
  const heads = body.filter((l, i) => !NOT_A_ROLE.test(l) && !CHANNEL_PROMO.test(l) && (!i || (!LIST_MARK.test(l) && ((i < HEAD_LINES && l.length <= MAX_HEADLINE && !/[.!?…]$/.test(l)) || (mark && l.startsWith(mark)))))).map(bare);
  return { lines, title: heads.find(suits), first: heads[0], company: null };
}

function companyOf(lines) {
  for (const re of EMPLOYERS) for (const line of lines.slice(0, 6)) {
    const name = re.exec(line)?.[1].replace(/^[«"]|[»"]$/gu, '').trim();
    if (name && !NOT_A_NAME.test(name)) return name;
  }
  return null;
}

function placeOf(text) {
  const place = PLACES.map(re => re.exec(text)?.[1].trim()).find(Boolean);
  return place && !ANYWHERE.test(place) ? place : null;
}

// One record per message: its link is the identity.
export function toRecord(post, suits, coreStack, now) {
  const head = headOf(post.text.split('\n').map(l => l.trim()).filter(Boolean), suits), { lines } = head;
  if (NOT_A_VACANCY.test(lines[0] || '')) return null;
  const named = head.company ? (suits(head.title) ? head.title : null) : head.title;
  const title = named || (mentionsAny(post.text, coreStack) ? head.title || head.first : null);
  if (!title || title.length > MAX_TITLE) return null;
  const url = `https://t.me/${post.channel}/${post.message}`;
  const own = post.text.split('\n').filter(l => !CHANNEL_PROMO.test(l)).join('\n');
  const employer = head.company || companyOf(lines);
  const handle = [...own.matchAll(/(?<![\w/.@])@([A-Za-z][A-Za-z0-9_]{4,31})\b/g)].map(m => m[1]).find(h => h.toLowerCase() !== post.channel);
  const email = EMAIL.exec(own)?.[0];
  const contact = email ? { type: 'email', value: email } : handle ? { type: 'telegram', value: '@' + handle } : null;
  const pages = post.links.filter(l => !SOCIAL.test(l)), page = pages.find(l => VACANCY_PAGE.test(l)) || pages[0];
  return {
    platform: 'telegram', source_vacancy_id: `${post.channel}/${post.message}`, tg_message_link: url, source_channel: post.channel,
    title, company: employer, location: placeOf(own), work_format: formatOf(own), is_repost: post.forwarded, posted_date: post.at,
    full_description: page ? `${own.trim()}\n\nСсылка в сообщении: ${page}` : own.trim(),
    page_status: 'ok', verified_at: now.toISOString(), enrichment_attempted: true,
    response_route: page ? 'page' : contact ? 'contact' : 'unknown',
    ...(contact ? { contacts: [{ ...contact, source_url: url }] } : {}),
  };
}

export function search({ queries }, { client, profile, now, rules }) {
  const suits = titleMatcher(profileTerms(profile));
  const walks = queries.map(query => {
    let before = null;
    const floor = query.watermark == null ? null : Number(query.watermark) - query.overlap_posts;
    return {
      queries: [query],
      async read(_, since) {
        const found = await client.get(`https://t.me/s/${query.key}${before ? '?before=' + before : ''}`, parseChannel);
        if (!found) throw new PageError('канал не найден');
        if (!found.posts.length && !before) throw new PageError('у канала нет публичной веб-версии');
        before = found.posts.at(-1)?.message;
        return {
          more: found.more,
          items: found.posts.map(p => ({
            id: `${p.channel}/${p.message}`, record: toRecord(p, suits, profile.core_stack, now), mark: p.message,
            old: floor != null ? p.message <= floor : p.at != null && p.at < since,
          })),
        };
      },
    };
  });
  return runWalks(walks, rules.search_pages_per_query);
}

const profileTerms = p => [p.job_title, ...(p.keywords || []), ...(p.role_aliases || [])].filter(Boolean).map(key => ({ key }));
