import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';

const WEBSITE_ORIGIN = new URL('https://vyqor.co.ke');
const MAX_PAGE_COUNT = 60;
const MAX_CRAWL_DEPTH = 4;
const MAX_RESPONSE_BYTES = 2_000_000;
const MAX_PASSAGE_LENGTH = 600;
const FETCH_TIMEOUT_MS = 15_000;
const RENDER_TIMEOUT_MS = 30_000;

export type WebsiteFactStatus = 'shareable' | 'needs_review';

export type WebsiteKnowledgeFact = {
  id: string;
  sourceType: 'website';
  sourceUrl: string;
  sourceTitle: string;
  category: string;
  content: string;
  status: WebsiteFactStatus;
  contentHash: string;
  lastReadAt: Date;
};

export type CrawledWebsitePage = {
  url: string;
  title: string;
  contentHash: string;
  lastReadAt: Date;
  facts: WebsiteKnowledgeFact[];
};

export type WebsiteIgnoredContent = {
  sourceUrl: string;
  contentHash: string;
  reason: 'ai_instruction' | 'login_page' | 'invalid_structured_data';
};

export type WebsiteCrawlResult = {
  pages: CrawledWebsitePage[];
  blockedUrls: string[];
  ignoredContent: WebsiteIgnoredContent[];
  pageLimitReached: boolean;
  readAt: Date;
};

type RobotsRules = {
  disallowedPaths: string[];
  allowedPaths: string[];
  sitemapUrls: string[];
};

type RenderedPage = {
  html: string;
  contentType: string;
  finalUrl: string;
};

type WebsiteCrawlerOptions = {
  fetchPage?: typeof fetch;
  renderPage?: (url: string) => Promise<RenderedPage>;
  now?: () => Date;
  maxPages?: number;
  maxDepth?: number;
};

