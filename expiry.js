// ============================================================
// EXPIRY.JS
// One rule for when an item disappears, shared by server.js and
// ai-updater.js.
//
//  * HELB, KUCCPS, scholarships, jobs, internships, attachments,
//    competitions: removed only when their own closing date
//    passes. No age limit. No closing date = kept.
//  * News (University Alerts / Rumours) has no closing date, so
//    it is still removed 14 days after publication.
// ============================================================

const NEWS_CATEGORIES = ["University Alerts", "University Rumours"];
const NEWS_DAYS = 14;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun",
                "jul", "aug", "sep", "oct", "nov", "dec"];

const MONTH =
    "(?:January|February|March|April|May|June|July|August|September|October|November|December|" +
    "Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec)";

const DATE =
    `(?:\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}\\.?,?\\s+\\d{4}` +
    `|${MONTH}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}` +
    `|\\d{4}-\\d{2}-\\d{2})`;

// A date only counts when closing-date wording leads straight into it
// (same sentence), so "updated on ..." or "starting ..." are ignored.
const CLOSING = new RegExp(
    "(?:deadline|closing date|closes? (?:on|at)|apply (?:by|before)|" +
    "applications? (?:close[sd]?|must be (?:submitted|received))|" +
    "(?:submitted|received) (?:by|before|not later than)|not later than)" +
    `[^.!?\\n]{0,50}?(${DATE})` +
    "(?:\\s*(?:at|by|,)?\\s*(\\d{1,2})[:.]?(\\d{2})\\s*(?:hrs|hours|h\\b|([ap])\\.?m)?)?",
    "gi"
);

// A date with no time means "until the end of that day in Kenya".
export function parseExpiry(value) {
    return new Date(
        /^\d{4}-\d{2}-\d{2}$/.test(String(value))
            ? `${value}T23:59:59+03:00`
            : value
    );
}

function isoDay(text) {
    if (/^\d{4}-/.test(text)) return text;
    const name = text.match(/[A-Za-z]{3,}/g).find(w => MONTHS.includes(w.slice(0, 3).toLowerCase()));
    const month = MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
    const year = text.match(/\d{4}/)[0];
    const day = text.match(/\b\d{1,2}(?=st|nd|rd|th|\b)/)[0];
    return `${year}-${String(month).padStart(2, "0")}-${day.padStart(2, "0")}`;
}

// Latest closing date written in the text, so an article covering
// several deadlines stays until the last one has passed.
function dateFromText(article) {
    const text = [article.title, article.summary, article.description, article.content]
        .filter(Boolean)
        .join("\n")
        .replace(/\*/g, "")
        .replace(/([ap])\.m\./gi, "$1m");

    let latest = null;

    for (const match of text.matchAll(CLOSING)) {
        const [, rawDate, hh, mm, ampm] = match;
        let value = isoDay(rawDate);

        if (hh !== undefined && Number(mm) < 60) {
            let hour = Number(hh);
            if (ampm) hour = (hour % 12) + (ampm.toLowerCase() === "p" ? 12 : 0);
            if (hour < 24) {
                value += `T${String(hour).padStart(2, "0")}:${mm}:00+03:00`;
            }
        }

        const date = parseExpiry(value);
        if (!isNaN(date) && (!latest || date > latest.date)) latest = { date, value };
    }

    return latest;
}

// The expiry of an item as a string, or null when none is stated.
export function getExpiry(article) {
    for (const value of [article.expiresAt, article.deadline]) {
        if (value && !isNaN(parseExpiry(value))) return String(value);
    }

    if (NEWS_CATEGORIES.includes(article.category)) {
        const published = new Date(
            article.publishedDate || article.pubDate || article.date ||
            article.updated || article.lastChecked || article.updatedAt || ""
        );
        return isNaN(published)
            ? null
            : new Date(published.getTime() + NEWS_DAYS * 86400000).toISOString();
    }

    return dateFromText(article)?.value || null;
}

export function isExpired(article, now = new Date()) {
    const expiry = getExpiry(article);
    return Boolean(expiry) && parseExpiry(expiry) < now;
}

// Adds expiresAt to an item so the pages can show it.
export function withExpiry(article) {
    const expiry = getExpiry(article);
    return expiry ? { ...article, expiresAt: expiry } : article;
}