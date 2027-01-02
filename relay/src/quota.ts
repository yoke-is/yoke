/** Project rooms one account may own at once; control rooms don't count. */
export const ROOM_QUOTA = 50;
/** What the web app and the Mac app show when POST /api/rooms answers room_quota. A Mac shows its own
 *  words in place of any over 300 bytes. */
export const ROOM_QUOTA_MESSAGE = `You've reached ${ROOM_QUOTA} shared projects, the most one account can have. To free a place, stop sharing one in Yoke for Mac: Settings → Shared projects. A project kept on Yoke's server, such as one made in the browser, can't be deleted and keeps its place.`;
