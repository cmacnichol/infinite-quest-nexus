/** The nightly workflow sets TEST_SCOPE=full. Pull requests run a smaller version of the heaviest cases. */
export const fullScope = process.env.TEST_SCOPE === "full";

/** Browser test options for a case that runs only in the nightly workflow. */
export const nightlyWhen = (nightly: boolean) => ({ tag: nightly ? ["@nightly"] : [] });

/** For a test repeated at several widths that does not check layout: phone width runs only nightly. */
export const phoneNightly = (width: number) => nightlyWhen(width < 640);