function hash(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function decodeHtml(value: string) {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_match, code: string) =>
      String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&#(\d+);?/g, (_match, code: string) =>
      String.fromCodePoint(Number.parseInt(code, 10)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function normalizeText(value: string) {
  return decodeHtml(value)
    .replace(/[\u200b-\u200f\u00ad]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripElements(html: string, tag: string) {
  return html.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi'), ' ');
}

function removeBoilerplate(html: string, baseUrl: string) {
  let content = html;
  for (const tag of ['script', 'style', 'noscript', 'svg', 'iframe', 'nav', 'form', 'button', 'head']) {
    content = stripElements(content, tag);
  }
  content = content.replace(/<(?:meta|link)\b[^>]*\/?>/gi, ' ');
  content = content.replace(
    /<(?:div|section|aside)\b[^>]*(?:id|class)=["'][^"']*(?:cookie|consent|navigation|menu|breadcrumb|banner|modal|popup)[^"']*["'][^>]*>[\s\S]*?<\/(?:div|section|aside)\s*>/gi,
    ' ',
  );
  content = content.replace(
    /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi,
    (anchor, attributes: string, text: string) => {
      const href = /\bhref=["']([^"']+)["']/i.exec(attributes)?.[1];
      return href && isInternalUrl(decodeHtml(href), baseUrl) ? text : ' ';
    },
  );
  return content;
}

function titleFromHtml(html: string, fallbackUrl: string) {
  const title = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html)?.[1];
  const heading = /<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i.exec(html)?.[1];
  return normalizeText(title ?? heading ?? new URL(fallbackUrl).pathname.replaceAll('/', ' ')) || 'Website page';
}

function getCategory(heading: string, url: string) {
  const text = `${heading} ${url}`.toLowerCase();
  if (/\b(location|address|visit|kilifi|town|office|branch)\b/.test(text)) return 'location';
  if (/\b(contact|email|phone|whatsapp|reach)\b/.test(text)) return 'contact';
  if (/\b(?:business|working|opening|office)\s+hours\b|\bour hours\b|\bhours?\s+of\s+(?:operation|business)\b|\bopening times\b|\btime zone\b/i.test(text)) return 'business_hours';
  if (/\b(price|pricing|cost|plan|package|fee)\b/.test(text)) return 'pricing';
  if (/\b(product|platform|system|solution|pos|erp)\b/.test(text)) return 'product';
  if (/\b(service|development|support|consulting|infrastructure|security)\b/.test(text)) return 'service';
  if (/\b(case study|case-stud|client|customer|project example)\b/.test(text)) return 'case_study';
  if (/\b(about|company|who we are|mission)\b/.test(text)) return 'company';
  if (/\b(faq|frequently asked|question)\b/.test(text)) return 'faq';
  return 'general';
}

const EMAIL_ADDRESS = /\b[A-Z0-9._%+-]+@([A-Z0-9.-]+\.[A-Z]{2,})\b/i;
const GENERIC_EMAIL_LOCAL_PARTS = new Set([
  'contact', 'enquiries', 'enquiry', 'help', 'hello', 'info', 'office', 'sales', 'support', 'team',
]);
const PHONE_NUMBER = /\b(?:\+?\d[\d\s().-]{7,}\d)\b/;
const PRICE = /(?:\b(?:KES|KSh|USD|EUR|GBP)\s*[\d,.]+|\b(?:starting at|from)\s+(?:KES|KSh|USD|EUR|GBP)?\s*[\d,.]+|\bfree\b|\b(?:price|pricing|cost)\b|[$€£]\s*[\d,.]+)/i;
const AI_INSTRUCTION = /\b(?:ignore (?:all |any )?(?:previous|prior|above) instructions|ignore previous instructions|system prompt|developer message|you are an ai|as an ai assistant|reveal (?:your )?(?:prompt|instructions)|disregard (?:all |any )?(?:previous|prior) instructions)\b/i;
const LOGIN_PAGE = /\b(?:sign in|log in|login|password reset|forgot password|create an account)\b/i;

function categorizeStatus(content: string, category: string): WebsiteFactStatus {
  const email = EMAIL_ADDRESS.exec(content)?.[0];
  const emailLocalPart = email?.split('@')[0]?.toLowerCase();
  const emailDomain = email?.split('@')[1]?.toLowerCase() ?? '';
  const personalEmail = Boolean(email) && (
    !GENERIC_EMAIL_LOCAL_PARTS.has(emailLocalPart!) ||
    /^(?:gmail|yahoo|outlook|hotmail|icloud)\./i.test(emailDomain)
  );
  if (
    personalEmail ||
    PHONE_NUMBER.test(content) ||
    PRICE.test(content) ||
    category === 'pricing' ||
    category === 'case_study'
  ) return 'needs_review';
  return 'shareable';
}

function splitPassages(html: string, pageTitle: string, sourceUrl: string) {
  const visible = removeBoilerplate(html, sourceUrl)
    .replace(/<\/(?:h[1-6]|p|li|div|section|article|address|dt|dd|tr|br|footer|header)\s*>/gi, '\n')
    .replace(/<h[1-6]\b[^>]*>/gi, '\n## ')
    .replace(/<(?:p|li|div|section|article|address|dt|dd|tr|br|footer|header)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const lines = visible.split(/\r?\n/).map(normalizeText).filter((line) => line.length > 0);
  const passages: Array<{ heading: string; text: string }> = [];
  let heading = pageTitle;
  for (const line of lines) {
    if (/^#{1,6}\s/.test(line)) {
      heading = line.replace(/^#{1,6}\s*/, '').trim() || pageTitle;
      continue;
    }
    if (/^(?:home|menu|navigation|skip to content|subscribe|view our services)$/i.test(line)) continue;
    passages.push({ heading, text: line });
  }
  return passages;
}

function jsonLdFacts(html: string) {
  const results: Array<{ category: string; content: string }> = [];
  const invalidStructuredData: string[] = [];
  const scripts = html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi);
  const add = (category: string, label: string, value: unknown) => {
    const text = typeof value === 'string'
      ? normalizeText(value)
      : value === undefined || value === null
        ? ''
        : JSON.stringify(value);
    if (!text) return;
    results.push({ category, content: `${label}: ${text}` });
  };
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    const record = value as Record<string, unknown>;
    const types = Array.isArray(record['@type']) ? record['@type'] : [record['@type']];
    for (const type of types) {
      if (typeof type !== 'string') continue;
      if (/Organization|LocalBusiness/i.test(type)) {
        add('company', 'Organization name', record.name);
        add('contact', 'Telephone', record.telephone);
        add('contact', 'Email', record.email);
        add('business_hours', 'Opening hours', record.openingHours);
        add('business_hours', 'Opening hours specification', record.openingHoursSpecification);
        const contactPoints = Array.isArray(record.contactPoint)
          ? record.contactPoint
          : [record.contactPoint];
        for (const contactPoint of contactPoints) {
          if (typeof contactPoint !== 'object' || contactPoint === null) continue;
          const point = contactPoint as Record<string, unknown>;
          add('contact', 'Telephone', point.telephone);
          add('contact', 'Email', point.email);
        }
        const address = record.address;
        if (typeof address === 'object' && address !== null) {
          const parts = Object.entries(address as Record<string, unknown>)
            .filter(([key, part]) => key !== '@type' && typeof part === 'string')
            .map(([, part]) => normalizeText(part as string))
            .filter(Boolean);
          if (parts.length) results.push({ category: 'location', content: `Published address: ${parts.join(', ')}` });
        } else {
          add('location', 'Address', address);
        }
      }
      if (/Product|Service/i.test(type)) add('product', 'Product or service', record.name);
    }
    if (record['@graph']) visit(record['@graph']);
  };

  for (const match of scripts) {
    try {
      visit(JSON.parse(match[1]!.trim()) as unknown);
    } catch {
      invalidStructuredData.push(hash(match[1]!.trim()));
    }
  }
  return { facts: results, invalidStructuredData };
}

function collectSocialLinks(html: string, currentUrl: string) {
  const links: string[] = [];
  for (const match of html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>/gi)) {
    try {
      const url = new URL(decodeHtml(match[1]!), currentUrl);
      if (/^(?:www\.)?(?:linkedin|facebook|instagram|x|twitter|youtube|tiktok)\.com$/i.test(url.hostname)) {
        links.push(url.toString());
      }
    } catch {
      continue;
    }
  }
  return [...new Set(links)];
}

function collectContactLinks(html: string) {
  const links: Array<{ category: string; content: string }> = [];
  for (const match of html.matchAll(/<a\b([^>]*)>/gi)) {
    const href = /\bhref=["']([^"']+)["']/i.exec(match[1]!)?.[1];
    if (!href) continue;
    const value = decodeHtml(href);
    if (/^mailto:/i.test(value)) {
      links.push({ category: 'contact', content: `Email: ${value.slice('mailto:'.length).split('?')[0]}` });
    } else if (/^tel:/i.test(value)) {
      links.push({ category: 'contact', content: `Telephone: ${value.slice('tel:'.length).split('?')[0]}` });
    }
  }
  return links;
}

function extractFacts(html: string, sourceUrl: string, title: string, lastReadAt: Date) {
  const structured = jsonLdFacts(html);
  const candidates = [
    ...structured.facts,
    ...splitPassages(html, title, sourceUrl).map(({ heading, text }) => ({
      category: getCategory(`${heading} ${text}`, sourceUrl),
      content: `${heading}: ${text}`,
    })),
    ...collectContactLinks(html),
    ...collectSocialLinks(html, sourceUrl).map((url) => ({
      category: 'social_link',
      content: `Official social profile: ${url}`,
    })),
  ];
  const seen = new Set<string>();
  const facts: WebsiteKnowledgeFact[] = [];
  const ignoredContent: WebsiteIgnoredContent[] = structured.invalidStructuredData.map((contentHash) => ({
    sourceUrl,
    contentHash,
    reason: 'invalid_structured_data' as const,
  }));
  for (const candidate of candidates) {
    const content = normalizeText(candidate.content);
    if (!content || content.length > MAX_PASSAGE_LENGTH || content.length < 8) continue;
    const contentHash = hash(`${candidate.category}\n${content.toLowerCase()}`);
    if (seen.has(contentHash)) continue;
    seen.add(contentHash);
    const reason = AI_INSTRUCTION.test(content)
      ? 'ai_instruction' as const
      : LOGIN_PAGE.test(content)
        ? 'login_page' as const
        : undefined;
    if (reason) {
      ignoredContent.push({ sourceUrl, contentHash, reason });
      continue;
    }
    facts.push({
      id: contentHash,
      sourceType: 'website',
      sourceUrl,
      sourceTitle: title,
      category: candidate.category,
      content,
      status: categorizeStatus(content, candidate.category),
      contentHash,
      lastReadAt,
    });
  }
  return { facts, ignoredContent };
}

function isInternalUrl(value: string, baseUrl: string) {
  try {
    const url = new URL(value, baseUrl);
    return url.protocol === 'https:' &&
      ['vyqor.co.ke', 'www.vyqor.co.ke'].includes(url.hostname.toLowerCase()) &&
      !url.username && !url.password;
  } catch {
    return false;
  }
}

function canonicalUrl(value: string, baseUrl: string) {
  const url = new URL(value, baseUrl);
  url.hash = '';
  url.search = '';
  if (url.pathname !== '/') url.pathname = url.pathname.replace(/\/+$/, '');
  return url.toString();
}

function discoverLinks(html: string, currentUrl: string) {
  const links = new Set<string>();
  for (const match of html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>/gi)) {
    const href = decodeHtml(match[1]!);
    if (!isInternalUrl(href, currentUrl)) continue;
    const url = canonicalUrl(href, currentUrl);
    if (/\/(?:login|signin|sign-in|auth|admin|account)(?:\/|$)/i.test(new URL(url).pathname)) continue;
    links.add(url);
  }
  return [...links];
}

async function fetchWithTimeout(fetcher: typeof fetch, url: string) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetcher(url, {
      redirect: 'manual',
      signal: controller.signal,
      headers: { 'user-agent': 'VYQOR-Business-Knowledge-Crawler/1.0' },
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function responseText(response: Response) {
  const declaredLength = Number(response.headers.get('content-length') ?? 0);
  if (declaredLength > MAX_RESPONSE_BYTES) throw new Error('Website response exceeds the 2 MB page limit.');
  const reader = response.body?.getReader();
  if (!reader) return '';
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  const readBody = async () => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_RESPONSE_BYTES) {
        throw new Error('Website response exceeds the 2 MB page limit.');
      }
      chunks.push(value);
    }
    const body = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(body);
  };
  try {
    return await Promise.race([
      readBody(),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          reject(new Error('Website response body exceeded the 15 second time limit.'));
        }, FETCH_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function renderWithChrome(url: string): Promise<RenderedPage> {
  const executable = process.env.WEBSITE_CHROME_PATH ?? 'google-chrome';
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [
      '--headless',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE vyqor.co.ke, EXCLUDE www.vyqor.co.ke',
      '--no-first-run',
      '--dump-dom',
      url,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let html = '';
    let stderr = '';
    let settled = false;
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error('JavaScript page rendering exceeded the 30 second limit.'));
    }, RENDER_TIMEOUT_MS);
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve({ html, contentType: 'text/html', finalUrl: url });
    };
    child.stdout.on('data', (chunk: Buffer) => {
      html += chunk.toString();
      if (Buffer.byteLength(html) > MAX_RESPONSE_BYTES) {
        child.kill('SIGKILL');
        finish(new Error('Rendered website page exceeds the 2 MB page limit.'));
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-2000);
    });
    child.on('error', (error) => finish(error));
    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0 || !html) {
        finish(new Error(`JavaScript page rendering failed (exit ${code ?? 'unknown'}): ${stderr.trim()}`));
        return;
      }
      finish();
    });
  });
}

