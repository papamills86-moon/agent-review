// Set by build.mjs from package.json; "dev" when run from source.
declare const __AGENT_REVIEW_VERSION__: string | undefined;
export const VERSION: string = typeof __AGENT_REVIEW_VERSION__ === "string" ? __AGENT_REVIEW_VERSION__ : "0.0.0-dev";
