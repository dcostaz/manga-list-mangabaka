'use strict';

/**
 * L4 — MangaBaka's client: REACH and EXCHANGE (Plan-2026Q4-tracker-plugin-standardization §1.2).
 *
 * Talks to api.mangabaka.org and returns its own shapes. Endpoints are the settings' templates; every request goes
 * through `view.http`, bound per call by the SDK to the call's credential, identity, scope and signal. One source
 * call per contract method, named after it (the template's convention): the SDK binds `mapping.<method>(await
 * client.<method>(...))`.
 *
 * Source facts this file relies on (https://mangabaka.org/api.json, read 2026-11-07):
 *  - a Personal Access Token is sent as the `x-api-key` header; no exchange.
 *  - `GET /v1/my/library` is paginated: `page` (from 1), `limit` (default 12, at most 100), and a `pagination`
 *    object whose `next` is null on the last page (F17: the old wrapper read one page, 12 entries at most).
 *  - a library entry's `state` is one of considering, completed, dropped, paused, plan_to_read, reading, rereading;
 *    its `rating` is 0–100.
 *  - `GET /v1/series/search` takes `limit` as the library does: the live reads of 2026-11-19 (sub-plan 7.6's
 *    captures) sent `limit=3` and the answer's `pagination` echoed `limit: 3`, its `next` carrying it, with `count`
 *    the whole number of hits. Its maximum is not verified (the library's is 100); the result cap asks 25 at most (A36).
 *    Without `limit` the source answers its own default page, as it always has.
 *  - `GET /v1/source/manga-updates/{id}` needs no login and answers the series (`data.series`) whose record names that
 *    MangaUpdates entry, each a full record; 404 where none does. The id is MangaUpdates' number in base 36, seven
 *    characters, zeros in front (checked live 2027-01-01 and 2027-01-02). It states no rate limit of its own.
 */

const { PluginError, isPluginError, resultCapOf, linkedEntryIds } = require('@manga-list/plugin-sdk');

/** The API's own maximum page size for the library. */
const LIBRARY_PAGE_LIMIT = 100;

/**
 * A Personal Access Token needs no exchange: the token is the credential's `api_key`.
 */
const auth = {
    /** @param {{ api_key?: string } | null} credential */
    async exchange(credential) {
        const apiKey = credential && typeof credential.api_key === 'string' ? credential.api_key.trim() : '';
        if (!apiKey) {
            throw new PluginError('credential_rejected', 'no Personal Access Token was presented');
        }
        return { tokens: { key: { value: apiKey } } };
    },
    /**
     * @param {Record<string, { value: string }>} tokens
     * @param {Record<string, any>} config
     */
    apply(tokens, config) {
        return { ...config, headers: { ...(config.headers || {}), 'x-api-key': tokens.key.value } };
    },
};

/**
 * @param {string} html
 * @returns {string}
 */
function htmlErrorMessage(html) {
    const title = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (title && title[1] && title[1].trim()) return title[1].trim();
    const text = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    return text ? text.slice(0, 180) : 'an HTML error page';
}

/**
 * MangaBaka's edge can answer with an HTML page (a Cloudflare challenge or error) where JSON belongs: a typed
 * error, never a parse of HTML.
 * @param {any} response
 */
function htmlNormalizer(response) {
    const headers = response && response.headers ? response.headers : {};
    const contentType = typeof headers['content-type'] === 'string' ? headers['content-type'] : '';
    const data = response ? response.data : null;
    const isHtml = contentType.includes('text/html') || (typeof data === 'string' && /^\s*<(?:!doctype|html)/i.test(data));
    if (isHtml && !(data instanceof Uint8Array)) {
        throw new PluginError('offline', `MangaBaka's edge answered an HTML page: ${htmlErrorMessage(typeof data === 'string' ? data : '')}`, { status: response.status });
    }
}

/**
 * @param {Record<string, unknown>} settings
 * @param {string} name - the endpoint's settings name (api.endpoints.<name>.template)
 * @param {Record<string, string | number>} [params]
 */
