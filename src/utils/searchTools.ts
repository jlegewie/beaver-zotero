import { matchesCreatorName, matchesPublicationYear, titleLabelFilter, titleTermFilter } from './searchFilters';
/**
 * Search tools for AI agent to query Zotero library using native search capabilities
 */

/**
 * Options for metadata-based item search
 */
export interface SearchItemsByMetadataOptions {
    /** Text to search in title field (substring match) */
    title_query?: string;
    title_terms?: string[];
    creator_terms?: string[];
    /** Author name to search (substring match, searches creator field) */
    author_query?: string;
    /** Journal/publication name (searches publicationTitle field) */
    publication_query?: string;
    /** Minimum year (inclusive) */
    year_min?: number;
    /** Maximum year (inclusive) */
    year_max?: number;
    /** Exact year match */
    year_exact?: number;
    /** Filter by item type (e.g., "journalArticle", "book", "conferencePaper") */
    item_type?: string;
    /**
     * Tags to filter by (OR logic — item must have at least one).
     *
     * Each name must be spelled as Zotero stores it: the tag condition below is
     * an exact, case-sensitive match. Nullable so that a filter read straight
     * out of a request payload, where an unset optional field arrives as an
     * explicit `null`, cannot turn into a tag condition.
     */
    tags?: string[] | null;
    /** Collection keys to search within (OR logic, includes subcollections) */
    collection_keys?: string[];
    /** Maximum results to return */
    limit?: number;
}

/**
 * Build a Zotero search with every metadata condition in `options`, but no
 * collection or tag scope. `libraryID` null leaves the search unscoped, so it
 * matches items in every library.
 */
const buildMetadataSearch = (
    libraryID: number | null,
    options: SearchItemsByMetadataOptions,
): Zotero.Search => {
    const {
        title_query,
        author_query,
        publication_query,
        year_min,
        year_max,
        year_exact,
        item_type,
    } = options;

    // Zotero's default join mode is 'all'. It must stay that way: under 'any' the
    // collection and itemType conditions below would widen the search instead of
    // narrowing it.
    const search = new Zotero.Search();
    if (libraryID !== null) {
        search.addCondition('libraryID', 'is', String(libraryID));
    }

    // Title search
    if (title_query) {
        search.addCondition('title', 'contains', title_query);
    }
    for (const term of options.title_terms ?? []) {
        search.addCondition('title', 'contains', term);
    }

    // Independent creator conditions can match coauthors. Only author_query
    // gets the additional single-creator check in loadMetadataMatches.
    for (const term of options.creator_terms ?? []) {
        search.addCondition('creator', 'contains', term);
    }
    if (author_query) {
        for (const token of author_query.trim().split(/[\s,]+/).filter(Boolean)) {
            search.addCondition('creator', 'contains', token);
        }
    }

    // Publication search
    if (publication_query) {
        search.addCondition('publicationTitle', 'contains', publication_query);
    }

    // Year filters
    if (year_exact && year_exact > 0) {
        search.addCondition('year', 'is', String(year_exact));
    } else {
        if (year_min && year_min > 0) {
            search.addCondition('date', 'isAfter', `${year_min - 1}-12-31`);
        }
        if (year_max && year_max > 0) {
            search.addCondition('date', 'isBefore', `${year_max + 1}`);
        }
    }

    // Item type filter
    if (item_type) {
        search.addCondition('itemType', 'is', item_type);
    }

    // Exclude standalone attachments, notes, and annotations so the result limit
    // is applied to regular items only.
    search.addCondition('itemType', 'isNot', 'attachment');
    search.addCondition('itemType', 'isNot', 'note');
    search.addCondition('itemType', 'isNot', 'annotation');

    return search;
};

/**
 * Run the search `build` returns and add its item IDs to `into`. Tags are ORed
 * by running one fresh AND search per tag, so joinMode stays 'all' and the
 * library and metadata conditions never become optional. (`Search.clone()`
 * cannot copy a search without a library: it throws.)
 */