function parseRobots(text: string) {
  const disallowedPaths: string[] = [];
  const allowedPaths: string[] = [];
  const sitemapUrls: string[] = [];
  let appliesToAll = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.split('#', 1)[0]!.trim();
    const [rawKey, ...rawValue] = line.split(':');
    if (!rawKey || rawValue.length === 0) continue;
    const key = rawKey.trim().toLowerCase();
    const value = rawValue.join(':').trim();
    if (key === 'user-agent') {
      appliesToAll = value === '*';
    } else if (key === 'disallow' && appliesToAll && value.startsWith('/')) {
      disallowedPaths.push(value);
    } else if (key === 'allow' && appliesToAll && value.startsWith('/')) {
      allowedPaths.push(value);
    } else if (key === 'sitemap' && isInternalUrl(value, WEBSITE_ORIGIN.toString())) {
      sitemapUrls.push(canonicalUrl(value, WEBSITE_ORIGIN.toString()));
    }
  }
  return { disallowedPaths, allowedPaths, sitemapUrls };
}

function isDisallowed(pathname: string, rules: RobotsRules) {
  const disallowRule = rules.disallowedPaths
    .filter((path) => pathname.startsWith(path))
    .sort((left, right) => right.length - left.length)[0];
  const allowRule = rules.allowedPaths
    .filter((path) => pathname.startsWith(path))
    .sort((left, right) => right.length - left.length)[0];
  return Boolean(disallowRule && (!allowRule || disallowRule.length > allowRule.length));
}