function endpoint(settings, name, params = {}) {
    const template = settings[`api.endpoints.${name}.template`];
    if (typeof template !== 'string' || !template) {
        throw new PluginError('source_error', `MangaBaka: no endpoint template for '${name}' in the settings`);
    }
    /** @type {Record<string, string>} */
    const values = { baseUrl: String(settings['api.baseUrl'] || ''), authBaseUrl: String(settings['api.authBaseUrl'] || '') };
    for (const [key, value] of Object.entries(params)) values[key] = encodeURIComponent(String(value));
    let url = template;
    for (const [key, value] of Object.entries(values)) url = url.split(`\${${key}}`).join(value);
    return url;
}

/** @param {unknown} data */
function toBuffer(data) {
    if (Buffer.isBuffer(data)) return data;
    if (data instanceof ArrayBuffer) return Buffer.from(data);
    if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    if (typeof data === 'string') return Buffer.from(data, 'binary');
    throw new PluginError('source_error', 'MangaBaka answered no image bytes');
}

/** MangaUpdates' number, as its plugin writes it, in MangaBaka's form; null for what is no such number. @param {string} id @returns {string | null} */
function mangaUpdatesSlug(id) {
    const slug = /^\d+$/.test(id) && Number(id) > 0 ? Number(id).toString(36).padStart(7, '0') : '';
    return slug.length === 7 ? slug : null;
}

/** @param {unknown} error */
const isNotFound = (error) => isPluginError(error) && error.code === 'not_found';

/**
 * @param {{ settings: Record<string, unknown>, utils: Record<string, any>, addNormalizer: (fn: (response: any) => void) => void }} deps
 */