const runTagScopedSearch = async (
    build: () => Zotero.Search,
    tags: string[] | null | undefined,
    into: Set<number>,
): Promise<void> => {
    // Normalized here rather than defaulted: `tags` may arrive as `null`.
    const tagList = tags ?? [];
    const searches = tagList.length > 0
        ? Array.from(new Set(tagList), tag => {
            const tagSearch = build();
            tagSearch.addCondition('tag', 'is', tag);
            return tagSearch.search();
        })
        : [build().search()];
    for (const result of await Promise.all(searches)) {
        for (const itemID of result) {
            into.add(itemID);
        }
    }
};

/**
 * Search items by metadata fields (title, author, year, publication, etc.)
 * 
 * This function creates a Zotero search with conditions based on the provided options.
 * All text searches are case-insensitive substring matches unless specified otherwise.
 * Conditions are ANDed; collection keys and tags are each ORed against each other.
 *
 * Searching several libraries without a collection scope is much cheaper with
 * {@link searchItemIDsByMetadataInLibraries} and {@link loadMetadataMatches}.
 *
 * @param libraryID - The library to search in
 * @param options - Search parameters
 * @returns Array of matching items with `itemData` and `creators` loaded; a
 *          caller needing child items, tags, or collections loads them itself
 * 
 * @example
 * // Find articles by Smith published after 2020 with "climate" in title
 * const results = await searchItemsByMetadata(userLibraryID, {
 *   author_query: "Smith",
 *   title_query: "climate",
 *   year_min: 2020,
 *   item_type: "journalArticle"
 * });
 */
export const searchItemsByMetadata = async (
    libraryID: number,
    options: SearchItemsByMetadataOptions
): Promise<Zotero.Item[]> => {
    const { collection_keys } = options;

    // One search per collection key, unioned. Zotero 10's groupStart/groupEnd
    // could express `query AND (collection A OR B)` in a single search, but
    // addCondition throws on those names in Zotero 7, which is still supported.
    const itemIDSet = new Set<number>();
    if (collection_keys && collection_keys.length > 0) {
        await Promise.all(collection_keys.map(collectionKey => runTagScopedSearch(() => {
            const search = buildMetadataSearch(libraryID, options);
            search.addCondition('collection', 'is', collectionKey);
            // Collection scope always includes subcollections, matching the other
            // library-browsing tools.
            search.addCondition('recursive', 'true');
            return search;
        }, options.tags, itemIDSet)));
    } else {
        await runTagScopedSearch(() => buildMetadataSearch(libraryID, options), options.tags, itemIDSet);
    }

    return loadMetadataMatches(Array.from(itemIDSet), options);
};

/**
 * Item IDs matching the metadata conditions in `options`, per library, for
 * every library in `libraryIDs`. `collection_keys` is ignored: a collection
 * key only resolves within one library, so a collection-scoped search goes
 * through {@link searchItemsByMetadata} instead.
 *
 * Runs one unscoped Zotero search (one per tag) and splits its results by
 * library. Each condition of a Zotero search is an uncorrelated subquery over
 * the whole database (e.g. a substring scan of every stored field value), so a
 * search scoped to one library costs as much as one over all of them; one
 * search per library would multiply that cost by the number of libraries.
 * Items in other libraries are dropped here, before anything is loaded.
 *
 * @returns Map from library ID to its matching item IDs, ascending. A library
 *          without matches has no entry.
 */
export const searchItemIDsByMetadataInLibraries = async (
    libraryIDs: number[],
    options: SearchItemsByMetadataOptions,
): Promise<Map<number, number[]>> => {
    const itemIDSet = new Set<number>();
    await runTagScopedSearch(() => buildMetadataSearch(null, options), options.tags, itemIDSet);

    const wanted = new Set(libraryIDs);
    const idsByLibrary = new Map<number, number[]>();
    for (const itemID of Array.from(itemIDSet).sort((a, b) => a - b)) {
        const libraryAndKey = Zotero.Items.getLibraryAndKeyFromID(itemID);
        if (!libraryAndKey || !wanted.has(libraryAndKey.libraryID)) continue;
        let ids = idsByLibrary.get(libraryAndKey.libraryID);
        if (!ids) {
            ids = [];
            idsByLibrary.set(libraryAndKey.libraryID, ids);
        }
        ids.push(itemID);
    }
    return idsByLibrary;
};