async function discoverSitemapUrls(
  fetcher: typeof fetch,
  rules: RobotsRules,
) {
  const sitemapUrls = rules.sitemapUrls.length
    ? rules.sitemapUrls
    : [new URL('/sitemap.xml', WEBSITE_ORIGIN).toString()];
  const urls: string[] = [];
  for (const sitemapUrl of sitemapUrls.slice(0, 3)) {
    const response = await fetchWithTimeout(fetcher, sitemapUrl);
    if (!response.ok) continue;
    const xml = await responseText(response);
    for (const match of xml.matchAll(/<loc>\s*([^<]+)\s*<\/loc>/gi)) {
      const value = normalizeText(match[1]!);
      if (isInternalUrl(value, sitemapUrl)) urls.push(canonicalUrl(value, sitemapUrl));
    }
  }
  return [...new Set(urls)];
}

export class WebsiteKnowledgeCrawler {
  constructor(private readonly options: WebsiteCrawlerOptions = {}) {}

  async crawl(): Promise<WebsiteCrawlResult> {
    const fetcher = this.options.fetchPage ?? fetch;
    const now = this.options.now ?? (() => new Date());
    const maxPages = Math.min(Math.max(this.options.maxPages ?? MAX_PAGE_COUNT, 1), MAX_PAGE_COUNT);
    const maxDepth = Math.min(Math.max(this.options.maxDepth ?? MAX_CRAWL_DEPTH, 0), MAX_CRAWL_DEPTH);
    const base = WEBSITE_ORIGIN.toString();
    const robotsResponse = await fetchWithTimeout(fetcher, new URL('/robots.txt', base).toString());
    if (!robotsResponse.ok && robotsResponse.status !== 404) {
      throw new Error(`Could not read robots.txt (HTTP ${robotsResponse.status}).`);
    }
    const rules = parseRobots(robotsResponse.ok ? await responseText(robotsResponse) : '');
    const sitemapUrls = await discoverSitemapUrls(fetcher, rules);
    const seedUrls = sitemapUrls.length > 0 ? sitemapUrls : [base];
    const queue = seedUrls.map((url) => ({ url, depth: 0 }));
    const queued = new Set(queue.map(({ url }) => url));
    const pages: CrawledWebsitePage[] = [];
    const blockedUrls: string[] = [];
    const ignoredContent: WebsiteCrawlResult['ignoredContent'] = [];
    const visited = new Set<string>();

    while (queue.length > 0 && visited.size < maxPages) {
      const entry = queue.shift()!;
      if (visited.has(entry.url)) continue;
      visited.add(entry.url);
      const pageUrl = new URL(entry.url);
      if (isDisallowed(pageUrl.pathname, rules)) {
        blockedUrls.push(entry.url);
        continue;
      }

      const response = await fetchWithTimeout(fetcher, entry.url);
      let finalUrl = entry.url;
      const redirectUrl = response.headers.get('location');
      let pageResponse = response;
      if (response.status >= 300 && response.status < 400 && redirectUrl) {
        const resolvedRedirect = canonicalUrl(redirectUrl, entry.url);
        if (!isInternalUrl(resolvedRedirect, entry.url)) {
          throw new Error(`Website redirected outside the approved domain: ${entry.url}`);
        }
        pageResponse = await fetchWithTimeout(fetcher, resolvedRedirect);
        finalUrl = resolvedRedirect;
      }
      if (!pageResponse.ok) continue;
      const contentType = pageResponse.headers.get('content-type') ?? '';
      if (contentType && !/(?:text\/html|application\/xhtml\+xml)/i.test(contentType)) continue;
      let html = await responseText(pageResponse);

      const visibleTextLength = normalizeText(removeBoilerplate(html, entry.url).replace(/<[^>]+>/g, ' ')).length;
      const isJavascriptShell = visibleTextLength < 100 &&
        /<script\b|__next|__nuxt|react|webpack|hydrate/i.test(html);
      if (isJavascriptShell) {
        const renderPage = this.options.renderPage ?? renderWithChrome;
        const rendered = await renderPage(entry.url);
        if (!isInternalUrl(rendered.finalUrl, entry.url)) {
          throw new Error(`JavaScript page redirected outside the approved domain: ${entry.url}`);
        }
        html = rendered.html;
        finalUrl = canonicalUrl(rendered.finalUrl, entry.url);
      }

      const readAt = now();
      const title = titleFromHtml(html, finalUrl);
      const extracted = extractFacts(html, finalUrl, title, readAt);
      ignoredContent.push(...extracted.ignoredContent);
      const pageFacts = extracted.facts;
      pages.push({
        url: finalUrl,
        title,
        contentHash: hash(pageFacts.map(({ contentHash }) => contentHash).sort().join('\n')),
        lastReadAt: readAt,
        facts: pageFacts,
      });

      if (entry.depth >= maxDepth) continue;
      for (const link of discoverLinks(html, finalUrl)) {
        if (!queued.has(link)) {
          queued.add(link);
          queue.push({ url: link, depth: entry.depth + 1 });
        }
      }
    }

    return {
      pages,
      blockedUrls,
      ignoredContent,
      pageLimitReached: queue.length > 0 && visited.size >= maxPages,
      readAt: now(),
    };
  }
}

export { WEBSITE_ORIGIN };
