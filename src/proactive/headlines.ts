import { escapeActionMarkers } from '../core/actionParser.js';

const DEFAULT_FEEDS = [
  'https://hnrss.org/frontpage?count=5',
  'https://feeds.bbci.co.uk/news/technology/rss.xml',
] as const;

const CACHE_TTL_MS = 60 * 60_000;
const FETCH_TIMEOUT_MS = 5_000;
const MAX_FEED_BYTES = 64 * 1024;
const MAX_HEADLINES = 6;

function decodeEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/<[^>]+>/g, '')
    .replace(/[\p{Cc}\p{Cs}\u2028\u2029\s]+/gu, ' ')
    .trim();
}

export function extractRssTitles(xml: string, limit = 3): string[] {
  const titles: string[] = [];
  const itemPattern = /<(?:item|entry)\b[^>]*>([\s\S]*?)<\/(?:item|entry)>/gi;
  let itemMatch: RegExpExecArray | null;
  while ((itemMatch = itemPattern.exec(xml)) !== null && titles.length < limit) {
    const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(itemMatch[1]);
    if (!titleMatch) continue;
    const cleaned = escapeActionMarkers(decodeEntities(titleMatch[1])).slice(0, 140).trim();
    if (cleaned.length >= 6 && !titles.includes(cleaned)) titles.push(cleaned);
  }
  return titles;
}

export class HeadlineCache {
  #cachedAt = 0;
  #headlines: string[] = [];
  #inflight?: Promise<string[]>;

  constructor(
    private readonly feeds: readonly string[] = DEFAULT_FEEDS,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async get(): Promise<string[]> {
    if (this.#headlines.length && this.now() - this.#cachedAt < CACHE_TTL_MS) {
      return this.#headlines;
    }
    if (this.#inflight) return this.#inflight;
    this.#inflight = this.#refresh().finally(() => { this.#inflight = undefined; });
    return this.#inflight;
  }

  async #refresh(): Promise<string[]> {
    const collected: string[] = [];
    for (const url of this.feeds) {
      if (collected.length >= MAX_HEADLINES) break;
      try {
        const res = await this.fetcher(url, {
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          headers: { 'user-agent': 'gemini-chan-companion/0.1 (read-only rss)' },
          redirect: 'follow',
        });
        if (!res.ok) continue;
        const text = (await res.text()).slice(0, MAX_FEED_BYTES);
        for (const title of extractRssTitles(text, 3)) {
          if (collected.length < MAX_HEADLINES && !collected.includes(title)) collected.push(title);
        }
      } catch {
        // Network failures never interrupt chat.
      }
    }
    if (collected.length) {
      this.#headlines = collected;
      this.#cachedAt = this.now();
    }
    return this.#headlines;
  }
}