/**
 * Load one library's matching items and apply the filters Zotero's search
 * cannot express exactly (title labels, publication year, full creator names) and the
 * result limit.
 *
 * @param itemIDs - Matching item IDs from one library
 * @param options - The options the IDs were searched with
 * @returns Up to `options.limit` items (all when the limit is not positive),
 *          ascending by item ID, with `itemData` and `creators` loaded
 */
export const loadMetadataMatches = async (
    itemIDs: number[],
    options: SearchItemsByMetadataOptions,
): Promise<Zotero.Item[]> => {
    const { author_query, year_min, year_max, year_exact, limit = 50 } = options;

    // Zotero returns itemIDs in ascending order; sorting keeps a truncated page
    // deterministic when the IDs come from a union of several searches.
    const sortedIDs = [...itemIDs].sort((a, b) => a - b);

    // A single letter can produce thousands of substring hits. Load in batches
    // until enough records pass the checks, so rejected hits never use a page slot.
    const matchesLabel = titleLabelFilter(options.title_query);
    const matchesTerms = titleTermFilter(options.title_terms);
    const checkYear = year_min != null || year_max != null || year_exact != null;
    const batchSize = limit > 0 && !matchesLabel && !matchesTerms && !checkYear && !author_query ? limit : 200;
    const matches: Zotero.Item[] = [];
    for (let start = 0; start < sortedIDs.length; start += batchSize) {
        const items = await Zotero.Items.getAsync(sortedIDs.slice(start, start + batchSize));
        if (!items.length) continue;
        await Zotero.Items.loadDataTypes(items, ["itemData", "creators"]);
        for (const item of items) {
            if (matchesLabel && !matchesLabel(String(item.getField('title', false, true)))) continue;
            if (matchesTerms && !matchesTerms(String(item.getField('title', false, true)))) continue;
            if (checkYear && !matchesPublicationYear(item.getField('date', false, true), year_exact ?? year_min, year_exact ?? year_max)) continue;
            if (author_query && !matchesCreatorName(item.getCreators(), author_query)) continue;
            matches.push(item);
            if (limit > 0 && matches.length >= limit) return matches;
        }
    }
    return matches;
};


/**
 * Filters for {@link resolveItemsByFilters}.
 *
 * Values are OR'd within a dimension and AND'd across dimensions.
 */
export interface ResolveItemsByFiltersOptions {
    /**
     * Collection keys already resolved for this library.
     * Resolve raw collection filters before calling.
     */
    collectionKeys?: string[];
    /** Tag names, validated against this library's tags. */
    tags?: string[];
    /** Creator-name substrings. */
    authors?: string[];
    /** Publication-year filter. */
    year?: { min?: number; max?: number; exact?: number };
    /** Include subcollections of the given collection keys. Default true. */
    recursive?: boolean;
}

/** Result of {@link resolveItemsByFilters} for a single library. */
export interface ResolveItemsByFiltersResult {
    /** Item IDs matching all provided dimensions. */
    itemIDs: number[];
    /** Input tag names that exist in this library. */
    matchedTags: string[];
    /** Input author substrings that matched at least one item in this library. */
    matchedAuthors: string[];
}

/** Run a single Zotero search scoped to a library and return matching item IDs. */
const runLibrarySearchIds = async (
    libraryID: number,
    build: (search: Zotero.Search) => void,
): Promise<number[]> => {
    // Use the libraryID property, not a condition: joinMode='any' applies to
    // conditions and would OR the library scope with collection/tag filters.
    const search = new Zotero.Search();
    // libraryID is readonly in the type defs; set it via a minimal cast.
    (search as unknown as { libraryID: number }).libraryID = libraryID;
    build(search);
    return await search.search();
};

