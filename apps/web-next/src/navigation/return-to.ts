const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const STORY = new RegExp(`^/(?:app/)?story(?:/${UUID})?(?:[?]turn=[1-9][0-9]*)?$`, "iu");

/** Where a page may lead back to: a story, or the campaigns of the older interface. Any other address is ignored. */
export const safeReturnTo = (value: string | null): string | null => value !== null && (STORY.test(value) || value === "/nexus/#campaigns") ? value : null;

export const returnsToStory = (address: string | null): address is string => address !== null && STORY.test(address);
