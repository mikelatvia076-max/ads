/*
=========================================================
MY CAMPUS — LIVE PER-UNIVERSITY FEED WIDGET
=========================================================

Loaded AFTER app.js on index.html, so the setMyCampus() /
clearMyCampus() defined here take over from any placeholder
versions app.js may define — this file is the real, API-backed
implementation.

Talks to:
  GET /api/university-feed/:id

which returns real, live-fetched News / Announcements /
Opportunities for the chosen institution (see university-feed.js
on the server — powered by GNews, not AI-generated).
=========================================================
*/

(function () {

    const CATEGORY_META = {
        news: { label: "📰 News", cssClass: "cat-news" },
        announcements: { label: "📢 Announcements", cssClass: "cat-announcements" },
        opportunities: { label: "🎯 Opportunities", cssClass: "cat-opportunities" }
    };

    function el(tag, className, html) {

        const node = document.createElement(tag);

        if (className) node.className = className;
        if (html !== undefined) node.innerHTML = html;

        return node;
    }

    function formatDate(dateString) {

        if (!dateString) return "";

        const date = new Date(dateString);

        if (isNaN(date)) return "";

        return date.toLocaleDateString("en-KE", {
            day: "numeric",
            month: "short",
            year: "numeric"
        });
    }

    function escapeHtml(text) {

        return String(text || "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;");
    }

    function renderSection(categoryKey, articles) {

        const meta = CATEGORY_META[categoryKey];

        const section = el("div", "my-campus-feed-section");

        section.appendChild(
            el("h3", "my-campus-feed-heading", escapeHtml(meta.label))
        );

        if (!articles || articles.length === 0) {

            section.appendChild(
                el(
                    "p",
                    "my-campus-feed-empty",
                    "No recent updates found for this category right now — check back soon."
                )
            );

            return section;
        }

        const grid = el("div", "opportunities-grid");

        articles.forEach(article => {

            const card = document.createElement("a");

            card.className = `opportunity-card ${meta.cssClass}`;
            card.href = article.sourceUrl || "#";
            card.target = "_blank";
            card.rel = "noopener noreferrer";

            card.appendChild(
                el("h3", null, escapeHtml(article.title))
            );

            card.appendChild(
                el("p", null, escapeHtml(article.summary))
            );

            const metaLine = [article.source, formatDate(article.date)]
                .filter(Boolean)
                .join(" · ");

            if (metaLine) {

                card.appendChild(
                    el("p", "my-campus-feed-source", escapeHtml(metaLine))
                );
            }

            grid.appendChild(card);
        });

        section.appendChild(grid);

        return section;
    }

    // app.js uses its own short keys ("uon") and some shorter names,
    // so match its institution to the server's list by name.
    const NAME_ALIASES = {
        "jkuat": "jomo kenyatta university of agriculture and technology",
        "cooperative university of kenya": "the co operative university of kenya",
        "koitaleel samoei university college": "koitalel arap samoei university college",
        "bomet university college": "bomet university"
    };

    function normalise(name) {

        return String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    }

    let serverList = null;

    async function findServerId(name) {

        if (!serverList) {

            const response = await fetch("/api/university-feed/institutions");
            const data = await response.json();

            if (!data.success) return null;

            serverList = data.institutions;
        }

        const wanted = NAME_ALIASES[normalise(name)] || normalise(name);
        const match = serverList.find(i => normalise(i.name) === wanted);

        return match ? match.id : null;
    }

    function renderLoading(container) {

        container.innerHTML = "";
        container.appendChild(
            el("p", "my-campus-feed-loading", "Loading real, live updates for your campus...")
        );
    }

    function renderError(container) {

        container.innerHTML = "";
        container.appendChild(
            el(
                "p",
                "my-campus-feed-empty",
                "Couldn't load live updates right now. Please try again in a moment."
            )
        );
    }

    async function renderFeed(institutionId) {

        const feedContainer = document.getElementById("myCampusFeed");

        if (!feedContainer) return;

        renderLoading(feedContainer);

        try {

            const response = await fetch(`/api/university-feed/${encodeURIComponent(institutionId)}`);
            const data = await response.json();

            if (!data.success) {

                renderError(feedContainer);
                return;
            }

            feedContainer.innerHTML = "";

            feedContainer.appendChild(renderSection("news", data.news));
            feedContainer.appendChild(renderSection("announcements", data.announcements));
            feedContainer.appendChild(renderSection("opportunities", data.opportunities));

            if (typeof window.mountCampusVideos === "function") {

                const videoHolder = el("div", "my-campus-videos");

                feedContainer.appendChild(videoHolder);

                const nameEl = document.getElementById("myCampusName");

                window.mountCampusVideos(videoHolder, {
                    topic: "all",
                    q: nameEl ? nameEl.textContent : "",
                    title: "🎥 Videos about your campus"
                });
            }

        } catch (error) {

            console.error("My Campus feed error:", error);
            renderError(feedContainer);
        }
    }

    function ensureFeedContainer() {

        let feedContainer = document.getElementById("myCampusFeed");

        if (!feedContainer) {

            feedContainer = el("div", "my-campus-feed");
            feedContainer.id = "myCampusFeed";

            const result = document.getElementById("myCampusResult");
            const changeLink = document.getElementById("myCampusChangeLink");

            if (result) result.insertBefore(feedContainer, changeLink);
        }

        return feedContainer;
    }

    async function showFeed() {

        const result = document.getElementById("myCampusResult");
        const nameEl = document.getElementById("myCampusName");

        if (!result || result.hidden || !nameEl) return;

        const feedContainer = ensureFeedContainer();
        feedContainer.innerHTML = "";

        try {

            // The feed covers universities only; TVETs and colleges
            // keep just the link cards.
            const id = await findServerId(nameEl.textContent);

            if (id) await renderFeed(id);

        } catch (error) {

            console.error("My Campus feed error:", error);
            renderError(feedContainer);
        }
    }

    const baseSetMyCampus = window.setMyCampus;
    const baseClearMyCampus = window.clearMyCampus;

    window.setMyCampus = function () {

        baseSetMyCampus();
        showFeed();
    };

    window.clearMyCampus = function () {

        baseClearMyCampus();

        const feedContainer = document.getElementById("myCampusFeed");
        if (feedContainer) feedContainer.innerHTML = "";
    };

    // app.js restores a saved campus on DOMContentLoaded and was
    // registered first, so the panel is ready by the time this runs.
    if (document.readyState === "loading") {

        document.addEventListener("DOMContentLoaded", showFeed);

    } else {

        showFeed();
    }

})();