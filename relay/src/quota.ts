/** Project rooms one account may own at once; control rooms don't count. */
export const ROOM_QUOTA = 50;
/** What the app shows when POST /api/rooms answers room_quota. */
export const ROOM_QUOTA_MESSAGE = `You've reached ${ROOM_QUOTA} rooms. Delete a room you no longer use to make a new one.`;
