/** True only in the separately built, guest-only web app. */
export const browserGuest = import.meta.env.YOKE_BROWSER === true;