function createClient({ settings, utils, addNormalizer }) {
    addNormalizer(htmlNormalizer);
    const ttl = (/** @type {string} */ key, /** @type {number} */ fallback) => Number(settings[`cache.ttl.${key}`]) || fallback;
    /** @param {unknown} q */
    const sanitize = (q) => (utils && typeof utils.sanitizeForSearch === 'function' ? utils.sanitizeForSearch(String(q)) : String(q).toLowerCase());

    /** @param {any} view */
    return (view) => {
        const http = view.http;
        const cache = view.cache;
        /** @param {Record<string, any>} config */
        const authed = (config) => http.authedRequest(config);

        /**
         * The series, read through the cache (contract 4.3.0, A31): from the cache when fresh unless `fresh`, with
         * whether it came from there and when it was fetched.
         * @param {string | number} id @param {{ fresh?: boolean }} [options]
         * @returns {Promise<{ value: any, cached: boolean, fetchedAt: string | null }>}
         */
        function seriesRead(id, options = {}) {
            return cache.readThrough(`series:${id}`, { fresh: options.fresh === true, ttlSeconds: ttl('seriesMetadata', 86400) }, async () => {
                const body = (await http.get(endpoint(settings, 'seriesDetail', { series_id: id }), { endpoint: 'seriesDetail' })).data;
                const data = body && typeof body === 'object' ? body.data : null;
                // A series MangaBaka does not have is its 404 (not_found); an answer with no series is unreadable (A25).
                if (!data || typeof data !== 'object') throw new PluginError('source_error', `MangaBaka answered no series record for ${id}`);
                return data;
            });
        }

        /** The series alone. @param {string | number} id @returns {Promise<any>} */
        async function series(id) {
            return (await seriesRead(id)).value;
        }

        /**
         * A57: the series whose record names a MangaUpdates entry, none where MangaBaka has none (its 404). Kept like a
         * search's answer, the finding of none too, so a title's other names don't ask again.
         * @param {string} slug @param {{ refresh?: boolean }} options
         * @returns {Promise<{ rows: any[], fetchedAt: string | null, cached: boolean }>}
         */
        async function seriesOfMangaUpdates(slug, options) {
            const read = await cache.readThrough(`source:manga-updates:${slug}`, { fresh: options.refresh === true, ttlSeconds: ttl('searchResults', 3600) }, async () => {
                try {
                    const body = (await http.get(endpoint(settings, 'seriesByMangaUpdates', { id: slug }), { endpoint: 'seriesByMangaUpdates' })).data;
                    const found = body && typeof body === 'object' && body.data && typeof body.data === 'object' ? body.data.series : null;
                    if (!Array.isArray(found)) throw new PluginError('source_error', `MangaBaka answered no series list for the MangaUpdates entry ${slug}`);
                    return { rows: found };
                } catch (error) {
                    if (isNotFound(error)) return { rows: [] };
                    throw error;
                }
            });
            const value = /** @type {{ rows: any[] }} */ (read.value);
            return { rows: value.rows, fetchedAt: read.fetchedAt, cached: read.cached };
        }

        /**
         * A57: handed the title's MangaUpdates entry, the series that names it is the answer, asked before the name and
         * before any answer kept for the name; the name is asked only where there is none.
         *
         * `allHits` (A35, Tracker Search only) asks MangaBaka for up to the result cap's hits (A36, `limit`), and so does a
         * search that names the types it wants (A58), so the others don't fill a short page; without either, the source's
         * own default page, exactly as before (*Link a source*, Decision 6). The cache is keyed on the limit, so one
         * answer is never reused as the other.
         * @param {string} query @param {import('@manga-list/plugin-sdk').PluginSearchOptions} [options]
         */
        async function search(query, options = {}) {
            const q = typeof query === 'string' ? query.trim() : '';
            for (const id of linkedEntryIds(options, 'mangaupdates')) {
                const slug = mangaUpdatesSlug(id);
                const found = slug ? await seriesOfMangaUpdates(slug, options) : null;
                if (found && found.rows.length) return { query: q, ...found, sanitize };
            }
            if (!q) return { query: q, rows: [], fetchedAt: null, cached: false, sanitize };
            const typed = Array.isArray(options.types) && options.types.length > 0;
            const limit = options.allHits === true || typed ? resultCapOf(settings) : null;
            const key = limit === null ? `search:${sanitize(q)}` : `search-all:${limit}:${sanitize(q)}`;
            if (!options.refresh) {
                const hit = /** @type {any} */ (await cache.get(key));
                if (hit && Array.isArray(hit.rows) && hit.rows.length) return { query: q, rows: hit.rows, fetchedAt: hit.fetchedAt || null, cached: true, sanitize };
            }
            const params = limit === null ? { q } : { q, limit };
            const body = (await http.get(endpoint(settings, 'seriesSearch'), { params, endpoint: 'seriesSearch', timeoutKind: 'search' })).data;
            // An answer with no result list is unreadable, never "no candidates" (A25).
            if (!body || !Array.isArray(body.data)) throw new PluginError('source_error', `MangaBaka answered no search results for '${q}'`);
            const rows = body.data;
            const fetchedAt = new Date().toISOString();
            await cache.set(key, { rows, fetchedAt }, ttl('searchResults', 3600));
            return { query: q, rows, fetchedAt, cached: false, sanitize };
        }

        /**
         * The library entry, or null when not on the library (404). An answer with no entry is unreadable, never "not
         * on the library" (A25).
         * @param {string | number} id
         * @returns {Promise<any | null>}
         */
        async function libraryEntry(id) {
            try {
                const body = (await authed({ method: 'get', url: endpoint(settings, 'myLibraryEntry', { series_id: id }), endpoint: 'myLibraryEntry' })).data;
                if (body && typeof body === 'object' && body.data && typeof body.data === 'object') return body.data;
                throw new PluginError('source_error', `MangaBaka answered no library entry for series ${id}`);
            } catch (error) {
                if (isNotFound(error)) return null;
                throw error;
            }
        }

        return {
            /** A token is good when the source serves the profile it unlocks. @param {unknown} _credential */
            async testCredentials(_credential) {
                await authed({ method: 'get', url: endpoint(settings, 'myProfile'), endpoint: 'myProfile' });
                return true;
            },
            search,
            /** @param {string} id */
            lookup: (id) => series(id),
            /** @param {string} id */
            /** A31: the source's own answer when the user asked for it. @param {string} id @param {{ refresh?: boolean }} [options] */
            enrich: (id, options) => seriesRead(id, { fresh: !!(options && options.refresh === true) }),
            /** @param {{ title?: string }} query @param {{ pluginEntryId?: string }} [options] */
            async searchCovers(query, options = {}) {
                if (options && options.pluginEntryId) return series(options.pluginEntryId);
                const found = await search(query && query.title ? query.title : '');
                return found.rows.length ? series(found.rows[0].id) : null;
            },
            /** coverId is the series id (an older `<id>/<file>` form is accepted). @param {string} coverId */
            async downloadCover(coverId) {
                const seriesId = Number(String(coverId || '').split('/')[0]);
                if (!Number.isFinite(seriesId) || seriesId <= 0) {
                    throw new PluginError('not_found', `MangaBaka cover id '${coverId}' names no series`);
                }
                const key = `cover-bytes:${seriesId}`;
                const cached = await cache.get(key);
                if (typeof cached === 'string' && cached) return Buffer.from(cached, 'base64');
                const raw = await series(seriesId);
                const url = raw && raw.cover && raw.cover.raw && raw.cover.raw.url;
                if (typeof url !== 'string' || !url) throw new PluginError('not_found', `MangaBaka series ${seriesId} has no cover`);
                const bytes = toBuffer((await http.get(url, { responseType: 'arraybuffer', endpoint: 'coverImage' })).data);
                await cache.set(key, bytes.toString('base64'), ttl('coverUrls', 604800));
                return bytes;
            },
            pullProgress: libraryEntry,
            /** @param {{ pluginEntryId: string, chapter?: number, volume?: number, rating?: number }} entry */
            async pushProgress(entry) {
                /** @type {Record<string, number>} */
                const body = {};
                if (typeof entry.chapter === 'number') body.progress_chapter = entry.chapter;
                if (typeof entry.volume === 'number') body.progress_volume = entry.volume;
                if (typeof entry.rating === 'number') body.rating = Math.round(entry.rating * 10);
                await authed({ method: 'patch', url: endpoint(settings, 'myLibraryEntry', { series_id: entry.pluginEntryId }), data: body, endpoint: 'myLibraryEntry' });
                return body;
            },
            /** The whole library, every page (F17); a page with no entries list is unreadable, never a short library (A25). */
            async getReadingList() {
                /** @type {any[]} */
                const rows = [];
                for (let page = 1; page; ) {
                    const body = (await authed({ method: 'get', url: endpoint(settings, 'myLibrary'), params: { page, limit: LIBRARY_PAGE_LIMIT }, endpoint: 'myLibrary' })).data;
                    if (!body || !Array.isArray(body.data)) throw new PluginError('source_error', `MangaBaka answered no library entries for page ${page}`);
                    rows.push(...body.data);
                    const pagination = body.pagination;
                    page = pagination && pagination.next ? page + 1 : 0;
                }
                return rows;
            },
            /** Set the entry's state; an entry not yet on the library is added. @param {{ pluginEntryId: string, status: string }} entry */
            async subscribe(entry) {
                const url = endpoint(settings, 'myLibraryEntry', { series_id: entry.pluginEntryId });
                try {
                    await authed({ method: 'patch', url, data: { state: entry.status }, endpoint: 'myLibraryEntry' });
                } catch (error) {
                    if (!isNotFound(error)) throw error;
                    await authed({ method: 'post', url, data: { state: entry.status }, endpoint: 'myLibraryEntry' });
                }
                return { state: entry.status };
            },
            /**
             * `DELETE` takes the series off the library, the one list the account has and the list read's whole
             * source (live-confirmed 2026-08-27: gone from the list afterwards): on none of the user's lists (A29).
             * Already absent is success (§2). @param {string} id
             */
            async unsubscribe(id) {
                try {
                    await authed({ method: 'delete', url: endpoint(settings, 'myLibraryEntry', { series_id: id }), endpoint: 'myLibraryEntry' });
                } catch (error) {
                    if (!isNotFound(error)) throw error;
                }
                return {};
            },
            /** The series as it is now: always asked, never from the cache (A51). @param {string} id */
            queryLive: async (id) => (await seriesRead(id, { fresh: true })).value,
            /** The series' own volatile state, never the user's library (Decision 3). @param {string} id */
            summarizeEntries: (id) => series(id),
        };
    };
}

module.exports = { createClient, auth, endpoint, htmlNormalizer, LIBRARY_PAGE_LIMIT };