/**
 * Resolve filters to item IDs in one library.
 *
 * Zotero's `joinMode` is global per search, so this runs one search per
 * dimension and intersects the resulting ID sets.
 */
export const resolveItemsByFilters = async (
    libraryID: number,
    options: ResolveItemsByFiltersOptions,
): Promise<ResolveItemsByFiltersResult> => {
    const { collectionKeys, tags, authors, year, recursive = true } = options;

    const hasCollections = !!collectionKeys && collectionKeys.length > 0;
    const hasTags = !!tags && tags.length > 0;
    const hasAuthors = !!authors && authors.length > 0;
    const hasYear = !!year && (
        (year.min ?? 0) > 0 || (year.max ?? 0) > 0 || (year.exact ?? 0) > 0
    );

    const dimensionSets: Set<number>[] = [];
    const matchedTags: string[] = [];
    const matchedAuthors: string[] = [];

    // Collections
    if (hasCollections) {
        const ids = await runLibrarySearchIds(libraryID, (search) => {
            if (collectionKeys!.length > 1) search.addCondition('joinMode', 'any');
            for (const key of collectionKeys!) search.addCondition('collection', 'is', key);
            if (recursive) search.addCondition('recursive', 'true');
        });
        dimensionSets.push(new Set(ids));
    }

    // Tags: validate against this library, preserving exact casing.
    if (hasTags) {
        const allTags = (await Zotero.Tags.getAll(libraryID)) as { tag: string }[];
        const lowerToExact = new Map<string, string>();
        for (const t of allTags) lowerToExact.set(t.tag.toLowerCase(), t.tag);

        const exactTags: string[] = [];
        for (const tag of tags!) {
            const exact = lowerToExact.get(tag.toLowerCase());
            if (exact !== undefined) {
                exactTags.push(exact);
                matchedTags.push(tag);
            }
        }
        const ids = exactTags.length > 0
            ? await runLibrarySearchIds(libraryID, (search) => {
                if (exactTags.length > 1) search.addCondition('joinMode', 'any');
                for (const tag of exactTags) search.addCondition('tag', 'is', tag);
            })
            : [];
        dimensionSets.push(new Set(ids));
    }

    // Authors: search separately so matched inputs can be reported.
    if (hasAuthors) {
        const authorSet = new Set<number>();
        for (const author of authors!) {
            const ids = await runLibrarySearchIds(libraryID, (search) => {
                search.addCondition('creator', 'contains', author);
            });
            if (ids.length > 0) {
                matchedAuthors.push(author);
                for (const id of ids) authorSet.add(id);
            }
        }
        dimensionSets.push(authorSet);
    }

    // Year (min/max are AND'd; exact overrides)
    if (hasYear) {
        const ids = await runLibrarySearchIds(libraryID, (search) => {
            if (year!.exact && year!.exact > 0) {
                search.addCondition('year', 'is', String(year!.exact));
            } else {
                if (year!.min && year!.min > 0) {
                    search.addCondition('date', 'isAfter', `${year!.min - 1}-12-31`);
                }
                if (year!.max && year!.max > 0) {
                    search.addCondition('date', 'isBefore', `${year!.max + 1}`);
                }
            }
        });
        dimensionSets.push(new Set(ids));
    }

    // Intersect all provided dimensions (AND). Start from the smallest set.
    let itemIDs: number[] = [];
    if (dimensionSets.length > 0) {
        dimensionSets.sort((a, b) => a.size - b.size);
        const [smallest, ...rest] = dimensionSets;
        itemIDs = Array.from(smallest).filter((id) => rest.every((set) => set.has(id)));
    }

    return { itemIDs, matchedTags, matchedAuthors };
};
